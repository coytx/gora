//! Parity with the TypeScript extractor: `/golden/structure-scan` holds the inputs of the old tests, broken files and two
//! real projects with what the original code answered. Skipped when the folder is absent.
use gora_jsval::stringify;
use gora_scan::mini_yaml::parse_yaml;
use gora_scan::units::{DetectFs, DirEntry};
use gora_scan::{ExtractOptions, ExtractResult, MemFs, NodeDetectFs, NodeFs, ProjectExtractOptions, UnitTexts, detect_units, extract_project, extract_structure};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const GOLDEN: &str = "/golden/structure-scan";

struct NoEnv(NodeDetectFs);

impl DetectFs for NoEnv {
    fn read_text(&self, rel: &str) -> Option<String> {
        let env = rel.rsplit('/').next().is_some_and(|n| n.starts_with(".env"));
        if env { None } else { self.0.read_text(rel) }
    }
    fn list_dir(&self, rel: &str) -> Option<Vec<DirEntry>> {
        self.0.list_dir(rel)
    }
}

fn golden_files(real: bool) -> Option<Vec<PathBuf>> {
    let Ok(dir) = std::fs::read_dir(GOLDEN) else {
        eprintln!("skipped: {GOLDEN} is absent");
        return None;
    };
    let mut out: Vec<PathBuf> = dir.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("real-") == real)).collect();
    out.sort();
    Some(out)
}

fn strings(v: &Value) -> Option<Vec<String>> {
    v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_owned)).collect())
}

fn write_tree(case: &Value, name: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("gora-scan-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    for d in strings(&case["dirs"]).unwrap_or_default() {
        std::fs::create_dir_all(root.join(d)).unwrap();
    }
    for f in case["files"].as_array().unwrap() {
        let path = root.join(f[0].as_str().unwrap());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, f[1].as_str().unwrap()).unwrap();
    }
    root
}

/// The path to the first difference, with both values.
fn diff(want: &Value, got: &Value, at: String) -> Option<String> {
    if stringify(want) == stringify(got) {
        return None;
    }
    let short = |v: &Value| stringify(v).chars().take(300).collect::<String>();
    match (want, got) {
        (Value::Object(a), Value::Object(b)) => {
            let ka: Vec<&String> = a.keys().collect();
            let kb: Vec<&String> = b.keys().collect();
            if ka != kb {
                return Some(format!("{at}: keys {ka:?} != {kb:?}\n want {}\n got  {}", short(want), short(got)));
            }
            ka.into_iter().find_map(|k| diff(&a[k], &b[k], format!("{at}.{k}")))
        }
        (Value::Array(a), Value::Array(b)) => {
            if let Some(d) = a.iter().zip(b).enumerate().find_map(|(i, (x, y))| diff(x, y, format!("{at}[{i}]"))) {
                return Some(format!("{d}\n (lengths {} / {})", a.len(), b.len()));
            }
            let extra = if a.len() > b.len() { &a[b.len()] } else { b.get(a.len()).unwrap_or(&Value::Null) };
            Some(format!("{at}: length {} != {}, first extra {}", a.len(), b.len(), short(extra)))
        }
        _ => Some(format!("{at}: want {} got {}", short(want), short(got))),
    }
}

fn result_json(mut r: ExtractResult) -> Value {
    r.duration_ms = 0;
    r.logic.insert("extractedAt".into(), json!(0));
    r.to_json()
}

