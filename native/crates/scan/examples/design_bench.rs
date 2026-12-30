//! Times of the design scan over a real project, the same operations as the TypeScript benchmark. Needs
//! `/golden/scan-design` and `/data/sample-code`. Median of five after one warm-up run.
use gora_scan::design::code_checks::{CodeChecksInput, ShotRef, lint_screens, run_code_checks, undeclared_token_reports};
use gora_scan::design::context::ScanBudget;
use gora_scan::design::css::{CssFile, CssTokenOptions, check_css_tokens};
use gora_scan::design::extract::{ExtractInput, ExtractOptions, Stages, plan_extract, rematch_routes};
use gora_scan::design::facts::EndpointFact;
use gora_scan::design::lint::{LintFile, LintOptions, lint_design_code};
use gora_scan::design::model::DesignModel;
use gora_scan::design::scan::{DesignScanInput, current_fingerprint, run_design_scan};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;
use std::hint::black_box;
use std::time::Instant;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    design_hash: String,
    endpoints: Vec<EndpointFact>,
    claimed: Vec<String>,
    shots: Vec<ShotRef>,
    styles: Vec<String>,
    model: Value,
}

#[derive(Deserialize)]
struct Group {
    paths: Vec<String>,
}

#[derive(Deserialize)]
struct SampleLint {
    lint: Vec<Group>,
    styles: Vec<Group>,
}

fn median<T>(what: &str, mut f: impl FnMut() -> T) -> T {
    black_box(f());
    let mut times = Vec::new();
    let mut last = None;
    for _ in 0..5 {
        let t = Instant::now();
        let out = black_box(f());
        times.push(t.elapsed().as_secs_f64() * 1000.0);
        last = Some(out);
    }
    times.sort_by(f64::total_cmp);
    println!("BENCH {what} median {:.1} ms, min {:.1} max {:.1}", times[2], times[0], times[4]);
    last.expect("five runs")
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let case: Case = serde_json::from_str(&std::fs::read_to_string("/golden/scan-design/cases/sample.json")?)?;
    let sets: SampleLint = serde_json::from_str(&std::fs::read_to_string("/golden/scan-design/lint-sample.json")?)?;
    let model: DesignModel = serde_json::from_value(case.model.clone())?;
    let budget = ScanBudget { budget_ms: 600_000, ..ScanBudget::default() };
    let input = DesignScanInput {
        root: "/data/sample-code".into(),
        branch: Some("main".into()),
        model: model.clone(),
        endpoints: case.endpoints.clone(),
        endpoints_known: true,
        design_hash: case.design_hash.clone(),
        now_ms: Some(1000),
        budget,
        exclude_dirs: Vec::new(),
    };
    println!("BENCH endpoints {} screens {} threads {}", case.endpoints.len(), model.screens.len(), std::thread::available_parallelism()?);
    let run = median("scan", || run_design_scan(&input)).map_err(std::io::Error::other)?;
    let scan = &run.scan;
    println!(
        "BENCH scanned {} routes {} tokens {} components {} bindings {} drift {}",
        scan.coverage.as_ref().map_or(0, |c| c.files_scanned),
        scan.routes.len(),
        scan.tokens.len(),
        scan.components.len(),
        scan.bindings.len(),
        scan.drift.len()
    );
    median("fingerprint", || current_fingerprint(&input));
    let routes = rematch_routes(&scan.routes, &model.screens);
    let options = ExtractOptions::default();
    let stages: Stages = serde_json::from_str(r#"{"brand":"none","ux":"none"}"#)?;
    median("plan", || {
        let plan = plan_extract(&ExtractInput { routes: &routes, tokens: &scan.tokens, components: &scan.components, bindings: &scan.bindings, model: &model, stages, options: &options });
        serde_json::to_string(&plan).map(|s| s.len()).unwrap_or(0)
    });
    let keys: Vec<String> = model.screens.iter().map(|s| s.key.clone()).collect();
    let claimed: HashSet<String> = case.claimed.iter().cloned().collect();
    median("code-checks", || {
        run_code_checks(&CodeChecksInput { model: &model, scan, endpoints: &case.endpoints, endpoints_known: true, claimed: &claimed, shots: &case.shots, only: None })
    });
    median("lint-screens", || lint_screens("/data/sample-code", &model, scan, &keys, Some(&claimed)));
    median("undeclared-tokens", || undeclared_token_reports("/data/sample-code", &model, &case.styles));

    let load = |g: &Group| -> Vec<(String, String)> {
        g.paths.iter().map(|p| (p.clone(), String::from_utf8_lossy(&std::fs::read(format!("/data/sample-code/{p}")).unwrap_or_default()).into_owned())).collect()
    };
    let groups: Vec<Vec<(String, String)>> = sets.lint.iter().map(|g| load(g).into_iter().map(|(p, c)| (p, gora_jsval::js_take(&c, 200_000).to_owned())).collect()).collect();
    println!("BENCH lint files {} chars {}", groups.iter().map(Vec::len).sum::<usize>(), groups.iter().flatten().map(|f| f.1.encode_utf16().count()).sum::<usize>());
    let lint_options = LintOptions { checks: None, accent_names: vec!["accent".into(), "primary".into(), "brand".into()] };
    median("lint", || {
        groups.iter().map(|g| lint_design_code(&g.iter().map(|(path, content)| LintFile { path, content }).collect::<Vec<_>>(), &lint_options).len()).sum::<usize>()
    });
    let css: Vec<Vec<(String, String)>> = sets.styles.iter().map(load).collect();
    let tokens = model.brand_tokens();
    println!("BENCH css files {} chars {}", css.iter().map(Vec::len).sum::<usize>(), css.iter().flatten().map(|f| f.1.encode_utf16().count()).sum::<usize>());
    median("css-tokens", || {
        css.iter()
            .map(|g| {
                let files: Vec<CssFile> = g.iter().map(|(path, content)| CssFile { path, content }).collect();
                let claimed = [g[0].0.clone()];
                check_css_tokens(&files, &tokens, &CssTokenOptions { checks: None, claimed_files: Some(&claimed) }).findings.len()
            })
            .sum::<usize>()
    });
    Ok(())
}
