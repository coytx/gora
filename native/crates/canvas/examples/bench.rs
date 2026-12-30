//! Times this crate on the real project; the TypeScript twin is `tests/golden/bench.ts`.
//! `run --release -p gora-canvas --example bench`: warm OS cache, one discarded warm-up run, median of 5.
use gora_canvas::{Board, format, fs_store::CanvasStore, geometry, links, media, qa};
use std::hint::black_box;
use std::path::{Path, PathBuf};
use std::time::Instant;

const ROOT: &str = "/golden/canvas-core/root";

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = e.path();
        if path.is_dir() {
            walk(&path, out);
        } else if path.extension().is_some_and(|x| x == "jsonl") {
            out.push(path);
        }
    }
}

fn bench<T>(what: &str, mut run: impl FnMut() -> T) {
    let mut times = Vec::new();
    for i in 0..6 {
        let t = Instant::now();
        let out = black_box(run());
        let ms = t.elapsed().as_secs_f64() * 1000.0;
        drop(out);
        if i > 0 {
            times.push(ms);
        }
    }
    times.sort_by(f64::total_cmp);
    println!("BENCH {what}\t{:.3}", times[times.len() / 2]);
}

fn main() {
    let mut files = Vec::new();
    walk(Path::new("/data/sample-design/canvas"), &mut files);
    files.sort();
    let texts: Vec<String> = files.iter().filter_map(|f| std::fs::read_to_string(f).ok()).collect();
    let boards: Vec<Board> = texts.iter().filter_map(|t| format::parse_board(t).board).collect();
    let root = Path::new(ROOT);
    bench("parse", || texts.iter().map(|t| format::parse_board(t).board).collect::<Vec<_>>());
    bench("serialize", || boards.iter().map(format::serialize_board).collect::<Vec<_>>());
    bench("qaRev", || boards.iter().map(qa::qa_rev).collect::<Vec<_>>());
    bench("modelBoxes", || boards.iter().map(|b| geometry::model_boxes(b).len()).sum::<usize>());
    bench("readCold", || CanvasStore::new().read_canvas(root).expect("the dumped project"));
    let store = CanvasStore::new();
    bench("readCached", || store.read_canvas(root).expect("the dumped project"));
    bench("revision", || store.canvas_revision(root).expect("the dumped project"));
    bench("readShared", || store.read_canvas_shared(root).expect("the dumped project"));
    let doc = store.read_canvas(root).expect("the dumped project").doc;
    bench("links", || (links::read_links(&doc), links::check_links(&doc, None), links::suggest_binds(&doc, &[])));
    let refs = media::media_refs_of(&doc.boards);
    bench("media", || store.media_of_refs(root, &refs).expect("the dumped project"));
    let bytes: usize = texts.iter().map(String::len).sum();
    let nodes: usize = boards.iter().map(|b| b.nodes.len()).sum();
    println!("INPUT files={} bytes={bytes} nodes={nodes} boards={} media={}", texts.len(), doc.boards.len(), refs.len());
}
