//! The identity-preserving index of the workspaces and library roots (`server/finder/shared-files.ts` with the
//! database half of `shared-files-runtime.ts`). What changes records takes `&mut self`, so it runs one at a time.
//! An index shared behind a mutex runs its full passes beside the lock: [`reconcile_shared`], [`read_version_shared`].
mod apply;
mod commit;
mod pass;
mod reconcile;
mod scan;
mod schema;
mod store;
mod table;
pub mod watch;

pub use apply::PERSIST_BATCH;
pub use commit::{Committer, PosixCommitter, RenameCommitter};
pub use pass::{read_version_shared, reconcile_shared};
pub use store::{DB_FILE, LEGACY_FILE, Store};
pub(crate) use store::{add_ancestors, connect};

use crate::hash::{PIECE, sha256_pieces, version_of};
use crate::jsutil::{inside, normalize};
use crate::record::{ChangeKind, Error, Result, SharedCode, SharedFileChange, SharedFileRecord, State};
use crate::rules::{PathIgnore, is_ignored_index_path, is_ordinary_shared_path};
use crate::stat;
use apply::Touched;
use scan::Surroundings;
use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::sync::{Arc, Mutex, PoisonError};
use table::{Parts, Table};

/// Records of vanished files kept so that a file moved between two passes is recognised; the older ones are only weight.
pub const MISSING_RECORDS_KEPT: usize = 20_000;

#[derive(Debug, Clone)]
pub struct SharedRoot {
    pub id: String,
    pub path: String,
    pub writable: bool,
}

