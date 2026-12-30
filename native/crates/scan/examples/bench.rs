//! Times the scan on real trees: one warm-up, then the median of five. `bench <root>...`
use gora_scan::ast::{ScriptKind, parse};
use gora_scan::units::{DetectFs, DirEntry};
use gora_scan::walk::walk_root;
use gora_scan::{ExtractOptions, NodeDetectFs, NodeFs, ProjectExtractOptions, UnitTexts, detect_units, extract_project, extract_structure};
use std::time::Instant;

struct NoEnv(NodeDetectFs);

impl DetectFs for NoEnv {
    fn read_text(&self, rel: &str) -> Option<String> {
        if rel.rsplit('/').next().is_some_and(|n| n.starts_with(".env")) { None } else { self.0.read_text(rel) }
    }
    fn list_dir(&self, rel: &str) -> Option<Vec<DirEntry>> {
        self.0.list_dir(rel)
    }
}

fn median(label: &str, mut f: impl FnMut() -> usize) {
    f();
    let mut times = Vec::new();
    let mut size = 0;
    for _ in 0..5 {
        let t = Instant::now();
        size = f();
        times.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    times.sort_by(f64::total_cmp);
    println!("{label}: median {:.0} ms (min {:.0}, max {:.0}), size {size}", times[2], times[0], times[4]);
}

fn options(root: &str) -> ExtractOptions<'_> {
    let mut o = ExtractOptions::new(root, &NodeFs);
    o.budget_ms = Some(600_000);
    o
}

fn main() {
    println!("load before: {}", std::fs::read_to_string("/proc/loadavg").unwrap_or_default().trim());
    println!("cpus: {}", std::thread::available_parallelism().map_or(1, usize::from));
    for root in std::env::args().skip(1) {
        println!("== {root}");
        let listed = walk_root(&root, &NodeFs, &[], None);
        let files: Vec<&String> = listed.sources.iter().collect();
        median("walk", || walk_root(&root, &NodeFs, &[], None).sources.len());
        median("read + parse all source files, one thread", || {
            gora_scan::with_deep_stack(|| {
                files.iter().filter_map(|p| std::fs::read_to_string(p).ok()).filter(|t| t.len() < 1_000_000).filter_map(|t| parse(t, ScriptKind::Tsx).ok()).count()
            })
            .unwrap()
        });
        median("detectUnits", || detect_units(&NoEnv(NodeDetectFs(root.clone()))).units.len());
        median("extractStructure (single)", || extract_structure(&options(&root)).unwrap().items.len());
        let detection = detect_units(&NoEnv(NodeDetectFs(root.clone())));
        if detection.units.len() >= 2 {
            median("extractProject (per unit + linking)", || {
                let mut p = ProjectExtractOptions::new(options(&root), UnitTexts::english());
                p.detect = false;
                p.detection = Some(detection.clone());
                extract_project(p).unwrap().unwrap().items.len()
            });
            median("refresh = detectUnits + extractProject", || {
                let mut p = ProjectExtractOptions::new(options(&root), UnitTexts::english());
                p.detect = false;
                p.detection = Some(detect_units(&NoEnv(NodeDetectFs(root.clone()))));
                extract_project(p).unwrap().unwrap().items.len()
            });
        }
    }
    println!("load after: {}", std::fs::read_to_string("/proc/loadavg").unwrap_or_default().trim());
}
