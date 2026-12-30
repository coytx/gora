mod read;
mod write;

pub use read::{PageRequest, SliceRequest};
pub use write::{Appended, Change, Forked, Import, Imported, Piece, Target};

use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use std::path::Path;
use std::time::Duration;

#[derive(Debug)]
pub enum Error {
    /// No transcript of this sub-chat here.
    NotFound(String),
    Exists(String),
    Conflict { id: String, expected: i64, actual: i64 },
    /// The old value was not a JSON array. It is kept as it was and never overwritten.
    Unreadable(String),
    /// What the caller sent is not what the call takes.
    Invalid(&'static str),
    MessageNotFound,
    /// The imported rows did not give back the transcript; nothing was written.
    Verify(String),
    Sql(rusqlite::Error),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::NotFound(id) => write!(f, "Sub-chat not found: {id}"),
            Error::Exists(id) => write!(f, "Sub-chat transcript already exists: {id}"),
            Error::Conflict { id, expected, actual } => write!(f, "Sub-chat message revision conflict for {id}: expected {expected}, actual {actual}"),
            Error::Unreadable(_) => f.write_str("Sub-chat messages must be a JSON array"),
            Error::Invalid(what) => f.write_str(what),
            Error::MessageNotFound => f.write_str("Message not found"),
            Error::Verify(id) => write!(f, "imported transcript of {id} does not match the stored one"),
            Error::Sql(error) => write!(f, "transcripts.db: {error}"),
        }
    }
}
impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Error::Sql(error)
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// Revision, message count and stored size of a transcript, read without its content.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Head {
    pub revision: i64,
    pub count: usize,
    /// The UTF-8 size of the whole transcript as JSON (`octet_length(messages)`).
    pub bytes: usize,
    pub readable: bool,
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL, count INTEGER NOT NULL, raw_sum INTEGER NOT NULL, opaque BLOB
);
-- One small row per message: what paging and the readers ask without touching the message.
CREATE TABLE IF NOT EXISTS msg (
  id INTEGER PRIMARY KEY, chat TEXT NOT NULL, ord INTEGER NOT NULL, mid TEXT, flags INTEGER NOT NULL,
  raw_bytes INTEGER NOT NULL, norm_bytes INTEGER NOT NULL, hash BLOB NOT NULL,
  provider TEXT, model TEXT, sdk_uuid TEXT, wake TEXT, edits TEXT, usage TEXT
);
CREATE INDEX IF NOT EXISTS msg_order ON msg(chat, ord);
CREATE INDEX IF NOT EXISTS msg_mid ON msg(chat, mid);
-- `raw` is last: SQLite walks a row's overflow pages to reach a later column, and `raw` can be megabytes.
CREATE TABLE IF NOT EXISTS body (
  id INTEGER PRIMARY KEY, compact_mode INTEGER NOT NULL, tight_mode INTEGER NOT NULL, user_line TEXT, turn_text TEXT, last_text TEXT, agent_text TEXT,
  compact TEXT, tight TEXT, raw TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID;
";

/// Which file this is, whatever its path: the backup keeps the older copy when the file was made anew.
const FILE_ID: &str = "INSERT INTO meta (key, value) SELECT 'file', lower(hex(randomblob(16)))
  WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key = 'file')";

/// One connection. Writes go through one of these; more may be opened on the same file to read beside it.
pub struct Store {
    conn: Connection,
}

impl Store {
    pub fn open(path: &Path) -> Result<Store> {
        Store::setup(Connection::open(path)?)
    }

    pub fn open_in_memory() -> Result<Store> {
        Store::setup(Connection::open_in_memory()?)
    }

    fn setup(conn: Connection) -> Result<Store> {
        conn.busy_timeout(Duration::from_secs(60))?;
        conn.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))?;
        // As agents.db has it.
        conn.execute_batch("PRAGMA synchronous = NORMAL")?;
        conn.execute_batch(SCHEMA)?;
        if !conn.query_row("SELECT EXISTS (SELECT 1 FROM meta WHERE key = 'file')", [], |r| r.get::<_, bool>(0))? {
            conn.execute_batch(FILE_ID)?;
        }
        conn.set_prepared_statement_cache_capacity(64);
        Ok(Store { conn })
    }

    /// While on, a commit is on the disk when it returns: for the step after which another copy is given up.
    pub fn set_durable(&mut self, durable: bool) -> Result<()> {
        self.conn.execute_batch(if durable { "PRAGMA synchronous = FULL" } else { "PRAGMA synchronous = NORMAL" })?;
        Ok(())
    }

    /// Everything committed before is on the disk when this returns. One `fsync` for any number of writes: a commit
    /// that syncs takes the log up to it along.
    pub fn sync(&mut self) -> Result<()> {
        self.set_durable(true)?;
        let written = self.conn.execute_batch("INSERT INTO meta (key, value) VALUES ('synced', 1) ON CONFLICT (key) DO UPDATE SET value = value + 1");
        self.set_durable(false)?;
        Ok(written?)
    }

    pub(crate) fn conn(&self) -> &Connection {
        &self.conn
    }

    /// Every read of one call sees one revision, also beside a writer on another connection.
    pub(crate) fn snapshot<T>(&self, read: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let tx = self.conn.unchecked_transaction()?;
        read(&tx)
    }

    pub fn head(&self, id: &str) -> Result<Option<Head>> {
        head(&self.conn, id)
    }

    /// Heads of the sub-chats that exist, in the order asked.
    pub fn heads(&self, ids: &[&str]) -> Result<Vec<(String, Head)>> {
        let mut found = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(head) = self.head(id)? {
                found.push(((*id).to_owned(), head));
            }
        }
        Ok(found)
    }
}

/// `agents.db`, beside its writer.
fn old_database(agents: &Path) -> Result<Connection> {
    let conn = Connection::open_with_flags(agents, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    conn.busy_timeout(Duration::from_secs(60))?;
    Ok(conn)
}

/// Chats `agents.db` holds only a mark of.
pub fn moved_chats(agents: &Path) -> Result<i64> {
    let conn = old_database(agents)?;
    let count = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0));
    if count("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'transcript_moved'")? == 0 {
        return Ok(0);
    }
    Ok(count("SELECT count(*) FROM transcript_moved")?)
}

/// The transcript a chat still has in `agents.db`: the revision and the stored text.
pub fn read_old(agents: &Path, id: &str) -> Result<Option<(i64, Vec<u8>)>> {
    let conn = old_database(agents)?;
    let found = conn
        .query_row("SELECT message_revision, messages FROM sub_chats WHERE id = ?1", params![id], |r| {
            Ok((r.get(0)?, r.get_ref(1)?.as_bytes_or_null()?.unwrap_or_default().to_vec()))
        })
        .optional()?;
    Ok(found)
}

pub(crate) fn json_size(count: usize, raw_sum: usize) -> usize {
    if count == 0 { 2 } else { raw_sum + count + 1 }
}

pub(crate) fn head(conn: &Connection, id: &str) -> Result<Option<Head>> {
    let mut statement = conn.prepare_cached("SELECT revision, count, raw_sum, length(opaque) FROM chats WHERE id = ?1")?;
    let row = statement
        .query_row(params![id], |r| {
            let count = r.get::<_, i64>(1)? as usize;
            let opaque: Option<i64> = r.get(3)?;
            Ok(Head {
                revision: r.get(0)?,
                count,
                bytes: opaque.map_or_else(|| json_size(count, r.get::<_, i64>(2).unwrap_or(0) as usize), |n| n as usize),
                readable: opaque.is_none(),
            })
        })
        .optional()?;
    Ok(row)
}
