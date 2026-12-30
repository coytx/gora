//! Times the same operations on the same inputs as `tests/golden/bench.ts`, which must have run before (it writes the inputs and
//! its own times to `/golden/media/bench/`). Release, two warm runs, median of five.
use base64::Engine;
use gora_canvas::format::{parse_board, serialize_board};
use gora_canvas::fs_write::CanvasWriter;
use gora_canvas::geometry::Rect;
use gora_canvas::model::Board;
use gora_canvas::render::RenderOptions;
use gora_media::canvas_png::{self, MeasuredBoard};
use gora_media::chat_images::{self, ImageAssets, StoredAsset};
use gora_media::fidelity::{self, FidelityInput};
use gora_media::google_fonts;
use gora_media::media_import::{ImageImport, Transcoder};
use gora_media::shots;
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::hint::black_box;
use std::path::{Path, PathBuf};
use std::time::Instant;

const B: &str = "/golden/media/bench";

fn sha(data: &[u8]) -> String {
    gora_files::hash::sha256_hex(data)
}

fn time(ts: &Value, name: &str, mut run: impl FnMut() -> Value) {
    black_box(run());
    black_box(run());
    let mut took = Vec::new();
    let mut check = Value::Null;
    for _ in 0..5 {
        let started = Instant::now();
        check = run();
        took.push(started.elapsed().as_secs_f64() * 1000.0);
    }
    took.sort_by(f64::total_cmp);
    let same = gora_canvas::json::stringify(&check) == gora_canvas::json::stringify(&ts[name]["check"]);
    println!("{name}\tts {:.3} ms\trust {:.3} ms\tsame result: {same}", ts[name]["ms"].as_f64().unwrap_or(f64::NAN), took[2]);
    if !same {
        println!("  rust {check}\n  ts   {}", ts[name]["check"]);
    }
}

struct Store(Option<usize>);

impl ImageAssets for Store {
    fn list(&mut self, _: &str) -> Result<Vec<StoredAsset>, String> {
        Ok(Vec::new())
    }

    fn create(&mut self, _: &str, _: &str, _: &str, data: &[u8]) -> Result<String, String> {
        self.0 = Some(data.len());
        Ok("a1".into())
    }

    fn resolve_file(&self, _: &str) -> Result<Option<PathBuf>, String> {
        Ok(None)
    }
}

struct NoFfmpeg;

impl Transcoder for NoFfmpeg {
    fn to_webp(&self, _: &Path, _: &Path) -> Result<(), String> {
        Err("no ffmpeg here".into())
    }
}

fn scratch() -> tempfile::TempDir {
    tempfile::Builder::new().prefix("bench-").tempdir().expect("a temporary folder")
}

fn read(name: &str) -> Vec<u8> {
    std::fs::read(format!("{B}/{name}")).expect("run tests/golden/bench.ts first")
}

fn json_of(name: &str) -> Value {
    gora_canvas::figma::parse_json(&String::from_utf8_lossy(&read(name))).expect("JSON")
}

fn rects(v: &Value) -> IndexMap<String, Rect> {
    let n = |v: &Value| v.as_f64().unwrap_or(f64::NAN);
    v.as_object().into_iter().flatten().map(|(k, b)| (k.clone(), Rect { x: n(&b["x"]), y: n(&b["y"]), w: n(&b["w"]), h: n(&b["h"]) })).collect()
}

fn main() {
    let ts = json_of("ts.json");
    let writer = CanvasWriter::new();

    let root = PathBuf::from(format!("{B}/root"));
    time(&ts, "fonts", || json!(gora_jsval::js_len(&google_fonts::project_fonts(&root).css)));

    let roots = vec![format!("{B}/preview")];
    let path = format!("{B}/preview/chat/shot.png");
    time(&ts, "shot", || {
        let request = shots::ShotRequest { chat_id: "chat", screen: "screen:web/a", declared_states: &[], state: "ready", viewport: "phone", theme: "light", path: &path };
        let file = shots::intake_shot(&request, &roots).expect("a picture");
        json!([file.bytes.len(), file.sha256])
    });

    let art: Vec<Vec<u8>> = (0..).map_while(|i| std::fs::read(format!("{B}/art/{i}.png")).ok()).collect();
    let big = art.iter().max_by_key(|p| p.len()).expect("pictures");
    let messages = [json!({"id": "m", "role": "user", "parts": [{"type": "data-image", "data": {"base64Data": base64::engine::general_purpose::STANDARD.encode(big), "mediaType": "image/png", "filename": "a.png"}}]})];
    time(&ts, "chat", || {
        let mut store = Store(None);
        let done = chat_images::externalize_inline_images(&messages, "sub", None, &mut store);
        json!([done.moved, store.0, done.messages.as_ref().map(|m| m[0]["parts"][0]["data"]["digest"].clone())])
    });

    let board = parse_board(&String::from_utf8_lossy(&read("images.jsonl"))).board.expect("a board");
    let locate = |q: &str| Ok(PathBuf::from(q));
    let import = ImageImport { writer: &writer, locate: &locate, transcoder: &NoFfmpeg };
    time(&ts, "images", || {
        let root = scratch();
        let done = import.import_board_images(root.path(), &board, &mut IndexMap::new());
        json!([done.stored.len(), done.errors.len(), sha(serialize_board(&done.board).as_bytes())])
    });

    let frames: Vec<Board> = (0..art.len())
        .map(|i| {
            let text = format!("{{\"v\":2,\"kind\":\"board\",\"id\":\"{i}:1\",\"name\":\"f\",\"page\":\"p\",\"x\":0,\"y\":0}}\n{{\"id\":\"{i}:1\",\"type\":\"FRAME\",\"name\":\"f\",\"w\":10,\"h\":10}}");
            parse_board(&text).board.expect("a frame")
        })
        .collect();
    let at = |id: &str| id.split(':').next().and_then(|n| n.parse::<usize>().ok()).unwrap_or(0);
    time(&ts, "fidelity", || {
        let root = scratch();
        let report = fidelity::run_fidelity(&writer, &FidelityInput {
            root: root.path(),
            boards: &frames,
            reference: &|id| Ok(Some(art[(at(id) + 1) % art.len()].clone())),
            figma_node: &|_| None,
            measure: &|b| Ok(MeasuredBoard { png: art[at(&b.header.id)].clone(), boxes: IndexMap::new(), blocked: Vec::new(), script_ran: false }),
            source: "plugin",
            fonts_missing: &[],
            notes: &[],
            limit: None,
            now_ms: 0,
            progress: &|_, _| {},
        })
        .expect("a report");
        json!([report.frames.len(), report.score, report.frames.iter().map(|f| f.pixel_match).collect::<Vec<_>>()])
    });

    let boxes = json_of("boxes.json");
    let gora = rects(&boxes["gora"]);
    time(&ts, "boxes", || {
        let d = fidelity::compare_boxes(&gora, &fidelity::figma_boxes(&boxes["tree"]), &IndexMap::new());
        json!([d.compared, d.bad, d.worst[0].id])
    });

    let boards: Vec<Board> = json_of("boards.json").as_array().into_iter().flatten().filter_map(|t| parse_board(t.as_str().unwrap_or("")).board).collect();
    time(&ts, "pages", || {
        let n: usize = boards.iter().map(|b| gora_jsval::js_len(&canvas_png::capture_request(b, &RenderOptions::default(), "").expect("a page").html)).sum();
        json!([boards.len(), n])
    });
}
