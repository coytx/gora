//! The design scan against dumps of the original TypeScript (`/golden/scan-design`); skipped when they are absent.
use gora_scan::design::code_checks::{CodeChecksInput, ShotRef, lint_screens, run_code_checks, undeclared_token_reports};
use gora_scan::design::colors::{color_delta, parse_color, same_color, to_hex};
use gora_scan::design::css::{CssFile, CssTokenOptions, check_css_tokens};
use gora_scan::design::extract::{ExtractInput, ExtractOptions, LoadedFiles, Stages, apply_adoption, plan_extract, rematch_routes};
use gora_scan::design::facts::EndpointFact;
use gora_scan::design::lint::{LintFile, LintOptions, lint_design_code};
use gora_scan::design::model::DesignModel;
use gora_scan::design::scan::{DesignScanInput, design_hash_of, run_design_scan};
use gora_scan::design::{answers, model};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;

const GOLDEN: &str = "/golden/scan-design";

#[derive(Deserialize)]
struct Plan {
    stages: Stages,
    options: ExtractOptions,
    plan: String,
    answer: String,
}

#[derive(Deserialize)]
struct Adopt {
    first: String,
    second: String,
    answer: String,
    written: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    root: String,
    design_hash: String,
    endpoints: Vec<EndpointFact>,
    claimed: Vec<String>,
    shots: Vec<ShotRef>,
    styles: Vec<String>,
    model: Value,
    files: Vec<(String, String)>,
    scan: String,
    facts: String,
    refresh_answer: String,
    plans: Vec<Plan>,
    adopt: Adopt,
    checks: String,
    only: String,
    checks_only: String,
    lint: String,
    undeclared: String,
}

fn read<T: serde::de::DeserializeOwned>(path: &str) -> Option<T> {
    let text = std::fs::read_to_string(path).ok()?;
    Some(serde_json::from_str(&text).unwrap_or_else(|e| panic!("{path}: {e}")))
}

fn json<T: serde::Serialize>(v: &T) -> String {
    gora_jsval::stringify(&serde_json::to_value(v).expect("serializable"))
}

#[derive(Default)]
struct Report {
    compared: usize,
    differ: Vec<String>,
}

impl Report {
    fn same(&mut self, what: &str, got: &str, want: &str) {
        self.compared += 1;
        if got == want {
            return;
        }
        let at = got.bytes().zip(want.bytes()).position(|(a, b)| a != b).unwrap_or(got.len().min(want.len()));
        let window = |s: &str| {
            let a = s.floor_char_boundary(at.saturating_sub(160));
            let b = s.floor_char_boundary((at + 200).min(s.len()));
            s[a..b].to_owned()
        };
        self.differ.push(format!("{what} (lengths {} / {}, at {at})\n   rust: {}\n   ts  : {}", got.len(), want.len(), window(got), window(want)));
    }
    fn finish(self, name: &str) {
        println!("{name}: compared {}, differ {}", self.compared, self.differ.len());
        for d in self.differ.iter().take(25) {
            println!("-- {d}");
        }
        assert!(self.differ.is_empty(), "{} of {} differ", self.differ.len(), self.compared);
    }
}

