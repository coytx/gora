//! The writing half of the owner's file manager (`server/file-manager/core.ts`). Reading, confinement and search
//! are [`gora_files::drive::Drive`].
mod commit;
mod names;
mod trash;
mod transfer;
mod versions;
mod write;

pub use commit::{Commit, Committed, IndexCommit, retained_suffix};
pub use names::{note_file_stem, numbered_name, validate_name, validate_relative_dir};
pub use versions::{FileVersion, VersionStore};
pub use write::{ChmodResult, ConflictMode, ImportInput, VersionText, Written};

use crate::control::Control;
use crate::error::{Code, Error, Result};
use crate::fsx::now_ms;
use crate::remove::remove_all;
use gora_files::catalog::NameCatalog;
use gora_files::drive::{Drive, DriveOptions, EntryKind, FileEntry, mime_from_name};
use gora_files::jsutil::{basename, inside, js_round};
use gora_files::stat::{Stat, lstat};
use serde::Serialize;
use std::collections::HashMap;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

/// Largest file the text editor opens and saves.
pub const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;
/// A Mac save of a binary file keeps the replaced bytes in the trash at most this often per file.
pub const REPLACE_KEEP_INTERVAL_MS: i64 = 30 * 60_000;
/// Largest chunk one staged-write request may carry.
pub const MAX_INCOMING_CHUNK_BYTES: u64 = 16 * 1024 * 1024;
const INCOMING_MAX_AGE_MS: f64 = 24.0 * 3_600_000.0;
const DEFAULT_TRASH_RETENTION_MS: i64 = 30 * 24 * 3_600_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashEntry {
    pub id: String,
    pub name: String,
    pub original_path: String,
    pub kind: EntryKind,
    pub size: i64,
    pub deleted_at: i64,
    /// The folder's size is still being added up.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub size_pending: bool,
    /// When the trash empties this item by itself.
    pub expires_at: i64,
}

/// What the rest of Gora is told about writes.
pub trait Hooks: Send + Sync {
    /// Something was written at these drive paths: the shared-file index refreshes them.
    fn mutated(&self, _paths: &[String]) {}
    /// An item moved (`to`) or left the drive (`None`): marks and versions follow.
    fn relocated(&self, _from: &str, _to: Option<&str>) {}
}

/// Nobody listens.
pub struct NoHooks;
impl Hooks for NoHooks {}

pub struct ManagerOptions {
    pub files_root: String,
    pub roots: Vec<String>,
    /// Default `<files_root>/.gora-trash`, `.gora-incoming`, `.gora-versions`.
    pub trash_dir: Option<String>,
    pub incoming_dir: Option<String>,
    pub versions_dir: Option<String>,
    pub trash_retention_ms: Option<i64>,
    pub ignored_directory_names: Vec<String>,
    pub catalog: Option<Arc<dyn NameCatalog>>,
    pub hooks: Arc<dyn Hooks>,
    /// Replaces indexed files through the shared-file index; without it every replace is the local atomic one.
    pub commit: Option<Arc<dyn Commit>>,
}

impl ManagerOptions {
    pub fn new(files_root: impl Into<String>, roots: &[&str]) -> Self {
        Self {
            files_root: files_root.into(),
            roots: roots.iter().map(|&root| root.to_owned()).collect(),
            trash_dir: None,
            incoming_dir: None,
            versions_dir: None,
            trash_retention_ms: None,
            ignored_directory_names: Vec::new(),
            catalog: None,
            hooks: Arc::new(NoHooks),
            commit: None,
        }
    }
}