pub(crate) type Root = SharedRoot;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Scope {
    pub root_id: String,
    pub prefix: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LimitKind {
    DirectoryEntries,
    Depth,
    ScannedFiles,
}

impl LimitKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DirectoryEntries => "directory-entries",
            Self::Depth => "depth",
            Self::ScannedFiles => "scanned-files",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Limit {
    pub kind: LimitKind,
    pub path: String,
}

/// What a scan could not look at.
pub trait Observer: Send {
    /// A file or directory the server cannot read was skipped; its previous record is kept unchanged.
    fn unreadable(&mut self, _path: &str, _code: &str) {}
    /// A bound stopped a scan from looking at a path.
    fn limit(&mut self, _limit: &Limit) {}
}

impl Observer for () {}

/// Called for every directory below a root that a pass lists: `(rootId, relativePath)`. No lock is held when a full
/// pass beside the lock calls it.
pub type OnDirectory = Box<dyn Fn(&str, &str) + Send + Sync>;

/// Who hears of a walk, shared by the passes under the lock and beside it.
pub(crate) struct Listeners {
    observer: Mutex<Box<dyn Observer>>,
    on_directory: Option<OnDirectory>,
}

impl Listeners {
    fn directory(&self, root_id: &str, relative_path: &str) {
        if let Some(on_directory) = &self.on_directory {
            on_directory(root_id, relative_path);
        }
    }
    fn unreadable(&self, path: &str, code: &str) {
        self.observer.lock().unwrap_or_else(PoisonError::into_inner).unreadable(path, code);
    }
    fn limit(&self, limit: &Limit) {
        self.observer.lock().unwrap_or_else(PoisonError::into_inner).limit(limit);
    }
}

/// What a walk needs that never changes.
pub(crate) struct Config {
    pub roots: Vec<SharedRoot>,
    pub ignored_names: HashSet<String>,
    ignore: PathIgnore,
    limits: scan::Limits,
}

/// Receives the changes of a pass before they are stored; an error keeps the old records.
pub trait ChangeSink: Send {
    fn on_changes(&mut self, changes: &[SharedFileChange]) -> std::result::Result<(), String>;
}

impl<F: FnMut(&[SharedFileChange]) -> std::result::Result<(), String> + Send> ChangeSink for F {
    fn on_changes(&mut self, changes: &[SharedFileChange]) -> std::result::Result<(), String> {
        self(changes)
    }
}

/// What `page` filters by: `(rootId, relativePath, state)`.
pub type Accept<'a> = &'a dyn Fn(&str, &str, State) -> bool;

/// Called by whoever holds the lock for long (a scoped refresh, a save, the commit of a pass, a large file being
/// hashed), with a read view of the records as they were before what is going on: serve queued reads from it.
pub type YieldHook = Box<dyn FnMut(Reader<'_>) + Send>;

pub struct IndexOptions {
    pub roots: Vec<SharedRoot>,
    pub forbidden_roots: Vec<String>,
    pub max_read_bytes: i64,
    /// Skipped by name during indexing only.
    pub ignored_directory_names: Vec<String>,
    /// Skipped by path: `"rootId/some/dir"` or `"**/some/dir"`.
    pub ignored_paths: Vec<String>,
    /// A directory with more entries is not listed (its records stay as they are).
    pub max_directory_entries: usize,
    pub max_depth: usize,
    /// Files one pass may observe; past it the rest is skipped like an unreadable folder.
    pub max_scanned_files: usize,
    pub committer: Box<dyn Committer>,
    pub sink: Box<dyn ChangeSink>,
    pub observer: Box<dyn Observer>,
    pub on_directory: Option<OnDirectory>,
    /// Records of vanished files held in memory, so that a later pass recognises a move. After a full pass the oldest
    /// beyond this leave memory (their rows stay).
    pub max_missing_records: usize,
}

impl Default for IndexOptions {
    fn default() -> Self {
        Self {
            roots: Vec::new(),
            forbidden_roots: Vec::new(),
            max_read_bytes: 20 * 1024 * 1024,
            ignored_directory_names: Vec::new(),
            ignored_paths: Vec::new(),
            max_directory_entries: 100_000,
            max_depth: 64,
            max_scanned_files: 2_500_000,
            committer: Box::new(RenameCommitter),
            sink: Box::new(|_: &[SharedFileChange]| Ok(())),
            observer: Box::new(()),
            on_directory: None,
            max_missing_records: usize::MAX,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct LoadStats {
    /// Rows below ignored directories: not loaded.
    pub ignored_rows: usize,
    /// Old records of long-gone files: not loaded.
    pub forgotten_rows: usize,
    /// Missing rows with a smaller rowid are those forgotten ones (for the purge).
    pub forget_below: i64,
}

#[derive(Debug)]
pub struct Page {
    pub records: Vec<SharedFileRecord>,
    pub total: usize,
    pub truncated: bool,
}

#[derive(Debug)]
pub struct ReadVersion {
    pub record: SharedFileRecord,
    pub version: String,
    pub data: Vec<u8>,
}

/// Reading the records; also what a pass lends to its yield hook.
#[derive(Clone, Copy)]
pub struct Reader<'a> {
    table: &'a Table,
    store: &'a Store,
    /// Records whose rows a running commit has already rewritten.
    old: Option<&'a HashMap<u32, SharedFileRecord>>,
}

impl Reader<'_> {
    fn full(&self, slot: u32) -> Result<SharedFileRecord> {
        if let Some(record) = self.old.and_then(|old| old.get(&slot)) {
            return Ok(record.clone());
        }
        if let Some(record) = self.table.overlay.get(&slot) {
            return Ok((**record).clone());
        }
        self.store.row(self.table.rowid(slot))?.ok_or_else(|| Error::Invalid("Shared file index row disappeared".into()))
    }

    fn slot_of(&self, id: &str) -> Result<Option<u32>> {
        if let Some((&slot, _)) = self.table.overlay.iter().find(|(_, record)| record.id == id) {
            return Ok(Some(slot));
        }
        let Some(rowid) = self.store.rowid_of(id)? else { return Ok(None) };
        for slot in self.table.with_rowid(rowid) {
            if self.full(slot)?.id == id {
                return Ok(Some(slot));
            }
        }
        Ok(None)
    }

    /// One record by id.
    pub fn get(&self, id: &str) -> Result<Option<SharedFileRecord>> {
        self.slot_of(id)?.map(|slot| self.full(slot)).transpose()
    }

    /// The present record of a path.
    pub fn get_by_path(&self, root_id: &str, relative_path: &str) -> Result<Option<SharedFileRecord>> {
        let (prefix, name) = Table::split(relative_path);
        let Some(dir) = self.table.find_root(root_id).and_then(|root| self.table.find_dir(root, prefix)) else { return Ok(None) };
        let table = self.table;
        table
            .order
            .iter()
            .copied()
            .find(|&slot| table.dir(slot) == dir && table.present(slot) && table.name(slot) == name)
            .map(|slot| self.full(slot))
            .transpose()
    }

    /// Records held (all states).
    pub fn size(&self) -> usize {
        self.table.order.len()
    }

    /// Up to `limit` records for which `accept(rootId, relativePath, state)` holds, in index order.
    pub fn page(&self, offset: usize, limit: usize, accept: Option<Accept<'_>>) -> Result<Page> {
        let mut slots = Vec::new();
        let mut total = 0;
        for &slot in &self.table.order {
            if let Some(accept) = accept
                && !accept(self.table.root_id(slot), &self.table.path(slot), self.table.state(slot))
            {
                continue;
            }
            if total >= offset && slots.len() < limit {
                slots.push(slot);
            }
            total += 1;
        }
        let stored = slots.iter().filter(|slot| !self.table.overlay.contains_key(slot)).map(|&slot| self.table.rowid(slot));
        let rows = self.store.rows(stored.collect())?;
        let records = slots
            .into_iter()
            .map(|slot| match self.old.and_then(|old| old.get(&slot)).or_else(|| self.table.overlay.get(&slot).map(|record| &**record)) {
                Some(record) => Ok(record.clone()),
                None => rows.get(&self.table.rowid(slot)).cloned().ok_or_else(|| Error::Invalid("Shared file index row disappeared".into())),
            })
            .collect::<Result<Vec<_>>>()?;
        let truncated = total > offset.saturating_add(records.len());
        Ok(Page { records, total, truncated })
    }
}

pub struct SharedFileIndex {
    pub(crate) config: Arc<Config>,
    /// Shared with a full pass that walks beside the lock: a change then copies it first.
    table: Arc<Table>,
    store: Store,
    listeners: Arc<Listeners>,
    hook: Option<YieldHook>,
    sink: Box<dyn ChangeSink>,
    committer: Box<dyn Committer>,
    max_read_bytes: i64,
    max_missing_records: usize,
    load: LoadStats,
    passes: Arc<pass::Passes>,
    /// Set while a full pass walks beside the lock.
    touched: Option<Touched>,
    /// Full passes committed.
    generation: u64,
}

fn pause(hook: &mut Option<YieldHook>, table: &Table, store: &Store, old: Option<&HashMap<u32, SharedFileRecord>>) {
    if let Some(hook) = hook {
        hook(Reader { table, store, old });
    }
}

/// What a walk under the lock tells.
struct Locked<'a> {
    store: &'a mut Store,
    listeners: &'a Listeners,
    hook: &'a mut Option<YieldHook>,
}

impl Surroundings for Locked<'_> {
    fn directory(&mut self, root_id: &str, relative_path: &str) {
        self.listeners.directory(root_id, relative_path);
        self.store.note_directory(root_id, relative_path);
    }
    fn unreadable(&mut self, path: &str, code: &str) {
        self.listeners.unreadable(path, code);
    }
    fn limit(&mut self, limit: &Limit) {
        self.listeners.limit(limit);
    }
    fn pause(&mut self, table: &Table) {
        pause(self.hook, table, self.store, None);
    }
}

fn canonical(path: &str) -> String {
    std::fs::canonicalize(path).ok().and_then(|p| p.into_os_string().into_string().ok()).unwrap_or_else(|| {
        let absolute = if path.starts_with('/') {
            path.to_owned()
        } else {
            let cwd = std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default();
            format!("{cwd}/{path}")
        };
        let resolved = normalize(&absolute);
        if resolved.len() > 1 { resolved.trim_end_matches('/').to_owned() } else { resolved }
    })
}

fn check_roots(roots: &[SharedRoot], forbidden: &[String]) -> Result<Vec<SharedRoot>> {
    let mut checked = Vec::new();
    for root in roots {
        if !root.path.starts_with('/') || stat::lstat(&root.path)?.is_symlink() {
            return Err(Error::shared(SharedCode::PathOutsideRoot, "Shared roots must be real absolute directories"));
        }
        checked.push(SharedRoot { path: canonical(&root.path), ..root.clone() });
    }
    if checked.iter().map(|root| &root.id).collect::<HashSet<_>>().len() != checked.len() {
        return Err(Error::Invalid("Duplicate shared root id".into()));
    }
    for (i, root) in checked.iter().enumerate() {
        let id = root.id.as_bytes();
        let valid = !id.is_empty()
            && id.len() <= 64
            && id[0].is_ascii_lowercase()
            && id.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-');
        if !valid {
            return Err(Error::Invalid("Invalid shared root".into()));
        }
        for private in forbidden {
            let private = canonical(private);
            if inside(&root.path, &private) || inside(&private, &root.path) {
                return Err(Error::Invalid("Shared root overlaps private storage".into()));
            }
        }
        for (j, other) in checked.iter().enumerate() {
            if i != j && (inside(&root.path, &other.path) || inside(&other.path, &root.path)) {
                return Err(Error::Invalid("Shared roots overlap".into()));
            }
        }
    }
    Ok(checked)
}

/// Loads the rows into the table: present records in rowid order, then the newest missing ones.
fn load(store: &Store, names: &HashSet<String>, ignore: &PathIgnore) -> Result<(Table, LoadStats)> {
    let mut table = Table::default();
    let mut stats = LoadStats::default();
    let mut gone: Vec<(i64, SharedFileRecord)> = Vec::new();
    let mut statement = store.conn.prepare(
        "SELECT rowid, root_id, relative_path, state, identity, size, stat_token, id, sha256, version FROM shared_files ORDER BY rowid",
    )?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let text = |at: usize| -> Result<&str> { Ok(row.get_ref(at)?.as_str().map_err(rusqlite::Error::from)?) };
        let (root_id, relative_path) = (text(1)?, text(2)?);
        if is_ignored_index_path(root_id, relative_path, names, ignore) {
            stats.ignored_rows += 1;
            continue;
        }
        let rowid: i64 = row.get(0)?;
        if text(3)? == "present" {
            let stat_token = row.get_ref(6)?.as_str_or_null().map_err(rusqlite::Error::from)?;
            let slot = table.push(
                Parts { root_id, relative_path, state: State::Present, identity: text(4)?, size: row.get(5)?, stat_token },
                rowid,
            );
            table.order.push(slot);
            continue;
        }
        gone.push((rowid, store::record_from(row)?));
        if gone.len() >= MISSING_RECORDS_KEPT * 2 {
            stats.forgotten_rows += gone.len() - MISSING_RECORDS_KEPT;
            gone.drain(..gone.len() - MISSING_RECORDS_KEPT);
        }
    }
    if gone.len() > MISSING_RECORDS_KEPT {
        stats.forgotten_rows += gone.len() - MISSING_RECORDS_KEPT;
        gone.drain(..gone.len() - MISSING_RECORDS_KEPT);
    }
    if stats.forgotten_rows > 0 {
        stats.forget_below = gone.first().map_or(0, |(rowid, _)| *rowid);
    }
    for (rowid, record) in &gone {
        let slot = table.push(Parts::from(record), *rowid);
        table.order.push(slot);
    }
    table.shrink();
    Ok((table, stats))
}