fn temp(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("sd-{}-{tag}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn copy_tree(from: &Path, to: &Path) {
    let Ok(entries) = std::fs::read_dir(from) else { return };
    std::fs::create_dir_all(to).expect("dir");
    for e in entries.flatten() {
        let (src, dst) = (e.path(), to.join(e.file_name()));
        if src.is_dir() { copy_tree(&src, &dst) } else { std::fs::copy(&src, &dst).map(|_| ()).expect("copy") }
    }
}

fn run_case(c: &Case, report: &mut Report) {
    let name = &c.name;
    let model: DesignModel = serde_json::from_value(c.model.clone()).expect("model");
    report.same(&format!("{name}: design hash"), &design_hash_of(&c.files), &c.design_hash);
    let input = DesignScanInput {
        root: c.root.clone(),
        branch: Some("main".into()),
        model: model.clone(),
        endpoints: c.endpoints.clone(),
        endpoints_known: true,
        design_hash: c.design_hash.clone(),
        now_ms: Some(1000),
        // the dump ran with a frozen clock, so its budget never expired
        budget: gora_scan::design::context::ScanBudget { budget_ms: 600_000, ..Default::default() },
        exclude_dirs: vec![],
    };
    let mut run = run_design_scan(&input).expect("scan");
    if let Some(cov) = &mut run.scan.coverage {
        cov.duration_ms = 0;
    }
    run.facts.coverage.duration_ms = 0;
    let scan = &run.scan;
    // section by section first, so a difference names its part
    let want: Value = serde_json::from_str(&c.scan).expect("scan");
    let got = serde_json::to_value(scan).expect("scan");
    for key in ["stacks", "routes", "tokens", "components", "rawValues", "bindings", "drift", "coverage"] {
        report.same(&format!("{name}: scan.{key}"), &gora_jsval::stringify(&got[key]), &gora_jsval::stringify(&want[key]));
    }
    report.same(&format!("{name}: scan"), &json(scan), &c.scan);
    report.same(&format!("{name}: facts"), &json(&run.facts), &c.facts);
    report.same(&format!("{name}: refresh answer"), &json(&answers::refresh_answer(scan, false)), &c.refresh_answer);

    let routes = rematch_routes(&scan.routes, &model.screens);
    let plan_of = |p: &Plan| {
        plan_extract(&ExtractInput {
            routes: &routes,
            tokens: &scan.tokens,
            components: &scan.components,
            bindings: &scan.bindings,
            model: &model,
            stages: p.stages,
            options: &p.options,
        })
    };
    for (i, p) in c.plans.iter().enumerate() {
        let plan = plan_of(p);
        report.same(&format!("{name}: plan {i}"), &json(&plan), &p.plan);
        report.same(&format!("{name}: plan answer {i}"), &json(&answers::extract_answer(&plan, None)), &p.answer);
    }

    let plan = plan_of(&c.plans[0]);
    let target = temp(name);
    copy_tree(&Path::new(&c.root).join(model::DESIGN_DIR).join("components"), &target.join(model::DESIGN_DIR).join("components"));
    copy_tree(&Path::new(&c.root).join(model::DESIGN_DIR).join("screens"), &target.join(model::DESIGN_DIR).join("screens"));
    copy_tree(&Path::new(&c.root).join(model::DESIGN_DIR).join("journeys"), &target.join(model::DESIGN_DIR).join("journeys"));
    for f in ["brand.json", "design.json"] {
        let from = Path::new(&c.root).join(model::DESIGN_DIR).join(f);
        if from.exists() {
            std::fs::create_dir_all(target.join(model::DESIGN_DIR)).expect("dir");
            std::fs::copy(from, target.join(model::DESIGN_DIR).join(f)).expect("copy");
        }
    }
    let loaded = LoadedFiles { files: c.files.clone(), brand: model.brand.clone() };
    let root = target.to_str().expect("utf8");
    let first = apply_adoption(root, &plan, &loaded);
    let second = apply_adoption(root, &plan, &loaded);
    report.same(&format!("{name}: adopt"), &json(&first), &c.adopt.first);
    report.same(&format!("{name}: adopt again"), &json(&second), &c.adopt.second);
    report.same(&format!("{name}: adopt answer"), &json(&answers::extract_answer(&plan, Some(&first))), &c.adopt.answer);
    let mut paths: Vec<&String> = c.adopt.written.keys().collect();
    paths.sort();
    for path in paths {
        let got = std::fs::read_to_string(target.join(path)).unwrap_or_else(|e| e.to_string());
        report.same(&format!("{name}: file {path}"), &got, &c.adopt.written[path]);
    }
    let _ = std::fs::remove_dir_all(&target);

    let claimed: HashSet<String> = c.claimed.iter().cloned().collect();
    let mut checks = CodeChecksInput { model: &model, scan, endpoints: &c.endpoints, endpoints_known: true, claimed: &claimed, shots: &c.shots, only: None };
    report.same(&format!("{name}: code checks"), &json(&run_code_checks(&checks)), &c.checks);
    checks.only = Some(&c.only);
    report.same(&format!("{name}: code checks of one"), &json(&run_code_checks(&checks)), &c.checks_only);
    let keys: Vec<String> = model.screens.iter().map(|s| s.key.clone()).collect();
    report.same(&format!("{name}: lint"), &json(&lint_screens(&c.root, &model, scan, &keys, Some(&claimed))), &c.lint);
    report.same(&format!("{name}: undeclared tokens"), &json(&undeclared_token_reports(&c.root, &model, &c.styles)), &c.undeclared);
}

#[test]
fn scan_cases_match_the_original() {
    let Ok(entries) = std::fs::read_dir(format!("{GOLDEN}/cases")) else {
        eprintln!("skipped: no golden folder {GOLDEN}");
        return;
    };
    let mut paths: Vec<_> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    let mut report = Report::default();
    let only = std::env::var("CASE").ok();
    for p in &paths {
        let c: Case = read(p.to_str().expect("utf8")).expect("case");
        if only.as_deref().is_none_or(|o| o == c.name) {
            run_case(&c, &mut report);
        }
    }
    report.finish(&format!("{} cases", paths.len()));
}

#[derive(Deserialize)]
struct Group {
    paths: Vec<String>,
    out: String,
}

#[derive(Deserialize)]
struct SampleLint {
    lint: Vec<Group>,
    styles: Vec<Group>,
    tokens: Value,
}

#[test]
fn lint_and_css_over_a_real_project_match() {
    let Some(g) = read::<SampleLint>(&format!("{GOLDEN}/lint-sample.json")) else {
        eprintln!("skipped: no golden");
        return;
    };
    let load = |paths: &[String]| -> Vec<(String, String)> { paths.iter().map(|p| (p.clone(), String::from_utf8_lossy(&std::fs::read(format!("/data/sample-code/{p}")).unwrap_or_default()).into_owned())).collect() };
    let mut report = Report::default();
    for (i, group) in g.lint.iter().enumerate() {
        let texts: Vec<(String, String)> = load(&group.paths).into_iter().map(|(p, c)| (p, gora_jsval::js_take(&c, 200_000).to_owned())).collect();
        let files: Vec<LintFile> = texts.iter().map(|(path, content)| LintFile { path, content }).collect();
        let out = lint_design_code(&files, &LintOptions { checks: None, accent_names: vec!["accent".into(), "primary".into(), "brand".into()] });
        report.same(&format!("lint group {i} {:?}", group.paths), &json(&out), &group.out);
    }
    let brand = serde_json::json!({ "brand": { "tokens": g.tokens } });
    let tokens = serde_json::from_value::<DesignModel>(brand).expect("model").brand_tokens();
    for (i, group) in g.styles.iter().enumerate() {
        let texts = load(&group.paths);
        let files: Vec<CssFile> = texts.iter().map(|(path, content)| CssFile { path, content }).collect();
        let claimed = [group.paths[0].clone()];
        let out = check_css_tokens(&files, &tokens, &CssTokenOptions { checks: None, claimed_files: Some(&claimed) });
        report.same(&format!("css group {i} {:?}", group.paths), &json(&out.findings), &group.out);
    }
    report.finish("real project lint and css");
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hostile {
    path: String,
    content: String,
    out: String,
    all: String,
    accent_max0: String,
}

#[test]
fn hand_made_lint_inputs_match() {
    let Some(list) = read::<Vec<Hostile>>(&format!("{GOLDEN}/lint-hostile.json")) else {
        eprintln!("skipped: no golden");
        return;
    };
    let mut report = Report::default();
    let all: Vec<LintFile> = list.iter().map(|h| LintFile { path: &h.path, content: &h.content }).collect();
    for h in &list {
        let one = [LintFile { path: &h.path, content: &h.content }];
        report.same(&format!("{} alone", h.path), &json(&lint_design_code(&one, &LintOptions::default())), &h.out);
        report.same(&format!("{} all", h.path), &json(&lint_design_code(&all, &LintOptions::default())), &h.all);
        let primary = LintOptions { checks: None, accent_names: vec!["primary".into()] };
        report.same(&format!("{} primary", h.path), &json(&lint_design_code(&one, &primary)), &h.accent_max0);
    }
    report.finish("hand-made lint");
}

#[derive(Deserialize)]
struct Color {
    v: String,
    hex: Option<String>,
    rgba: Option<[f64; 4]>,
    plain: Option<String>,
    next: String,
    delta: Option<f64>,
    same: Option<bool>,
}

#[test]
fn colours_match() {
    let Some(list) = read::<Vec<Color>>(&format!("{GOLDEN}/colors.json")) else {
        eprintln!("skipped: no golden");
        return;
    };
    let mut report = Report::default();
    for c in &list {
        let got = parse_color(&c.v, true);
        report.same(&format!("hex {}", c.v), &format!("{:?}", got.as_ref().map(to_hex)), &format!("{:?}", c.hex));
        report.same(&format!("rgba {}", c.v), &json(&got.as_ref().map(|x| [x.r, x.g, x.b, x.a])), &json(&c.rgba));
        report.same(&format!("plain {}", c.v), &format!("{:?}", parse_color(&c.v, false).as_ref().map(to_hex)), &format!("{:?}", c.plain));
        let next = parse_color(&c.next, true);
        report.same(&format!("delta {}", c.v), &json(&got.zip(next).map(|(a, b)| color_delta(&a, &b))), &json(&c.delta));
        report.same(&format!("same {}", c.v), &same_color(&c.v, &c.next, true).to_string(), &c.same.unwrap_or(false).to_string());
    }
    report.finish("colours");
}