fn check(want: &Value, got: ExtractResult) -> Option<String> {
    let flag = got.logic_unserialisable;
    let expected = want.get("unserialisable").and_then(Value::as_bool).unwrap_or(false);
    let (mut a, mut b) = (stringify(&want["out"]), stringify(&result_json(got)));
    if expected {
        // the unexpanded call keeps the absolute path, which differs between the two temp folders (never saved)
        let temp = regex::Regex::new(r#"/tmp/[^/"]+/"#).unwrap();
        for s in [&mut a, &mut b] {
            *s = temp.replace_all(s, "ROOT/").into_owned();
        }
    }
    diff(&serde_json::from_str(&a).unwrap(), &serde_json::from_str(&b).unwrap(), "out".into()).or_else(|| (flag != expected).then(|| format!("unserialisable: want {expected} got {flag}")))
}

fn texts(case: &Value) -> UnitTexts {
    let t = |k: &str, fallback: String| case["texts"][k].as_str().map_or(fallback, str::to_owned);
    let en = UnitTexts::english();
    UnitTexts {
        dynamic_routes: t("dynamicRoutes", en.dynamic_routes),
        unrecognised_warning: t("unrecognisedWarning", en.unrecognised_warning),
        no_stack: t("noStack", en.no_stack),
        no_stack_unknown: t("noStackUnknown", en.no_stack_unknown),
    }
}

fn run_case(case: &Value, name: &str) -> Option<String> {
    match case["kind"].as_str().unwrap() {
        "yaml" => diff(&case["out"], &parse_yaml(case["text"].as_str().unwrap()).unwrap_or(Value::Null), "yaml".into()),
        "detect" => {
            let root = write_tree(case, name);
            let got = detect_units(&NodeDetectFs(root.to_string_lossy().into_owned())).to_json();
            let _ = std::fs::remove_dir_all(&root);
            diff(&case["out"], &got, "detect".into())
        }
        kind => {
            let mem = case["mem"].as_str().map(|root| MemFs { root: root.to_owned(), files: case["files"].as_array().unwrap().iter().map(|f| (f[0].as_str().unwrap().to_owned(), f[1].as_str().unwrap().to_owned())).collect() });
            let dir = mem.is_none().then(|| write_tree(case, name));
            let root = mem.as_ref().map_or_else(|| dir.as_ref().unwrap().to_string_lossy().into_owned(), |m| m.root.clone());
            let o = &case["opts"];
            let now = o["now"].as_u64();
            let clock = move || now.unwrap_or(0);
            let mut opts = ExtractOptions::new(&root, match &mem {
                Some(m) => m,
                None => &NodeFs,
            });
            opts.max_files = o["maxFiles"].as_u64().map(|n| n as usize);
            opts.budget_ms = o["budgetMs"].as_u64();
            opts.scope_dirs = strings(&o["scopeDirs"]);
            opts.exclude_dirs = strings(&o["excludeDirs"]).unwrap_or_default();
            opts.primary_dir = o["primaryDir"].as_str().map(str::to_owned);
            opts.clients_only = o["clientsOnly"].as_bool().unwrap_or(false);
            if now.is_some() {
                opts.now = Some(&clock);
            }
            let out = if kind == "project" {
                let mut p = ProjectExtractOptions::new(opts, texts(case));
                p.detect = mem.is_none();
                match extract_project(p).unwrap() {
                    Ok(r) => check(case, r),
                    Err(e) => (case["error"].as_str() != Some(e.as_str())).then(|| format!("error: {e}")),
                }
            } else {
                check(case, extract_structure(&opts).unwrap())
            };
            if let Some(d) = &dir {
                let _ = std::fs::remove_dir_all(d);
            }
            out
        }
    }
}

#[test]
fn old_test_inputs_give_the_same_answers() {
    let Some(files) = golden_files(false) else { return };
    let mut failed = Vec::new();
    for path in &files {
        let case: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let name = path.file_stem().unwrap().to_string_lossy().into_owned();
        if let Some(d) = run_case(&case, &name) {
            failed.push(format!("== {name} [{}] {}\n{d}", case["kind"].as_str().unwrap(), case["name"].as_str().unwrap_or("")));
        }
    }
    eprintln!("compared {} cases, {} differ", files.len(), failed.len());
    for f in failed.iter().take(12) {
        eprintln!("{f}");
    }
    assert!(failed.is_empty(), "{} of {} cases differ", failed.len(), files.len());
}

fn run_real(path: &Path) -> Option<String> {
    let want: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let root = want["root"].as_str().unwrap().to_owned();
    if !Path::new(&root).is_dir() {
        eprintln!("skipped {}: {root} is absent", path.display());
        return None;
    }
    let clock = || 1;
    let mut opts = ExtractOptions::new(&root, &NodeFs);
    opts.budget_ms = Some(600_000);
    opts.now = Some(&clock);
    if want["kind"] == "real-single" {
        return check(&want, extract_structure(&opts).unwrap());
    }
    let detection = detect_units(&NoEnv(NodeDetectFs(root.clone())));
    // the dump keeps only the lengths of compose environment values
    let mut got = detection.to_json();
    for list in ["units", "composeServices"] {
        for s in got[list].as_array_mut().unwrap() {
            for v in s["env"].as_object_mut().unwrap().values_mut() {
                *v = format!("#{}", gora_jsval::js_len(v.as_str().unwrap())).into();
            }
        }
    }
    if let Some(d) = diff(&want["detection"], &got, "detection".into()) {
        return Some(d);
    }
    let key = |k: &str| format!("structure.units.{k}");
    let t = UnitTexts { dynamic_routes: key("dynamicRoutes"), unrecognised_warning: key("unrecognisedWarning"), no_stack: key("noStack"), no_stack_unknown: key("noStackUnknown") };
    let mut p = ProjectExtractOptions::new(opts, t);
    p.detect = false;
    p.detection = Some(detection);
    match extract_project(p).unwrap() {
        Ok(r) => check(&want, r),
        Err(e) => Some(format!("error: {e}")),
    }
}

#[test]
fn real_projects_give_the_same_answers() {
    let Some(files) = golden_files(true) else { return };
    let mut failed = Vec::new();
    for path in &files {
        if let Some(d) = run_real(path) {
            failed.push(format!("== {}\n{d}", path.display()));
        }
    }
    eprintln!("compared {} real dumps, {} differ", files.len(), failed.len());
    for f in &failed {
        eprintln!("{f}");
    }
    assert!(failed.is_empty(), "{} of {} real dumps differ", failed.len(), files.len());
}

/// Real files broken in one place each. The two parsers recover differently, so this only reports how often the answers
/// agree (`GORA_SCAN_SHOW=n` prints the first n differences).
#[test]
fn broken_real_files_report() {
    let Ok(dir) = std::fs::read_dir("/golden/structure-scan-mutants") else {
        eprintln!("skipped: no broken files");
        return;
    };
    let mut files: Vec<PathBuf> = dir.filter_map(|e| e.ok().map(|e| e.path())).collect();
    files.sort();
    let show: usize = 0;
    let (mut items_differ, mut other, mut shown) = (std::collections::BTreeMap::new(), 0, 0);
    let mut total = 0;
    for path in &files {
        let case: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        total += 1;
        let Some(d) = run_case(&case, "mutant") else { continue };
        let op = case["name"].as_str().unwrap().split(' ').next().unwrap().to_owned();
        if d.starts_with("out.items") {
            *items_differ.entry(op).or_insert(0) += 1;
        } else {
            other += 1;
        }
        if shown < show {
            shown += 1;
            eprintln!("== {}\n{d}", case["name"].as_str().unwrap());
        }
    }
    eprintln!("broken files: {total}; items differ in {} {items_differ:?}; only warnings or flows differ in {other}", items_differ.values().sum::<i32>());
}
