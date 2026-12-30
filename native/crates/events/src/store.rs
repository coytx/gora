//! The file: schema, opening after a crash, appends and the group transaction.
use crate::Error;
use rusqlite::{Connection, ErrorCode, params};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Longest run id or event type accepted; both are short identifiers.
const MAX_NAME: usize = 256;

/// Table and columns are named as in `agents.db`, so the queries are the ones the TypeScript runs.
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq));
CREATE INDEX IF NOT EXISTS run_events_type ON run_events (run_id, type, seq);
CREATE TABLE IF NOT EXISTS run_heads (
  run_id TEXT PRIMARY KEY, events INTEGER NOT NULL, last_at INTEGER NOT NULL, last_seq INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS run_heads_last_at ON run_heads (last_at, run_id);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID;
";

/// Which file this is, whatever its path: the backup keeps the older copy when the file was made anew.
const FILE_ID: &str = "INSERT INTO meta (key, value) SELECT 'file', lower(hex(randomblob(16)))
  WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = 'file')";

pub struct EventStore {
    pub(crate) db: Connection,
}

/// What opening found.
pub struct Opened {
    pub store: EventStore,
    /// The damaged file was moved here and a new one started.
    pub set_aside: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct NewEvent<'a> {
    pub run_id: &'a str,
    pub seq: i64,
    pub kind: &'a str,
    /// `JSON.stringify` of the chunk: one line.
    pub payload: &'a str,
    pub at: i64,
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct Appended {
    pub inserted: usize,
    /// Rows that were already there with the same type and payload (a repeated batch).
    pub duplicates: usize,
    /// Rows whose `(run, seq)` holds something else: the stored row stays.
    pub conflicts: Vec<(String, i64)>,
}

fn prepare(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "synchronous", "NORMAL")?;
    db.execute_batch(SCHEMA)?;
    db.execute_batch(FILE_ID)?;
    db.set_prepared_statement_cache_capacity(32);
    Ok(db)
}

fn is_damaged(error: &rusqlite::Error) -> bool {
    matches!(error.sqlite_error_code(), Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase))
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

impl EventStore {
    /// Open or create the log. SQLite replays the WAL of a crashed process itself; a file it cannot read at all is moved
    /// aside, because the events are a week of replay data and a server that cannot start runs is worse than losing them.
    pub fn open(path: &Path) -> Result<Opened, Error> {
        match prepare(path) {
            Ok(db) => Ok(Opened { store: EventStore { db }, set_aside: None }),
            Err(error) if is_damaged(&error) => {
                let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
                let aside = with_suffix(path, &format!(".damaged-{stamp}"));
                std::fs::rename(path, &aside).map_err(|e| Error::Db(format!("cannot move the damaged file: {e}")))?;
                for tail in ["-wal", "-shm"] {
                    // Absent after a clean close; a stale one must not be applied to the new file.
                    let _ = std::fs::rename(with_suffix(path, tail), with_suffix(&aside, tail));
                }
                Ok(Opened { store: EventStore { db: prepare(path)? }, set_aside: Some(aside) })
            }
            Err(error) => Err(error.into()),
        }
    }

    /// `PRAGMA quick_check`: reads the whole file, so it is run on request only.
    pub fn check(&self) -> Result<Vec<String>, Error> {
        let mut statement = self.db.prepare("PRAGMA quick_check(100)")?;
        let lines = statement.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        Ok(if lines == ["ok"] { Vec::new() } else { lines })
    }

    pub fn in_transaction(&self) -> bool {
        !self.db.is_autocommit()
    }

    /// Commit what the appends put into the open transaction.
    pub fn commit(&mut self) -> Result<(), Error> {
        if !self.in_transaction() {
            return Ok(());
        }
        if let Err(error) = self.db.execute_batch("COMMIT") {
            // A transaction that cannot commit is given up as a whole: its senders are told and send again.
            let _ = self.db.execute_batch("ROLLBACK");
            return Err(error.into());
        }
        Ok(())
    }

    /// Insert a batch into the open transaction (starting one). All of the batch or none of it; nothing is durable before
    /// [`commit`](Self::commit). If the error left no transaction, earlier uncommitted batches are gone as well.
    pub fn append(&mut self, events: &[NewEvent<'_>]) -> Result<Appended, Error> {
        for event in events {
            validate(event)?;
        }
        if !self.in_transaction() {
            self.db.execute_batch("BEGIN IMMEDIATE")?;
        }
        self.db.execute_batch("SAVEPOINT batch")?;
        match self.insert(events) {
            Ok(appended) => {
                self.db.execute_batch("RELEASE batch")?;
                Ok(appended)
            }
            Err(error) => {
                if self.in_transaction() {
                    self.db.execute_batch("ROLLBACK TO batch; RELEASE batch")?;
                }
                Err(error)
            }
        }
    }

    fn insert(&self, events: &[NewEvent<'_>]) -> Result<Appended, Error> {
        let mut insert = self.db.prepare_cached(
            "INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (run_id, seq) DO NOTHING",
        )?;
        let mut same = self.db.prepare_cached("SELECT type = ? AND payload = ? FROM run_events WHERE run_id = ? AND seq = ?")?;
        let mut head = self.db.prepare_cached(
            "INSERT INTO run_heads (run_id, events, last_at, last_seq) VALUES (?, 1, ?, ?) ON CONFLICT (run_id) DO UPDATE SET
               events = events + 1, last_at = max(last_at, excluded.last_at), last_seq = max(last_seq, excluded.last_seq)",
        )?;
        let mut appended = Appended::default();
        for e in events {
            if insert.execute(params![e.run_id, e.seq, e.kind, e.payload, e.at])? == 1 {
                head.execute(params![e.run_id, e.at, e.seq])?;
                appended.inserted += 1;
            } else if same.query_row(params![e.kind, e.payload, e.run_id, e.seq], |row| row.get::<_, bool>(0))? {
                appended.duplicates += 1;
            } else {
                appended.conflicts.push((e.run_id.to_owned(), e.seq));
            }
        }
        Ok(appended)
    }
}

fn validate(event: &NewEvent<'_>) -> Result<(), Error> {
    let name = |value: &str| !value.is_empty() && value.len() <= MAX_NAME;
    if !name(event.run_id) || !name(event.kind) {
        return Err(Error::Request("an empty or oversized run id or event type".into()));
    }
    if event.seq < 0 {
        return Err(Error::Request("a negative seq".into()));
    }
    // Replay hands payloads on as lines.
    if event.payload.contains('\n') {
        return Err(Error::Request("a payload over more than one line".into()));
    }
    Ok(())
}
