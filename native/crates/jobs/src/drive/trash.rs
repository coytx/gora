//! The drive's trash: `<trash>/<uuid>/{meta.json, item}` beside the roots, so deleting and restoring are renames.
use super::{Manager, TrashEntry, absent, join_drive, parent_of};
use crate::control::Control;
use crate::error::{Code, Error, Result};
use crate::fsx::{copy_new, mkdir, mkdir_all, now_ms};
use crate::remove::remove_all;
use gora_files::drive::{EntryKind, FileEntry, size_of};
use gora_files::stat::lstat;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::PoisonError;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct TrashCache {
    /// In the order a JavaScript `Map` would keep them.
    entries: Vec<TrashEntry>,
    loaded_at: Option<i64>,
    size_queue: Vec<String>,
}

impl TrashCache {
    fn set(&mut self, entry: TrashEntry) {
        match self.entries.iter_mut().find(|other| other.id == entry.id) {
            Some(slot) => *slot = entry,
            None => self.entries.push(entry),
        }
    }

    fn delete(&mut self, id: &str) {
        self.entries.retain(|entry| entry.id != id);
    }

    fn get(&self, id: &str) -> Option<&TrashEntry> {
        self.entries.iter().find(|entry| entry.id == id)
    }
}

/// The meta file: the entry without its id and expiry, in the TypeScript's field order.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    name: String,
    original_path: String,
    kind: EntryKind,
    size: i64,
    deleted_at: i64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    size_pending: bool,
}

/// 36 characters of hex and dashes.
fn trash_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
}

impl Manager {
    fn read_trash_meta(&self, id: &str) -> Option<TrashEntry> {
        let text = std::fs::read(self.trash_dir.join(id).join("meta.json")).ok()?;
        let meta: Meta = serde_json::from_slice(&text).ok()?;
        Some(TrashEntry {
            id: id.to_owned(),
            expires_at: meta.deleted_at.saturating_add(self.trash_retention_ms),
            name: meta.name,
            original_path: meta.original_path,
            kind: meta.kind,
            size: meta.size,
            deleted_at: meta.deleted_at,
            size_pending: meta.size_pending,
        })
    }

    fn write_trash_meta(&self, entry: &TrashEntry) -> Result<()> {
        let meta = Meta {
            name: entry.name.clone(),
            original_path: entry.original_path.clone(),
            kind: entry.kind,
            size: entry.size,
            deleted_at: entry.deleted_at,
            size_pending: entry.size_pending,
        };
        let folder = self.trash_dir.join(&entry.id);
        let temp = folder.join(format!("meta.json.{}", uuid::Uuid::new_v4()));
        std::fs::write(&temp, serde_json::to_vec(&meta).map_err(|error| Error::Other(error.to_string()))?)?;
        std::fs::rename(temp, folder.join("meta.json"))?;
        Ok(())
    }

    /// Runs `with` on the cache, loading the meta files first (again every 10 minutes, in case something else
    /// touched the folder).
    fn with_trash<T>(&self, with: impl FnOnce(&mut TrashCache) -> T) -> Result<T> {
        let mut cache = self.trash_cache.lock().unwrap_or_else(PoisonError::into_inner);
        if cache.loaded_at.is_none_or(|at| now_ms() - at >= 10 * 60_000) {
            let ids = match crate::fsx::names(&self.trash_dir) {
                Ok(ids) => ids,
                Err(error) if absent(&error) => Vec::new(),
                Err(error) => return Err(error.into()),
            };
            cache.entries = ids.iter().filter(|id| trash_id(id)).filter_map(|id| self.read_trash_meta(id)).collect();
            cache.loaded_at = Some(now_ms());
            let pending: Vec<String> = cache.entries.iter().filter(|e| e.size_pending).map(|e| e.id.clone()).collect();
            for id in pending {
                if !cache.size_queue.contains(&id) {
                    cache.size_queue.push(id);
                }
            }
        }
        Ok(with(&mut cache))
    }

