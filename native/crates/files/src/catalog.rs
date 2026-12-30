//! The file manager's name search: trigram FTS5 tables over the names of present files (kept by triggers) and of
//! folders (`shared_dirs`). Its own connection, so a search does not wait for a pass.
use crate::index::{add_ancestors, connect};
use crate::record::Result;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HitKind {
    File,
    Dir,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NameCatalogHit {
    pub root_id: String,
    pub relative_path: String,
    pub kind: HitKind,
}

#[derive(Debug, Clone, Default)]
pub struct NameQuery<'a> {
    pub needle: &'a str,
    pub root_id: Option<&'a str>,
    pub prefix: Option<&'a str>,
    pub kind: Option<HitKind>,
    pub min_size: Option<i64>,
    pub max_size: Option<i64>,
    pub limit: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    pub root_id: String,
    pub files: i64,
    pub bytes: i64,
}

/// The name index as the drive sees it.
pub trait NameCatalog: Send + Sync {
    /// False until the first build finished: search walks the tree meanwhile.
    fn ready(&self) -> bool;
    /// Case-insensitive substring match on the item's own name (needle of 3 characters or more).
    fn search_names(&self, query: &NameQuery<'_>) -> Result<Vec<NameCatalogHit>>;
    /// A listed directory is gone (stale entry).
    fn forget_directory(&self, _root_id: &str, _relative_path: &str) {}
}

const FILES_QUERY: &str = "SELECT f.root_id AS rootId, f.relative_path AS relativePath FROM shared_file_names n JOIN shared_files f ON f.rowid = n.rowid
    WHERE shared_file_names MATCH @match AND f.state = 'present'
      AND (@rootId IS NULL OR f.root_id = @rootId)
      AND (@prefix IS NULL OR substr(f.relative_path, 1, @prefixLength) = @prefix)
      AND (@minSize IS NULL OR f.size >= @minSize) AND (@maxSize IS NULL OR f.size <= @maxSize)
    LIMIT @limit";
const DIRS_QUERY: &str = "SELECT d.root_id AS rootId, d.relative_path AS relativePath FROM shared_dir_names n JOIN shared_dirs d ON d.id = n.rowid
    WHERE shared_dir_names MATCH @match
      AND (@rootId IS NULL OR d.root_id = @rootId)
      AND (@prefix IS NULL OR substr(d.relative_path, 1, @prefixLength) = @prefix)
    LIMIT @limit";
const BUILD_BATCH: &str = "SELECT rowid, root_id, relative_path FROM shared_files WHERE rowid > ?1 AND state = 'present' ORDER BY rowid LIMIT 5000";
const FILE_NAME: &str = "INSERT OR REPLACE INTO shared_file_names(rowid, name) VALUES (?1, substr(?2, length(rtrim(?2, replace(?2, '/', ''))) + 1))";

struct Inner {
    conn: Connection,
    /// `names_index` of the meta table, kept in its stored key order.
    meta: Value,
    totals: Option<(Instant, Vec<Totals>)>,
}

pub struct Catalog {
    inner: Mutex<Inner>,
    done: AtomicBool,
}

impl Catalog {
    /// Opens the catalog of an index file whose schema the store has already made.
    pub fn open(database: &Path) -> Result<Self> {
        let conn = connect(database)?;
        conn.execute_batch("PRAGMA wal_autocheckpoint = 500000")?;
        let stored: Option<String> =
            conn.query_row("SELECT value FROM shared_files_meta WHERE key = 'names_index'", [], |row| row.get(0)).optional()?;
        let meta = stored
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({ "version": 1, "done": false, "lastRowid": 0 }));
        let done = meta["done"].as_bool().unwrap_or(false);
        Ok(Self { inner: Mutex::new(Inner { conn, meta, totals: None }), done: AtomicBool::new(done) })
    }

