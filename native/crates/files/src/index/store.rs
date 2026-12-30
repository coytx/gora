//! The SQLite file of the index (`data/shared-files-index.db`): schema, legacy import, rows, folder names.
use super::schema::{BASE_SCHEMA, NAMES_SCHEMA};
use crate::jsutil::iso_now;
use crate::record::{Error, Result, SharedFileRecord, State};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub const DB_FILE: &str = "shared-files-index.db";
pub const LEGACY_FILE: &str = "shared-files-index.json";

/// The main connection still checkpoints by itself if the worker falls this far behind (pages).
const SAFETY_AUTOCHECKPOINT_PAGES: u32 = 500_000;
const CHECKPOINT_INTERVAL: Duration = Duration::from_secs(20);
const CHECKPOINT_MAX_AGE: Duration = Duration::from_secs(600);
const CHECKPOINT_MIN_PAGES: u64 = 10_000;
/// Folders listed by a scan are written in batches of this many.
const DIR_BATCH: usize = 2000;

const UPSERT: &str = "INSERT INTO shared_files (id, root_id, relative_path, state, identity, size, sha256, version, stat_token)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
    ON CONFLICT(id) DO UPDATE SET root_id = excluded.root_id, relative_path = excluded.relative_path, state = excluded.state,
      identity = excluded.identity, size = excluded.size, sha256 = excluded.sha256, version = excluded.version, stat_token = excluded.stat_token
    RETURNING rowid";
const COLUMNS: &str = "id, root_id, relative_path, state, identity, size, sha256, version, stat_token";

pub(crate) fn connect(path: &Path) -> Result<Connection> {
    let conn = Connection::open(path)?;
    configure(&conn)?;
    Ok(conn)
}

fn configure(conn: &Connection) -> Result<()> {
    conn.busy_timeout(Duration::from_secs(60))?;
    conn.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))?;
    // NORMAL: no disk sync per commit. WAL keeps the file consistent; a pass re-reads what a power cut lost.
    conn.execute_batch("PRAGMA synchronous = NORMAL")?;
    conn.set_prepared_statement_cache_capacity(32);
    Ok(())
}

pub(crate) fn record_from(row: &Row<'_>) -> rusqlite::Result<SharedFileRecord> {
    let state: String = row.get("state")?;
    Ok(SharedFileRecord {
        id: row.get("id")?,
        root_id: row.get("root_id")?,
        relative_path: row.get("relative_path")?,
        state: if state == "present" { State::Present } else { State::Missing },
        identity: row.get("identity")?,
        size: row.get("size")?,
        sha256: row.get("sha256")?,
        version: row.get("version")?,
        stat_token: row.get("stat_token")?,
    })
}

/// Inserts every folder above a path, deepest first, until one this call has already written.
pub(crate) fn add_ancestors(conn: &Connection, root_id: &str, relative_path: &str, seen: &mut HashSet<String>) -> rusqlite::Result<()> {
    let mut insert = conn.prepare_cached("INSERT OR IGNORE INTO shared_dirs (root_id, relative_path) VALUES (?1, ?2)")?;
    for (end, _) in relative_path.rmatch_indices('/') {
        if end == 0 {
            break;
        }
        let dir = &relative_path[..end];
        if !seen.insert(format!("{root_id}\0{dir}")) {
            break;
        }
        insert.execute(params![root_id, dir])?;
    }
    Ok(())
}

pub struct Store {
    pub(crate) conn: Connection,
    path: Option<PathBuf>,
    pending_dirs: Vec<(String, String)>,
    checkpointer: Option<Checkpointer>,
}

impl Store {
    /// Opens (or creates) the index in `directory`, importing the legacy JSON index once.
    pub fn open(directory: &Path) -> Result<Self> {
        let path = directory.join(DB_FILE);
        let conn = connect(&path)?;
        let mut store = Self { conn, path: Some(path.clone()), pending_dirs: Vec::new(), checkpointer: None };
        store.init()?;
        store.import_legacy(&directory.join(LEGACY_FILE))?;
        store.checkpointer = Checkpointer::start(&path);
        if store.checkpointer.is_some() {
            store.conn.execute_batch(&format!("PRAGMA wal_autocheckpoint = {SAFETY_AUTOCHECKPOINT_PAGES}"))?;
        }
        Ok(store)
    }

    pub fn in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.set_prepared_statement_cache_capacity(32);
        let store = Self { conn, path: None, pending_dirs: Vec::new(), checkpointer: None };
        store.init()?;
        Ok(store)
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    fn init(&self) -> Result<()> {
        self.conn.execute_batch(BASE_SCHEMA)?;
        // Before any statement on shared_files is prepared: its triggers name these tables.
        self.conn.execute_batch(NAMES_SCHEMA)?;
        Ok(())
    }

