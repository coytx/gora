//! Screen extraction, drift and call binding on synthetic inputs, against the original (`/golden/scan-design/extra.json`).
use gora_scan::design::answers;
use gora_scan::design::bindings::bind_calls;
use gora_scan::design::context::{ScanContext, ScanOptions};
use gora_scan::design::drift::{DriftInput, compute_drift};
use gora_scan::design::extract::{ExtractInput, ExtractOptions, Stages, plan_extract};
use gora_scan::design::facts::{EndpointFact, RawFact, StateHints};
use gora_scan::design::graph::build_import_graph;
use gora_scan::design::model::DesignModel;
use gora_scan::design::types::{ScanBinding, ScanComponent, ScanRoute, ScanToken};
use serde::Deserialize;

#[derive(Deserialize)]
struct Facts {
    routes: Vec<ScanRoute>,
    tokens: Vec<ScanToken>,
    components: Vec<ScanComponent>,
    bindings: Vec<ScanBinding>,
}

#[derive(Deserialize)]
struct Extract {
    facts: Facts,
    model: DesignModel,
    stages: Stages,
    options: ExtractOptions,
    plan: String,
    answer: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Drift {
    model: DesignModel,
    routes: Vec<ScanRoute>,
    tokens: Vec<ScanToken>,
    raw: Vec<RawFact>,
    bindings: Vec<ScanBinding>,
    states: Vec<(String, StateHints)>,
    endpoints: Vec<EndpointFact>,
    endpoints_known: bool,
    scanned_apps: Vec<String>,
    out: String,
    truncated: bool,
}

#[derive(Deserialize)]
struct Bind {
    fixture: String,
    routes: Vec<ScanRoute>,
    endpoints: Vec<EndpointFact>,
    max: usize,
    bindings: String,
    calls: String,
    totals: String,
    files: Vec<(String, Vec<String>)>,
    truncated: bool,
}

#[derive(Deserialize)]
struct Cases {
    extract: Vec<Extract>,
    drift: Vec<Drift>,
    bind: Vec<Bind>,
}

fn cases() -> Option<Cases> {
    let Ok(text) = std::fs::read_to_string("/golden/scan-design/extra.json") else {
        println!("skipped: no /golden/scan-design/extra.json");
        return None;
    };
    Some(serde_json::from_str(&text).expect("golden format"))
}

fn json<T: serde::Serialize>(v: &T) -> String {
    gora_jsval::stringify(&serde_json::to_value(v).expect("serializable"))
}

fn finish(name: &str, compared: usize, differ: Vec<(String, String, String)>) {
    println!("{name}: compared {compared}, differ {}", differ.len());
    for (what, got, want) in differ.iter().take(8) {
        let at = got.bytes().zip(want.bytes()).position(|(a, b)| a != b).unwrap_or(got.len().min(want.len()));
        let cut = |s: &str| s[s.floor_char_boundary(at.saturating_sub(200))..s.floor_char_boundary((at + 200).min(s.len()))].to_owned();
        println!("-- {what} (at {at})\n   rust: {}\n   ts  : {}", cut(got), cut(want));
    }
    assert!(differ.is_empty(), "{name}: {} differences", differ.len());
}

#[test]
fn extraction_plans_match() {
    let Some(c) = cases() else { return };
    let (mut compared, mut differ) = (0, Vec::new());
    for (i, x) in c.extract.iter().enumerate() {
        let plan = plan_extract(&ExtractInput {
            routes: &x.facts.routes,
            tokens: &x.facts.tokens,
            components: &x.facts.components,
            bindings: &x.facts.bindings,
            model: &x.model,
            stages: x.stages,
            options: &x.options,
        });
        for (what, got, want) in [("plan", json(&plan), &x.plan), ("answer", json(&answers::extract_answer(&plan, None)), &x.answer)] {
            compared += 1;
            if &got != want {
                differ.push((format!("{what} {i}"), got, want.clone()));
            }
        }
    }
    finish("synthetic extraction", compared, differ);
}

#[test]
fn drift_lists_match() {
    let Some(c) = cases() else { return };
    let (mut compared, mut differ) = (0, Vec::new());
    for (i, x) in c.drift.iter().enumerate() {
        let (drift, truncated) = compute_drift(&DriftInput {
            model: &x.model,
            routes: &x.routes,
            tokens: &x.tokens,
            raw: &x.raw,
            bindings: &x.bindings,
            states: &x.states,
            endpoints: &x.endpoints,
            endpoints_known: x.endpoints_known,
            scanned_apps: &x.scanned_apps,
        });
        compared += 1;
        let got = json(&drift);
        if got != x.out || truncated != x.truncated {
            differ.push((format!("drift {i}"), got, x.out.clone()));
        }
    }
    finish("synthetic drift", compared, differ);
}

#[test]
fn call_bindings_match() {
    let Some(c) = cases() else { return };
    let (mut compared, mut differ) = (0, Vec::new());
    for x in &c.bind {
        let ctx = ScanContext::create(&format!("/golden/scan-design/fixtures/{}", x.fixture), &ScanOptions::default());
        let out = bind_calls(&ctx, &build_import_graph(&ctx), &x.routes, &x.endpoints, x.max);
        let mut files: Vec<(String, Vec<String>)> = out.files.into_iter().collect();
        files.sort();
        let mut want_files = x.files.clone();
        want_files.sort();
        let truncated = ctx.truncated().to_string();
        for (what, got, want) in [
            ("bindings", json(&out.bindings), x.bindings.clone()),
            ("calls", json(&out.calls), x.calls.clone()),
            ("totals", json(&out.totals), x.totals.clone()),
            ("files", json(&files), json(&want_files)),
            ("truncated", truncated, x.truncated.to_string()),
        ] {
            compared += 1;
            if got != want {
                differ.push((format!("{what} of {} (max {})", x.fixture, x.max), got, want));
            }
        }
    }
    finish("call bindings", compared, differ);
}
