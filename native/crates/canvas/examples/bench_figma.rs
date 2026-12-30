//! Times `figma` and `fs_write` on the export made from the real project; the TypeScript twin is `tests/figma_golden/bench.ts`.
//! `run --release -p gora-canvas --example bench_figma`: one discarded warm-up run, median of 5, files in memory (/dev/shm).
use gora_canvas::figma::*;
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::fs_write::{BoardMove, CanvasWriter, DocumentFiles};
use std::hint::black_box;
use std::path::Path;
use std::time::Instant;

struct Host;

impl ImportHost for Host {
    fn download_fonts(&self, _: &Path, _: &[FontUse], _: &(dyn Fn(usize, usize) + Sync)) -> Result<FontResult, String> {
        Err("off".into())
    }
    fn fidelity(&self, _: FidelityRequest<'_>, _: &(dyn Fn(usize, usize) + Sync)) -> Result<FidelityResult, String> {
        Err("off".into())
    }
}

fn bench<T>(what: &str, mut before: impl FnMut(), mut run: impl FnMut(usize) -> T) {
    let mut times = Vec::new();
    for i in 0..6 {
        before();
        let t = Instant::now();
        let out = black_box(run(i));
        let ms = t.elapsed().as_secs_f64() * 1000.0;
        drop(out);
        if i > 0 {
            times.push(ms);
        }
    }
    times.sort_by(f64::total_cmp);
    println!("BENCH {what}\t{:.3}", times[times.len() / 2]);
}

/// The same pictures as the generator of the TypeScript side (only their count and size matter).
fn picture(key: &str, size: usize) -> Vec<u8> {
    let mut a = key.chars().fold(7u32, |a, c| a.wrapping_mul(31).wrapping_add(u32::from(c)));
    let mut out: Vec<u8> = (0..size)
        .map(|_| {
            a = a.wrapping_add(0x6d2b_79f5);
            let mut t = a;
            t = (t ^ (t >> 15)).wrapping_mul(t | 1);
            t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
            ((t ^ (t >> 14)) >> 24) as u8
        })
        .collect();
    out[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    out
}

fn files_of<'a>(doc: &'a ImportedDoc) -> DocumentFiles<'a> {
    DocumentFiles {
        index: &doc.index,
        index_text: doc.index_text(),
        variables_text: doc.variables_text(),
        components_text: doc.components_text(),
        styles_text: doc.styles_text(),
        boards: doc.boards.iter().map(|b| (&b.board.header, b.text())).collect(),
    }
}

fn main() -> Result<(), String> {
    let text = std::fs::read_to_string("/golden/canvas-figma/big/export.json").map_err(|e| e.to_string())?;
    let x = parse_plugin_export_text(&text)?;
    let options = ImportOptions { variables: x.variables.clone(), file_key: x.file_key.clone(), imported_at: Some("2026-12-04T00:00:00Z".into()), only: Vec::new() };
    bench("parseExport", || (), |_| parse_plugin_export_text(&text));
    bench("import", || (), |_| import_figma_file(&x.file, &options));
    let doc = import_figma_file(&x.file, &options)?.doc;
    bench("serialize", || (), |_| doc.boards.iter().map(ImportedBoard::text).collect::<Vec<_>>());
    let mut old = import_figma_file(&x.file, &options)?.doc.to_document();
    for board in &mut old.boards {
        for (i, n) in std::sync::Arc::make_mut(board).nodes.iter_mut().enumerate() {
            if i % 3 == 0 {
                let line = r#"{"v":2,"kind":"board","id":"a","name":"a","page":"p","x":0,"y":0}
{"id":"a","type":"FRAME","name":"a","gora":{"role":"button"}}"#;
                n.gora = gora_canvas::format::parse_board(line).board.and_then(|b| b.nodes.into_iter().next()).and_then(|n| n.gora);
            }
        }
    }
    // merge_import takes the fresh document: its copy is made outside the clock
    let copy = std::cell::RefCell::new(None);
    bench("merge", || *copy.borrow_mut() = Some(doc.clone()), |_| merge_import(Some(&old), copy.borrow_mut().take().unwrap_or_default()));

    let root = Path::new("/dev/shm/bench-rust");
    let clear = || {
        let _ = std::fs::remove_dir_all(root);
        std::fs::create_dir_all(root).expect("root");
    };
    let writer = CanvasWriter::new();
    let store = CanvasStore::new();
    // like writeCanvasDocument, the clock includes turning the document into text
    bench("writeDocumentNew", clear, |_| writer.write_document_files(root, files_of(&doc), false).map_err(|e| e.message));
    bench("writeDocumentOver", || (), |_| writer.write_document_files(root, files_of(&doc), false).map_err(|e| e.message));
    bench("writeDocumentReplace", || (), |_| writer.write_document_files(root, files_of(&doc), true).map_err(|e| e.message));
    let ids: Vec<String> = doc.boards.iter().take(20).map(|b| b.board.header.id.clone()).collect();
    store.read_canvas(root).map_err(|e| e.to_string())?;
    bench("place20", || (), |i| {
        let moves: Vec<BoardMove> = ids.iter().enumerate().map(|(k, id)| BoardMove { id: id.clone(), x: (k + i) as f64, y: i as f64, section: None }).collect();
        writer.place_canvas_boards(&store, root, &moves).map_err(|e| e.message)
    });
    let pictures: Vec<Vec<u8>> = (0..100).map(|i| picture(&format!("p{i}"), 100_000)).collect();
    bench("media100x100k", || (), |_| pictures.iter().map(|p| writer.write_canvas_media(root, p, "png").map_err(|e| e.message)).collect::<Vec<_>>());

    let cache = InboxCache::default();
    let inbox = || {
        clear();
        let dir = root.join(".gora/design/import/20261204-101500");
        std::fs::create_dir_all(dir.join("media")).expect("inbox");
        std::fs::write(dir.join("export.json"), &text).expect("export");
        for key in x.images.keys() {
            std::fs::write(dir.join(format!("media/{key}.png")), picture(key, 20_000)).expect("picture");
        }
        cache.clear();
    };
    let importer = Importer { store: &store, writer: &writer, host: &Host };
    let run = |_| import_from_inbox(importer, &cache, root, "20261204-101500", &[], RunOptions { fonts: false, fidelity: false });
    bench("inboxImportNew", inbox, run);
    bench("inboxImportAgain", || cache.clear(), run);
    let summary = run(0).map_err(|e| e.message)?;
    println!("INPUT bytes={} boards={} nodes={} images={} missing={}", text.len(), summary.boards, summary.nodes, summary.images, summary.images_missing);
    let _ = std::fs::remove_dir_all(root);
    Ok(())
}
