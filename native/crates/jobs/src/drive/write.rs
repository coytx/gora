//! Creating, saving, moving and permissions.
use super::{
    Committed, MAX_TEXT_BYTES, Manager, REPLACE_KEEP_INTERVAL_MS, TrashEntry, absent, clean, found, join_drive, note_file_stem,
    numbered_name, parent_of, validate_name, validate_relative_dir,
};
use crate::control::{Control, Turn};
use crate::error::{Code, Error, Result};
use crate::fsx::{chmod, copy_new, free_bytes, mkdir, now_ms, write_new};
use gora_files::drive::{FileCategory, FileEntry, file_category, file_version};
use gora_files::hash::{hash_file, sha256_hex};
use gora_files::jsutil::{basename, js_round};
use gora_files::stat::{lstat, stat};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::PoisonError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
pub enum ConflictMode {
    #[default]
    #[serde(rename = "error")]
    Error,
    #[serde(rename = "replace")]
    Replace,
    #[serde(rename = "keepBoth")]
    KeepBoth,
    #[serde(rename = "skip")]
    Skip,
}

/// What a save answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Written {
    pub revision: String,
    pub mtime_ms: i64,
    pub size: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionText {
    pub text: String,
    pub binary: bool,
    pub size: u64,
    pub saved_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub struct ChmodResult {
    pub changed: u64,
    pub failed: u64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ImportInput {
    pub source_path: String,
    pub dir: String,
    pub name: String,
    pub relative_dir: Option<String>,
    /// `keepBoth` (also for [`ConflictMode::Error`]), `replace` or `skip`.
    pub on_conflict: ConflictMode,
    /// The caller deletes the source right after: its bytes may be hard-linked.
    pub consume: bool,
}

fn not_file() -> Error {
    Error::refused(Code::NotAFile, "srvFiles.notFile")
}

fn changed_elsewhere() -> Error {
    Error::refused(Code::Conflict, "srvFiles.changedElsewhere")
}

fn too_big() -> Error {
    Error::refused(Code::TooLarge, "srvFiles.fileTooBigEditor")
}

fn exists_here(name: &str) -> Error {
    Error::with(Code::Exists, "srvFiles.existsHere", vec![("name", name.to_owned())])
}

fn stage_name() -> String {
    format!(".gora-write-{}", uuid::Uuid::new_v4())
}

/// Removes a staged file whatever happened.
pub(crate) struct Stage(pub PathBuf);

impl Drop for Stage {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// `link(source, stage)` for a consumed source; false where the filesystem cannot.
fn try_link(source: &Path, stage: &Path) -> Result<bool> {
    match std::fs::hard_link(source, stage) {
        Ok(()) => Ok(true),
        Err(error) if matches!(error.raw_os_error(), Some(libc::EXDEV | libc::EPERM | libc::EMLINK | libc::EOPNOTSUPP)) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

/// Files the version list in the window handles (the text editor's files).
fn versionable(name: &str, size: i64) -> bool {
    size <= MAX_TEXT_BYTES as i64
        && (matches!(file_category(name, false), FileCategory::Text | FileCategory::Code) || name.to_ascii_lowercase().ends_with(".svg"))
}

impl Manager {
    /// A unique name in `dir` for `name` (`name (2).ext`…).
    pub(crate) fn free_name(&self, dir: &str, name: &str) -> Result<String> {
        for n in 1..10_000 {
            let candidate = if n == 1 { name.to_owned() } else { numbered_name(name, n) };
            if found(format!("{dir}/{candidate}"))?.is_none() {
                return Ok(candidate);
            }
        }
        Err(Error::refused(Code::Exists, "srvFiles.tooManySameName"))
    }

    /// Stages bytes next to the target and publishes them with `link(2)` under a free name.
    fn publish_new(&self, dir_path: &str, wanted: &str, fill: impl FnOnce(&Path) -> Result<()>) -> Result<FileEntry> {
        let dir = self.drive.require_dir(dir_path)?;
        let name0 = validate_name(wanted)?;
        let stage = Stage(Path::new(&dir.abs).join(stage_name()));
        fill(&stage.0)?;
        for n in 1..10_000 {
            let name = if n == 1 { name0.clone() } else { numbered_name(&name0, n) };
            let target = format!("{}/{name}", dir.abs);
            match std::fs::hard_link(&stage.0, &target) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error.into()),
            }
            self.mutated(&[join_drive(dir_path, &name)]);
            return self.written(&join_drive(dir_path, &name), &target);
        }
        Err(Error::refused(Code::Exists, "srvFiles.tooManySameName"))
    }

    /// Publishes a staged file (filled by `fill` at the given path) into `dir` under a free name.
    pub fn publish_file(&self, dir: &str, name: &str, fill: impl FnOnce(&Path) -> Result<()>) -> Result<FileEntry> {
        self.publish_new(dir, name, fill)
    }

    /// Moves a staged folder (a `.gora-*` directory directly inside `dir`) to a free name in `dir`.
    pub fn publish_directory(&self, dir: &str, stage: &str, wanted: &str) -> Result<FileEntry> {
        let target = self.drive.require_dir(dir)?;
        let holder = stage.rsplit_once('/').map_or("", |(holder, _)| holder);
        if holder != target.abs || !basename(stage).starts_with(".gora-") {
            return Err(Error::refused(Code::OutsideRoot, "srvFiles.pathUnavailable"));
        }
        let name0 = validate_name(wanted)?;
        for n in 1..10_000 {
            let name = if n == 1 { name0.clone() } else { numbered_name(&name0, n) };
            let dest = format!("{}/{name}", target.abs);
            if found(&dest)?.is_some() {
                continue;
            }
            // rename(2) onto a missing name; a racing creator makes it fail and the next name is tried.
            match std::fs::rename(stage, &dest) {
                Ok(()) => {}
                Err(error) if matches!(error.raw_os_error(), Some(libc::EEXIST | libc::ENOTEMPTY)) => continue,
                Err(error) => return Err(error.into()),
            }
            self.mutated(&[join_drive(dir, &name)]);
            return self.written(&join_drive(dir, &name), &dest);
        }
        Err(Error::refused(Code::Exists, "srvFiles.tooManySameName"))
    }

    pub fn mkdir(&self, parent: &str, name: &str) -> Result<FileEntry> {
        let folder = self.drive.require_dir(parent)?;
        let name = validate_name(name)?;
        let abs = format!("{}/{name}", folder.abs);
        match mkdir(&abs, 0o777) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => return Err(exists_here(&name)),
            Err(error) => return Err(error.into()),
        }
        self.mutated(&[join_drive(parent, &name)]);
        self.written(&join_drive(parent, &name), &abs)
    }

    /// `a/b/c` under `parent`, creating what is missing (existing folders are fine).
    pub fn mkdirp(&self, parent: &str, path: &str) -> Result<FileEntry> {
        let mut current = clean(parent).to_owned();
        let mut abs = self.drive.require_dir(&current)?.abs;
        let mut created = false;
        for name in validate_relative_dir(path)? {
            current = join_drive(&current, &name);
            let next = format!("{abs}/{name}");
            match found(&next)? {
                Some(info) if info.is_symlink() => return Err(Error::refused(Code::OutsideRoot, "srvFiles.symlinksUnsupported")),
                Some(info) if !info.is_dir() => {
                    return Err(Error::with(Code::NotADirectory, "srvFiles.isFileNotFolder", vec![("name", name)]));
                }
                Some(_) => {}
                None => match mkdir(&next, 0o777) {
                    Ok(()) => created = true,
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(error.into()),
                },
            }
            abs = next;
        }
        if created {
            self.mutated(std::slice::from_ref(&current));
        }
        self.entry_of(&current, &abs)?.ok_or_else(|| Error::refused(Code::NotFound, "srvFiles.folderNotFound"))
    }

    pub fn rename(&self, path: &str, name: &str) -> Result<FileEntry> {
        let source = self.drive.resolve(path, true)?;
        if source.rel.is_empty() {
            return Err(Error::refused(Code::OutsideRoot, "srvFiles.cantRenameRoot"));
        }
        let name = validate_name(name)?;
        let parent_path = parent_of(path);
        let holder = source.abs.rsplit_once('/').map_or("", |(holder, _)| holder);
        let dest = format!("{holder}/{name}");
        let dest_path = join_drive(&parent_path, &name);
        if basename(&source.abs) == name {
            return self.written(&dest_path, &dest);
        }
        // A case-only rename on a case-insensitive volume finds the source itself.
        if let Some(existing) = found(&dest)?
            && found(&source.abs)?.is_some_and(|current| current.ino != existing.ino)
        {
            return Err(exists_here(&name));
        }
        std::fs::rename(&source.abs, &dest)?;
        self.mutated(&[path.to_owned(), dest_path.clone()]);
        self.relocated(path, Some(&dest_path));
        let _ = self.versions.relocate(&source.root_id, &source.rel, &source.root_id, &join_drive(&parent_of(&source.rel), &name));
        self.written(&dest_path, &dest)
    }

    /// Small bytes (a pasted image) into `dir` under a free name.
    pub fn write_new_file(&self, dir: &str, name: &str, data: &[u8]) -> Result<FileEntry> {
        self.publish_new(dir, name, |stage| Ok(write_new(stage, data, 0o644)?))
    }

    /// «Новый файл»: any name, empty or with text; numbered on conflict.
    pub fn create_file(&self, dir: &str, name: &str, text: &str) -> Result<FileEntry> {
        if text.len() > MAX_TEXT_BYTES {
            return Err(too_big());
        }
        self.publish_new(dir, name, |stage| Ok(write_new(stage, text.as_bytes(), 0o644)?))
    }

    /// A new markdown note `<title>.md`. `new_note` and `untitled` are the interface language's default names.
    pub fn create_note(&self, dir: &str, title: &str, text: &str, new_note: &str, untitled: &str) -> Result<FileEntry> {
        let title = gora_files::jsutil::js_trim(title);
        let title = if title.is_empty() { new_note } else { title };
        let stem = note_file_stem(title).unwrap_or_else(|| untitled.to_owned());
        self.publish_new(dir, &format!("{stem}.md"), |stage| Ok(write_new(stage, text.as_bytes(), 0o644)?))
    }

    /// Replaces a file's bytes only if it still has `base_revision`; the bytes it replaces are kept as a version.
    fn replace_content(&self, path: &str, data: &[u8], base_revision: &str, force_version: bool) -> Result<Written> {
        let target = self.drive.resolve(path, true)?;
        let info = lstat(&target.abs)?;
        if !info.is_file() {
            return Err(not_file());
        }
        if data.len() > MAX_TEXT_BYTES || info.size > MAX_TEXT_BYTES as i64 {
            return Err(too_big());
        }
        let before = std::fs::read(&target.abs)?;
        if sha256_hex(&before) != base_revision {
            return Err(changed_elsewhere());
        }
        if before != data {
            let _ = self.versions.save(&target.root_id, &target.rel, &before, force_version);
        }
        let committed = match &self.commit {
            Some(commit) => commit.commit_existing(&target.root_id, &target.rel, base_revision, data)?,
            None => Committed::Unindexed,
        };
        match committed {
            Committed::Written => {}
            Committed::Conflict => return Err(changed_elsewhere()),
            Committed::Unindexed => {
                let holder = Path::new(&target.abs).parent().unwrap_or(Path::new("/"));
                let stage = Stage(holder.join(stage_name()));
                write_new(&stage.0, data, info.mode & 0o777)?;
                if sha256_hex(&std::fs::read(&target.abs)?) != base_revision {
                    return Err(changed_elsewhere());
                }
                std::fs::rename(&stage.0, &target.abs)?;
            }
        }
        self.mutated(&[path.to_owned()]);
        let after = stat(&target.abs)?;
        Ok(Written { revision: sha256_hex(data), mtime_ms: js_round(after.mtime.ms()) as i64, size: data.len() as i64 })
    }

    /// Save a note (or any text file of at most 4 MiB) only if it still has `base_revision`.
    pub fn write_text(&self, path: &str, text: &str, base_revision: &str) -> Result<Written> {
        self.replace_content(path, text.as_bytes(), base_revision, false)
    }

    /// The same save for a note.
    pub fn write_note(&self, path: &str, text: &str, base_revision: &str) -> Result<Written> {
        self.write_text(path, text, base_revision)
    }

    /// Tells the hooks that these paths changed (work done outside the manager).
    pub fn notify_changed(&self, paths: &[String]) {
        self.mutated(paths);
    }

    /// Previous versions of a file, newest first.
    pub fn versions(&self, path: &str) -> Result<Vec<super::FileVersion>> {
        let target = self.drive.resolve(path, true)?;
        Ok(self.versions.list(&target.root_id, &target.rel))
    }

    pub fn read_version(&self, path: &str, id: &str) -> Result<VersionText> {
        let target = self.drive.resolve(path, false)?;
        let data = self
            .versions
            .read(&target.root_id, &target.rel, id)
            .ok_or_else(|| Error::refused(Code::NotFound, "srvFiles.noSuchVersion"))?;
        let binary = data.iter().take(8000).any(|b| *b == 0);
        Ok(VersionText {
            size: data.len() as u64,
            text: if binary { String::new() } else { String::from_utf8_lossy(&data).into_owned() },
            binary,
            saved_at: id.split('-').next().and_then(|at| at.parse().ok()).unwrap_or_default(),
        })
    }

    /// Put a version back; the current bytes are kept as a version first.
    pub fn restore_version(&self, path: &str, id: &str) -> Result<Written> {
        let target = self.drive.resolve(path, true)?;
        let data = self
            .versions
            .read(&target.root_id, &target.rel, id)
            .ok_or_else(|| Error::refused(Code::NotFound, "srvFiles.noSuchVersion"))?;
        let current = std::fs::read(&target.abs)?;
        self.replace_content(path, &data, &sha256_hex(&current), true)
    }

    fn free(&self, abs: &str) -> Option<u64> {
        free_bytes(Path::new(abs)).ok()
    }

    /// Replaces an existing file with a local one (a save from the Mac). `base` is the version the writer saw; a
    /// file changed meanwhile is a conflict unless it already holds exactly these bytes.
    pub fn replace_file(&self, source_path: &str, path: &str, base: &str, consume: bool) -> Result<FileEntry> {
        let path = clean(path);
        let target = self.drive.resolve(path, true)?;
        let lock = self.replace_lock(&target.abs);
        let held = lock.lock().unwrap_or_else(PoisonError::into_inner);
        let result = self.replace_once(Path::new(source_path), base, consume, path, &target);
        drop(held);
        let mut replacing = self.replacing.lock().unwrap_or_else(PoisonError::into_inner);
        // Two counts: the map's and this one, so nobody waits for it.
        if std::sync::Arc::strong_count(&lock) <= 2 {
            replacing.remove(&target.abs);
        }
        result
    }

    fn replace_once(
        &self,
        source_path: &Path,
        base: &str,
        consume: bool,
        path: &str,
        target: &gora_files::drive::Resolved,
    ) -> Result<FileEntry> {
        let info = lstat(&target.abs)?;
        if !info.is_file() {
            return Err(not_file());
        }
        let source = stat(source_path)?;
        // The file already holds exactly these bytes (a retried save): done, not a conflict.
        let conflict_or_done = || -> Result<FileEntry> {
            let saved = lstat(&target.abs).ok().is_some_and(|now| now.is_file() && now.size == source.size)
                && hash_file(Path::new(&target.abs))? == hash_file(source_path)?;
            if saved { self.written(path, &target.abs) } else { Err(changed_elsewhere()) }
        };
        let version_is = |size: i64, mtime: f64| file_version(size, mtime) == base;
        if !version_is(info.size, info.mtime.ms()) {
            return conflict_or_done();
        }
        let is_base = || {
            lstat(&target.abs).ok().is_some_and(|again| {
                again.is_file() && again.dev == info.dev && again.ino == info.ino && version_is(again.size, again.mtime.ms())
            })
        };
        let name = basename(&target.abs).to_owned();
        let mut kept = Kept { manager: self, entry: None };
        if versionable(&name, info.size) {
            let old = std::fs::read(&target.abs)?;
            let same = source.size == old.len() as i64 && std::fs::read(source_path)? == old;
            if !same {
                let _ = self.versions.save(&target.root_id, &target.rel, &old, false);
            }
        } else {
            let last = self.replace_kept_at.lock().unwrap_or_else(PoisonError::into_inner).get(path).copied().unwrap_or(0);
            // Best effort: a full disk (or no room for a second copy) saves without the backup.
            if now_ms() - last >= REPLACE_KEEP_INTERVAL_MS && self.free(&target.abs).is_none_or(|free| free >= 2 * info.size.max(0) as u64) {
                match self.trash_one(path, &target.abs, &target.root_id, &target.rel, Some((info.dev, info.ino))) {
                    Ok(entry) => kept.entry = Some(entry),
                    Err(error) if error.code() == Some(Code::Conflict) => return conflict_or_done(),
                    Err(error) => eprintln!("[file-manager] {path}: saved without keeping the old bytes: {error}"),
                }
            }
        }
        let committed = match &self.commit {
            Some(commit) => {
                let mut content = File::open(source_path)?;
                commit.commit_existing_file(&target.root_id, &target.rel, &is_base, &mut content as &mut dyn Read)?
            }
            None => Committed::Unindexed,
        };
        match committed {
            Committed::Written => {}
            Committed::Conflict => return conflict_or_done(),
            Committed::Unindexed => {
                let holder = Path::new(&target.abs).parent().unwrap_or(Path::new("/"));
                let stage = Stage(holder.join(stage_name()));
                if !(consume && try_link(source_path, &stage.0)?) {
                    copy_new(source_path, &stage.0, &mut |_| Ok(()))?;
                }
                chmod(&stage.0, info.mode & 0o777)?;
                // The publish time is the new version (a linked upload keeps its own mtime otherwise).
                let now = std::time::SystemTime::now();
                File::open(&stage.0)?.set_times(std::fs::FileTimes::new().set_accessed(now).set_modified(now))?;
                if !is_base() {
                    return conflict_or_done();
                }
                std::fs::rename(&stage.0, &target.abs)?;
            }
        }
        if kept.entry.take().is_some() {
            self.replace_kept_at.lock().unwrap_or_else(PoisonError::into_inner).insert(path.to_owned(), now_ms());
        }
        self.mutated(&[path.to_owned()]);
        self.written(path, &target.abs)
    }

    /// Publishes a local file (a committed upload) into `dir`; `relative_dir` creates subfolders. The second value
    /// is true when `skip` left the existing file.
    pub fn import_file(&self, input: &ImportInput) -> Result<(FileEntry, bool)> {
        let dir = match input.relative_dir.as_deref().filter(|d| !d.is_empty()) {
            Some(relative) if !validate_relative_dir(relative)?.is_empty() => self.mkdirp(&input.dir, relative)?.path,
            _ => clean(&input.dir).to_owned(),
        };
        let name = validate_name(&input.name)?;
        if matches!(input.on_conflict, ConflictMode::Skip | ConflictMode::Replace) {
            let existing_path = join_drive(&dir, &name);
            let existing = self.drive.resolve(&existing_path, false)?;
            if lstat(&existing.abs).is_ok() {
                if input.on_conflict == ConflictMode::Skip {
                    if let Some(entry) = self.entry_of(&existing_path, &existing.abs)? {
                        return Ok((entry, true));
                    }
                } else {
                    self.trash_one(&existing_path, &existing.abs, &existing.root_id, &existing.rel, None)?;
                    self.mutated(&[existing_path]);
                }
            }
        }
        let source = Path::new(&input.source_path);
        // Uploads are staged privately (0600); published files get the same mode as notes.
        let entry = self.publish_new(&dir, &name, |stage| {
            // Never a shared inode with a source that stays: only a consumed source is linked.
            if !(input.consume && try_link(source, stage)?) {
                copy_new(source, stage, &mut |_| Ok(()))?;
            }
            Ok(chmod(stage, 0o644)?)
        })?;
        Ok((entry, false))
    }

    /// Permission bits like Plesk (`0o000`–`0o777`). `recursive` applies `mode` to folders and `files_mode` to the
    /// files inside. Symbolic links are skipped.
    pub fn chmod(&self, paths: &[String], mode: u32, recursive: bool, files_mode: Option<u32>, control: &Control) -> Result<ChmodResult> {
        if mode > 0o777 || files_mode.is_some_and(|mode| mode > 0o777) {
            return Err(Error::refused(Code::InvalidName, "srvFiles.badPermissions"));
        }
        let mut result = ChmodResult::default();
        let change = Change { mode, files_mode: files_mode.unwrap_or(mode), recursive };
        let mut turn = control.turn()?;
        for path in paths {
            let target = self.drive.resolve(path, true)?;
            if target.rel.is_empty() {
                return Err(Error::refused(Code::OutsideRoot, "srvFiles.cantChangeRootPerms"));
            }
            change.apply(Path::new(&target.abs), 0, &mut result, &mut turn)?;
        }
        Ok(result)
    }

    /// One chunk of a staged write at its byte offset: chunks may arrive in any order and be retried.
    pub fn write_incoming(&self, id: &str, offset: u64, length: u64, body: &mut dyn Read) -> Result<()> {
        use std::os::unix::fs::{FileExt, OpenOptionsExt};
        let bad = |key| Error::refused(Code::TooLarge, key);
        const MAX_SAFE: u64 = (1 << 53) - 1;
        if offset > MAX_SAFE || length > super::MAX_INCOMING_CHUNK_BYTES {
            return Err(bad("srvFiles.badChunk"));
        }
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(self.incoming_file(id)?)?;
        let mut buffer = vec![0u8; 256 * 1024];
        let (mut position, mut received) = (offset, 0u64);
        loop {
            let read = match body.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => read,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error.into()),
            };
            received += read as u64;
            if received > length {
                return Err(bad("srvFiles.chunkTooLong"));
            }
            file.write_all_at(&buffer[..read], position)?;
            position += read as u64;
        }
        if received != length {
            return Err(bad("srvFiles.chunkIncomplete"));
        }
        Ok(())
    }

    /// The staged file of an upload id (32 hex digits).
    fn incoming_file(&self, id: &str) -> Result<PathBuf> {
        if id.len() != 32 || !id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(Error::refused(Code::InvalidName, "srvFiles.badUploadId"));
        }
        crate::fsx::mkdir_all(&self.incoming_dir, 0o700)?;
        self.prune_incoming(false);
        Ok(self.incoming_dir.join(id))
    }

    /// Publishes a staged write at `path`. `base` is the version the writer saw, `None` for a new file.
    pub fn commit_incoming(&self, id: &str, path: &str, size: u64, base: Option<&str>) -> Result<FileEntry> {
        let source = self.incoming_file(id)?;
        let info = lstat(&source).ok();
        // An empty file is never chunked: create it here.
        if info.is_none() && size == 0 {
            write_new(&source, b"", 0o600)?;
        } else if !info.is_some_and(|info| info.is_file() && info.size as u64 == size) {
            return Err(Error::refused(Code::Conflict, "srvFiles.uploadIncomplete"));
        }
        let (dir_path, wanted) = clean(path).rsplit_once('/').ok_or_else(|| Error::refused(Code::OutsideRoot, "srvFiles.noFilesInRoot"))?;
        let dir = self.drive.require_dir(dir_path)?;
        let name = validate_name(wanted)?;
        let target = format!("{}/{name}", dir.abs);
        let stage = Path::new(&dir.abs).join(stage_name());
        let matches_base =
            |info: &gora_files::stat::Stat| info.is_file() && base.is_some_and(|base| file_version(info.size, info.mtime.ms()) == base);
        let current = found(&target)?;
        if current.as_ref().is_some_and(|current| !matches_base(current)) {
            return Err(changed_elsewhere());
        }
        match std::fs::rename(&source, &stage) {
            Ok(()) => {}
            Err(error) if error.raw_os_error() == Some(libc::EXDEV) => {
                copy_new(&source, &stage, &mut |_| Ok(()))?;
                std::fs::remove_file(&source)?;
            }
            Err(error) => return Err(error.into()),
        }
        let stage = Stage(stage);
        chmod(&stage.0, current.as_ref().map_or(0o644, |current| current.mode & 0o777))?;
        if current.is_some() {
            if !lstat(&target).ok().is_some_and(|again| matches_base(&again)) {
                std::fs::rename(&stage.0, &source)?;
                return Err(changed_elsewhere());
            }
            std::fs::rename(&stage.0, &target)?;
        } else if let Err(error) = std::fs::hard_link(&stage.0, &target) {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                std::fs::rename(&stage.0, &source)?;
                return Err(changed_elsewhere());
            }
            return Err(error.into());
        }
        drop(stage);
        let written = join_drive(dir_path, &name);
        self.mutated(std::slice::from_ref(&written));
        self.written(&written, &target)
    }

    /// Drops a staged write (the copy was cancelled).
    pub fn abort_incoming(&self, id: &str) -> Result<()> {
        match std::fs::remove_file(self.incoming_file(id)?) {
            Err(error) if !absent(&error) => Err(error.into()),
            _ => Ok(()),
        }
    }

    /// For the `replace` of a move or copy.
    pub(super) fn trash_replaced(&self, path: &str, abs: &str, root_id: &str, rel: &str) -> Result<TrashEntry> {
        self.trash_one(path, abs, root_id, rel, None)
    }
}

