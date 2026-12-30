//! Against the goldens Chromium made of the original code (`/golden/paint`): boxes, text figures, line breaks and pixels of every
//! board of the real canvas and of the synthetic one, and the contact sheets. Skipped with a message when they are absent.
mod common;

use common::{Case, Set, compare, differ, rgba, safe};
use gora_canvas::render::Library;
use gora_canvas::tokens::CanvasTheme;
use gora_paint::{Renderer, SheetItem};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

/// Boards whose text figures differ by one pixel: sums of glyph advances that fall on the other side of a half.
const ROUNDING: [&str; 6] = ["idw", "idm", "cxw", "cxm", "dpw", "dpm"];

fn check(set: &Set) -> Vec<String> {
    let cases = set.cases(set.doc.boards.to_vec()).expect("cases");
    let library = Library::new(&set.doc.boards);
    let next = AtomicUsize::new(0);
    let failures = Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..std::thread::available_parallelism().map_or(1, usize::from).min(8) {
            scope.spawn(|| {
                let mut renderer = Renderer::new(set.fonts.clone());
                while let Some(case) = cases.get(next.fetch_add(1, Ordering::Relaxed)) {
                    if let Some(f) = judge(set, case, &mut renderer, &library) {
                        failures.lock().expect("no other thread panics").push(f);
                    }
                }
            });
        }
    });
    println!("{}: {} boards compared", set.golden.display(), cases.len());
    failures.into_inner().expect("no thread panics")
}

fn judge(set: &Set, case: &Case, renderer: &mut Renderer, library: &Library) -> Option<String> {
    let id = &case.board.header.id;
    let r: Value = match compare(set, case, renderer, library) {
        Ok((r, _)) => r,
        Err(e) => return Some(format!("{id}: {e}")),
    };
    let unsupported = r["unsupported"].as_array().is_some_and(|a| !a.is_empty());
    // a justified line is compared by the picture only
    let good = r["sameInput"] == true
        && !unsupported
        && r["size"] == r["ours"]
        && r["half"] == r["boxes"]
        && r["missing"] == 0
        && (r["textDiff"] == 0 || ROUNDING.contains(&id.as_str()) && r["textDiff"].as_u64() <= Some(2))
        && r["rewrapped"] == 0
        && r["loud"].as_f64() < Some(0.01);
    (!good).then(|| r.to_string())
}

fn set(root: &Path, golden: &Path) -> Option<Set> {
    if !golden.join("light-1").is_dir() || !root.join(".gora/design/canvas").is_dir() {
        println!("skipped: no goldens at {} or no canvas at {}", golden.display(), root.display());
        return None;
    }
    Some(Set::load(root, golden).expect("canvas and fonts"))
}

/// The real canvas is copied from the read-only data folder into the layout of a project.
fn real_root() -> PathBuf {
    let root = std::env::temp_dir().join(format!("gora-paint-parity-{}", std::process::id()));
    let from = Path::new("/data/sample-design/canvas");
    let mut stack = vec![from.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if let Ok(below) = path.strip_prefix(from) {
                let to = root.join(".gora/design/canvas").join(below);
                std::fs::create_dir_all(to.parent().expect("a folder")).expect("temp folder");
                std::fs::copy(&path, to).expect("copy");
            }
        }
    }
    root
}

#[test]
fn boards_of_the_real_canvas() {
    let root = real_root();
    if let Some(set) = set(&root, Path::new("/golden/paint")) {
        let failures = check(&set);
        assert!(failures.is_empty(), "{} boards differ:\n{}", failures.len(), failures.join("\n"));
        sheets(&set);
    }
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn boards_with_features_the_real_canvas_does_not_use() {
    if let Some(set) = set(Path::new("/golden/paint/fx-root"), Path::new("/golden/paint/fx")) {
        let failures = check(&set);
        assert!(failures.is_empty(), "{} boards differ:\n{}", failures.len(), failures.join("\n"));
    }
}

fn sheets(set: &Set) {
    let dir = set.golden.join("sheet");
    if !dir.is_dir() {
        println!("skipped: no contact sheet goldens");
        return;
    }
    let mut renderer = Renderer::new(set.fonts.clone());
    for name in ["light", "dark"] {
        let want: Value = serde_json::from_slice(&std::fs::read(dir.join(format!("{name}.json"))).expect("sheet json")).expect("json");
        let pngs: Vec<Vec<u8>> = want["ids"].as_array().into_iter().flatten().filter_map(Value::as_str).map(|id| std::fs::read(set.golden.join(format!("light-1/{}.png", safe(id)))).expect("board png")).collect();
        let items: Vec<SheetItem> = pngs
            .iter()
            .zip(want["items"].as_array().into_iter().flatten())
            .map(|(png, i)| SheetItem { png, width: i["width"].as_u64().unwrap_or(1) as u32, height: i["height"].as_u64().unwrap_or(1) as u32, label: i["label"].as_str().unwrap_or("") })
            .collect();
        let theme = if name == "dark" { CanvasTheme::Dark } else { CanvasTheme::Light };
        let png = renderer.contact_sheet(&items, theme).expect("sheet").png;
        let theirs = rgba(&std::fs::read(dir.join(format!("{name}.png"))).expect("sheet png")).expect("golden png");
        let p = differ(&theirs, &rgba(&png).expect("our png"));
        assert!(p.loud < 0.01, "sheet {name}: {:.3}% of pixels differ", 100.0 * p.loud);
    }
}
