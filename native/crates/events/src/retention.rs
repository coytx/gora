//! Retention in small steps. Which runs may go is the server's knowledge (their status is in `agents.db`): it asks for the
//! runs whose newest event is old, checks them there and names the ones to delete.
use crate::query::text;
use crate::{Error, EventStore};
use rusqlite::params;
use std::time::{Duration, Instant};

/// Events deleted between two looks at the clock.
const CHUNK_ROWS: usize = 200;
/// A step stops after this long, whatever it still may delete.
const STEP_TIME: Duration = Duration::from_millis(50);

#[derive(Debug, Clone, PartialEq)]
pub struct RunHead {
    pub run_id: String,
    pub events: i64,
    pub last_at: i64,
    pub last_seq: i64,
}

/// Where the previous page ended.
#[derive(Debug, Clone)]
pub struct HeadCursor {
    pub last_at: i64,
    pub run_id: String,
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct Removed {
    /// So many runs of the head of the list have no events left.
    pub runs_done: usize,
    pub events: usize,
}

impl EventStore {
    /// Runs whose newest event is older than `before`, oldest first.
    pub fn heads(&self, before: i64, after: Option<&HeadCursor>, limit: usize) -> Result<Vec<RunHead>, Error> {
        let mut statement = self.db.prepare_cached(
            "SELECT run_id, events, last_at, last_seq FROM run_heads
              WHERE last_at < ?1 AND (?3 IS NULL OR (last_at, run_id) > (?2, ?3))
              ORDER BY last_at, run_id LIMIT ?4",
        )?;
        let values = params![before, after.map(|c| c.last_at), after.map(|c| c.run_id.as_str()), i64::try_from(limit).unwrap_or(i64::MAX)];
        let rows = statement.query_map(values, |row| {
            Ok(RunHead { run_id: text(row.get_ref(0)?), events: row.get(1)?, last_at: row.get(2)?, last_seq: row.get(3)? })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Delete events of these runs, in order, in one transaction bounded by `max_events` and by time.
    pub fn remove(&mut self, run_ids: &[String], max_events: usize) -> Result<Removed, Error> {
        self.commit()?;
        let transaction = self.db.transaction()?;
        let started = Instant::now();
        let max_events = max_events.max(1);
        let mut removed = Removed::default();
        {
            let mut delete =
                transaction.prepare_cached("DELETE FROM run_events WHERE rowid IN (SELECT rowid FROM run_events WHERE run_id = ? LIMIT ?)")?;
            let mut drop_head = transaction.prepare_cached("DELETE FROM run_heads WHERE run_id = ?")?;
            let mut shrink = transaction.prepare_cached("UPDATE run_heads SET events = events - ? WHERE run_id = ?")?;
            while removed.runs_done < run_ids.len() && removed.events < max_events && (removed.events == 0 || started.elapsed() < STEP_TIME) {
                let run_id = &run_ids[removed.runs_done];
                let limit = CHUNK_ROWS.min(max_events - removed.events);
                let deleted = delete.execute(params![run_id, limit as i64])?;
                removed.events += deleted;
                if deleted < limit {
                    drop_head.execute([run_id])?;
                    removed.runs_done += 1;
                } else {
                    shrink.execute(params![deleted as i64, run_id])?;
                }
            }
        }
        transaction.commit()?;
        Ok(removed)
    }
}