    fn import_legacy(&mut self, legacy_path: &Path) -> Result<()> {
        let imported = self
            .conn
            .query_row("SELECT 1 FROM shared_files_meta WHERE key = 'legacy_json_imported'", [], |_| Ok(()))
            .optional()?;
        if imported.is_some() {
            return Ok(());
        }
        let invalid = || Error::Invalid("Shared file index is invalid; preserve it before recovery".into());
        let legacy = match std::fs::read(legacy_path) {
            Ok(bytes) => parse_legacy(&bytes).ok_or_else(invalid)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(_) => return Err(invalid()),
        };
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        upsert_all(&tx, legacy.iter())?;
        tx.execute(
            "INSERT INTO shared_files_meta (key, value) VALUES ('legacy_json_imported', ?1)",
            [format!("{{\"at\":\"{}\",\"records\":{}}}", iso_now(), legacy.len())],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Upserts in one transaction; returns each record's rowid.
    pub(crate) fn write<'a>(&mut self, records: impl Iterator<Item = &'a SharedFileRecord>) -> Result<Vec<i64>> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let rowids = upsert_all(&tx, records)?;
        tx.commit()?;
        Ok(rowids)
    }

    pub(crate) fn row(&self, rowid: i64) -> Result<Option<SharedFileRecord>> {
        let mut statement = self.conn.prepare_cached(&format!("SELECT {COLUMNS} FROM shared_files WHERE rowid = ?1"))?;
        Ok(statement.query_row([rowid], record_from).optional()?)
    }

    /// Many rows at once: ids close together are read as one range.
    pub(crate) fn rows(&self, mut rowids: Vec<i64>) -> Result<HashMap<i64, SharedFileRecord>> {
        rowids.sort_unstable();
        rowids.dedup();
        let mut found = HashMap::with_capacity(rowids.len());
        let mut range =
            self.conn.prepare_cached(&format!("SELECT rowid, {COLUMNS} FROM shared_files WHERE rowid BETWEEN ?1 AND ?2"))?;
        for chunk in rowids.chunks(512) {
            let (Some(&first), Some(&last)) = (chunk.first(), chunk.last()) else { continue };
            if last.saturating_sub(first) >= 4 * chunk.len() as i64 {
                for &rowid in chunk {
                    if let Some(record) = self.row(rowid)? {
                        found.insert(rowid, record);
                    }
                }
                continue;
            }
            let mut rows = range.query([first, last])?;
            while let Some(row) = rows.next()? {
                let rowid: i64 = row.get(0)?;
                if chunk.binary_search(&rowid).is_ok() {
                    found.insert(rowid, record_from(row)?);
                }
            }
        }
        Ok(found)
    }

    pub(crate) fn rowid_of(&self, id: &str) -> Result<Option<i64>> {
        let mut statement = self.conn.prepare_cached("SELECT rowid FROM shared_files WHERE id = ?1")?;
        Ok(statement.query_row([id], |row| row.get(0)).optional()?)
    }

    /// The folders of the present records among `records` (advisory: errors are the caller's to drop).
    pub(crate) fn note_directories<'a>(&mut self, records: impl Iterator<Item = &'a SharedFileRecord>) -> Result<()> {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut seen = HashSet::new();
        for record in records.filter(|record| record.state == State::Present) {
            add_ancestors(&tx, &record.root_id, &record.relative_path, &mut seen)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// A scan listed this folder, empty or not.
    pub(crate) fn note_directory(&mut self, root_id: &str, relative_path: &str) {
        self.pending_dirs.push((root_id.to_owned(), relative_path.to_owned()));
        if self.pending_dirs.len() >= DIR_BATCH {
            self.flush_directories();
        }
    }

    /// Writes folders still waiting.
    pub fn flush_directories(&mut self) {
        if self.pending_dirs.is_empty() {
            return;
        }
        let rows = std::mem::take(&mut self.pending_dirs);
        let write = || -> rusqlite::Result<()> {
            let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            {
                let mut insert = tx.prepare_cached("INSERT OR IGNORE INTO shared_dirs (root_id, relative_path) VALUES (?1, ?2)")?;
                for (root_id, dir) in &rows {
                    insert.execute(params![root_id, dir])?;
                }
            }
            tx.commit()
        };
        let mut write = write;
        // Advisory: a search finds folders again after the next pass.
        let _ = write();
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        self.flush_directories();
        self.checkpointer = None;
    }
}

fn upsert_all<'a>(conn: &Connection, records: impl Iterator<Item = &'a SharedFileRecord>) -> Result<Vec<i64>> {
    let mut upsert = conn.prepare_cached(UPSERT)?;
    let mut rowids = Vec::new();
    for r in records {
        rowids.push(upsert.query_row(
            params![r.id, r.root_id, r.relative_path, r.state.as_str(), r.identity, r.size, r.sha256, r.version, r.stat_token],
            |row| row.get(0),
        )?);
    }
    Ok(rowids)
}

