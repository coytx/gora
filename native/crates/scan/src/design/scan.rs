//! `scan.ts`: the driver. Runs every extractor over one working copy, matches routes to the design's screens, binds calls,
//! computes the drift and returns the stored contract plus the facts behind it. Read-only; never runs project code.
use super::bindings::bind_calls;
use super::components::extract_components;
use super::context::{ScanBudget, ScanContext, ScanOptions};
use super::drift::{DriftInput, compute_drift};
use super::facts::{EndpointFact, ScanFacts};
use super::files::{fingerprint_of, list_scan_files};
use super::graph::build_import_graph;
use super::js;
use super::matching::match_routes_to_screens;
use super::model::DesignModel;
use super::raw::scan_raw_values;
use super::routes_next::extract_next_routes;
use super::routes_rr::extract_react_router_routes;
use super::states::detect_states;
use super::tokens::extract_tokens;
use super::types::{DesignScan, SCAN_STACKS, ScanCoverage, ScanRawValue, VERSION, limits};
use sha1::{Digest, Sha1};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Bump when an extractor changes what it finds: stored scans made by an older engine are then not reused.
pub const SCAN_ENGINE_VERSION: u32 = 2;

#[derive(Default, Clone)]
pub struct DesignScanInput {
    pub root: String,
    pub branch: Option<String>,
    pub model: DesignModel,
    pub endpoints: Vec<EndpointFact>,
    /// False when the server structure has no code snapshot (request-gone is then never reported).
    pub endpoints_known: bool,
    /// Hash of the design files the drift is computed against (see `design_hash_of`).
    pub design_hash: String,
    /// The time written as `scannedAt`; the clock when absent.
    pub now_ms: Option<u64>,
    pub budget: ScanBudget,
    pub exclude_dirs: Vec<String>,
}

pub struct DesignScanRun {
    pub scan: DesignScan,
    pub facts: ScanFacts,
}

fn sha(text: &str) -> String {
    super::hex(&Sha1::digest(text.as_bytes()))
}

/// Same value = nothing the scan reads has changed: the files, the design and the server's requests.
pub fn composite_fingerprint(files_fingerprint: &str, design_hash: &str, endpoints: &[EndpointFact], endpoints_known: bool) -> String {
    let mut eps: Vec<String> = endpoints.iter().map(|e| format!("{}|{}|{}", e.key, u8::from(e.in_code), u8::from(e.approved))).collect();
    eps.sort_by(|a, b| js::cmp_utf16(a, b));
    let known = u8::from(endpoints_known);
    let text = format!("{SCAN_ENGINE_VERSION}\u{1f}{files_fingerprint}\u{1f}{design_hash}\u{1f}{}\u{1f}{known}", eps.join("\n"));
    sha(&text)[..24].to_owned()
}

/// The fingerprint a scan made right now would carry, without reading files (a listing and a stat per file).
pub fn current_fingerprint(input: &DesignScanInput) -> String {
    let started = Instant::now();
    let budget = input.budget;
    let listing = list_scan_files(&input.root, budget.max_files, &|| started.elapsed().as_millis() >= u128::from(budget.budget_ms), &input.exclude_dirs);
    composite_fingerprint(&fingerprint_of(&listing.files), &input.design_hash, &input.endpoints, input.endpoints_known)
}