    /// Adds up the folders whose size is still unknown; one thread at a time. The sidecar calls this from a
    /// background thread after [`Manager::trash`] or [`Manager::trash_list`] when [`Manager::sizes_pending`].
    pub fn drain_sizes(&self, control: &Control) -> Result<()> {
        if self.sizing.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let result = self.drain(control);
        self.sizing.store(false, Ordering::Release);
        result
    }

    pub fn sizes_pending(&self) -> bool {
        !self.trash_cache.lock().unwrap_or_else(PoisonError::into_inner).size_queue.is_empty()
    }

    fn drain(&self, control: &Control) -> Result<()> {
        loop {
            control.check()?;
            let next = self.with_trash(|cache| {
                (!cache.size_queue.is_empty()).then(|| {
                    let id = cache.size_queue.remove(0);
                    cache.get(&id).filter(|entry| entry.size_pending).cloned()
                })
            })?;
            let Some(entry) = next else { return Ok(()) };
            let Some(entry) = entry else { continue };
            let turn = control.turn()?;
            let size = size_of(&self.trash_dir.join(&entry.id).join("item"), None);
            drop(turn);
            let Ok(size) = size else { continue };
            let done = TrashEntry { size, size_pending: false, ..entry };
            let kept = self.with_trash(|cache| {
                let kept = cache.get(&done.id).is_some();
                if kept {
                    cache.set(done.clone());
                }
                kept
            })?;
            if kept {
                let _ = self.write_trash_meta(&done);
            }
        }
    }

    /// Moves one confined item into the trash. `keep` (the file with that device and inode): a copy goes there
    /// and the file stays, to be replaced; another item in its place is a conflict and nothing moves.
    pub(super) fn trash_one(&self, path: &str, abs: &str, root_id: &str, rel: &str, keep: Option<(i64, i64)>) -> Result<TrashEntry> {
        let info = lstat(abs)?;
        if keep.is_some_and(|(dev, ino)| !info.is_file() || info.dev != dev || info.ino != ino) {
            return Err(Error::refused(Code::Conflict, "srvFiles.changedElsewhere"));
        }
        mkdir_all(&self.trash_dir, 0o770)?;
        self.with_trash(|_| {})?;
        let id = uuid::Uuid::new_v4().to_string();
        let deleted_at = now_ms();
        let folder = info.is_dir();
        let mut entry = TrashEntry {
            id: id.clone(),
            name: gora_files::jsutil::basename(abs).to_owned(),
            original_path: format!("{root_id}/{rel}"),
            kind: if folder { EntryKind::Dir } else { EntryKind::File },
            size: if folder { 0 } else { info.size },
            deleted_at,
            expires_at: deleted_at.saturating_add(self.trash_retention_ms),
            size_pending: folder,
        };
        let holder = self.trash_dir.join(&id);
        mkdir(&holder, 0o777)?;
        self.write_trash_meta(&entry)?;
        let item = holder.join("item");
        if keep.is_some() {
            // A copy (a reflink where the filesystem can), never a second link: the index commits only unlinked files.
            if let Err(error) = copy_new(Path::new(abs), &item, &mut |_| Ok(())) {
                let _ = remove_all(&holder, &Control::new());
                return Err(error);
            }
            self.with_trash(|cache| cache.set(entry.clone()))?;
            return Ok(entry);
        }
        std::fs::rename(abs, &item)?;
        if folder {
            // Small folders are summed right away (within ~150 ms); big ones in the background.
            if let Ok(size) = size_of(&item, Some(Instant::now() + Duration::from_millis(150))) {
                entry.size = size;
                entry.size_pending = false;
                let _ = self.write_trash_meta(&entry);
            }
        }
        self.with_trash(|cache| {
            if entry.size_pending {
                cache.size_queue.push(id.clone());
            }
            cache.set(entry.clone());
        })?;
        self.relocated(path, None);
        Ok(entry)
    }

    pub(super) fn purge_ids(&self, ids: &[String], control: &Control) -> Result<usize> {
        self.with_trash(|_| {})?;
        let mut purged = 0;
        for id in ids.iter().filter(|id| trash_id(id)) {
            remove_all(&self.trash_dir.join(id), control)?;
            self.with_trash(|cache| cache.delete(id))?;
            purged += 1;
        }
        Ok(purged)
    }