pub struct Manager {
    drive: Drive,
    files_root: String,
    roots: Vec<(String, String)>,
    pub(crate) trash_dir: PathBuf,
    incoming_dir: PathBuf,
    pub(crate) versions: VersionStore,
    trash_retention_ms: i64,
    hooks: Arc<dyn Hooks>,
    commit: Option<Arc<dyn Commit>>,
    trash_cache: Mutex<trash::TrashCache>,
    sizing: AtomicBool,
    incoming_pruned_at: AtomicI64,
    /// When a Mac save last kept a binary file's replaced bytes in the trash (per path).
    replace_kept_at: Mutex<HashMap<String, i64>>,
    /// Mac saves of one file run one after another.
    replacing: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

pub(crate) fn clean(path: &str) -> &str {
    path.trim_matches('/')
}

pub(crate) fn join_drive(dir: &str, name: &str) -> String {
    let dir = clean(dir);
    if dir.is_empty() { name.to_owned() } else { format!("{dir}/{name}") }
}

pub(crate) fn parent_of(path: &str) -> String {
    clean(path).rsplit_once('/').map_or_else(String::new, |(parent, _)| parent.to_owned())
}

pub(crate) fn absent(error: &io::Error) -> bool {
    gora_files::stat::absent(error)
}

/// `lstat`, with "nothing there" as `None`.
pub(crate) fn found(path: impl AsRef<std::path::Path>) -> Result<Option<Stat>> {
    match lstat(path) {
        Ok(info) => Ok(Some(info)),
        Err(error) if absent(&error) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

impl Manager {
    pub fn new(options: ManagerOptions) -> Result<Self> {
        let files_root = options.files_root;
        let under = |set: Option<String>, name: &str| set.unwrap_or_else(|| gora_files::jsutil::join(&[&files_root, name]));
        let trash_dir = under(options.trash_dir, ".gora-trash");
        let versions_dir = under(options.versions_dir, ".gora-versions");
        let incoming_dir = under(options.incoming_dir, ".gora-incoming");
        let roots: Vec<(String, String)> =
            options.roots.iter().map(|id| (id.clone(), gora_files::jsutil::join(&[&files_root, id]))).collect();
        for (_, path) in &roots {
            for (dir, what) in [(&trash_dir, "Trash"), (&incoming_dir, "Incoming writes"), (&versions_dir, "Versions")] {
                if inside(path, dir) {
                    return Err(Error::Other(format!("{what} must be outside the shared roots")));
                }
            }
        }
        let commit = options.commit;
        let hidden = commit.clone().map(|commit| -> gora_files::drive::HiddenPaths { Box::new(move |abs: &str| commit.hidden(abs)) });
        let drive = Drive::new(DriveOptions {
            files_root: files_root.clone(),
            roots: options.roots,
            ignored_directory_names: options.ignored_directory_names,
            catalog: options.catalog,
            hidden_paths: hidden,
        });
        Ok(Self {
            drive,
            files_root,
            roots,
            trash_dir: trash_dir.into(),
            incoming_dir: incoming_dir.into(),
            versions: VersionStore::new(versions_dir),
            trash_retention_ms: options.trash_retention_ms.unwrap_or(DEFAULT_TRASH_RETENTION_MS),
            hooks: options.hooks,
            commit,
            trash_cache: Mutex::default(),
            sizing: AtomicBool::new(false),
            incoming_pruned_at: AtomicI64::new(0),
            replace_kept_at: Mutex::default(),
            replacing: Mutex::default(),
        })
    }

    /// Listings, details, previews and search.
    pub fn drive(&self) -> &Drive {
        &self.drive
    }

    pub fn files_root(&self) -> &str {
        &self.files_root
    }

    pub(crate) fn mutated(&self, changed: &[String]) {
        let changed: Vec<String> = changed.iter().map(|path| clean(path).to_owned()).filter(|path| !path.is_empty()).collect();
        if !changed.is_empty() {
            self.hooks.mutated(&changed);
        }
    }

    pub(crate) fn relocated(&self, from: &str, to: Option<&str>) {
        self.hooks.relocated(clean(from), to.map(clean));
    }

    /// `(rootId, relative)` of a drive path.
    pub(crate) fn split(&self, path: &str) -> Result<(String, String)> {
        let path = clean(path);
        let (root, rel) = path.split_once('/').unwrap_or((path, ""));
        if !self.roots.iter().any(|(id, _)| id == root) {
            return Err(Error::refused(Code::OutsideRoot, "srvFiles.noSuchRoot"));
        }
        Ok((root.to_owned(), rel.to_owned()))
    }

    pub(crate) fn root_path(&self, id: &str) -> String {
        self.roots.iter().find(|(root, _)| root == id).map(|(_, path)| path.clone()).unwrap_or_default()
    }

    pub(crate) fn entry_of(&self, path: &str, abs: &str) -> Result<Option<FileEntry>> {
        let Some(info) = found(abs)? else { return Ok(None) };
        if info.is_symlink() || (!info.is_file() && !info.is_dir()) {
            return Ok(None);
        }
        let name = basename(abs).to_owned();
        let file = info.is_file();
        Ok(Some(FileEntry {
            mime: file.then(|| mime_from_name(&name)),
            name,
            path: clean(path).to_owned(),
            kind: if file { EntryKind::File } else { EntryKind::Dir },
            size: if file { info.size } else { 0 },
            mtime_ms: js_round(info.mtime.ms()) as i64,
            mode: info.mode & 0o7777,
            link: None,
            read_only: false,
        }))
    }

    /// The entry of an item that was just written.
    pub(crate) fn written(&self, path: &str, abs: &str) -> Result<FileEntry> {
        self.entry_of(path, abs)?.ok_or_else(|| Error::refused(Code::NotFound, "srvFiles.notFound"))
    }

    pub(crate) fn prune_incoming(&self, force: bool) {
        if !force && now_ms() - self.incoming_pruned_at.load(Ordering::Relaxed) <= 3_600_000 {
            return;
        }
        self.incoming_pruned_at.store(now_ms(), Ordering::Relaxed);
        // Abandoned writes (a Mac that went away mid-copy) are dropped after a day.
        for name in crate::fsx::names(&self.incoming_dir).unwrap_or_default() {
            let abs = self.incoming_dir.join(name);
            if let Ok(info) = lstat(&abs)
                && now_ms() as f64 - info.mtime.ms() > INCOMING_MAX_AGE_MS
            {
                let _ = remove_all(&abs, &Control::new());
            }
        }
    }

    /// Periodic upkeep: expired trash, old versions, abandoned staged writes. Each part runs whatever the others did.
    pub fn maintain(&self, control: &Control) {
        let _ = self.purge_expired(now_ms(), control);
        let _ = self.versions.prune();
        self.prune_incoming(true);
    }

    fn replace_lock(&self, abs: &str) -> Arc<Mutex<()>> {
        self.replacing.lock().unwrap_or_else(PoisonError::into_inner).entry(abs.to_owned()).or_default().clone()
    }
}
