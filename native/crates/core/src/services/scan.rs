//! `scan.*`: the static scan of a project for «Схема».
use crate::registry::{Plan, Service};
use crate::reply::{Cancel, Reply, Request, fail, no_method, params};
use crate::sched::Lane;
use gora_scan::{ExtractOptions, ExtractorFs, NodeDetectFs, NodeFs, ProjectExtractOptions, UnitTexts, detect_units, extract_project};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

const PROGRESS_EVERY: Duration = Duration::from_millis(200);

pub struct Scan;

#[derive(Deserialize)]
struct Detect {
    root: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Project {
    root: String,
    max_files: Option<usize>,
    budget_ms: Option<u64>,
    /// The four `structure.units.*` messages in the owner's language; English when absent.
    texts: Option<Texts>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Texts {
    dynamic_routes: String,
    unrecognised_warning: String,
    no_stack: String,
    no_stack_unknown: String,
}

/// The disk, counting what is read for the progress events and reading nothing more once the call is cancelled.
struct Watched<'a> {
    request_cancel: Cancel,
    files: AtomicUsize,
    last: AtomicU64,
    started: Instant,
    report: &'a (dyn Fn(usize) + Sync),
}

impl ExtractorFs for Watched<'_> {
    fn list_files(&self, root: &str, skip_dirs: &[String], only_dirs: Option<&[String]>) -> Vec<String> {
        if self.request_cancel.is_set() {
            return Vec::new();
        }
        NodeFs.list_files(root, skip_dirs, only_dirs)
    }

    fn read_file(&self, abs: &str) -> Result<String, String> {
        if self.request_cancel.is_set() {
            return Err("cancelled".into());
        }
        let text = NodeFs.read_file(abs);
        let files = self.files.fetch_add(1, Ordering::Relaxed) + 1;
        let now = self.started.elapsed().as_millis() as u64;
        let last = self.last.load(Ordering::Relaxed);
        if now.saturating_sub(last) >= PROGRESS_EVERY.as_millis() as u64 && self.last.compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed).is_ok() {
            (self.report)(files);
        }
        text
    }
}

impl Service for Scan {
    fn plan(&self, method: &str, _params: &Value) -> Option<Plan> {
        match method {
            "detect" => Some(Lane::Heavy.into()),
            "project" => Some(Lane::Long.into()),
            _ => None,
        }
    }

    fn call(&self, request: Request) -> anyhow::Result<Reply> {
        match request.method.as_str() {
            "detect" => {
                let p: Detect = params(&request.params)?;
                Ok(Reply::json(gora_jsval::stringify(&detect_units(&NodeDetectFs(p.root)).to_json())))
            }
            "project" => project(&request),
            other => Err(no_method(other)),
        }
    }
}

fn project(request: &Request) -> anyhow::Result<Reply> {
    let p: Project = params(&request.params)?;
    let report = |files: usize| request.progress(json!({ "files": files }));
    let fs = Watched { request_cancel: request.cancel.clone(), files: AtomicUsize::new(0), last: AtomicU64::new(0), started: Instant::now(), report: &report };
    let mut extract = ExtractOptions::new(&p.root, &fs);
    extract.max_files = p.max_files;
    extract.budget_ms = p.budget_ms;
    let texts = p.texts.map_or_else(UnitTexts::english, |t| UnitTexts { dynamic_routes: t.dynamic_routes, unrecognised_warning: t.unrecognised_warning, no_stack: t.no_stack, no_stack_unknown: t.no_stack_unknown });
    let result = extract_project(ProjectExtractOptions::new(extract, texts))?.map_err(|e| fail("SCAN_FAILED", e))?;
    let value = json!({ "logicUnserialisable": result.logic_unserialisable, "filesScanned": result.files_scanned, "durationMs": result.duration_ms });
    Ok(Reply::new(value, gora_jsval::stringify(&result.to_json())))
}
