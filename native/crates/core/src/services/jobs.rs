//! `jobs.*`: long file jobs (crate `gora_jobs`). Node keeps the job records and decides what may be done; a call here is one
//! heavy step. `progress` events carry its counters, a cancelled call stops it between two entries.
use crate::registry::{Plan, Service};
use crate::reply::{Reply, Request, fail, no_method, params, refusal_code};
use crate::sched::Lane;
use gora_jobs::archive::{JobAccess, JobLimits, job_error, plan_compress, plan_extract, run_compress, run_extract};
use gora_jobs::drive::{Manager, ManagerOptions};
use gora_jobs::{Control, Error};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub struct Jobs;

impl Service for Jobs {
    fn plan(&self, method: &str, _params: &Value) -> Option<Plan> {
        match method {
            "compress" | "extract" | "du" | "removeTree" | "scanArtifact" | "nodeModules" | "untrackedDiff" => Some(Lane::Long.into()),
            _ => None,
        }
    }

    fn call(&self, request: Request) -> anyhow::Result<Reply> {
        match request.method.as_str() {
            "compress" => compress(&request),
            "extract" => extract(&request),
            "du" => du(&request),
            "removeTree" => {
                let p: At = params(&request.params)?;
                watched(&request, || json!({}), |control| gora_jobs::janitor::scan::remove_path(Path::new(&p.path), control))?;
                Ok(Value::Null.into())
            }
            "scanArtifact" => {
                let p: At = params(&request.params)?;
                let scan = watched(&request, || json!({}), |control| gora_jobs::janitor::scan::scan_artifact(Path::new(&p.path), control))?;
                Ok(serde_json::to_value(scan)?.into())
            }
            "nodeModules" => {
                let p: Worktree = params(&request.params)?;
                let result = watched(&request, || json!({}), |control| {
                    gora_jobs::node_modules::provision_node_modules(Path::new(&p.worktree), Path::new(&p.repo_root), control)
                })?;
                Ok(serde_json::to_value(result)?.into())
            }
            "untrackedDiff" => {
                let p: Untracked = params(&request.params)?;
                let text = watched(&request, || json!({}), |control| gora_jobs::git::untracked_diff(Path::new(&p.worktree), &p.files, control))?;
                Ok(Reply::new(Value::Null, text))
            }
            other => Err(no_method(other)),
        }
    }
}