    fn inner(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Fills the name tables for one batch of rows of an older index; true while more remains.
    pub fn build_step(&self) -> Result<bool> {
        if self.done.load(Ordering::Acquire) {
            return Ok(false);
        }
        let mut inner = self.inner();
        let Inner { conn, meta, .. } = &mut *inner;
        let after = meta["lastRowid"].as_i64().unwrap_or(0);
        // One write transaction: a rename between reading a row and indexing its name must not happen.
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let rows: Vec<(i64, String, String)> = tx
            .prepare_cached(BUILD_BATCH)?
            .query_map([after], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        {
            let mut name = tx.prepare_cached(FILE_NAME)?;
            let mut seen = HashSet::new();
            for (rowid, root_id, path) in &rows {
                name.execute(params![rowid, path])?;
                add_ancestors(&tx, root_id, path, &mut seen)?;
            }
        }
        tx.commit()?;
        let mut next = meta.clone();
        match rows.last() {
            Some((rowid, ..)) => next["lastRowid"] = json!(rowid),
            None => next["done"] = json!(true),
        }
        conn.execute(
            "INSERT INTO shared_files_meta (key, value) VALUES ('names_index', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [gora_jsval::stringify(&next)],
        )?;
        *meta = next;
        let done = rows.is_empty();
        self.done.store(done, Ordering::Release);
        Ok(!done)
    }

    /// Indexed files and bytes per root (cached 5 minutes).
    pub fn totals(&self) -> Result<Vec<Totals>> {
        let mut inner = self.inner();
        if let Some((at, value)) = &inner.totals
            && at.elapsed() <= Duration::from_secs(5 * 60)
        {
            return Ok(value.clone());
        }
        let value: Vec<Totals> = inner
            .conn
            .prepare("SELECT root_id AS rootId, count(*) AS files, coalesce(sum(size), 0) AS bytes FROM shared_files WHERE state = 'present' GROUP BY root_id")?
            .query_map([], |row| Ok(Totals { root_id: row.get(0)?, files: row.get(1)?, bytes: row.get(2)? }))?
            .collect::<rusqlite::Result<_>>()?;
        inner.totals = Some((Instant::now(), value.clone()));
        Ok(value)
    }
}

impl NameCatalog for Catalog {
    fn ready(&self) -> bool {
        self.done.load(Ordering::Acquire)
    }

    fn search_names(&self, query: &NameQuery<'_>) -> Result<Vec<NameCatalogHit>> {
        let matching = format!("\"{}\"", query.needle.replace('"', "\"\""));
        let prefix = query.prefix.filter(|p| !p.is_empty()).map(|p| format!("{}/", p.trim_matches('/')));
        let prefix_length = prefix.as_ref().map_or(0, |p| p.chars().count() as i64);
        let inner = self.inner();
        let mut hits = Vec::new();
        let read = |row: &rusqlite::Row<'_>, kind| Ok(NameCatalogHit { root_id: row.get(0)?, relative_path: row.get(1)?, kind });
        if query.kind != Some(HitKind::File) && query.min_size.is_none() && query.max_size.is_none() {
            let mut statement = inner.conn.prepare_cached(DIRS_QUERY)?;
            let rows = statement.query_map(
                rusqlite::named_params! { "@match": matching, "@rootId": query.root_id, "@prefix": prefix, "@prefixLength": prefix_length, "@limit": query.limit },
                |row| read(row, HitKind::Dir),
            )?;
            for row in rows {
                hits.push(row?);
            }
        }
        if query.kind != Some(HitKind::Dir) {
            let mut statement = inner.conn.prepare_cached(FILES_QUERY)?;
            let rows = statement.query_map(
                rusqlite::named_params! { "@match": matching, "@rootId": query.root_id, "@prefix": prefix, "@prefixLength": prefix_length,
                    "@minSize": query.min_size, "@maxSize": query.max_size, "@limit": query.limit },
                |row| read(row, HitKind::File),
            )?;
            for row in rows {
                hits.push(row?);
            }
        }
        Ok(hits)
    }

    fn forget_directory(&self, root_id: &str, relative_path: &str) {
        // Advisory.
        let _ = self.inner().conn.execute("DELETE FROM shared_dirs WHERE root_id = ?1 AND relative_path = ?2", [root_id, relative_path]);
    }
}
