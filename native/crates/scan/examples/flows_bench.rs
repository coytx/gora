//! `flows_bench <golden view case> <catalogs.json> <code root>`: median of 5, after one warm-up run.
use gora_scan::structure::gaps::{mask, store};
use gora_scan::structure::i18n::Catalog;
use gora_scan::structure::view::{ProjectState, Stored};
use gora_scan::units::{DetectFs, DirEntry};
use gora_scan::{ExtractOptions, NodeDetectFs, NodeFs, ProjectExtractOptions, UnitTexts, detect_units, extract_project};
use serde_json::Value;
use std::hint::black_box;
use std::time::Instant;

fn time(what: &str, mut f: impl FnMut()) {
    f();
    let mut ms: Vec<f64> = (0..5)
        .map(|_| {
            let t = Instant::now();
            f();
            t.elapsed().as_secs_f64() * 1000.0
        })
        .collect();
    ms.sort_by(f64::total_cmp);
    println!("{what}\t{:.3}", ms[2]);
}

fn files(dir: &std::path::Path, out: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let lower = name.to_lowercase();
        if name.starts_with('.') || ["node_modules", "env", "secret", "credential", "key"].iter().any(|w| lower.contains(w)) {
            continue;
        }
        let Ok(kind) = e.file_type() else { continue };
        let path = e.path().to_string_lossy().into_owned();
        if kind.is_dir() {
            files(&e.path(), out);
        } else if path.ends_with(".ts") || path.ends_with(".tsx") {
            out.push(path);
        }
    }
}

/// `.env` files of the project are not read, as in `bench.rs`.
struct NoEnv(NodeDetectFs);

impl DetectFs for NoEnv {
    fn read_text(&self, rel: &str) -> Option<String> {
        if rel.rsplit('/').next().is_some_and(|n| n.starts_with(".env")) { None } else { self.0.read_text(rel) }
    }
    fn list_dir(&self, rel: &str) -> Option<Vec<DirEntry>> {
        self.0.list_dir(rel)
    }
}

fn extraction(root: &str) {
    println!("load\t{}", std::fs::read_to_string("/proc/loadavg").unwrap_or_default().trim());
    time("extract project", || {
        let detection = detect_units(&NoEnv(NodeDetectFs(root.to_owned())));
        let mut options = ExtractOptions::new(root, &NodeFs);
        options.budget_ms = Some(600_000);
        let mut p = ProjectExtractOptions::new(options, UnitTexts::english());
        p.detect = false;
        p.detection = Some(detection);
        match extract_project(p) {
            Ok(Ok(r)) => println!("items\t{}\tflows\t{}\ttruncated\t{}", r.items.len(), r.logic.get("flows").and_then(Value::as_array).map_or(0, Vec::len), r.truncated),
            _ => println!("extraction failed"),
        }
    });
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let [mode, root] = args.as_slice()
        && mode == "extract"
    {
        extraction(root);
        return Ok(());
    }
    let [case, catalogs, gaps] = args.as_slice() else { return Err("usage: flows_bench <case> <catalogs> <gaps-session>".into()) };
    let case: Value = serde_json::from_str(&std::fs::read_to_string(case)?)?;
    let catalogs: Value = serde_json::from_str(&std::fs::read_to_string(catalogs)?)?;
    let gaps: Value = serde_json::from_str(&std::fs::read_to_string(gaps)?)?;
    let t = Catalog::from_json(&catalogs["ru"].to_string()).ok_or("catalog")?;
    let v = &case["stored"];
    let get = |k: &str| v.get(k).and_then(Value::as_str);
    let overlays = v["overlays"].as_array().map(|a| a.iter().filter_map(|p| Some((p[0].as_str()?, p[1].as_str()?))).collect()).unwrap_or_default();
    let stored = Stored {
        source: get("source").unwrap_or("main"),
        mode: get("mode"),
        plan: get("plan"),
        snapshot: get("snapshot"),
        logic: get("logic"),
        code_index: get("codeIndex"),
        overlays,
        reported: get("reported"),
        claims: get("claims"),
        groups: get("groups"),
        notes: get("notes"),
        processes: get("processes"),
    };
    let now = case["now"].as_f64().ok_or("now")?;
    let active = |c: &str| case["active"].as_array().is_some_and(|a| a.iter().any(|x| x.as_str() == Some(c)));
    let key = case["flowKeys"][0].as_str().ok_or("key")?;

    println!("load\t{}", std::fs::read_to_string("/proc/loadavg").unwrap_or_default().trim());
    time("JSON.parse part only", || {
        for raw in [stored.snapshot, stored.logic, stored.plan, stored.notes].into_iter().flatten().chain(stored.overlays.iter().map(|o| o.1)) {
            black_box(gora_scan::structure::schema::parse_json(raw));
        }
    });
    time("parse stored layers", || {
        black_box(ProjectState::parse(&stored));
    });
    let state = ProjectState::parse(&stored);
    let view = state.view(now, &active);
    time("view from strings", || {
        black_box(ProjectState::parse(&stored).view(now, &active));
    });
    time("view from parsed layers", || {
        black_box(state.view(now, &active));
    });
    time("flow view from strings", || {
        let s = ProjectState::parse(&stored);
        let view = s.query_view(now, &active);
        black_box(s.flow_view(&view, key, now));
    });
    time("flow view, view at hand", || {
        black_box(state.flow_view(&view, key, now));
    });
    time("map from strings", || {
        let s = ProjectState::parse(&stored);
        let view = s.query_view(now, &active);
        black_box(s.map(&view));
    });
    time("processes from strings", || {
        let s = ProjectState::parse(&stored);
        let view = s.query_view(now, &active);
        black_box(s.process_views(&view, false, now, &t));
    });
    time("processes, view at hand", || {
        black_box(state.process_views(&view, false, now, &t));
    });
    time("view to JSON", || {
        black_box(gora_jsval::stringify(&Value::Object(view.clone())));
    });

    let mut list = Vec::new();
    files(std::path::Path::new("/data/sample-code"), &mut list);
    list.sort();
    list.truncate(600);
    let texts: Vec<String> = list.iter().filter_map(|f| std::fs::read_to_string(f).ok()).collect();
    println!("masked files\t{}\tlines\t{}", texts.len(), texts.iter().map(|t| t.split('\n').count()).sum::<usize>());
    time("normalize signatures", || {
        for text in &texts {
            for line in text.split('\n') {
                black_box(mask::normalize_signature(line));
            }
        }
    });
    let op = gaps["ops"][0].as_object().ok_or("op")?;
    let items: Vec<_> = op["items"].as_array().ok_or("items")?.iter().filter_map(Value::as_object).collect();
    let input = store::SyncInput { project_id: "proj-a", project_name: "Alpha", roots: &["/data/sample-code"], now };
    time("scanner gaps sync", || {
        let mut s = store::load(None);
        black_box(store::sync(&mut s, &input, &items).map(|o| o.patterns).ok());
    });
    let full = gaps["final"].as_str();
    time("scanner gaps list", || {
        black_box(store::list_gaps(&store::load(full), None));
    });
    Ok(())
}