impl SharedFileIndex {
    pub fn new(options: IndexOptions, store: Store) -> Result<Self> {
        let roots = check_roots(&options.roots, &options.forbidden_roots)?;
        let ignored_names: HashSet<String> = options.ignored_directory_names.into_iter().collect();
        let ignore = PathIgnore::new(&options.ignored_paths);
        let (table, load) = load(&store, &ignored_names, &ignore)?;
        let limits = scan::Limits {
            max_directory_entries: options.max_directory_entries.max(1),
            max_depth: options.max_depth.max(1),
            max_scanned_files: options.max_scanned_files.max(1),
        };
        Ok(Self {
            config: Arc::new(Config { roots, ignored_names, ignore, limits }),
            table: Arc::new(table),
            store,
            listeners: Arc::new(Listeners { observer: Mutex::new(options.observer), on_directory: options.on_directory }),
            hook: None,
            sink: options.sink,
            committer: options.committer,
            max_read_bytes: options.max_read_bytes,
            max_missing_records: options.max_missing_records,
            load,
            passes: Arc::default(),
            touched: None,
            generation: 0,
        })
    }

    pub fn load_stats(&self) -> LoadStats {
        self.load
    }

    pub fn store_mut(&mut self) -> &mut Store {
        &mut self.store
    }

