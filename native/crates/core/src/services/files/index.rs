//! The calls of the index. A full pass holds the index for minutes; reads meanwhile are served from the records as they
//! were before it, by the pass itself (its yield hook).
use super::{Running, lock};
use crate::reply::{Cancel, Reply, Request, fail, no_method, params};
use gora_files::index::{Reader, YieldHook, read_version_shared, reconcile_shared};
use gora_files::{Error, NameCatalog, NameQuery, State, catalog::HitKind};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, TryLockError};
use std::time::Duration;

type Read = Box<dyn for<'a> FnOnce(Reader<'a>) + Send>;

#[derive(Clone, Default)]
pub struct Reads(Arc<Mutex<VecDeque<Read>>>);

impl Reads {
    fn serve(&self, reader: Reader<'_>) {
        loop {
            let Some(read) = lock(&self.0).pop_front() else { return };
            // a read that panics must not take the running pass with it; its caller sees the channel close
            let _ = catch_unwind(AssertUnwindSafe(|| read(reader)));
        }
    }

    pub fn hook(&self) -> YieldHook {
        let reads = self.clone();
        Box::new(move |reader| reads.serve(reader))
    }
}

pub fn error(e: Error) -> anyhow::Error {
    let code = e.code().map_or("INTERNAL", |c| c.as_str());
    fail(code, e.to_string())
}

/// Runs `read` now when the index is free, else as soon as the running pass lends its records.
fn read<T: Send + 'static>(running: &Running, cancel: &Cancel, read: impl for<'a> FnOnce(Reader<'a>) -> gora_files::Result<T> + Send + 'static) -> anyhow::Result<T> {
    let (sender, receiver) = mpsc::sync_channel(1);
    lock(&running.reads.0).push_back(Box::new(move |reader: Reader<'_>| {
        let _ = sender.send(read(reader));
    }));
    loop {
        match running.index.try_lock() {
            Ok(index) => running.reads.serve(index.reader()),
            Err(TryLockError::Poisoned(index)) => running.reads.serve(index.into_inner().reader()),
            Err(TryLockError::WouldBlock) => {}
        }
        match receiver.recv_timeout(Duration::from_millis(2)) {
            Ok(result) => return result.map_err(error),
            Err(RecvTimeoutError::Disconnected) => return Err(fail("PANIC", "the read crashed; see the log of gora-core")),
            Err(RecvTimeoutError::Timeout) if cancel.is_set() => return Err(fail("CANCELLED", "cancelled")),
            Err(RecvTimeoutError::Timeout) => {}
        }
    }
}

fn ready(value: &impl Serialize) -> anyhow::Result<Reply> {
    Ok(Reply::json(gora_jsval::stringify(&serde_json::to_value(value)?)))
}

#[derive(Deserialize)]
struct Id {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ByPath {
    root_id: String,
    relative_path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    offset: usize,
    limit: usize,
    root_id: Option<String>,
    /// A folder: the records at and below it.
    prefix: Option<String>,
    state: Option<State>,
}

#[derive(Deserialize)]
struct Refresh {
    /// `[rootId, relativePath]`
    paths: Vec<(String, String)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Write {
    id: String,
    expected_version: String,
    /// The new content as a file Node staged, instead of the body.
    source_path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Names {
    needle: String,
    root_id: Option<String>,
    prefix: Option<String>,
    kind: Option<String>,
    min_size: Option<i64>,
    max_size: Option<i64>,
    limit: i64,
}

pub fn call(running: &Running, request: Request) -> anyhow::Result<Reply> {
    let cancel = &request.cancel;
    let p = &request.params;
    match request.method.as_str() {
        "get" => {
            let p: Id = params(p)?;
            ready(&read(running, cancel, move |r| r.get(&p.id))?)
        }
        "getByPath" => {
            let p: ByPath = params(p)?;
            ready(&read(running, cancel, move |r| r.get_by_path(&p.root_id, &p.relative_path))?)
        }
        "size" => Ok(json!({ "size": read(running, cancel, |r| Ok(r.size()))? }).into()),
        "page" => {
            let p: Page = params(p)?;
            let page = read(running, cancel, move |r| {
                let prefix = p.prefix.as_deref().filter(|x| !x.is_empty());
                let accept = |root: &str, path: &str, state: State| {
                    p.root_id.as_deref().is_none_or(|x| x == root)
                        && p.state.is_none_or(|x| x == state)
                        && prefix.is_none_or(|dir| path.strip_prefix(dir).is_some_and(|rest| rest.is_empty() || rest.starts_with('/')))
                };
                let all = p.root_id.is_none() && p.state.is_none() && prefix.is_none();
                r.page(p.offset, p.limit, if all { None } else { Some(&accept) })
            })?;
            let body = json!({ "records": page.records, "total": page.total, "truncated": page.truncated });
            Ok(Reply::new(json!({ "total": page.total }), gora_jsval::stringify(&body)))
        }
        "refresh" => {
            let p: Refresh = params(p)?;
            lock(&running.index).refresh(&p.paths).map_err(error)?;
            Ok(Value::Null.into())
        }
        // beside the lock: reads and saves go on while it walks
        "reconcile" => {
            reconcile_shared(&running.index).map_err(error)?;
            Ok(json!({ "size": read(running, cancel, |r| Ok(r.size()))? }).into())
        }
        // the body of the reply is the file
        "readVersion" => {
            let p: Id = params(p)?;
            let read = read_version_shared(&running.index, &p.id).map_err(error)?;
            Ok(Reply::new(json!({ "record": read.record, "version": read.version }), read.data))
        }
        // the body of the call is the new content
        "write" => {
            let p: Write = params(p)?;
            let mut staged = p.source_path.as_ref().map(std::fs::File::open).transpose()?;
            let mut body = request.body.as_slice();
            let content: &mut dyn std::io::Read = match &mut staged {
                Some(file) => file,
                None => &mut body,
            };
            let record = lock(&running.index).write_if_version(&p.id, &p.expected_version, content).map_err(error)?;
            ready(&record)
        }
        "searchNames" => {
            let p: Names = params(p)?;
            let kind = match p.kind.as_deref() {
                Some("file") => Some(HitKind::File),
                Some("dir") => Some(HitKind::Dir),
                _ => None,
            };
            let query = NameQuery { needle: &p.needle, root_id: p.root_id.as_deref(), prefix: p.prefix.as_deref(), kind, min_size: p.min_size, max_size: p.max_size, limit: p.limit };
            let hits = running.catalog.search_names(&query).map_err(error)?;
            let hits: Vec<Value> = hits.iter().map(|h| json!({ "rootId": h.root_id, "relativePath": h.relative_path, "kind": h.kind })).collect();
            let value = json!({ "ready": NameCatalog::ready(&*running.catalog) });
            Ok(Reply::new(value, gora_jsval::stringify(&Value::Array(hits))))
        }
        "totals" => {
            let totals = running.catalog.totals().map_err(error)?;
            let totals: Vec<Value> = totals.iter().map(|t| json!({ "rootId": t.root_id, "files": t.files, "bytes": t.bytes })).collect();
            Ok(Reply::json(gora_jsval::stringify(&Value::Array(totals))))
        }
        other => Err(no_method(other)),
    }
}
