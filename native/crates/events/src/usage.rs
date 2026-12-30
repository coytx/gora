//! What a run consumed: its last `message-metadata` event that names tokens (`usage-limits/estimate.ts`).
use crate::{Error, EventStore};
use rusqlite::types::ValueRef;
use serde_json::value::RawValue;
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Usage {
    pub tokens: f64,
    pub cost: Option<f64>,
}

type Fields<'a> = HashMap<String, &'a RawValue>;

/// The value when it is a finite number.
fn number(raw: Option<&&RawValue>) -> Option<f64> {
    let text = raw?.get();
    if !text.starts_with(|c: char| c == '-' || c.is_ascii_digit()) {
        return None;
    }
    text.parse::<f64>().ok().filter(|n| n.is_finite())
}

pub(crate) fn tokens_of(payload: &[u8]) -> Option<Usage> {
    let chunk: Fields<'_> = serde_json::from_slice(payload).ok()?;
    let meta: Fields<'_> = serde_json::from_str(chunk.get("messageMetadata")?.get()).ok()?;
    let count = |key: &str| number(meta.get(key)).filter(|n| *n >= 0.0).unwrap_or(0.0);
    let total = count("totalTokens");
    let tokens = if total != 0.0 { total } else { count("inputTokens") + count("outputTokens") };
    if tokens == 0.0 {
        return None;
    }
    Some(Usage { tokens, cost: number(meta.get("totalCostUsd")) })
}

impl EventStore {
    /// Read newest first through the run's own index, so a long run costs only its tail.
    pub fn usage(&self, run_id: &str) -> Result<Option<Usage>, Error> {
        let mut statement = self.db.prepare_cached(
            "SELECT payload FROM run_events
              WHERE run_id = ? AND type = 'message-metadata' AND payload LIKE '%Tokens%'
              ORDER BY seq DESC",
        )?;
        let mut rows = statement.query([run_id])?;
        while let Some(row) = rows.next()? {
            if let ValueRef::Text(payload) = row.get_ref(0)?
                && let Some(usage) = tokens_of(payload)
            {
                return Ok(Some(usage));
            }
        }
        Ok(None)
    }
}