    pub fn set_yield_hook(&mut self, hook: Option<YieldHook>) {
        self.hook = hook;
    }

    pub fn reader(&self) -> Reader<'_> {
        Reader { table: &self.table, store: &self.store, old: None }
    }

    pub fn get(&self, id: &str) -> Result<Option<SharedFileRecord>> {
        self.reader().get(id)
    }
    pub fn get_by_path(&self, root_id: &str, relative_path: &str) -> Result<Option<SharedFileRecord>> {
        self.reader().get_by_path(root_id, relative_path)
    }
    pub fn size(&self) -> usize {
        self.table.order.len()
    }
    pub fn page(&self, offset: usize, limit: usize, accept: Option<Accept<'_>>) -> Result<Page> {
        self.reader().page(offset, limit, accept)
    }

    /// Approximate heap held by the records.
    pub fn memory_bytes(&self) -> usize {
        self.table.memory_bytes()
    }

    pub(crate) fn full(&self, slot: u32) -> Result<SharedFileRecord> {
        self.reader().full(slot)
    }

    /// Every record in index order (the whole index in memory: tests and tools).
    pub fn snapshot(&self) -> Result<Vec<SharedFileRecord>> {
        let mut statement = self.store.conn.prepare(
            "SELECT rowid, id, root_id, relative_path, state, identity, size, sha256, version, stat_token FROM shared_files",
        )?;
        let mut rows = std::collections::HashMap::new();
        let mut query = statement.query([])?;
        while let Some(row) = query.next()? {
            rows.insert(row.get::<_, i64>(0)?, store::record_from(row)?);
        }
        self.table
            .order
            .iter()
            .map(|&slot| match self.table.overlay.get(&slot) {
                Some(record) => Ok((**record).clone()),
                None => rows.get(&self.table.rowid(slot)).cloned().ok_or_else(|| Error::Invalid("Shared file index row disappeared".into())),
            })
            .collect()
    }

    /// Replaces a record in memory only; the overlay holds it while its row says something else.
    fn replace_quietly(&mut self, slot: u32, record: SharedFileRecord) -> Result<()> {
        let rowid = self.table.rowid(slot);
        let stored = self.store.row(rowid)?;
        if self.touched.is_some() {
            let before = self.full(slot)?;
            self.keep_for_pass(slot, &before);
        }
        let table = Arc::make_mut(&mut self.table);
        table.set(slot, &record, rowid);
        if stored.as_ref() == Some(&record) {
            table.overlay.remove(&slot);
        } else {
            table.overlay.insert(slot, Box::new(record));
        }
        Ok(())
    }

    fn confined(&self, root: &SharedRoot, relative: &str) -> Result<String> {
        let outside = |message| Err(Error::shared(SharedCode::PathOutsideRoot, message));
        if !is_ordinary_shared_path(relative) {
            return outside("Path is reserved or outside the ordinary share");
        }
        if std::fs::canonicalize(&root.path)? != std::path::Path::new(&root.path) {
            return outside("Shared roots cannot be symlinks");
        }
        let candidate = format!("{}/{relative}", root.path.trim_end_matches('/'));
        let mut parent = root.path.trim_end_matches('/').to_owned();
        for component in relative.split('/') {
            parent.push('/');
            parent.push_str(component);
            if stat::lstat(&parent)?.is_symlink() {
                return outside("Shared paths cannot be symlinks");
            }
        }
        let real = std::fs::canonicalize(&candidate)?;
        if !real.to_str().is_some_and(|real| inside(&root.path, real)) {
            return outside("Path escapes the shared root");
        }
        Ok(candidate)
    }

    fn source(&self, id: &str) -> Result<(u32, SharedFileRecord, SharedRoot, String)> {
        let missing = || Error::shared(SharedCode::SourceMissing, "The source file is missing; its document and history remain available");
        let slot = self.reader().slot_of(id)?.ok_or_else(missing)?;
        let record = self.full(slot)?;
        let root = self.config.roots.iter().find(|root| root.id == record.root_id).filter(|_| record.state == State::Present).cloned().ok_or_else(missing)?;
        match self.confined(&root, &record.relative_path) {
            Ok(path) => Ok((slot, record, root, path)),
            Err(Error::Io(error)) if stat::absent(&error) => {
                Err(Error::shared(SharedCode::SourceMissing, "The shared source no longer exists"))
            }
            Err(error) => Err(error),
        }
    }

    /// `(version, sha256, stat)` of a file, reading all of it.
    fn version_at(&mut self, path: &str) -> Result<(String, String, stat::Stat)> {
        let Self { hook, table, store, .. } = self;
        let found = scan::fingerprint(path.as_ref(), |_| false, &mut || pause(hook, table, store, None))?;
        let sha256 = found.sha256.unwrap_or_default();
        Ok((version_of(&found.stat.stat_token(), &sha256), sha256, found.stat))
    }

    /// Brings one record up to date without walking the tree. False when its path no longer holds its inode (an
    /// external rename or replacement): only a full pass keeps identity tracking exact then.
    fn refresh_one(&mut self, id: &str) -> Result<bool> {
        let slot = self.reader().slot_of(id)?.filter(|&slot| self.table.present(slot));
        let Some(slot) = slot else { return Ok(false) };
        let record = self.full(slot)?;
        let Some(root) = self.config.roots.iter().find(|root| root.id == record.root_id) else { return Ok(false) };
        let Ok(path) = self.confined(root, &record.relative_path) else { return Ok(false) };
        let Self { hook, table, store, .. } = self;
        let observed =
            scan::fingerprint(path.as_ref(), |found| table.token_matches(slot, found), &mut || pause(hook, table, store, None));
        let Ok(found) = observed else { return Ok(false) };
        let identity = found.stat.identity();
        if identity != record.identity {
            return Ok(false);
        }
        let token = found.stat.stat_token();
        let (sha256, version) = match found.sha256 {
            Some(sha256) => {
                let version = version_of(&token, &sha256);
                (sha256, version)
            }
            None => (record.sha256.clone(), record.version.clone()),
        };
        if version == record.version {
            return Ok(true);
        }
        let after = SharedFileRecord { identity, size: found.stat.size, sha256, version, stat_token: Some(token), ..record.clone() };
        self.note(&after);
        let change = [SharedFileChange { before: Some(record), after, kind: ChangeKind::Changed }];
        let rowids = self.persist(&change, &[Some(slot)])?;
        let rowid = rowids.first().copied().unwrap_or_else(|| self.table.rowid(slot));
        // In place: the order of the records does not change.
        let table = Arc::make_mut(&mut self.table);
        table.set(slot, &change[0].after, rowid);
        apply::keep_if_purgeable(table, self.load.forget_below, slot, &change[0].after, rowid);
        Ok(true)
    }

    /// One reconciliation pass under the lock.
    fn reconcile_impl(&mut self, scopes: Option<&[Scope]>) -> Result<()> {
        let config = self.config.clone();
        let Self { table, store, listeners, hook, .. } = self;
        let found = reconcile::walk(&config, table, &mut Locked { store: &mut *store, listeners, hook: &mut *hook }, scopes);
        // Folders seen before a failure are kept, as the TypeScript batches were.
        store.flush_directories();
        let reader = Reader { table, store, old: None };
        let outcome = reconcile::compare(table, found?, &mut |slot| reader.full(slot), &mut |table| pause(hook, table, store, None))?;
        self.commit(outcome, scopes.is_none(), None)
    }

    /// A full pass that holds the index for all of it; [`reconcile_shared`] does not.
    pub fn reconcile_quiet(&mut self) -> Result<()> {
        self.reconcile_impl(None)
    }

    pub fn reconcile(&mut self) -> Result<Vec<SharedFileRecord>> {
        self.reconcile_impl(None)?;
        self.snapshot()
    }

    /// Brings only these `(rootId, relativePath)` up to date (a file, or a folder with everything under it).
    pub fn refresh<R: AsRef<str>, P: AsRef<str>>(&mut self, paths: &[(R, P)]) -> Result<()> {
        let mut wanted: Vec<Scope> = Vec::new();
        let mut seen = HashSet::new();
        for (root_id, path) in paths {
            let (root_id, prefix) = (root_id.as_ref(), path.as_ref().trim_matches('/'));
            if self.config.roots.iter().any(|root| root.id == root_id) && seen.insert((root_id.to_owned(), prefix.to_owned())) {
                wanted.push(Scope { root_id: root_id.to_owned(), prefix: prefix.to_owned() });
            }
        }
        // A path under another scoped folder is covered by it.
        let all: HashSet<(&str, &str)> = wanted.iter().map(|s| (s.root_id.as_str(), s.prefix.as_str())).collect();
        let scopes: Vec<Scope> = wanted
            .iter()
            .filter(|scope| {
                let root = scope.root_id.as_str();
                let prefix = scope.prefix.as_str();
                !(!prefix.is_empty() && all.contains(&(root, "")))
                    && !prefix.match_indices('/').any(|(at, _)| at > 0 && all.contains(&(root, &prefix[..at])))
            })
            .cloned()
            .collect();
        if !scopes.is_empty() {
            self.reconcile_impl(Some(&scopes))?;
        }
        Ok(())
    }

    /// The bytes of a file as the index knows it. Holds the index through a full pass when the file was renamed or
    /// replaced from outside; [`read_version_shared`] does not.
    pub fn read_version(&mut self, id: &str) -> Result<ReadVersion> {
        if !self.refresh_one(id)? {
            self.reconcile_impl(None)?;
        }
        self.read_current(id)
    }

    fn read_current(&mut self, id: &str) -> Result<ReadVersion> {
        let (_, record, _, path) = self.source(id)?;
        let (version, sha256, stat) = self.version_at(&path)?;
        if stat.size > self.max_read_bytes {
            return Err(Error::shared(SharedCode::FileTooLarge, "Use the streaming asset endpoint for large shared files"));
        }
        let data = std::fs::read(&path)?;
        let Self { hook, table, store, .. } = self;
        let read = sha256_pieces(&mut data.as_slice(), 64 * 1024, &mut || pause(hook, table, store, None))?;
        if read != sha256 || self.version_at(&path)?.0 != version {
            return Err(conflict());
        }
        Ok(ReadVersion { record, version, data })
    }

    /// Replaces a file only if it still has `expected_version` (compare and swap).
    pub fn write_if_version(&mut self, id: &str, expected_version: &str, content: &mut dyn Read) -> Result<SharedFileRecord> {
        let (slot, record, root, path) = self.source(id)?;
        if !root.writable {
            return Err(Error::shared(SharedCode::ReadOnly, "Managed attachments are read-only through Finder"));
        }
        if self.version_at(&path)?.0 != expected_version {
            return Err(conflict());
        }
        let folder = path.rsplit_once('/').map_or("", |(folder, _)| folder);
        let stage_name = format!(".gora-write-{}", uuid::Uuid::new_v4());
        let stage = format!("{folder}/{stage_name}");
        let result = self.write_staged(slot, &record, &root, &path, &stage, &stage_name, expected_version, content);
        match std::fs::remove_file(&stage) {
            Err(error) if !stat::absent(&error) => return Err(error.into()),
            _ => {}
        }
        result?;
        let slot = self.reader().slot_of(id)?.ok_or_else(|| Error::Invalid("Shared file record disappeared".into()))?;
        self.full(slot)
    }

    #[allow(clippy::too_many_arguments)]
    fn write_staged(
        &mut self,
        slot: u32,
        record: &SharedFileRecord,
        root: &SharedRoot,
        path: &str,
        stage: &str,
        stage_name: &str,
        expected_version: &str,
        content: &mut dyn Read,
    ) -> Result<()> {
        {
            let mode = stat::stat(path)?.mode & 0o777;
            let mut handle = OpenOptions::new().write(true).create_new(true).mode(mode).open(stage)?;
            let mut piece = vec![0; PIECE];
            loop {
                let read = match content.read(&mut piece) {
                    Ok(0) => break,
                    Ok(read) => read,
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => return Err(error.into()),
                };
                handle.write_all(&piece[..read])?;
                pause(&mut self.hook, &self.table, &self.store, None);
            }
            handle.sync_all()?;
        }
        // Finder is an independent writer: check again after staging.
        self.confined(root, &record.relative_path)?;
        if self.version_at(path)?.0 != expected_version {
            return Err(conflict());
        }
        let retained = self.committer.commit(&root.path, &record.relative_path, stage_name, expected_version)?;
        if retained.is_some() {
            // The document stays at its path on a new inode; the old inode is a distinct conflict source.
            let published = self.version_at(path)?.2;
            let mut moved = record.clone();
            moved.identity = published.identity();
            self.note(&moved);
            self.replace_quietly(slot, moved)?;
        }
        let relative = record.relative_path.as_str();
        let mut scopes = vec![Scope { root_id: root.id.clone(), prefix: relative.to_owned() }];
        if let Some(retained) = retained {
            let prefix = relative.rsplit_once('/').map_or_else(|| retained.clone(), |(folder, _)| format!("{folder}/{retained}"));
            scopes.push(Scope { root_id: root.id.clone(), prefix });
        }
        self.reconcile_impl(Some(&scopes))
    }
}

fn conflict() -> Error {
    Error::shared(SharedCode::FileConflict, "The file changed since it was read; reload and retain both edits")
}
