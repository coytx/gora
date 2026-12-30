//! The Rust side of the speed comparison with tests/render_bench.ts (median of 5 after 2 warm-up runs, same real input).
use gora_canvas::format::{parse_board, parse_variables};
use gora_canvas::geometry::model_boxes;
use gora_canvas::raster::{Raster, decode_png, diff_rasters, encode_png, thumbnail};
use gora_canvas::render::{self, DocRef, Library, RenderOptions};
use gora_canvas::review::{self, Boxes, CheckInput, PageBoard};
use std::collections::{BTreeMap, HashSet};
use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

const ROOT: &str = "/data/sample-design/canvas";

fn time(what: &str, mut f: impl FnMut() -> usize) {
    let mut t = Vec::new();
    for i in 0..7 {
        let start = Instant::now();
        black_box(f());
        if i >= 2 {
            t.push(start.elapsed().as_secs_f64() * 1e3);
        }
    }
    t.sort_by(f64::total_cmp);
    println!("{what}\t{:.2}", t[2]);
}

fn sorted_dir(path: &str) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(path).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut boards = Vec::new();
    for page in sorted_dir(&format!("{ROOT}/pages")) {
        for f in sorted_dir(&format!("{ROOT}/pages/{page}")) {
            if f.ends_with(".jsonl")
                && let Some(b) = parse_board(&std::fs::read_to_string(format!("{ROOT}/pages/{page}/{f}"))?).board
            {
                boards.push(Arc::new(b));
            }
        }
    }
    let variables = parse_variables(Some(&std::fs::read_to_string(format!("{ROOT}/variables.json"))?));
    let names: HashSet<String> = sorted_dir(&format!("{ROOT}/media")).into_iter().map(|n| format!("media/{n}")).collect();
    let media = |s: &str| names.contains(s).then(|| format!("data:stub,{s}"));
    let brand = variables.collections.iter().find(|c| c.id == "gora:brand");
    let mut fonts: Vec<String> = Vec::new();
    for v in brand.iter().flat_map(|b| b.variables.iter().filter(|v| v.name.starts_with("font.")).filter_map(|v| v.values.get(&b.default_mode_id))) {
        if let Some(f) = v.as_str()
            && !fonts.iter().any(|x| x == f)
        {
            fonts.push(f.to_string());
        }
    }
    let doc = DocRef { boards: &boards, variables: &variables };
    let boxes: Vec<Boxes> = boards.iter().map(|b| model_boxes(b)).collect();
    let mut pages: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for (i, b) in boards.iter().enumerate() {
        pages.entry(&b.header.page).or_default().push(i);
    }
    println!("boards\t{}\tnodes\t{}", boards.len(), boards.iter().map(|b| b.nodes.len()).sum::<usize>());
    let library = Library::new(&boards);
    for (label, lib) in [("", None), (" (shared library)", Some(&library))] {
        time(&format!("render{label}"), || {
            let options = RenderOptions { doc: Some(doc), media: Some(&media), fonts: &fonts, library: lib, ..RenderOptions::default() };
            boards.iter().map(|b| render::board_document_html(b, &options, "").map_or(0, |h| h.len())).sum()
        });
        time(&format!("check{label}"), || {
            boards.iter().zip(&boxes).map(|(b, bx)| review::check_board(&CheckInput { boxes: Some(bx), fonts: &fonts, library: lib, ..CheckInput::new(b, doc) }).len()).sum()
        });
    }
    time("page", || pages.values().map(|l| review::lint_page(&l.iter().map(|&i| PageBoard { board: &boards[i], boxes: Some(&boxes[i]) }).collect::<Vec<_>>()).len()).sum());

    let files: Vec<String> = serde_json::from_str(&std::fs::read_to_string("/golden/canvas-render/bench-pngs.json")?)?;
    let bytes: Vec<Vec<u8>> = files.iter().map(std::fs::read).collect::<Result<_, _>>()?;
    let rasters: Vec<Raster> = bytes.iter().map(|b| decode_png(b)).collect::<Result<_, _>>()?;
    println!("pngs\t{}\tmegapixels\t{:.1}", files.len(), rasters.iter().map(|r| f64::from(r.width) * f64::from(r.height)).sum::<f64>() / 1e6);
    time("decode", || bytes.iter().map(|b| decode_png(b).map_or(0, |r| r.data.len())).sum());
    time("encode", || rasters.iter().map(|r| encode_png(r).map_or(0, |p| p.len())).sum());
    time("thumbnail", || rasters.iter().map(|r| thumbnail(r, 320).map_or(0, |t| t.data.len())).sum());
    time("diff", || rasters.as_chunks::<2>().0.iter().map(|[a, b]| diff_rasters(a, b, 0.1).map_or(0, |d| d.diff.data.len())).sum());
    Ok(())
}
