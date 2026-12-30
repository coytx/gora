//! Reads. The SQL is the TypeScript's, word for word where it matters (`json_extract`, `LIKE`, `length`), so a row here is the
//! row the server got from `agents.db`; turning rows into steps stays in TypeScript.
use crate::{Error, EventStore};
use rusqlite::types::ValueRef;
use rusqlite::{Row as SqlRow, params, params_from_iter};
use serde_json::{Map, Value};

/// One row of a query, keys in column order.
pub type Row = Map<String, Value>;

#[derive(Debug, Default)]
pub struct ReplayPage {
    pub seqs: Vec<i64>,
    pub types: Vec<String>,
    /// The stored payloads, one JSON document per line, in `seqs` order.
    pub lines: Vec<u8>,
    /// Ask again after the last `seq`.
    pub more: bool,
}

#[derive(Debug, Default)]
pub struct ToolEvents {
    /// `seq, type, toolCallId, toolName` of every tool call event, in order.
    pub events: Vec<Row>,
    /// The newest `seq` of the run; 0 when it has none.
    pub max_seq: i64,
}

#[derive(Debug, Clone)]
pub struct LiveStepsRequest<'a> {
    pub run_id: &'a str,
    pub child_run_ids: &'a [String],
    pub calls_limit: i64,
    /// A result payload of this many characters or more is not returned.
    pub output_payload_max: i64,
    /// Also the results of these calls, whose input is in another log, from `results_from` on.
    pub result_ids: &'a [String],
    pub results_from: Option<i64>,
}

/// The rows `live-steps.ts` reads for one run.
#[derive(Debug, Default)]
pub struct LiveSteps {
    pub events: i64,
    pub last: Option<i64>,
    pub child_last: Vec<Option<i64>>,
    /// Newest calls, newest first.
    pub calls: Vec<Row>,
    pub total: i64,
    /// Results of those calls.
    pub results: Vec<Row>,
    /// Newest text deltas, newest first.
    pub words: Vec<Row>,
    /// Their `seq`s: what tells their order among those of another log.
    pub word_seqs: Vec<i64>,
}

/// Text that is not UTF-8 (SQLite decoding a lone surrogate escape) reads with replacement characters, as better-sqlite3 does.
pub(crate) fn text(value: ValueRef<'_>) -> String {
    match value {
        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        _ => String::new(),
    }
}

fn json(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null | ValueRef::Blob(_) => Value::Null,
        ValueRef::Integer(n) => n.into(),
        ValueRef::Real(n) => n.into(),
        ValueRef::Text(bytes) => String::from_utf8_lossy(bytes).into_owned().into(),
    }
}

fn object(names: &[String], row: &SqlRow<'_>) -> rusqlite::Result<Row> {
    names.iter().enumerate().map(|(i, name)| Ok((name.clone(), json(row.get_ref(i)?)))).collect()
}