/// The zod schema of the legacy JSON: a strict array of records.
fn parse_legacy(bytes: &[u8]) -> Option<Vec<SharedFileRecord>> {
    const KEYS: [&str; 9] = ["id", "rootId", "relativePath", "state", "identity", "size", "sha256", "version", "statToken"];
    let text = String::from_utf8_lossy(bytes);
    let Value::Array(items) = serde_json::from_str(&text).ok()? else { return None };
    items
        .into_iter()
        .map(|item| {
            let map = item.as_object()?;
            if map.keys().any(|key| !KEYS.contains(&key.as_str())) {
                return None;
            }
            let string = |key: &str| map.get(key).and_then(Value::as_str);
            let digest = |key: &str| string(key).filter(|s| s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
            let size = map.get("size")?.as_f64().filter(|n| n.fract() == 0.0 && *n >= 0.0)?;
            Some(SharedFileRecord {
                id: string("id").filter(|s| is_uuid(s))?.to_owned(),
                root_id: string("rootId").filter(|s| matches!(*s, "workspaces" | "library"))?.to_owned(),
                relative_path: string("relativePath").filter(|s| !s.is_empty())?.to_owned(),
                state: match string("state")? {
                    "present" => State::Present,
                    "missing" => State::Missing,
                    _ => return None,
                },
                identity: string("identity")?.to_owned(),
                size: size as i64,
                sha256: digest("sha256")?.to_owned(),
                version: digest("version")?.to_owned(),
                stat_token: match map.get("statToken") {
                    None => None,
                    Some(value) => Some(value.as_str()?.to_owned()),
                },
            })
        })
        .collect()
}

fn is_uuid(text: &str) -> bool {
    text.len() == 36 && text.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })
}

/// WAL checkpoints on their own thread and connection, so a commit never waits for the whole copy.
struct Checkpointer {
    stop: mpsc::Sender<()>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Checkpointer {
    fn start(path: &Path) -> Option<Self> {
        let conn = connect(path).ok()?;
        conn.execute_batch("PRAGMA wal_autocheckpoint = 0").ok()?;
        let mut wal = path.as_os_str().to_owned();
        wal.push("-wal");
        let (stop, stopped) = mpsc::channel::<()>();
        let thread = std::thread::Builder::new()
            .name("index-checkpoint".into())
            .spawn(move || {
                let mut last = Instant::now();
                let mut copied = String::new();
                while matches!(stopped.recv_timeout(CHECKPOINT_INTERVAL), Err(mpsc::RecvTimeoutError::Timeout)) {
                    let (run, count) = wal_frames(Path::new(&wal));
                    let pending = if format!("{run}:{count}") == copied { 0 } else { count };
                    if pending < CHECKPOINT_MIN_PAGES && (pending == 0 || last.elapsed() < CHECKPOINT_MAX_AGE) {
                        continue;
                    }
                    let result = conn.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |row| Ok((row.get::<_, i64>(1)?, row.get::<_, i64>(2)?)));
                    match result {
                        Ok((log, done)) => {
                            last = Instant::now();
                            copied = if log == done { format!("{run}:{log}") } else { String::new() };
                        }
                        Err(error) => eprintln!("[DB] checkpoint failed: {error}"),
                    }
                }
            })
            .ok()?;
        Some(Self { stop, thread: Some(thread) })
    }
}

impl Drop for Checkpointer {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// How many frames of the WAL belong to its present run, told by the salt every frame repeats from the header.
/// Only the -wal file is opened: closing a second handle of the database would drop this process's locks.
fn wal_frames(path: &Path) -> (String, u64) {
    let read = || -> io::Result<(String, u64)> {
        let file = File::open(path)?;
        let mut head = [0u8; 32];
        file.read_exact_at(&mut head, 0)?;
        let size = u64::from(u32::from_be_bytes([head[8], head[9], head[10], head[11]])) + 24;
        let salt = &head[16..24];
        let (mut lo, mut hi) = (0u64, file.metadata()?.len().saturating_sub(32) / size);
        let mut frame = [0u8; 24];
        while lo < hi {
            let mid = (lo + hi) / 2;
            if file.read_exact_at(&mut frame, 32 + mid * size).is_ok() && &frame[8..16] == salt {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        Ok((crate::hash::hex(salt), lo))
    };
    read().unwrap_or_default()
}
