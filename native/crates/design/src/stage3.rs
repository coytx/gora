//! `checks.ts`: the rules that need code (stage 3), over the scan of a working copy. Never fails: a failure becomes a note.
use crate::brand_rules::brand_scan_report;
use crate::checks::{RuleReport, belongs_to};
use crate::error::{DesignError, Result};
use crate::host::Host;
use crate::js;
use crate::shots::live_shots;
use crate::store::LoadedDesign;
use gora_scan::design::code_checks::{CodeChecksInput, ShotRef, lint_screens, run_code_checks, undeclared_token_reports};
use gora_scan::design::files::{FileKind, list_scan_files};
use gora_scan::design::scan::{DesignScanInput, design_hash_of};
use gora_scan::design::service::{ScanOutcome, ScanRoots, ensure_scan, load_scan, refresh_scan, scan_branch_key};
use gora_scan::design::types::DesignScan;
use std::collections::HashSet;
use std::time::Instant;

fn scan_input(host: &dyn Host, roots: &ScanRoots, loaded: &LoadedDesign) -> DesignScanInput {
    let now = host.now();
    let (endpoints, endpoints_known) = host.endpoints(&roots.project_id, now);
    let files: Vec<(String, String)> = loaded.files.iter().map(|f| (f.path.clone(), f.content.clone())).collect();
    DesignScanInput {
        root: roots.root.clone(),
        branch: host.branch_of(&roots.root),
        model: loaded.model().to_scan(),
        endpoints,
        endpoints_known,
        design_hash: design_hash_of(&files),
        now_ms: u64::try_from(now).ok(),
        budget: host.scan_budget(),
        exclude_dirs: Vec::new(),
    }
}

/// What is stored for this working copy; the empty scan when none.
pub fn stored_scan_for(host: &dyn Host, roots: &ScanRoots) -> DesignScan {
    let (key, _) = scan_branch_key(roots, host.branch_of(&roots.root));
    load_scan(host.kv(), &roots.project_id, key.as_deref())
}

/// Scan the working copy now and store the result.
pub fn refresh(host: &dyn Host, roots: &ScanRoots, loaded: &LoadedDesign) -> Result<ScanOutcome> {
    refresh_scan(host.kv(), roots, &scan_input(host, roots, loaded)).map_err(DesignError::plain)
}

/// The stored scan when nothing changed, else a fresh one (stored).
pub fn ensure(host: &dyn Host, roots: &ScanRoots, loaded: &LoadedDesign) -> Result<ScanOutcome> {
    ensure_scan(host.kv(), roots, &scan_input(host, roots, loaded)).map_err(DesignError::plain)
}

#[derive(Default)]
pub struct Stage3Options<'a> {
    /// Scan again when something changed; else only what is stored (no file is read).
    pub fresh: bool,
    pub only: Option<&'a str>,
    /// Screens under an active claim: where blocking rules block.
    pub claimed: HashSet<String>,
    /// Screens whose files the lint reads (fresh only).
    pub lint: Vec<String>,
}

#[derive(Clone, Copy)]
pub struct ScanSummary {
    pub scanned_at: u64,
    pub reused: bool,
    pub truncated: bool,
}

#[derive(Default)]
pub struct Stage3 {
    pub reports: Vec<RuleReport>,
    pub scan: Option<ScanSummary>,
    pub note: Option<String>,
}

pub fn run_stage3(host: &dyn Host, roots: &ScanRoots, loaded: &LoadedDesign, options: &Stage3Options) -> Stage3 {
    stage3(host, roots, loaded, options)
        .unwrap_or_else(|e| Stage3 { note: Some(js::take(&format!("The code rules did not run: {}", e.message), 300)), ..Stage3::default() })
}

fn stage3(host: &dyn Host, roots: &ScanRoots, loaded: &LoadedDesign, options: &Stage3Options) -> Result<Stage3> {
    let (scan, reused) = if options.fresh {
        let outcome = ensure(host, roots, loaded)?;
        (outcome.scan, outcome.reused)
    } else {
        (stored_scan_for(host, roots), true)
    };
    if scan.is_empty() {
        return Ok(Stage3 { note: Some("No code scan yet: design refresh scans the code and turns the code rules on.".into()), ..Stage3::default() });
    }
    let (endpoints, known) = host.endpoints(&roots.project_id, host.now());
    let model = loaded.model().to_scan();
    let shots: Vec<ShotRef> = live_shots(host, &roots.project_id).into_iter().map(|s| ShotRef { screen: s.screen, state: s.state }).collect();
    let only = options.only.filter(|o| !o.is_empty());
    let mut reports = run_code_checks(&CodeChecksInput {
        model: &model,
        scan: &scan,
        endpoints: &endpoints,
        endpoints_known: known,
        claimed: &options.claimed,
        shots: &shots,
        only,
    });
    // the brand against what the code already holds (a stage 1 rule that needs the scan)
    reports.extend(brand_scan_report(loaded.brand.as_ref(), &scan, loaded.manifest.as_ref(), &|v| only.is_none_or(|o| belongs_to(&v.at, o))));
    if options.fresh {
        if !options.lint.is_empty() {
            reports.extend(lint_screens(&roots.root, &model, &scan, &options.lint, Some(&options.claimed)));
        }
        // CSS variables used but declared nowhere: only when the whole design is looked at
        if only.is_none() {
            let started = Instant::now();
            let listing = list_scan_files(&roots.root, host.scan_budget().max_files, &|| started.elapsed().as_millis() > 10_000, &[]);
            let styles: Vec<String> = listing.files.iter().filter(|f| f.kind == FileKind::Style).map(|f| f.path.clone()).collect();
            for r in undeclared_token_reports(&roots.root, &model, &styles) {
                match reports.iter_mut().find(|x| x.id == r.id && x.severity == r.severity) {
                    Some(own) => own.violations.extend(r.violations),
                    None => reports.push(r),
                }
            }
        }
    }
    let truncated = scan.coverage.as_ref().is_some_and(|c| c.truncated);
    Ok(Stage3 { reports, scan: Some(ScanSummary { scanned_at: scan.scanned_at, reused, truncated }), note: None })
}