impl EventStore {
    fn rows(&self, sql: &str, values: impl rusqlite::Params) -> Result<Vec<Row>, Error> {
        let mut statement = self.db.prepare_cached(sql)?;
        let names: Vec<String> = statement.column_names().iter().map(|name| (*name).to_owned()).collect();
        let rows = statement.query_map(values, |row| object(&names, row))?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// The events after `after_seq`: at most `limit` of them and, past the first one, at most `max_bytes` of payload.
    pub fn replay(&self, run_id: &str, after_seq: i64, limit: usize, max_bytes: usize) -> Result<ReplayPage, Error> {
        let mut statement = self
            .db
            .prepare_cached("SELECT seq, type, payload FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")?;
        let mut rows = statement.query(params![run_id, after_seq, i64::try_from(limit).unwrap_or(i64::MAX)])?;
        let mut page = ReplayPage::default();
        while let Some(row) = rows.next()? {
            let ValueRef::Text(payload) = row.get_ref(2)? else {
                return Err(Error::Db("a payload that is not text".into()));
            };
            if !page.seqs.is_empty() {
                if page.lines.len() + payload.len() > max_bytes {
                    page.more = true;
                    return Ok(page);
                }
                page.lines.push(b'\n');
            }
            page.lines.extend_from_slice(payload);
            page.seqs.push(row.get(0)?);
            page.types.push(text(row.get_ref(1)?));
        }
        page.more = limit > 0 && page.seqs.len() == limit;
        Ok(page)
    }

    /// What recovery needs to tell a dangling tool call (`findDanglingToolCalls`).
    pub fn tool_events(&self, run_id: &str) -> Result<ToolEvents, Error> {
        let events = self.rows(
            "SELECT seq, type,
                CASE WHEN json_valid(payload) THEN json_extract(payload, '$.toolCallId') END AS toolCallId,
                CASE WHEN json_valid(payload) THEN json_extract(payload, '$.toolName') END AS toolName
           FROM run_events
          WHERE run_id = ? AND type IN ('tool-input-available', 'tool-output-available', 'tool-output-error')
          ORDER BY seq ASC",
            [run_id],
        )?;
        let max_seq = self
            .db
            .prepare_cached("SELECT COALESCE(MAX(seq), 0) FROM run_events WHERE run_id = ?")?
            .query_row([run_id], |row| row.get(0))?;
        Ok(ToolEvents { events, max_seq })
    }

    /// The newest tool call of a run as `newestToolStep` reads it; `None` when it ran no tool.
    pub fn newest_tool_row(&self, run_id: &str) -> Result<Option<Row>, Error> {
        let mut rows = self.rows(
            "SELECT json_extract(payload, '$.toolName') AS tool, created_at AS at,
              json_extract(payload, '$.input.file_path') AS file_path, json_extract(payload, '$.input.path') AS path,
              json_extract(payload, '$.input.command') AS command, json_extract(payload, '$.input.pattern') AS pattern,
              json_extract(payload, '$.input.url') AS url, json_extract(payload, '$.input.query') AS query,
              json_extract(payload, '$.input.description') AS description,
              CASE WHEN json_extract(payload, '$.toolName') LIKE 'acp%dynamic_tool' THEN payload END AS proxy
            FROM run_events WHERE run_id = ? AND type = 'tool-input-available' AND json_valid(payload)
            ORDER BY seq DESC LIMIT 1",
            [run_id],
        )?;
        Ok(rows.pop())
    }

    pub fn live_steps(&self, request: &LiveStepsRequest<'_>) -> Result<LiveSteps, Error> {
        let run_id = request.run_id;
        let head = |id: &str| -> Result<(i64, Option<i64>), Error> {
            let mut statement = self.db.prepare_cached("SELECT COUNT(*), MAX(created_at) FROM run_events WHERE run_id = ?")?;
            Ok(statement.query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))?)
        };
        let (events, last) = head(run_id)?;
        let child_last = request.child_run_ids.iter().map(|id| Ok(head(id)?.1)).collect::<Result<Vec<_>, Error>>()?;
        let calls = self.rows(
            "SELECT seq, created_at AS at, json_extract(payload, '$.toolCallId') AS id, json_extract(payload, '$.toolName') AS tool,
              json_extract(payload, '$.input.file_path') AS file_path, json_extract(payload, '$.input.path') AS path,
              json_extract(payload, '$.input.command') AS command, json_extract(payload, '$.input.pattern') AS pattern,
              json_extract(payload, '$.input.url') AS url, json_extract(payload, '$.input.query') AS query,
              json_extract(payload, '$.input.description') AS description, json_extract(payload, '$.input.prompt') AS prompt,
              json_extract(payload, '$.input._acpTitle') AS acp_title,
              CASE WHEN json_extract(payload, '$.toolName') LIKE 'acp%dynamic_tool' THEN payload END AS proxy
            FROM run_events WHERE run_id = ? AND type = 'tool-input-available' AND json_valid(payload)
            ORDER BY seq DESC LIMIT ?",
            params![run_id, request.calls_limit],
        )?;
        let total = self
            .db
            .prepare_cached("SELECT COUNT(DISTINCT json_extract(payload, '$.toolCallId')) FROM run_events WHERE run_id = ? AND type = 'tool-input-available'")?
            .query_row([run_id], |row| row.get(0))?;
        // The original has no ORDER BY and reads in primary key order; which result wins for a repeated id depends on it.
        let mut results = Vec::new();
        let own = calls.last().and_then(|call| call.get("seq")).and_then(Value::as_i64);
        if let Some(first) = own.into_iter().chain(request.results_from).min() {
            let mut ids: Vec<&str> = Vec::new();
            let mut seen = std::collections::HashSet::new();
            for call in calls.iter().rev() {
                if let Some(id) = call.get("id").and_then(Value::as_str).filter(|id| !id.is_empty() && seen.insert(*id)) {
                    ids.push(id);
                }
            }
            ids.extend(request.result_ids.iter().map(String::as_str).filter(|id| seen.insert(*id)));
            let marks = if ids.is_empty() { "NULL".to_owned() } else { vec!["?"; ids.len()].join(",") };
            let sql = format!(
                "SELECT type, json_extract(payload, '$.toolCallId') AS id,
                    CASE WHEN length(payload) < ? THEN payload END AS body, json_extract(payload, '$.errorText') AS error_text
                  FROM run_events
                  WHERE run_id = ? AND type IN ('tool-output-available', 'tool-output-error') AND seq >= ? AND json_valid(payload)
                    AND json_extract(payload, '$.toolCallId') IN ({marks})
                  ORDER BY seq"
            );
            let mut values: Vec<rusqlite::types::Value> =
                vec![request.output_payload_max.into(), run_id.to_owned().into(), first.into()];
            values.extend(ids.iter().map(|id| rusqlite::types::Value::from((*id).to_owned())));
            results = self.rows(&sql, params_from_iter(values))?;
        }
        let mut words = self.rows(
            "SELECT seq, json_extract(payload, '$.delta') AS delta FROM run_events WHERE run_id = ? AND type = 'text-delta' AND json_valid(payload) ORDER BY seq DESC LIMIT 60",
            [run_id],
        )?;
        let word_seqs = words.iter_mut().filter_map(|row| row.remove("seq")?.as_i64()).collect();
        Ok(LiveSteps { events, last, child_last, calls, total, results, words, word_seqs })
    }
}