/// A copy of the old bytes put in the trash, dropped unless the save went through.
struct Kept<'a> {
    manager: &'a Manager,
    entry: Option<TrashEntry>,
}

impl Drop for Kept<'_> {
    fn drop(&mut self) {
        if let Some(entry) = self.entry.take() {
            let _ = self.manager.purge_ids(&[entry.id], &Control::new());
        }
    }
}

struct Change {
    mode: u32,
    files_mode: u32,
    recursive: bool,
}

impl Change {
    fn apply(&self, abs: &Path, depth: usize, result: &mut ChmodResult, turn: &mut Turn<'_>) -> Result<()> {
        turn.step()?;
        let info = lstat(abs)?;
        if info.is_symlink() {
            return Ok(());
        }
        let mode = if info.is_dir() || depth == 0 { self.mode } else { self.files_mode };
        if info.is_dir() || info.is_file() {
            match chmod(abs, mode) {
                Ok(()) => result.changed += 1,
                Err(error) if depth == 0 => return Err(error.into()),
                Err(_) => result.failed += 1,
            }
        }
        if self.recursive && info.is_dir() {
            for entry in gora_files::stat::read_dir_sorted(abs).unwrap_or_default() {
                if entry.kind.is_symlink() || entry.name.to_string_lossy().starts_with(".gora-") {
                    continue;
                }
                match self.apply(&abs.join(&entry.name), depth + 1, result, turn) {
                    Ok(()) => {}
                    Err(Error::Cancelled) => return Err(Error::Cancelled),
                    Err(_) => result.failed += 1,
                }
            }
        }
        Ok(())
    }
}
