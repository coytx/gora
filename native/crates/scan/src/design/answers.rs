//! `answers.ts`: what the `refresh` and `extract` actions of the design tool answer. File names and messages come from the
//! project, so they sit under `data`.
use super::extract::{ExtractPlan, WriteResult};
use super::types::{DesignScan, ScanDrift};
use serde_json::{Map, Value, json};

const TOP_DRIFT: usize = 15;

fn compact_drift(d: &ScanDrift) -> Value {
    let mut out = Map::new();
    out.insert("status".into(), d.status.clone().into());
    out.insert("subject".into(), d.subject.clone().into());
    out.insert("message".into(), d.message.clone().into());
    if let Some(at) = &d.at {
        out.insert("where".into(), serde_json::to_value(at).unwrap_or(Value::Null));
    }
    if d.probable == Some(true) {
        out.insert("probable".into(), true.into());
    }
    out.into()
}

fn object(fields: Vec<(&str, Option<Value>)>) -> Value {
    Value::Object(fields.into_iter().filter_map(|(k, v)| Some((k.to_owned(), v?))).collect())
}

fn value<T: serde::Serialize>(x: &T) -> Value {
    serde_json::to_value(x).unwrap_or(Value::Null)
}

/// `{summary, data}` of `refresh`.
pub fn refresh_answer(scan: &DesignScan, reused: bool) -> Value {
    let by_status: Map<String, Value> = scan.drift_counts().into_iter().filter(|(_, n)| *n > 0).map(|(s, n)| (s.to_owned(), n.into())).collect();
    let coverage = scan.coverage.as_ref();
    let not_in_design = scan.routes.iter().filter(|r| r.screen_key.as_deref().is_none_or(str::is_empty)).count();
    let counts = object(vec![
        ("routes", Some(scan.routes.len().into())),
        ("routesNotInDesign", Some(not_in_design.into())),
        ("tokens", Some(scan.tokens.len().into())),
        ("components", Some(scan.components.len().into())),
        ("filesWithRawValues", Some(scan.raw_values.len().into())),
        ("calls", coverage.map(|c| value(&c.calls))),
    ]);
    let summary = object(vec![
        ("scannedAt", Some(scan.scanned_at.into())),
        ("branch", Some(value(&scan.branch))),
        ("reused", Some(reused.into())),
        ("stacks", Some(value(&scan.stacks))),
        ("counts", Some(counts)),
        ("drift", Some(json!({ "total": scan.drift.len(), "byStatus": by_status }))),
        (
            "coverage",
            coverage.map(|c| {
                json!({ "filesScanned": c.files_scanned, "filesSkipped": c.files_skipped, "truncated": c.truncated, "ignoredNextFiles": value(&c.ignored), "durationMs": c.duration_ms })
            }),
        ),
        (
            "warning",
            scan.stacks
                .is_empty()
                .then(|| "No Next, react-router or Tailwind 4 app was recognised in this working copy; the lists are empty because nothing was read, not because the code has none.".into()),
        ),
    ]);
    let data = object(vec![
        ("items", Some(scan.drift.iter().take(TOP_DRIFT).map(compact_drift).collect())),
        ("moreDrift", (scan.drift.len() > TOP_DRIFT).then(|| (scan.drift.len() - TOP_DRIFT).into())),
        ("notes", coverage.filter(|c| !c.reasons.is_empty()).map(|c| value(&c.reasons))),
    ]);
    json!({ "summary": summary, "data": data })
}

/// `{summary, data}` of `extract`: what was found (status "found"), what was written or skipped, or the stop-and-ask.
pub fn extract_answer(plan: &ExtractPlan, written: Option<&WriteResult>) -> Value {
    let found = &plan.found;
    let list = |items: &[Value], more: Option<usize>| {
        let more = more.unwrap_or(0);
        let rest = (items.len() > 40 || more > 0).then(|| (items.len().saturating_sub(40) + more).into());
        object(vec![("count", Some((items.len() + more).into())), ("items", Some(items.iter().take(40).cloned().collect())), ("more", rest)])
    };
    let total = |f: &super::extract::FoundList| f.items.len() + f.more.unwrap_or(0);
    let counts = json!({ "screens": total(&found.screens), "tokens": total(&found.tokens), "components": total(&found.components) });
    let summary = object(vec![
        ("statusLabel", Some("найдено".into())),
        ("written", Some(written.is_some().into())),
        ("counts", Some(counts)),
        ("drafts", Some(plan.drafts.len().into())),
        ("stopAndAsk", plan.stop_and_ask.as_ref().map(|_| true.into())),
    ]);
    let drafts: Vec<Value> = plan.drafts.iter().take(60).map(|d| json!({ "kind": d.kind, "key": d.key, "summary": d.summary })).collect();
    let data = object(vec![
        (
            "found",
            Some(json!({
                "screens": list(&found.screens.items, found.screens.more),
                "tokens": list(&found.tokens.items, found.tokens.more),
                "components": list(&found.components.items, found.components.more),
            })),
        ),
        ("drafts", Some(drafts.into())),
        ("written", written.map(|w| w.written.iter().take(80).map(value).collect())),
        ("skippedAtWrite", written.map(|w| w.skipped.iter().take(40).map(value).collect())),
        ("skipped", Some(plan.skipped.iter().take(60).map(value).collect())),
        ("unmapped", (!plan.unmapped.is_empty()).then(|| json!({ "count": plan.unmapped.len(), "items": plan.unmapped.iter().take(20).map(value).collect::<Vec<_>>() }))),
        ("stopAndAsk", plan.stop_and_ask.as_ref().map(value)),
    ]);
    json!({ "summary": summary, "data": data })
}