#[derive(Deserialize)]
struct At {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Worktree {
    worktree: String,
    repo_root: String,
}

#[derive(Deserialize)]
struct Untracked {
    worktree: String,
    files: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Compress {
    files_root: String,
    paths: Vec<String>,
    dir: Option<String>,
    name: Option<String>,
    archive_name: String,
    max_entries: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Extract {
    files_root: String,
    path: String,
    dir: Option<String>,
    archive_name: String,
    max_entries: Option<usize>,
    max_extract_bytes: Option<u64>,
    max_ratio: Option<u64>,
    bomb_min_bytes: Option<u64>,
}

/// A refusal travels as `{key, params}`: Node renders it in the interface language.
fn refusal(error: Error) -> anyhow::Error {
    let code = match &error {
        Error::Cancelled => return fail("CANCELLED", "cancelled"),
        other => other.code().map_or("JOB", |code| refusal_code(code.as_str())),
    };
    let known = job_error(&error);
    let values: serde_json::Map<String, Value> = known.params.into_iter().map(|(k, v)| (k.to_owned(), v.into())).collect();
    fail(code, json!({ "key": known.key, "params": values }).to_string())
}

/// Runs `job` on this thread; beside it, a cancel of the call reaches its control and its counters go out.
fn watched<T>(request: &Request, counters: impl Fn() -> Value + Sync, job: impl FnOnce(&Control) -> Result<T, Error>) -> anyhow::Result<T> {
    let control = Control::new();
    let done = AtomicBool::new(false);
    let (cancel, events, id) = (request.cancel.clone(), request.events.clone(), request.id);
    std::thread::scope(|scope| {
        let watcher = scope.spawn(|| {
            let mut last = Value::Null;
            let mut told = Instant::now();
            while !done.load(Ordering::Acquire) {
                if cancel.is_set() {
                    control.cancel();
                }
                if told.elapsed() >= Duration::from_millis(200) {
                    told = Instant::now();
                    let mut now = counters();
                    if now.as_object().is_some_and(|map| !map.is_empty()) && now != last {
                        last = now.clone();
                        now["id"] = json!(id);
                        events.event("progress", &now);
                    }
                }
                std::thread::park_timeout(Duration::from_millis(20));
            }
        });
        let result = job(&control);
        done.store(true, Ordering::Release);
        watcher.thread().unpark();
        result.map_err(refusal)
    })
}

fn manager(files_root: String) -> anyhow::Result<Manager> {
    Manager::new(ManagerOptions::new(files_root, &["library", "workspaces"])).map_err(refusal)
}

fn counted(counts: &Mutex<gora_jobs::archive::Counts>) -> (u64, u64, u64) {
    let counts = counts.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    (counts.total, counts.files, counts.skipped)
}

/// An archive job: its counters as they go, then the published entry.
fn archive(
    request: &Request,
    run: impl FnOnce(&Mutex<gora_jobs::archive::Counts>, &Control) -> Result<gora_files::drive::FileEntry, Error>,
) -> anyhow::Result<Reply> {
    let counts = Mutex::default();
    let control_bytes = std::sync::atomic::AtomicU64::new(0);
    let shared: Mutex<Option<Control>> = Mutex::default();
    let view = || {
        let (total, files, skipped) = counted(&counts);
        let done = shared.lock().unwrap_or_else(std::sync::PoisonError::into_inner).as_ref().map_or(0, Control::bytes);
        control_bytes.store(done, Ordering::Relaxed);
        json!({ "done": done, "total": total, "files": files, "skipped": skipped })
    };
    let entry = watched(request, view, |control| {
        *shared.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(control.clone());
        run(&counts, control)
    });
    let counters = view();
    match entry {
        Ok(entry) => {
            let mut value = counters;
            value["entry"] = serde_json::to_value(entry)?;
            Ok(value.into())
        }
        Err(error) => {
            // the counters of a failed job stay on its record
            let mut counters = counters;
            counters["id"] = json!(request.id);
            request.events.event("progress", &counters);
            Err(error)
        }
    }
}

fn compress(request: &Request) -> anyhow::Result<Reply> {
    let p: Compress = params(&request.params)?;
    let manager = manager(p.files_root)?;
    let plan = plan_compress(&manager, &p.paths, p.dir.as_deref(), p.name.as_deref(), &p.archive_name).map_err(refusal)?;
    let mut limits = JobLimits::default();
    limits.max_entries = p.max_entries.unwrap_or(limits.max_entries);
    archive(request, |counts, control| run_compress(&manager, &plan, &JobAccess::default(), &limits, counts, control))
}

fn extract(request: &Request) -> anyhow::Result<Reply> {
    let p: Extract = params(&request.params)?;
    let manager = manager(p.files_root)?;
    let plan = plan_extract(&manager, &p.path, p.dir.as_deref()).map_err(refusal)?;
    let mut limits = JobLimits::default();
    limits.max_entries = p.max_entries.unwrap_or(limits.max_entries);
    limits.max_extract_bytes = p.max_extract_bytes.unwrap_or(limits.max_extract_bytes);
    limits.max_ratio = p.max_ratio.unwrap_or(limits.max_ratio);
    limits.bomb_min_bytes = p.bomb_min_bytes.unwrap_or(limits.bomb_min_bytes);
    archive(request, |counts, control| run_extract(&manager, &plan, &JobAccess::default(), &limits, &p.archive_name, counts, control))
}

/// The size of a folder, with its progress.
fn du(request: &Request) -> anyhow::Result<Reply> {
    let p: At = params(&request.params)?;
    let count = gora_files::drive::folder_count(Path::new(&p.path), &mut |count| {
        request.progress(json!({ "size": count.size, "files": count.files, "dirs": count.dirs }));
        !request.cancel.is_set()
    });
    Ok(json!({ "size": count.size, "files": count.files, "dirs": count.dirs }).into())
}