/// `files`: `(path, content)` of the design folder.
pub fn design_hash_of(files: &[(String, String)]) -> String {
    let mut sorted: Vec<&(String, String)> = files.iter().collect();
    sorted.sort_by(|a, b| js::cmp_utf16(&a.0, &b.0));
    let text = sorted.iter().map(|f| format!("{}\n{}", f.0, f.1)).collect::<Vec<_>>().join("\u{1e}");
    sha(&text)[..24].to_owned()
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// Keeps the items the format accepts (one malformed path must not lose the whole scan), up to `max`.
fn take<T: Clone>(list: &[T], valid: impl Fn(&T) -> bool, max: usize, dropped: &mut usize) -> Vec<T> {
    let mut out = Vec::new();
    for item in list {
        if !valid(item) {
            *dropped += 1;
        } else if out.len() < max {
            out.push(item.clone());
        }
    }
    out
}

/// Scans on a thread with a deep stack.
pub fn run_design_scan(input: &DesignScanInput) -> Result<DesignScanRun, String> {
    crate::with_deep_stack(|| scan_here(input)).map_err(|e| e.to_string())?
}

fn scan_here(input: &DesignScanInput) -> Result<DesignScanRun, String> {
    let started = Instant::now();
    let model = &input.model;
    let manifest_apps = model.manifest.as_ref().map(|m| m.apps.clone()).unwrap_or_default();
    let ctx = ScanContext::create(&input.root, &ScanOptions { budget: input.budget, manifest_apps, exclude_dirs: input.exclude_dirs.clone() });
    let graph = build_import_graph(&ctx);

    let next = extract_next_routes(&ctx);
    let rr = extract_react_router_routes(&ctx);
    let mut ignored = next.ignored;
    ignored.handlers += rr.ignored.handlers;
    let mut routes = next.routes;
    routes.extend(rr.routes);
    routes.sort_by(|a, b| js::cmp_utf16(&a.app, &b.app).then_with(|| js::cmp_utf16(&a.route, &b.route)).then_with(|| js::cmp_utf16(&a.file, &b.file)));
    if routes.len() > limits::ROUTES {
        routes.truncate(limits::ROUTES);
        ctx.truncate(&format!("More than {} routes: only the first {} are kept", limits::ROUTES, limits::ROUTES));
    }

    let matched = match_routes_to_screens(&routes, &model.screens);
    for r in &mut routes {
        if let Some(k) = matched.get(&r.id) {
            r.screen_key = Some(k.clone());
        }
    }

    let tokens = extract_tokens(&ctx);
    let components = extract_components(&ctx, &graph);
    let raw = scan_raw_values(&ctx);
    let bound = bind_calls(&ctx, &graph, &routes, &input.endpoints, limits::BINDINGS);
    for r in &mut routes {
        if let Some(files) = bound.files.get(&r.id).filter(|f| !f.is_empty()) {
            r.files = Some(files.iter().take(limits::ROUTE_FILES).cloned().collect());
        }
    }
    let states = detect_states(&ctx, &graph, &routes);

    let stacks: Vec<String> =
        SCAN_STACKS.iter().filter(|s| ctx.apps.iter().any(|a| a.stacks.contains(s))).take(limits::STACKS).map(|s| (*s).to_owned()).collect();
    let scanned_apps: Vec<String> = ctx.apps.iter().map(|a| a.id.clone()).collect();
    let (drift, drift_cut) = compute_drift(&DriftInput {
        model,
        routes: &routes,
        tokens: &tokens,
        raw: &raw,
        bindings: &bound.bindings,
        states: &states,
        endpoints: &input.endpoints,
        endpoints_known: input.endpoints_known,
        scanned_apps: &scanned_apps,
    });
    if drift_cut {
        ctx.truncate(&format!("More than {} drift items: the least severe were cut", limits::DRIFT));
    }

    let mut raw_values: Vec<ScanRawValue> = raw.iter().map(|r| ScanRawValue { file: r.file.clone(), colors: r.colors, sizes: r.sizes, spacing: r.spacing }).collect();
    let total = |r: &ScanRawValue| u64::from(r.colors) + u64::from(r.sizes) + u64::from(r.spacing);
    raw_values.sort_by(|a, b| total(b).cmp(&total(a)).then_with(|| js::cmp_utf16(&a.file, &b.file)));
    let mut coverage = ScanCoverage {
        files_scanned: ctx.files_scanned,
        files_skipped: ctx.files_skipped,
        truncated: ctx.truncated(),
        reasons: ctx.reasons().into_iter().take(limits::REASONS).collect(),
        ignored,
        calls: bound.totals,
        fingerprint: Some(composite_fingerprint(&ctx.fingerprint, &input.design_hash, &input.endpoints, input.endpoints_known)),
        duration_ms: started.elapsed().as_millis() as u64,
    };
    if !coverage.is_valid() {
        return Err("The scan does not fit its format: coverage".to_owned());
    }
    let facts = ScanFacts { stacks, routes, tokens, components, raw, bindings: bound.bindings, calls: bound.calls, states, coverage: coverage.clone() };

    let mut dropped = 0;
    let routes = take(&facts.routes, |r| r.is_valid(), limits::ROUTES, &mut dropped);
    let tokens = take(&facts.tokens, |t| t.is_valid(), limits::TOKENS, &mut dropped);
    let components = take(&facts.components, |c| c.is_valid(), limits::COMPONENTS, &mut dropped);
    let kept_raw = take(&raw_values, |r| r.is_valid(), limits::RAW_VALUES, &mut dropped);
    let bindings = take(&facts.bindings, |b| b.is_valid(), limits::BINDINGS, &mut dropped);
    let add_reason = |coverage: &mut ScanCoverage, reason: String| {
        coverage.reasons.push(reason);
        coverage.reasons.truncate(limits::REASONS);
    };
    if raw_values.len() > limits::RAW_VALUES {
        coverage.truncated = true;
        let left = raw_values.len() - limits::RAW_VALUES;
        add_reason(&mut coverage, format!("{left} files with literal values were left out of the list (the most affected are kept)"));
    }
    if dropped > 0 {
        let plural = if dropped == 1 { "" } else { "s" };
        add_reason(&mut coverage, format!("{dropped} item{plural} did not fit the scan format and were left out"));
    }
    let scan = DesignScan {
        version: VERSION,
        scanned_at: input.now_ms.unwrap_or_else(now_ms),
        branch: input.branch.as_deref().filter(|b| !b.is_empty()).map(|b| js::take(b, limits::NAME)),
        stacks: facts.stacks.clone(),
        routes,
        tokens,
        components,
        raw_values: kept_raw,
        bindings,
        drift,
        coverage: Some(coverage),
    };
    if !scan.is_valid() {
        return Err("The scan does not fit its format".to_owned());
    }
    Ok(DesignScanRun { scan, facts })
}
