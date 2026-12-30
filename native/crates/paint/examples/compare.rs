//! Our pictures, boxes and text lines against Chromium's (the goldens of `/golden/paint`), and the time it takes.
//!
//! compare --root DIR [--golden DIR] [--ids a,b | --sample N] [--scale S] [--out DIR] [--side a,b] [--crop board=node|..] [--sheet]
//!         [--bench ROUNDS] [--threads N]
#[path = "../tests/common/mod.rs"]
mod common;

use common::{Case, Raster, Pixels, Set, compare, differ, rgba, safe};
use gora_canvas::model::Board;
use gora_canvas::render::Library;
use gora_canvas::tokens::CanvasTheme;
use gora_paint::{Options, Renderer, SheetItem};
use serde_json::Value;
use skia_safe::{AlphaType, ColorType, Data, EncodedImageFormat, ImageInfo, images, surfaces};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

fn write_side(path: &Path, p: &Pixels) {
    let (width, height, data) = &p.side;
    let info = ImageInfo::new((*width as i32, *height as i32), ColorType::RGBA8888, AlphaType::Unpremul, None);
    let Some(image) = images::raster_from_data(&info, Data::new_copy(data), *width as usize * 4) else { return };
    // very wide or tall pictures are shrunk so that they can be looked at
    let f = (2000.0 / *width as f32).min(2400.0 / *height as f32).min(1.0);
    let Some(mut surface) = surfaces::raster_n32_premul(((*width as f32 * f) as i32, (*height as f32 * f) as i32)) else { return };
    let sampling = skia_safe::SamplingOptions::new(skia_safe::FilterMode::Linear, skia_safe::MipmapMode::Linear);
    surface.canvas().draw_image_rect_with_sampling_options(&image, None, skia_safe::Rect::from_wh(*width as f32 * f, *height as f32 * f), sampling, &skia_safe::Paint::default());
    if let Some(data) = surface.image_snapshot().encode(None, EncodedImageFormat::PNG, None) {
        let _ = std::fs::write(path, data.as_bytes());
    }
}

/// The styles from the root down to the node, then those of its subtree.
fn chain(node: &gora_canvas::render::RNode, id: &str, depth: usize) -> Option<Vec<String>> {
    let own = node.attrs.get("data-id").unwrap_or_default();
    if own == id {
        let mut out = Vec::new();
        subtree(node, depth, &mut out);
        return Some(out);
    }
    for c in node.children.iter().flatten() {
        if let gora_canvas::render::Child::Node(n) = c
            && let Some(mut below) = chain(n, id, depth + 1)
        {
            below.insert(0, line(node, depth));
            return Some(below);
        }
    }
    None
}

fn line(node: &gora_canvas::render::RNode, depth: usize) -> String {
    let style: Vec<String> = node.style.iter().map(|(k, v)| format!("{k}:{}", if v.len() > 90 { &v[..v.floor_char_boundary(90)] } else { v })).collect();
    let text: String = node.children.iter().flatten().filter_map(|c| if let gora_canvas::render::Child::Text(t) = c { Some(t.as_str()) } else { None }).collect();
    format!("{}{} {} [{}] {}", " ".repeat(depth), node.tag.as_str(), node.attrs.get("data-id").unwrap_or_default(), style.join(";"), text.chars().take(60).collect::<String>())
}

fn subtree(node: &gora_canvas::render::RNode, depth: usize, out: &mut Vec<String>) {
    if out.len() > 14 {
        return;
    }
    out.push(line(node, depth));
    for c in node.children.iter().flatten() {
        if let gora_canvas::render::Child::Node(n) = c {
            subtree(n, depth + 1, out);
        }
    }
}