    pub fn trash(&self, paths: &[String], control: &Control) -> Result<Vec<TrashEntry>> {
        let mut result = Vec::new();
        let mut changed = Vec::new();
        let moved = paths.iter().try_for_each(|path| -> Result<()> {
            control.check()?;
            let source = self.drive.resolve(path, true)?;
            if source.rel.is_empty() {
                return Err(Error::refused(Code::OutsideRoot, "srvFiles.cantDeleteRoot"));
            }
            result.push(self.trash_one(path, &source.abs, &source.root_id, &source.rel, None)?);
            changed.push(path.clone());
            Ok(())
        });
        self.mutated(&changed);
        moved.map(|()| result)
    }

    /// Newest first.
    pub fn trash_list(&self) -> Result<Vec<TrashEntry>> {
        let mut entries = self.with_trash(|cache| cache.entries.clone())?;
        entries.sort_by_key(|entry| std::cmp::Reverse(entry.deleted_at));
        Ok(entries)
    }

    pub fn restore(&self, ids: &[String]) -> Result<Vec<FileEntry>> {
        self.with_trash(|_| {})?;
        let mut restored: Vec<FileEntry> = Vec::new();
        let result = ids.iter().try_for_each(|id| -> Result<()> {
            let missing = || Error::refused(Code::NotFound, "srvFiles.noTrashItem");
            if !trash_id(id) {
                return Err(missing());
            }
            let meta = self.read_trash_meta(id).ok_or_else(missing)?;
            let parent_path = parent_of(&meta.original_path);
            let (root_id, parent_rel) = self.split(&parent_path)?;
            // Recreate missing parent folders (confined), then restore under a free name.
            let mut parent = self.root_path(&root_id);
            for part in parent_rel.split('/').filter(|_| !parent_rel.is_empty()) {
                parent = gora_files::jsutil::join(&[&parent, &super::validate_name(part)?]);
                match lstat(&parent) {
                    Ok(info) if info.is_symlink() => return Err(Error::refused(Code::OutsideRoot, "srvFiles.pathUnavailable")),
                    Ok(_) => {}
                    Err(error) if absent(&error) => mkdir(&parent, 0o777)?,
                    Err(error) => return Err(error.into()),
                }
            }
            let dir = self.drive.require_dir(&parent_path)?;
            // The meta file is Gora's own; a name that is a path all the same must not leave the folder.
            if matches!(meta.name.as_str(), "" | "." | "..") || meta.name.contains('/') {
                return Err(missing());
            }
            let name = self.free_name(&dir.abs, &meta.name)?;
            let to = format!("{}/{name}", dir.abs);
            std::fs::rename(self.trash_dir.join(id).join("item"), &to)?;
            remove_all(&self.trash_dir.join(id), &Control::new())?;
            self.with_trash(|cache| cache.delete(id))?;
            restored.extend(self.entry_of(&join_drive(&parent_path, &name), &to)?);
            Ok(())
        });
        let paths: Vec<String> = restored.iter().map(|entry| entry.path.clone()).collect();
        self.mutated(&paths);
        result.map(|()| restored)
    }

    /// Without ids, everything.
    pub fn purge(&self, ids: Option<&[String]>, control: &Control) -> Result<usize> {
        match ids {
            Some(ids) => self.purge_ids(ids, control),
            None => {
                let all: Vec<String> = self.trash_list()?.into_iter().map(|entry| entry.id).collect();
                self.purge_ids(&all, control)
            }
        }
    }

    /// Items past the retention leave the trash for good.
    pub fn purge_expired(&self, now: i64, control: &Control) -> Result<usize> {
        let expired: Vec<String> =
            self.with_trash(|cache| cache.entries.iter().filter(|e| e.expires_at <= now).map(|e| e.id.clone()).collect())?;
        self.purge_ids(&expired, control)
    }
}
