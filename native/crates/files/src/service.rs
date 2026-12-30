//! `startServerSharedFiles`: the two roots, the built-in rules, the store, its background work and the updates the
//! main database (owned by Node) needs for a set of changes.
use crate::catalog::Catalog;
use crate::index::watch::{WatchHandle, WatchOptions, start_watching};
use crate::index::{
    ChangeSink, DB_FILE, IndexOptions, Limit, MISSING_RECORDS_KEPT, Observer, PosixCommitter, SharedFileIndex, SharedRoot, Store, YieldHook,
};
use crate::jsutil::join;
use crate::purge::Purge;
use crate::record::{ChangeKind, Error, Result, SharedFileChange};
use crate::rules::{SHARED_FILES_IGNORED_DIRECTORIES, shared_files_ignored_paths};
use serde::Serialize;
use std::collections::HashSet;
use std::os::unix::fs::DirBuilderExt;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

pub type Log = Arc<dyn Fn(&str) + Send + Sync>;

/// What `persist` did to the main database for one change, in order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "update", rename_all = "camelCase")]
pub enum MetadataUpdate {
    /// `UPDATE assets SET external_path=to WHERE external_path=from` and the same for `space_sources.local_path`.
    Rename { from: String, to: String },
    /// `UPDATE space_sources SET extraction_status=status WHERE local_path=path`.
    Status { path: String, status: &'static str },
}

/// The paths are joined to the configured files root, not to its canonical form, as Node did.
pub fn metadata_updates(changes: &[SharedFileChange], files_root: &str) -> Vec<MetadataUpdate> {
    let mut updates = Vec::new();
    for change in changes {
        let Some(before) = &change.before else { continue };
        let root = join(&[files_root, &before.root_id]);
        let previous = join(&[&root, &before.relative_path]);
        let next = join(&[&root, &change.after.relative_path]);
        match change.kind {
            ChangeKind::Renamed => updates.push(MetadataUpdate::Rename { from: previous, to: next }),
            ChangeKind::Changed => updates.push(MetadataUpdate::Status { path: next, status: "pending" }),
            ChangeKind::Missing => updates.push(MetadataUpdate::Status { path: next, status: "missing" }),
            ChangeKind::Added => {}
        }
    }
    updates
}

/// One warning per path per process.
struct Reporter {
    log: Log,
    unreadable: HashSet<String>,
    limited: HashSet<String>,
}

impl Observer for Reporter {
    fn unreadable(&mut self, path: &str, code: &str) {
        if self.unreadable.len() >= 1000 || !self.unreadable.insert(path.to_owned()) {
            return;
        }
        (self.log)(&format!("[shared-files] skipped unreadable {path} ({code}); its index entry is kept unchanged"));
    }

