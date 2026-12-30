//! Deletes, in small transactions with long pauses, the rows of files and folders that now lie below an ignored
//! directory (and forgotten `missing` rows). The position is kept in the meta table, so a restart resumes.
use crate::index::connect;
use crate::record::Result;
use crate::rules::{PathIgnore, is_ignored_index_directory, is_ignored_index_path, path_ignore_signature};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, Instant};

const BATCH: i64 = 500;
const MAX_DELETES: usize = 400;
const STEP: Duration = Duration::from_millis(15);
const PAUSE: Duration = Duration::from_millis(250);
const PAUSE_FACTOR: u32 = 50;

pub struct Purge {
    conn: Connection,
    names: HashSet<String>,
    ignore: PathIgnore,
    forget_below: i64,
    meta: Value,
}

impl Purge {
    pub fn open(database: &Path, names: &[impl AsRef<str>], paths: &[impl AsRef<str>], forget_below: i64) -> Result<Self> {
        let conn = connect(database)?;
        conn.execute_batch("PRAGMA wal_autocheckpoint = 500000")?;
        let signature = path_ignore_signature(names, paths);
        let stored: Option<String> =
            conn.query_row("SELECT value FROM shared_files_meta WHERE key = 'ignore_purge'", [], |row| row.get(0)).optional()?;
        let meta = stored
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .filter(|meta| {
                meta["signature"].as_str() == Some(signature.as_str()) && !(meta["done"].as_bool() == Some(true) && forget_below > 0)
            })
            .unwrap_or_else(|| json!({ "signature": signature, "files": 0, "dirs": 0, "done": false, "deleted": 0 }));
        Ok(Self {
            conn,
            names: names.iter().map(|n| n.as_ref().to_owned()).collect(),
            ignore: PathIgnore::new(paths),
            forget_below,
            meta,
        })
    }

    pub fn done(&self) -> bool {
        self.meta["done"].as_bool().unwrap_or(false)
    }

    pub fn deleted(&self) -> i64 {
        self.meta["deleted"].as_i64().unwrap_or(0)
    }

    /// One batch. Returns how long to wait before the next one, `None` when finished.
    pub fn step(&mut self) -> Result<Option<Duration>> {
        if self.done() {
            return Ok(None);
        }
        let began = Instant::now();
        let files = self.meta["files"].as_i64().unwrap_or(0) >= 0;
        let key = if files { "files" } else { "dirs" };
        let after = self.meta[key].as_i64().unwrap_or(0);
        let deleted = self.deleted();
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let rows: Vec<(i64, String, String, Option<String>)> = if files {
            tx.prepare_cached("SELECT rowid, root_id, relative_path, state FROM shared_files WHERE rowid > ?1 ORDER BY rowid LIMIT ?2")?
                .query_map([after, BATCH], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?
                .collect::<rusqlite::Result<_>>()?
        } else {
            tx.prepare_cached("SELECT id, root_id, relative_path FROM shared_dirs WHERE id > ?1 ORDER BY id LIMIT ?2")?
                .query_map([after, BATCH], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, None)))?
                .collect::<rusqlite::Result<_>>()?
        };
        let mut next = self.meta.clone();
        if let Some(mut last) = rows.last().map(|row| row.0) {
            let until = Instant::now() + STEP;
            let mut removed = 0usize;
            {
                let mut delete = tx.prepare_cached(if files {
                    "DELETE FROM shared_files WHERE rowid = ?1"
                } else {
                    "DELETE FROM shared_dirs WHERE id = ?1"
                })?;
                for (rowid, root_id, path, state) in &rows {
                    let hit = if files {
                        (state.as_deref() == Some("missing") && *rowid < self.forget_below)
                            || is_ignored_index_path(root_id, path, &self.names, &self.ignore)
                    } else {
                        is_ignored_index_directory(root_id, path, &self.names, &self.ignore)
                    };
                    if !hit {
                        continue;
                    }
                    delete.execute(params![rowid])?;
                    removed += 1;
                    if removed >= MAX_DELETES || Instant::now() > until {
                        last = *rowid;
                        break;
                    }
                }
            }
            next["deleted"] = json!(deleted + removed as i64);
            next[key] = json!(last);
        } else if files {
            next["files"] = json!(-1);
        } else {
            next["done"] = json!(true);
        }
        tx.commit()?;
        self.conn.execute(
            "INSERT INTO shared_files_meta (key, value) VALUES ('ignore_purge', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [gora_jsval::stringify(&next)],
        )?;
        self.meta = next;
        // The purge never has more than about 2% of a disk's time.
        Ok((!self.done()).then(|| PAUSE.max(began.elapsed() * PAUSE_FACTOR)))
    }
}
