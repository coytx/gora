//! The `events.*` methods of `gora-core`: JSON parameters, and payloads as raw lines in the body so that neither side
//! escapes or parses them on the way.
use crate::service::Batch;
use crate::{DEFAULT_COMMIT_INTERVAL, Error, EventStore, EventsService, HeadCursor, LiveStepsRequest, Row};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::{Arc, PoisonError, RwLock};

const REPLAY_BYTES: usize = 8 << 20;
const MAX_ROWS: usize = 100_000;

#[derive(Debug)]
pub struct Answer {
    pub value: Value,
    pub body: Vec<u8>,
}

impl From<Value> for Answer {
    fn from(value: Value) -> Self {
        Answer { value, body: Vec::new() }
    }
}

/// The log of one server process. Safe to call from any thread; a caller that needs a read to see its appends waits for
/// their answers first.
#[derive(Default)]
pub struct Events {
    open: RwLock<Option<(PathBuf, Arc<EventsService>)>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenParams {
    path: PathBuf,
}

#[derive(Deserialize)]
struct AppendParams {
    /// `[runId, seq, type, at]`
    rows: Vec<(String, i64, String, i64)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplayParams {
    run_id: String,
    after_seq: i64,
    limit: usize,
    max_bytes: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunParams {
    run_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunsParams {
    run_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LiveParams {
    run_id: String,
    #[serde(default)]
    child_run_ids: Vec<String>,
    calls_limit: i64,
    output_payload_max: i64,
    #[serde(default)]
    result_ids: Vec<String>,
    results_from: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CursorParams {
    last_at: i64,
    run_id: String,
}

#[derive(Deserialize)]
struct HeadsParams {
    before: i64,
    after: Option<CursorParams>,
    limit: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoveParams {
    run_ids: Vec<String>,
    max_events: usize,
}

fn parse<T: DeserializeOwned>(params: &Value) -> Result<T, Error> {
    T::deserialize(params).map_err(|e| Error::Request(e.to_string()))
}

fn bounded<T>(list: Vec<T>) -> Result<Vec<T>, Error> {
    if list.len() > MAX_ROWS {
        return Err(Error::Request(format!("more than {MAX_ROWS} items")));
    }
    Ok(list)
}

/// An answer that carries stored text travels as JSON in the body: the head of a frame has a much lower size limit.
fn in_body(value: Value) -> Result<Answer, Error> {
    let body = serde_json::to_vec(&value).map_err(|e| Error::Request(e.to_string()))?;
    Ok(Answer { value: json!({}), body })
}

fn rows(list: Vec<Row>) -> Value {
    Value::Array(list.into_iter().map(Value::Object).collect())
}

impl Events {
    fn service(&self) -> Result<Arc<EventsService>, Error> {
        let open = self.open.read().unwrap_or_else(PoisonError::into_inner);
        open.as_ref().map(|(_, service)| service.clone()).ok_or(Error::NotOpen)
    }

    fn open(&self, path: PathBuf) -> Result<Answer, Error> {
        let mut open = self.open.write().unwrap_or_else(PoisonError::into_inner);
        let mut set_aside = None;
        if open.is_none() {
            let opened = EventStore::open(&path)?;
            set_aside = opened.set_aside;
            let service = EventsService::start(opened.store, DEFAULT_COMMIT_INTERVAL)?;
            *open = Some((path.clone(), Arc::new(service)));
        }
        match open.as_ref() {
            Some((open, _)) if *open == path => Ok(json!({ "setAside": set_aside }).into()),
            _ => Err(Error::Request("another events database is open".into())),
        }
    }

    /// Commit and let go of the file, before Node takes the events back.
    fn close(&self) -> Result<(), Error> {
        let taken = self.open.write().unwrap_or_else(PoisonError::into_inner).take();
        let Some((_, service)) = taken else { return Ok(()) };
        // Calls on their way keep the service: it is ended here, and the thread joined with the last of them.
        service.stop()
    }

    /// Commit and stop: called before the process exits.
    pub fn shutdown(&self) {
        if let Ok(service) = self.service() {
            // The process is ending: what could not be committed was not answered either.
            let _ = service.stop();
        }
    }

    pub fn call(&self, method: &str, params: &Value, body: Vec<u8>) -> Result<Answer, Error> {
        match method {
            "events.open" => self.open(parse::<OpenParams>(params)?.path),
            "events.close" => self.close().map(|()| json!({}).into()),
            "events.append" => {
                let meta = bounded(parse::<AppendParams>(params)?.rows)?;
                let lines = String::from_utf8(body).map_err(|_| Error::Request("a body that is not UTF-8".into()))?;
                let appended = self.service()?.append(Batch { meta, lines })?;
                Ok(json!({ "inserted": appended.inserted, "duplicates": appended.duplicates, "conflicts": appended.conflicts }).into())
            }
            "events.flush" => {
                self.service()?.flush()?;
                Ok(json!({}).into())
            }
            "events.replay" => {
                let p: ReplayParams = parse(params)?;
                let page = self.service()?.run(move |store| {
                    store.replay(&p.run_id, p.after_seq, p.limit.min(MAX_ROWS), p.max_bytes.unwrap_or(REPLAY_BYTES))
                })?;
                Ok(Answer { value: json!({ "seqs": page.seqs, "types": page.types, "more": page.more }), body: page.lines })
            }
            "events.toolEvents" => {
                let p: RunParams = parse(params)?;
                let found = self.service()?.run(move |store| store.tool_events(&p.run_id))?;
                Ok(json!({ "events": rows(found.events), "maxSeq": found.max_seq }).into())
            }
            "events.newestToolRows" => {
                let ids = bounded(parse::<RunsParams>(params)?.run_ids)?;
                let found = self.service()?.run(move |store| ids.iter().map(|id| store.newest_tool_row(id)).collect::<Result<Vec<_>, _>>())?;
                in_body(json!({ "rows": found }))
            }
            "events.liveSteps" => {
                let p: LiveParams = parse(params)?;
                let children = bounded(p.child_run_ids)?;
                let result_ids = bounded(p.result_ids)?;
                let found = self.service()?.run(move |store| {
                    store.live_steps(&LiveStepsRequest {
                        run_id: &p.run_id,
                        child_run_ids: &children,
                        calls_limit: p.calls_limit.clamp(0, MAX_ROWS as i64),
                        output_payload_max: p.output_payload_max,
                        result_ids: &result_ids,
                        results_from: p.results_from,
                    })
                })?;
                in_body(json!({
                    "events": found.events, "last": found.last, "childLast": found.child_last, "calls": rows(found.calls),
                    "total": found.total, "results": rows(found.results), "words": rows(found.words), "wordSeqs": found.word_seqs,
                }))
            }
            "events.usage" => {
                let ids = bounded(parse::<RunsParams>(params)?.run_ids)?;
                let found = self.service()?.run(move |store| ids.iter().map(|id| store.usage(id)).collect::<Result<Vec<_>, _>>())?;
                let usage: Vec<Value> =
                    found.into_iter().map(|u| u.map_or(Value::Null, |u| json!({ "tokens": u.tokens, "cost": u.cost }))).collect();
                Ok(json!({ "usage": usage }).into())
            }
            "events.heads" => {
                let p: HeadsParams = parse(params)?;
                let after = p.after.map(|c| HeadCursor { last_at: c.last_at, run_id: c.run_id });
                let found = self.service()?.run(move |store| store.heads(p.before, after.as_ref(), p.limit.min(MAX_ROWS)))?;
                let heads: Vec<Value> = found
                    .into_iter()
                    .map(|h| json!({ "runId": h.run_id, "events": h.events, "lastAt": h.last_at, "lastSeq": h.last_seq }))
                    .collect();
                Ok(json!({ "heads": heads }).into())
            }
            "events.remove" => {
                let p: RemoveParams = parse(params)?;
                let ids = bounded(p.run_ids)?;
                let removed = self.service()?.write(move |store| store.remove(&ids, p.max_events))?;
                Ok(json!({ "runsDone": removed.runs_done, "events": removed.events }).into())
            }
            "events.check" => {
                let problems = self.service()?.run(|store| store.check())?;
                Ok(json!({ "problems": problems }).into())
            }
            _ => Err(Error::Request(format!("no method {method}"))),
        }
    }
}