    fn limit(&mut self, limit: &Limit) {
        if self.limited.len() >= 50 || !self.limited.insert(limit.path.clone()) {
            return;
        }
        (self.log)(&format!(
            "[shared-files] {} not indexed this pass ({} bound); its records are kept unchanged. Add it to GORA_SHARED_FILES_IGNORE_PATHS if it should never be indexed",
            limit.path,
            limit.kind.as_str()
        ));
    }
}

pub struct ServiceOptions {
    pub profile_root: String,
    pub files_root: String,
    pub sink: Box<dyn ChangeSink>,
    /// `GORA_SHARED_FILES_IGNORE_PATHS`.
    pub extra_ignored_paths: Option<String>,
    /// `GORA_SHARED_FILES_MAX_FILES`.
    pub max_scanned_files: Option<usize>,
    /// `GORA_SHARED_FILES_MAX_DIR_ENTRIES`.
    pub max_directory_entries: Option<usize>,
    /// Wait before the purge starts; `None` (the default) never purges.
    pub purge_delay: Option<Duration>,
    pub watch: bool,
    /// Lent the records by whoever holds the lock on the index for long: serve queued reads from here.
    pub yield_hook: Option<YieldHook>,
    pub log: Log,
}

impl ServiceOptions {
    pub fn new(profile_root: impl Into<String>, files_root: impl Into<String>, sink: Box<dyn ChangeSink>) -> Self {
        Self {
            profile_root: profile_root.into(),
            files_root: files_root.into(),
            sink,
            extra_ignored_paths: None,
            max_scanned_files: None,
            max_directory_entries: None,
            purge_delay: None,
            watch: true,
            yield_hook: None,
            log: Arc::new(|message| eprintln!("{message}")),
        }
    }
}

struct Background {
    stop: mpsc::Sender<()>,
    thread: std::thread::JoinHandle<()>,
}

/// The running index: lock `index` for an operation (full passes through `index::reconcile_shared` and reads through
/// `index::read_version_shared`, without the lock); `catalog` searches without it.
pub struct Service {
    pub index: Arc<Mutex<SharedFileIndex>>,
    pub catalog: Arc<Catalog>,
    watcher: Option<WatchHandle>,
    background: Vec<Background>,
}

impl Service {
    /// Stops the watcher (after its running pass) and the background work, then closes the index.
    pub fn stop(mut self) {
        if let Some(watcher) = self.watcher.take() {
            watcher.stop();
        }
        for background in self.background.drain(..) {
            let _ = background.stop.send(());
            let _ = background.thread.join();
        }
        self.index.lock().unwrap_or_else(PoisonError::into_inner).store_mut().flush_directories();
    }
}

/// Runs `step` after `delay`, then again after whatever it asks for, until it says stop.
fn background(name: &str, delay: Duration, mut step: impl FnMut() -> Option<Duration> + Send + 'static) -> Result<Background> {
    let (stop, stopped) = mpsc::channel::<()>();
    let thread = std::thread::Builder::new().name(name.into()).spawn(move || {
        let mut wait = delay;
        while matches!(stopped.recv_timeout(wait), Err(RecvTimeoutError::Timeout)) {
            match step() {
                Some(next) => wait = next,
                None => break,
            }
        }
    })?;
    Ok(Background { stop, thread })
}

fn make_dir(path: &str, mode: u32) -> Result<()> {
    std::fs::DirBuilder::new().recursive(true).mode(mode).create(path).map_err(Error::Io)
}

pub fn start_server_shared_files(options: ServiceOptions) -> Result<Service> {
    let log = options.log.clone();
    let roots: Vec<SharedRoot> = ["workspaces", "library"]
        .iter()
        .map(|id| SharedRoot { id: (*id).into(), path: join(&[&options.files_root, id]), writable: true })
        .collect();
    for root in &roots {
        make_dir(&root.path, 0o770)?;
    }
    let directory = join(&[&options.profile_root, "data"]);
    make_dir(&directory, 0o700)?;
    let ignored_paths = shared_files_ignored_paths(options.extra_ignored_paths.as_deref());
    let store = Store::open(directory.as_ref())?;
    let database = std::path::Path::new(&directory).join(DB_FILE);
    let defaults = IndexOptions::default();
    let mut index = SharedFileIndex::new(
        IndexOptions {
            roots,
            forbidden_roots: vec![options.profile_root.clone(), join(&[&options.files_root, "vault"]), join(&[&options.files_root, "vault-staging"])],
            ignored_directory_names: SHARED_FILES_IGNORED_DIRECTORIES.iter().map(|s| (*s).to_owned()).collect(),
            ignored_paths: ignored_paths.clone(),
            max_scanned_files: options.max_scanned_files.unwrap_or(defaults.max_scanned_files),
            max_directory_entries: options.max_directory_entries.unwrap_or(defaults.max_directory_entries),
            max_missing_records: MISSING_RECORDS_KEPT,
            committer: Box::new(PosixCommitter),
            sink: options.sink,
            observer: Box::new(Reporter { log: log.clone(), unreadable: HashSet::new(), limited: HashSet::new() }),
            ..defaults
        },
        store,
    )?;
    index.set_yield_hook(options.yield_hook);
    let load = index.load_stats();
    if load.ignored_rows > 0 {
        log(&format!(
            "[shared-files] {} stored rows lie below ignored directories; not loaded, being dropped from the index file",
            load.ignored_rows
        ));
    }
    if load.forgotten_rows > 0 {
        log(&format!(
            "[shared-files] {} records of long-gone files are not loaded and are being dropped from the index file",
            load.forgotten_rows
        ));
    }
    let catalog = Arc::new(Catalog::open(&database)?);
    let mut threads = Vec::new();
    if !crate::catalog::NameCatalog::ready(&*catalog) {
        let (catalog, log) = (catalog.clone(), log.clone());
        threads.push(background("name-index", Duration::ZERO, move || match catalog.build_step() {
            Ok(more) => more.then_some(Duration::ZERO),
            Err(error) => {
                log(&format!("[shared-files] name index build paused: {error}"));
                None
            }
        })?);
    }
    if let Some(delay) = options.purge_delay {
        let mut purge = Purge::open(&database, SHARED_FILES_IGNORED_DIRECTORIES, &ignored_paths, load.forget_below)?;
        let log = log.clone();
        threads.push(background("index-purge", delay, move || match purge.step() {
            Ok(next) => {
                if next.is_none() && purge.deleted() > 0 {
                    log(&format!("[shared-files] dropped {} index rows of ignored directories and long-gone files", purge.deleted()));
                }
                next
            }
            Err(error) => {
                log(&format!("[shared-files] ignored-directory purge paused: {error}"));
                None
            }
        })?);
    }
    let index = Arc::new(Mutex::new(index));
    let watcher = if options.watch {
        let log = log.clone();
        let watch = WatchOptions { on_error: Box::new(move |error| log(&format!("[shared-files] {error}"))), ..WatchOptions::default() };
        Some(start_watching(index.clone(), watch)?)
    } else {
        index.lock().unwrap_or_else(PoisonError::into_inner).reconcile_quiet()?;
        None
    };
    Ok(Service { index, catalog, watcher, background: threads })
}