/// `board=node` or `board=x,y,w,h`: the two pictures and their difference there, enlarged; with the node's styles.
fn crop(set: &Set, case: &Case, renderer: &mut Renderer, library: &Library, what: &str, to: &Path) -> Result<(), String> {
    let media = |src: &str| case.media.get(src).cloned();
    let render = set.options(library, &media);
    let m = renderer.measure(&case.board, &render, Options { scale: set.scale, band: None, no_png: false }).map_err(|e| e.to_string())?;
    let png = std::fs::read(set.golden.join(format!("light-{}/{}.png", set.scale, safe(&case.board.header.id)))).map_err(|e| e.to_string())?;
    let (a, b) = (rgba(&png).ok_or("golden png")?, rgba(&m.png).ok_or("our png")?);
    let nums: Vec<f64> = what.split(',').filter_map(|v| v.parse().ok()).collect();
    let (x, y, w, h) = if let [x, y, w, h] = nums[..] {
        (x, y, w, h)
    } else {
        let r = m.boxes.get(what).ok_or("no such node")?;
        let tree = gora_canvas::render::render_board(&case.board, &render).map_err(|e| e.to_string())?;
        println!("== {} {what} box {} {} {} {}\n{}", case.board.header.id, r.x, r.y, r.w, r.h, chain(&tree, what, 0).unwrap_or_default().join("\n"));
        let s = f64::from(set.scale);
        (r.x * s - 4.0, r.y * s - 4.0, r.w * s + 8.0, r.h * s + 8.0)
    };
    let cut = |img: &Raster| {
        let (cx, cy) = (x.max(0.0) as u32, y.max(0.0) as u32);
        let (cw, ch) = ((w.max(1.0) as u32).min(480).min(img.0.saturating_sub(cx)).max(1), (h.max(1.0) as u32).min(400).min(img.1.saturating_sub(cy)).max(1));
        let mut data = Vec::with_capacity(cw as usize * ch as usize * 4);
        for row in cy..cy + ch {
            let at = (row as usize * img.0 as usize + cx as usize) * 4;
            data.extend_from_slice(img.2.get(at..at + cw as usize * 4).unwrap_or(&[]));
        }
        data.resize(cw as usize * ch as usize * 4, 255);
        (cw, ch, data)
    };
    let (width, height, data) = differ(&cut(&a), &cut(&b)).side;
    let info = ImageInfo::new((width as i32, height as i32), ColorType::RGBA8888, AlphaType::Unpremul, None);
    let image = images::raster_from_data(&info, Data::new_copy(&data), width as usize * 4).ok_or("crop")?;
    let f = (1500.0 / width as f32).min(1500.0 / height as f32).min(24.0);
    let mut surface = surfaces::raster_n32_premul(((width as f32 * f) as i32, (height as f32 * f) as i32)).ok_or("crop")?;
    let sampling = skia_safe::SamplingOptions::new(skia_safe::FilterMode::Nearest, skia_safe::MipmapMode::None);
    surface.canvas().draw_image_rect_with_sampling_options(&image, None, skia_safe::Rect::from_wh(width as f32 * f, height as f32 * f), sampling, &skia_safe::Paint::default());
    let data = surface.image_snapshot().encode(None, EncodedImageFormat::PNG, None).ok_or("crop")?;
    std::fs::write(to, data.as_bytes()).map_err(|e| e.to_string())
}

