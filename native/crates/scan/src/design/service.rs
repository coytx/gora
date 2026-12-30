//! `service.ts` and `branch.ts`: the scan as the tool and the checks use it: where it is stored (per project and branch),
//! and "reuse when nothing changed, else scan again". The server's requests are the caller's (the structure view).
use super::facts::ScanFacts;
use super::scan::{DesignScanInput, current_fingerprint, run_design_scan};
use super::types::DesignScan;
use std::collections::HashMap;
use std::process::{Command, Stdio};
use std::sync::{Arc, LazyLock, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

/// Where scans are kept: the value under a key of the profile store.
pub trait ScanStore: Sync {
    fn get(&self, key: &str) -> Option<String>;
    fn set(&self, key: &str, json: &str) -> Result<(), String>;
}

/// `design.scan.v1:{project}` for the main copy, `...:{branch}` for another working copy.
pub fn scan_store_key(project_id: &str, branch: Option<&str>) -> String {
    match branch.filter(|b| !b.is_empty()) {
        Some(b) => format!("design.scan.v1:{project_id}:{}", super::js::take(b, 120)),
        None => format!("design.scan.v1:{project_id}"),
    }
}

pub fn load_scan(store: &dyn ScanStore, project_id: &str, branch: Option<&str>) -> DesignScan {
    store.get(&scan_store_key(project_id, branch)).and_then(|s| DesignScan::parse(&s)).unwrap_or_else(|| DesignScan::empty(0))
}

/// Refuses a value that breaks the contract, so a bad scan never replaces a good one.
pub fn save_scan(store: &dyn ScanStore, project_id: &str, scan: &DesignScan, branch: Option<&str>) -> Result<(), String> {
    if !scan.is_valid() {
        return Err("The scan does not fit its format".to_owned());
    }
    let json = serde_json::to_value(scan).map_err(|e| e.to_string())?;
    store.set(&scan_store_key(project_id, branch), &gora_jsval::stringify(&json))
}

/// The branch a working copy is on; `None` for a detached head, no git or a timeout.
pub fn current_branch(root: &str) -> Option<String> {
    let mut child = Command::new("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(2)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let output = child.wait_with_output().ok()?;
    let name = String::from_utf8_lossy(&output.stdout);
    let name = super::js::trim(&name);
    (!name.is_empty() && name != "HEAD").then(|| name.to_owned())
}

pub struct ScanRoots {
    pub project_id: String,
    /// The working copy that is read.
    pub root: String,
    /// The project's main copy: a scan of it is kept under the plain project key.
    pub project_path: String,
}

/// `(storage key, branch label)` of a working copy, given the branch it is on.
pub fn scan_branch_key(roots: &ScanRoots, label: Option<String>) -> (Option<String>, Option<String>) {
    if roots.root == roots.project_path {
        return (None, label);
    }
    let key = label.clone().unwrap_or_else(|| {
        let parts: Vec<&str> = roots.root.split('/').filter(|p| !p.is_empty()).collect();
        format!("wt:{}", parts[parts.len().saturating_sub(2)..].join("/"))
    });
    (Some(key), label)
}

#[derive(Clone)]
pub struct ScanOutcome {
    pub scan: DesignScan,
    /// The stored scan was still current: no scan was run.
    pub reused: bool,
    /// Only after a run: the facts behind it (call sites, states).
    pub facts: Option<Arc<ScanFacts>>,
}

type Shared = Arc<OnceLock<Result<ScanOutcome, String>>>;
/// Runs in flight by working copy and by what they read: a second caller waits for the same run.
static RUNNING: LazyLock<Mutex<HashMap<String, Shared>>> = LazyLock::new(Mutex::default);

/// What `refresh_scan` and `ensure_scan` need besides the store: `input.branch` is the branch label of the working copy.
pub fn refresh_scan(store: &dyn ScanStore, roots: &ScanRoots, input: &DesignScanInput) -> Result<ScanOutcome, String> {
    let (branch_key, label) = scan_branch_key(roots, input.branch.clone());
    let endpoints: Vec<String> = input.endpoints.iter().map(|e| format!("{}{}{}", e.key, u8::from(e.in_code), u8::from(e.approved))).collect();
    let key = format!("{}|{}|{}|{}|{}", roots.project_id, roots.root, input.design_hash, u8::from(input.endpoints_known), endpoints.join(","));
    let cell = RUNNING.lock().unwrap_or_else(PoisonError::into_inner).entry(key.clone()).or_default().clone();
    let out = cell
        .get_or_init(|| {
            let run = run_design_scan(&DesignScanInput { root: roots.root.clone(), branch: label, ..input.clone() })?;
            save_scan(store, &roots.project_id, &run.scan, branch_key.as_deref())?;
            Ok(ScanOutcome { scan: run.scan, reused: false, facts: Some(Arc::new(run.facts)) })
        })
        .clone();
    let mut running = RUNNING.lock().unwrap_or_else(PoisonError::into_inner);
    if running.get(&key).is_some_and(|c| Arc::ptr_eq(c, &cell)) {
        running.remove(&key);
    }
    out
}

/// A scan the time budget cut short is not complete: it is never taken for one later.
fn cut_by_time(scan: &DesignScan) -> bool {
    scan.coverage.as_ref().is_some_and(|c| c.truncated && c.reasons.iter().any(|r| r.to_ascii_lowercase().contains("time budget")))
}

/// The stored scan when its files, the design and the server's requests are unchanged; otherwise a fresh scan (stored).
pub fn ensure_scan(store: &dyn ScanStore, roots: &ScanRoots, input: &DesignScanInput) -> Result<ScanOutcome, String> {
    let (branch_key, _) = scan_branch_key(roots, input.branch.clone());
    let stored = load_scan(store, &roots.project_id, branch_key.as_deref());
    if let Some(fingerprint) = stored.coverage.as_ref().and_then(|c| c.fingerprint.as_deref())
        && !stored.is_empty()
        && !cut_by_time(&stored)
        && current_fingerprint(&DesignScanInput { root: roots.root.clone(), ..input.clone() }) == fingerprint
    {
        return Ok(ScanOutcome { scan: stored, reused: true, facts: None });
    }
    refresh_scan(store, roots, input)
}