/// The contact sheets of `golden/sheet`, against Chromium's.
fn sheets(set: &Set, out: Option<&Path>) -> Result<(), String> {
    let mut renderer = Renderer::new(set.fonts.clone());
    for name in ["light", "dark"] {
        let dir = set.golden.join("sheet");
        let want: Value = serde_json::from_slice(&std::fs::read(dir.join(format!("{name}.json"))).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        let ids: Vec<&str> = want["ids"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let pngs: Vec<Vec<u8>> = ids.iter().map(|id| std::fs::read(set.golden.join(format!("light-1/{}.png", safe(id)))).map_err(|e| e.to_string())).collect::<Result<_, _>>()?;
        let items: Vec<SheetItem> = pngs
            .iter()
            .zip(want["items"].as_array().into_iter().flatten())
            .map(|(png, i)| SheetItem { png, width: i["width"].as_u64().unwrap_or(1) as u32, height: i["height"].as_u64().unwrap_or(1) as u32, label: i["label"].as_str().unwrap_or("") })
            .collect();
        let theme = if name == "dark" { CanvasTheme::Dark } else { CanvasTheme::Light };
        let gora_paint::Sheet { png, width: w, height: h, .. } = renderer.contact_sheet(&items, theme).map_err(|e| e.to_string())?;
        let theirs = std::fs::read(dir.join(format!("{name}.png"))).map_err(|e| e.to_string())?;
        let p = differ(&rgba(&theirs).ok_or("golden png")?, &rgba(&png).ok_or("our png")?);
        println!("sheet {name}: chromium {}x{} ours {w}x{h} pixels >32 {:.3}% >8 {:.3}%", want["width"], want["height"], 100.0 * p.loud, 100.0 * p.any);
        if let Some(out) = out {
            write_side(&out.join(format!("sheet-{name}.png")), &p);
        }
    }
    Ok(())
}

/// Boards spread over pages and sizes: every k-th of the list sorted by page and number of nodes.
fn sample(boards: &[Arc<Board>], n: usize) -> Vec<Arc<Board>> {
    let mut sorted: Vec<&Arc<Board>> = boards.iter().collect();
    sorted.sort_by_key(|b| (b.header.page.clone(), b.nodes.len(), b.header.id.clone()));
    let n = n.min(sorted.len()).max(1);
    (0..n).map(|i| sorted[i * sorted.len() / n + sorted.len() / (2 * n)].clone()).collect()
}

fn main() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let arg = |k: &str| args.iter().position(|a| a == k).and_then(|i| args.get(i + 1)).cloned();
    let root = PathBuf::from(arg("--root").ok_or("--root")?);
    let golden = PathBuf::from(arg("--golden").unwrap_or_else(|| "/golden/paint".into()));
    let out = arg("--out").map(PathBuf::from);
    if let Some(out) = &out {
        std::fs::create_dir_all(out).map_err(|e| e.to_string())?;
    }
    let t = Instant::now();
    let mut set = Set::load(&root, &golden)?;
    set.scale = arg("--scale").and_then(|s| s.parse().ok()).unwrap_or(1.0);
    eprintln!("canvas and fonts {} ms", t.elapsed().as_millis());
    if args.iter().any(|a| a == "--sheet") {
        return sheets(&set, out.as_deref());
    }
    let chosen: Vec<Arc<Board>> = match (arg("--ids"), arg("--sample")) {
        (Some(ids), _) => ids.split(',').filter_map(|id| set.doc.boards.iter().find(|b| b.header.id == id).cloned()).collect(),
        (_, Some(n)) => sample(&set.doc.boards, n.parse().map_err(|_| "--sample")?),
        _ => set.doc.boards.to_vec(),
    };
    let cases = set.cases(chosen)?;
    let library = Library::new(&set.doc.boards);
    let threads: usize = arg("--threads").and_then(|t| t.parse().ok()).unwrap_or_else(|| std::thread::available_parallelism().map_or(1, usize::from));

    if let Some(rounds) = arg("--bench") {
        let rounds: usize = rounds.parse().map_err(|_| "--bench")?;
        for (n, no_png) in [(1, false), (1, true), (threads, false), (threads, true)] {
            let bytes = AtomicUsize::new(0);
            let mut renderers: Vec<Renderer> = (0..n).map(|_| {
                let mut r = Renderer::new(set.fonts.clone());
                // rounds repeat the same boards
                r.set_picture_cache(0);
                r
            }).collect();
            let mut times = Vec::new();
            // round 0 warms fonts and pictures
            for round in 0..=rounds {
                let next = AtomicUsize::new(0);
                bytes.store(0, Ordering::Relaxed);
                let t = Instant::now();
                std::thread::scope(|scope| {
                    for renderer in &mut renderers {
                        let (next, set, cases, library, bytes) = (&next, &set, &cases, &library, &bytes);
                        scope.spawn(move || {
                            while let Some(case) = cases.get(next.fetch_add(1, Ordering::Relaxed)) {
                                let media = |src: &str| case.media.get(src).cloned();
                                match renderer.measure(&case.board, &set.options(library, &media), Options { scale: 1.0, band: None, no_png }) {
                                    Ok(m) => _ = bytes.fetch_add(m.png.len(), Ordering::Relaxed),
                                    Err(e) => eprintln!("{}: {e}", case.board.header.id),
                                }
                            }
                        });
                    }
                });
                if round > 0 {
                    times.push(t.elapsed().as_secs_f64() * 1000.0);
                }
            }
            times.sort_by(f64::total_cmp);
            let what = if no_png { "without the PNG" } else { "with the PNG" };
            println!("threads {n} {what}: boards {} median {:.0} ms of {rounds} rounds ({:.0}..{:.0}), {:.1} ms a board, png bytes {}", cases.len(), times[times.len() / 2], times[0], times[times.len() - 1], times[times.len() / 2] / cases.len() as f64, bytes.load(Ordering::Relaxed));
        }
        return Ok(());
    }

    if let Some(crops) = arg("--crop") {
        let out = out.as_deref().ok_or("--out")?;
        let mut renderer = Renderer::new(set.fonts.clone());
        // node ids have colons and semicolons of their own: `board=node`, several separated by `|`
        for (n, spec) in crops.split('|').enumerate() {
            let (board, what) = spec.split_once('=').ok_or("--crop board=node")?;
            let case = cases.iter().find(|c| c.board.header.id == board).ok_or("crop board is not among the chosen")?;
            crop(&set, case, &mut renderer, &library, what, &out.join(format!("crop{n}.png")))?;
        }
        return Ok(());
    }

    let sides: Vec<String> = arg("--side").map(|s| s.split(',').map(str::to_string).collect()).unwrap_or_default();
    let mut renderer = Renderer::new(set.fonts.clone());
    let mut results = Vec::new();
    for case in &cases {
        match compare(&set, case, &mut renderer, &library) {
            Ok((v, pixels)) => {
                if let Some(out) = out.as_deref().filter(|_| sides.iter().any(|s| s == &case.board.header.id)) {
                    write_side(&out.join(format!("{}.png", safe(&case.board.header.id))), &pixels);
                }
                results.push(v);
            }
            Err(e) => println!("FAILED {}: {e}", case.board.header.id),
        }
    }
    let sum = |k: &str| results.iter().filter_map(|r| r[k].as_f64()).sum::<f64>();
    let count = |f: &dyn Fn(&Value) -> bool| results.iter().filter(|r| f(r)).count();
    let boxes = sum("boxes").max(1.0);
    println!("boards {} same input {} with unsupported {}", results.len(), count(&|r| r["sameInput"] == true), count(&|r| r["unsupported"].as_array().is_some_and(|a| !a.is_empty())));
    println!("boxes {} within 0.5px {:.3}% within 1px {:.3}% missing {}", boxes, 100.0 * sum("half") / boxes, 100.0 * sum("one") / boxes, sum("missing"));
    println!("text metrics {} differ {} | text blocks {} wrap differently {}", sum("texts"), sum("textDiff"), sum("blocks"), sum("rewrapped"));
    let n = results.len().max(1) as f64;
    println!("pixels differing >32 mean {:.3}%  >8 mean {:.3}%  boards over 1% (>32): {}  over 0.1%: {}", 100.0 * sum("loud") / n, 100.0 * sum("any") / n, count(&|r| r["loud"].as_f64() > Some(0.01)), count(&|r| r["loud"].as_f64() > Some(0.001)));
    let lines: Vec<String> = results.iter().map(Value::to_string).collect();
    if let Some(out) = &out {
        std::fs::write(out.join("report.jsonl"), lines.join("\n")).map_err(|e| e.to_string())?;
    }
    let off: Vec<&Value> = results.iter().filter(|r| r["half"] != r["boxes"]).collect();
    println!("boards with a box off by more than 0.5px: {}", off.len());
    for r in off.iter().take(12) {
        println!("BOX {} {}/{} {}", r["id"], r["half"], r["boxes"], r["worst"]);
    }
    for r in results.iter().filter(|r| r["textDiff"].as_u64() > Some(0)).take(6) {
        println!("TEXT {} {}", r["id"], r["metrics"]);
    }
    for r in results.iter().filter(|r| r["rewrapped"].as_u64() > Some(0)).take(8) {
        println!("WRAP {} {}", r["id"], r["wraps"]);
    }
    let mut order: Vec<&Value> = results.iter().collect();
    order.sort_by(|a, b| b["loud"].as_f64().unwrap_or(0.0).total_cmp(&a["loud"].as_f64().unwrap_or(0.0)));
    for r in order.iter().take(arg("--worst").and_then(|w| w.parse().ok()).unwrap_or(10)) {
        println!("{r}");
    }
    Ok(())
}
