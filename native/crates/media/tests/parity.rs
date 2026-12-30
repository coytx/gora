//! Against what the original TypeScript did (`tests/golden/dump.ts`, run with ts.sh, writes `/golden/media/`). Each test says so
//! and passes when the goldens are not there. `GORA_MEDIA_GOLDEN` points elsewhere.
use base64::Engine;
use gora_canvas::format::{parse_board, serialize_board};
use gora_canvas::fs_write::CanvasWriter;
use gora_canvas::geometry::Rect;
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::model::{Board, VarValue, VariableCollection, VariableDef, VariableMode, VariableType, VariablesFile};
use gora_canvas::render::RenderOptions;
use gora_media::canvas_png::{self, MeasuredBoard};
use gora_media::chat_images::{self, ImageAssets, StoredAsset};
use gora_media::fidelity::{self, FidelityInput};
use gora_media::google_fonts::{self, FetchRequest, FetchResponse, FontDownloads, FontEnv, FontFetch};
use gora_media::media_import::{self, ImageImport, Transcoder};
use gora_media::{canvas_fonts, shots};
use indexmap::IndexMap;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::cell::RefCell;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};

fn golden_dir() -> PathBuf {
    std::env::var_os("GORA_MEDIA_GOLDEN").map_or_else(|| "/golden/media".into(), PathBuf::from)
}

fn golden(name: &str) -> Option<Value> {
    let path = golden_dir().join(name);
    match std::fs::read_to_string(&path) {
        // deeper than serde reads by default: a hostile Figma tree is one of the cases
        Ok(text) => Some(gora_canvas::figma::parse_json(&text).expect("a golden is JSON")),
        Err(_) => {
            eprintln!("skipped: no golden {}", path.display());
            None
        }
    }
}

fn sha(data: &[u8]) -> String {
    gora_files::hash::sha256_hex(data)
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn unbase64(v: &Value) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(s(v)).expect("base64 in a golden")
}

fn text_of(v: &Value) -> String {
    gora_canvas::json::stringify(v)
}

fn scratch() -> tempfile::TempDir {
    tempfile::Builder::new().prefix("media-").tempdir().expect("a temporary folder")
}

/// Counts comparisons and keeps the first differences.
#[derive(Default)]
struct Tally {
    compared: usize,
    differ: usize,
    shown: Vec<String>,
}

impl Tally {
    fn eq<T: PartialEq + std::fmt::Debug>(&mut self, what: impl Fn() -> String, rust: T, ts: T) {
        self.compared += 1;
        if rust != ts {
            self.differ += 1;
            if self.shown.len() < 8 {
                let mut line = format!("{}\n  rust: {rust:?}\n  ts:   {ts:?}", what());
                line.truncate(line.floor_char_boundary(900));
                self.shown.push(line);
            }
        }
    }

    fn done(self, name: &str) {
        eprintln!("{name}: {} compared, {} differ", self.compared, self.differ);
        assert!(self.differ == 0, "{name}: {} of {} differ\n{}", self.differ, self.compared, self.shown.join("\n"));
    }
}

#[test]
fn font_css_and_grain() {
    let Some(g) = golden("static.json") else { return };
    let mut t = Tally::default();
    t.eq(|| "canvas css".into(), sha(canvas_fonts::canvas_font_css().as_bytes()), s(&g["canvas"]).to_string());
    t.eq(|| "geist css".into(), sha(canvas_fonts::geist_font_css().as_bytes()), s(&g["geist"]).to_string());
    t.eq(|| "presentation css".into(), sha(canvas_fonts::presentation_font_css().as_bytes()), s(&g["presentation"]).to_string());
    t.eq(|| "grain".into(), media_import::GRAIN_PNG.to_vec(), unbase64(&g["grain"]));
    t.done("static");
}

struct Scripted<'a>(&'a str, RefCell<usize>);

impl Transcoder for Scripted<'_> {
    fn to_webp(&self, _: &Path, output: &Path) -> Result<(), String> {
        *self.1.borrow_mut() += 1;
        match self.0 {
            "ok" => std::fs::write(output, "RIFFxxxxWEBPpacked").map_err(|e| e.to_string()),
            "too-big" => std::fs::write(output, vec![0; 8 * 1024 * 1024 + 1]).map_err(|e| e.to_string()),
            "missing-output" => Ok(()),
            _ => Err("ffmpeg failed: boom".into()),
        }
    }
}

#[test]
fn media_import() {
    let Some(g) = golden("media-import.json") else { return };
    let mut t = Tally::default();
    let writer = CanvasWriter::new();
    let tmp_path = Regex::new(r"/tmp/canvas-img-[A-Za-z0-9-]+").unwrap();
    for spec in list(&g["specs"]) {
        let (root, src) = (scratch(), scratch());
        let reference = match spec["ref"].as_str() {
            Some(r) => r.to_string(),
            None => {
                let path = src.path().join(s(&spec["name"]));
                if spec["dir"] == json!(true) {
                    std::fs::create_dir(&path).unwrap();
                } else {
                    std::fs::write(&path, unbase64(&spec["base64"])).unwrap();
                    if let Some(size) = spec["size"].as_u64() {
                        std::fs::OpenOptions::new().write(true).open(&path).unwrap().set_len(size).unwrap();
                    }
                }
                path.to_string_lossy().into_owned()
            }
        };
        let root_text = root.path().to_string_lossy().into_owned();
        let locate = |q: &str| if q.starts_with("/tmp/media-") && Path::new(q).exists() { Ok(PathBuf::from(q)) } else { Err(format!("no file {}", q.replacen(&root_text, "<root>", 1))) };
        let transcoder = Scripted(s(&spec["run"]), RefCell::new(0));
        let import = ImageImport { writer: &writer, locate: &locate, transcoder: &transcoder };
        let result = match import.import_image(root.path(), &reference) {
            Ok(r) => json!({"ref": r}),
            Err(e) => {
                let e = e.replace(&*src.path().to_string_lossy(), "<src>").replace(&root_text, "<root>");
                json!({"error": tmp_path.replace_all(&e, "<tmp>")})
            }
        };
        let what = || format!("{} {} run={}", s(&spec["name"]), spec["ref"], spec["run"]);
        t.eq(what, text_of(&result), text_of(&spec["result"]));
        t.eq(what, *transcoder.1.borrow(), list(&spec["calls"]).len());
    }
    // boards
    let (root, src) = (scratch(), scratch());
    std::fs::write(src.path().join("a.svg"), "<svg a='1'/>").unwrap();
    std::fs::write(src.path().join("b.gif"), "GIF89a-b").unwrap();
    let src_text = src.path().to_string_lossy().into_owned();
    let root_text = root.path().to_string_lossy().into_owned();
    let locate = |q: &str| {
        let p = if q.starts_with('/') { q.replacen(&root_text, &src_text, 1) } else { q.to_string() };
        if q.starts_with('/') && Path::new(&p).exists() { Ok(PathBuf::from(p)) } else { Err(format!("no such file: {}", if q.starts_with('/') { "<abs>" } else { q })) }
    };
    let transcoder = Scripted("fail", RefCell::new(0));
    let import = ImageImport { writer: &writer, locate: &locate, transcoder: &transcoder };
    let mut cache = IndexMap::new();
    let ts_src = s(&g["src"]);
    for (i, case) in list(&g["boards"]).iter().enumerate() {
        let text = s(&case["text"]).replace(ts_src, &src_text);
        let parsed = parse_board(&text);
        t.eq(|| format!("board {i} parses"), parsed.board.is_some(), case["bad"] != json!(true));
        let Some(board) = parsed.board else { continue };
        let done = import.import_board_images(root.path(), &board, &mut cache);
        let what = || format!("board {i}: {text}");
        t.eq(what, serialize_board(&done.board), s(&case["out"]).replace(ts_src, &src_text));
        t.eq(what, matches!(done.board, std::borrow::Cow::Owned(_)), case["changed"] == json!(true));
        let stored: Vec<Value> = done.stored.iter().map(|x| json!({"from": x.from.replace(&src_text, "<src>"), "ref": x.reference})).collect();
        t.eq(what, text_of(&json!(stored)), text_of(&case["stored"]));
        let errors: Vec<Value> = done.errors.iter().map(|x| json!({"node": x.node, "ref": x.reference.replace(&src_text, "<src>"), "message": x.message})).collect();
        t.eq(what, text_of(&json!(errors)), text_of(&case["errors"]));
    }
    t.done("media import");
}

struct World<'a> {
    world: &'a Map<String, Value>,
    requests: RefCell<Vec<Value>>,
}

impl FontFetch for World<'_> {
    fn fetch(&self, request: &FetchRequest<'_>) -> Result<FetchResponse, String> {
        let mut seen = json!({"url": request.url});
        if !request.headers.is_empty() {
            seen["headers"] = Value::Object(request.headers.iter().map(|(k, v)| (k.to_string(), json!(v))).collect());
        }
        self.requests.borrow_mut().push(seen);
        let Some(c) = self.world.get(request.url) else { return Ok(FetchResponse { ok: false, body: Vec::new() }) };
        if c["throws"] == json!(true) {
            return Err("net".into());
        }
        let body = match (c["size"].as_u64(), c.get("base64")) {
            (Some(size), _) => vec![0; size as usize],
            (None, Some(_)) => unbase64(&c["base64"]),
            (None, None) => s(&c["body"]).as_bytes().to_vec(),
        };
        Ok(FetchResponse { ok: c["ok"] == json!(true), body })
    }
}

/// The variables and boards of the golden's `ensure` step, built as they are (the TypeScript call takes them unvalidated).
fn ensure_input(doc: &Value) -> (Vec<Board>, VariablesFile) {
    let collections = list(&doc["variables"]["collections"])
        .iter()
        .map(|c| VariableCollection {
            id: s(&c["id"]).into(),
            name: s(&c["name"]).into(),
            modes: Vec::<VariableMode>::new(),
            default_mode_id: s(&c["defaultModeId"]).into(),
            variables: list(&c["variables"])
                .iter()
                .map(|v| VariableDef {
                    id: s(&v["id"]).into(),
                    name: s(&v["name"]).into(),
                    var_type: VariableType::String,
                    values: v["values"].as_object().into_iter().flatten().map(|(k, x)| (k.clone(), x.as_str().map_or_else(|| VarValue::Num(x.as_f64().unwrap_or(0.0)), |x| VarValue::Str(x.into())))).collect(),
                })
                .collect(),
        })
        .collect();
    let mut lines = vec![r#"{"v":2,"kind":"board","id":"b","name":"b","page":"p","x":0,"y":0}"#.to_string(), r#"{"id":"b","type":"FRAME","name":"b","w":10,"h":10}"#.to_string()];
    for n in list(&doc["boards"][0]["nodes"]) {
        let mut n = n.clone();
        n["p"] = json!("b");
        lines.push(n.to_string());
    }
    let parsed = parse_board(&lines.join("\n"));
    let board = parsed.board.unwrap_or_else(|| panic!("the ensure board: {:?}", parsed.errors));
    (vec![board], VariablesFile { collections })
}

#[test]
fn google_fonts() {
    let Some(g) = golden("fonts.json") else { return };
    let mut t = Tally::default();
    for case in list(&g["css"]) {
        let out: Vec<Value> = google_fonts::parse_google_css(s(&case["css"]))
            .into_iter()
            .map(|f| {
                let mut v = json!({"subset": f.subset, "weight": f.weight, "style": f.style, "url": f.url});
                if let Some(range) = f.range {
                    v["range"] = json!(range);
                }
                v
            })
            .collect();
        t.eq(|| format!("css {}", case["css"]), text_of(&json!(out)), text_of(&case["out"]));
    }
    for case in list(&g["merge"]) {
        t.eq(|| format!("merge {}", case["faces"]), text_of(&json!(google_fonts::merge_faces(list(&case["faces"])))), text_of(&case["out"]));
    }
    let world = g["world"].as_object().expect("the fake network");
    let writer = CanvasWriter::new();
    let downloads = FontDownloads::new();
    for scenario in list(&g["scenarios"]) {
        let root = scratch();
        let dir = root.path().join(".gora/design/canvas/media/fonts");
        for (i, step) in list(&scenario["steps"]).iter().enumerate() {
            let what = || format!("{} step {i}", s(&scenario["name"]));
            let net = World { world, requests: RefCell::new(Vec::new()) };
            if let Some(manifest) = step["manifest"].as_str() {
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(dir.join("fonts.json"), manifest).unwrap();
            }
            let progress = RefCell::new(Vec::new());
            let env = FontEnv::default();
            let mut result = Value::Null;
            let value = |r: google_fonts::FontResult| json!({"found": r.found, "missing": r.missing, "files": r.files, "bytes": r.bytes});
            if step["uses"].is_array() {
                let uses: Vec<gora_canvas::figma::FontUse> = list(&step["uses"])
                    .iter()
                    .map(|u| gora_canvas::figma::FontUse { family: s(&u["family"]).into(), weights: list(&u["weights"]).iter().filter_map(Value::as_f64).collect(), italic: u["italic"] == json!(true) })
                    .collect();
                result = match google_fonts::download_google_fonts(&writer, root.path(), &uses, &env, &net, &|a, b| progress.borrow_mut().push(json!([a, b]))) {
                    Ok(r) => value(r),
                    Err(_) => json!({"error": "threw"}),
                };
            } else if !step["ensure"].is_null() {
                let (boards, variables) = ensure_input(&step["ensure"]);
                result = downloads.ensure_canvas_fonts(&writer, root.path(), &boards, &variables, &env, &net).map_or(Value::Null, value);
            }
            t.eq(what, text_of(&json!(*net.requests.borrow())), text_of(&step["requests"]));
            t.eq(what, text_of(&json!(*progress.borrow())), text_of(&step["progress"]));
            t.eq(what, text_of(&result), text_of(&step["result"]));
            let mut files: Vec<String> = std::fs::read_dir(&dir).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            files.sort();
            t.eq(what, text_of(&json!(files)), text_of(&step["files"]));
            t.eq(what, std::fs::read_to_string(dir.join("fonts.json")).ok(), step["manifest_after"].as_str().map(str::to_string));
            t.eq(what, text_of(&google_fonts::read_font_manifest(root.path()).to_value()), text_of(&step["read"]));
            let p = google_fonts::project_fonts(root.path());
            t.eq(what, text_of(&json!({"css": sha(p.css.as_bytes()), "len": gora_jsval::js_len(&p.css), "families": p.families})), text_of(&step["project"]));
        }
    }
    // the sheet's budget and what it refuses
    let budget = &g["budget"];
    let root = scratch();
    let dir = root.path().join(".gora/design/canvas/media/fonts");
    std::fs::create_dir_all(&dir).unwrap();
    for i in 0..8u8 {
        let size = match i {
            6 => 3 * 1024 * 1024 + 1,
            7 => 0,
            _ => 3 * 1024 * 1024,
        };
        std::fs::write(dir.join(format!("{}.woff2", i.to_string().repeat(12))), vec![i; size]).unwrap();
    }
    symlink(dir.join("000000000000.woff2"), dir.join("aaaaaaaaaaaa.woff2")).unwrap();
    std::fs::write(dir.join("fonts.json"), s(&budget["manifest"])).unwrap();
    let p = google_fonts::project_fonts(root.path());
    t.eq(|| "budget".into(), (sha(p.css.as_bytes()), text_of(&json!(p.families))), (s(&budget["css"]).to_string(), text_of(&budget["families"])));
    let sheets = google_fonts::FontSheets::new();
    assert!(std::sync::Arc::ptr_eq(&sheets.get(root.path()), &sheets.get(root.path())));
    t.done("google fonts");
}

#[test]
fn shot_intake() {
    let Some(g) = golden("shots.json") else { return };
    let mut t = Tally::default();
    let top = scratch();
    let chat = s(&g["chat"]);
    let preview = top.path().join("preview");
    let own = preview.join(shots::preview_chat_dir_name(chat));
    std::fs::create_dir_all(&own).unwrap();
    for d in ["other", "linked-target"] {
        std::fs::create_dir_all(preview.join(d)).unwrap();
    }
    symlink(preview.join("linked-target"), preview.join("linkchat")).unwrap();
    std::fs::write(preview.join("linked-target/a.png"), [137, 80, 78, 71, 13, 10, 26, 10]).unwrap();
    let png = [137u8, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3];
    for (name, bytes) in [("a.png", &png[..]), ("a.jpg", &[0xff, 0xd8, 0xff, 1][..]), ("a.webp", b"RIFF1234WEBPxx"), ("a.gif", b"GIF89a"), ("short.png", &png[..7]), ("empty.png", b""), ("big.png", &png[..]), ("max.png", &png[..]), ("..dots.png", &png[..])] {
        std::fs::write(own.join(name), bytes).unwrap();
    }
    for (name, size) in [("big.png", 8 * 1024 * 1024 + 1), ("max.png", 8 * 1024 * 1024)] {
        std::fs::OpenOptions::new().write(true).open(own.join(name)).unwrap().set_len(size).unwrap();
    }
    std::fs::create_dir(own.join("sub")).unwrap();
    std::fs::write(own.join("sub/b.png"), png).unwrap();
    std::fs::write(preview.join("other/o.png"), png).unwrap();
    std::fs::write(top.path().join("outside.png"), png).unwrap();
    symlink(own.join("a.png"), own.join("link.png")).unwrap();
    symlink(top.path().join("outside.png"), own.join("linkout.png")).unwrap();
    symlink(preview.join("other"), own.join("linkdir")).unwrap();
    symlink(&own, top.path().join("alias")).unwrap();
    let top_text = top.path().to_string_lossy().into_owned();
    let roots = vec![format!("{top_text}/nowhere"), preview.to_string_lossy().into_owned()];
    for case in list(&g["cases"]) {
        let input = &case["input"];
        let at = |key: &str| s(&input[key]).replace("<top>", &top_text);
        let declared: Vec<String> = list(&input["declaredStates"]).iter().map(|v| s(v).to_string()).collect();
        let (screen, state, viewport, theme, path, chat_id) = (at("screen"), at("state"), at("viewport"), at("theme"), at("path"), at("chatId"));
        let request = shots::ShotRequest { chat_id: &chat_id, screen: &screen, declared_states: &declared, state: &state, viewport: &viewport, theme: &theme, path: &path };
        let out = match shots::intake_shot(&request, &roots) {
            Ok(f) => json!({"ok": {"name": f.name, "mime": f.mime, "len": f.bytes.len(), "sha": f.sha256}}),
            Err(e) => json!({"code": e.code, "message": e.message}),
        };
        t.eq(|| input.to_string(), text_of(&out), text_of(&case["out"]));
    }
    for case in list(&g["chats"]) {
        t.eq(|| format!("chat {}", case["c"]), shots::preview_chat_dir_name(s(&case["c"])), s(&case["out"]).to_string());
    }
    for case in list(&g["sniff"]) {
        let bytes: Vec<u8> = (0..s(&case["h"]).len()).step_by(2).map(|i| u8::from_str_radix(&s(&case["h"])[i..i + 2], 16).unwrap()).collect();
        let out = shots::sniff_image(&bytes).map_or(Value::Null, |(mime, ext)| json!({"mime": mime, "ext": ext}));
        t.eq(|| format!("sniff {}", case["h"]), text_of(&out), text_of(&case["out"]));
    }
    t.done("shot intake");
}

/// A golden number: `undefined` became null there, and a number that is not finite its own name.
fn same_side(rust: f64, ts: &Value) -> bool {
    match ts {
        Value::Null => rust == 0.0 || rust.is_nan(),
        Value::String(x) if x == "NaN" => rust.is_nan(),
        v => {
            let other = match v {
                Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
                Value::Bool(b) => f64::from(u8::from(*b)),
                Value::String(x) => gora_canvas::js::number(x).unwrap_or(f64::NAN),
                _ => f64::NAN,
            };
            rust == other || (rust.is_nan() && other.is_nan())
        }
    }
}

fn rects(v: &Value) -> IndexMap<String, Rect> {
    let n = |v: &Value| v.as_f64().unwrap_or(f64::NAN);
    v.as_object().into_iter().flatten().map(|(k, b)| (k.clone(), Rect { x: n(&b["x"]), y: n(&b["y"]), w: n(&b["w"]), h: n(&b["h"]) })).collect()
}

#[test]
fn fidelity_boxes_and_reports() {
    let Some(g) = golden("fidelity.json") else { return };
    let mut t = Tally::default();
    for (i, case) in list(&g["boxCases"]).iter().enumerate() {
        let figma = fidelity::figma_boxes(&case["frame"]);
        let mut entries: Vec<_> = figma.iter().collect();
        entries.sort_by_key(|(k, _)| k.parse::<u32>().map_or(u64::MAX, u64::from));
        let same = entries.len() == list(&case["figma"]).len()
            && entries.iter().zip(list(&case["figma"])).all(|((id, b), ts)| id.as_str() == s(&ts[0]) && same_side(b.x, &ts[1]) && same_side(b.y, &ts[2]) && same_side(b.w, &ts[3]) && same_side(b.h, &ts[4]));
        t.eq(|| format!("figma boxes {i}: {entries:?} against {}", case["figma"]), same, true);
        let names: IndexMap<String, String> = case["names"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), s(v).into())).collect();
        let d = fidelity::compare_boxes(&rects(&case["gora"]), &figma, &names);
        let worst: Vec<Value> = d.worst.iter().map(|w| json!({"id": w.id, "name": w.name, "dx": w.dx, "dy": w.dy, "dw": w.dw, "dh": w.dh})).collect();
        t.eq(|| format!("diff {i}"), text_of(&json!({"compared": d.compared, "bad": d.bad, "match": d.matched, "worst": worst})), s(&case["diff"]).to_string());
    }
    let writer = CanvasWriter::new();
    let created = Regex::new(r#""createdAt":"[^"]*""#).unwrap();
    for (r, run) in list(&g["runs"]).iter().enumerate() {
        let root = scratch();
        let dir = root.path().join(".gora/design/canvas/fidelity");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("old.png"), "old").unwrap();
        std::fs::write(dir.join("keep me"), "x").unwrap();
        let items: IndexMap<&str, &Value> = list(&run["items"]).iter().map(|i| (s(&i["id"]), i)).collect();
        let boards: Vec<Board> = list(&run["items"])
            .iter()
            .map(|i| {
                let id = s(&i["id"]);
                let node = |id: &str, kind, name: &str, parent: Option<&str>| {
                    let mut n = gora_canvas::Node::new(id, kind, name);
                    n.p = parent.map(str::to_string);
                    n
                };
                let mut frame = node(id, gora_canvas::NodeType::Frame, "root", None);
                (frame.w, frame.h) = (i["w"].as_f64(), i["h"].as_f64());
                let header = gora_canvas::BoardHeader { id: id.into(), name: format!("Frame {id} \"é\""), page: "p".into(), x: 0.0, y: 0.0, screen: None, dev: None, section: None, status: None, qa: None };
                Board { header, nodes: vec![frame, node("1:2", gora_canvas::NodeType::Rectangle, "one", Some(id)), node("3:4", gora_canvas::NodeType::Rectangle, "two\u{2028}", Some(id))] }
            })
            .collect();
        let read = |v: &Value| std::fs::read(s(v)).map_err(|e| e.to_string());
        let reference = |id: &str| {
            let i = items[id];
            match s(&i["kind"]) {
                "throw" => Err(format!("no picture {}", "😀".repeat(150))),
                "bad" => Ok(Some(vec![1, 2, 3])),
                _ if i["figma"].is_string() => read(&i["figma"]).map(Some),
                _ => Ok(None),
            }
        };
        let figma_node = |id: &str| Some(&items[id]["node"]).filter(|n| !n.is_null());
        let measure = |b: &Board| {
            let i = items[b.header.id.as_str()];
            if s(&i["kind"]) == "measure-throw" {
                return Err("measure failed".to_string());
            }
            Ok(MeasuredBoard { png: read(&i["gora"])?, boxes: rects(&i["boxes"]), blocked: Vec::new(), script_ran: false })
        };
        let progress = RefCell::new(Vec::new());
        let strings = |v: &Value| list(v).iter().map(|x| s(x).to_string()).collect::<Vec<_>>();
        let (fonts_missing, notes) = (strings(&run["fontsMissing"]), strings(&run["notes"]));
        let report = fidelity::run_fidelity(&writer, &FidelityInput {
            root: root.path(),
            boards: &boards,
            reference: &reference,
            figma_node: &figma_node,
            measure: &measure,
            source: "plugin",
            fonts_missing: &fonts_missing,
            notes: &notes,
            limit: run["limit"].as_u64().map(|l| l as usize),
            now_ms: 1_000_000,
            progress: &|a, b| progress.borrow_mut().push(json!([a, b])),
        })
        .unwrap();
        let what = || format!("run {r}");
        let mut files: Vec<String> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        files.sort_by(|a, b| gora_canvas::js::cmp_utf16(a, b));
        t.eq(what, text_of(&json!(files)), text_of(&run["files"]));
        let text = std::fs::read_to_string(dir.join("report.json")).unwrap();
        t.eq(what, created.replace(&text, r#""createdAt":"<t>""#).into_owned(), s(&run["report"]).to_string());
        for (name, ts) in run["pixels"].as_object().unwrap() {
            let d = gora_canvas::raster::decode_png(&std::fs::read(dir.join(name)).unwrap()).unwrap();
            t.eq(|| format!("run {r} {name}"), text_of(&json!([d.width, d.height, sha(&d.data)])), text_of(ts));
        }
        t.eq(what, text_of(&json!(*progress.borrow())), text_of(&run["progress"]));
        for thumb in list(&run["thumbs"]) {
            t.eq(|| format!("thumb {}", thumb["name"]), fidelity::read_thumb(root.path(), s(&thumb["name"])).is_some(), thumb["has"] == json!(true));
        }
        t.eq(what, fidelity::read_report(root.path()).is_some(), run["read"] == json!(true));
        t.eq(what, report.score, run["score"].as_f64());
    }
    t.done("fidelity");
}

#[test]
fn canvas_page() {
    let Some(g) = golden("canvas-png.json") else { return };
    let mut t = Tally::default();
    t.eq(|| "MEASURE".into(), canvas_png::MEASURE, s(&g["measure"]));
    let pages = Path::new("/data/sample-design/canvas/pages");
    for case in list(&g["cases"]) {
        let Ok(text) = std::fs::read_to_string(pages.join(s(&case["file"]))) else {
            eprintln!("skipped: no {}", s(&case["file"]));
            continue;
        };
        let board = parse_board(&text).board.unwrap();
        let options = RenderOptions { theme: CanvasTheme::Light, ..RenderOptions::default() };
        let request = canvas_png::capture_request(&board, &options, s(&case["extra"])).unwrap();
        t.eq(|| s(&case["file"]).into(), (sha(request.html.as_bytes()), request.width, request.height), (s(&case["html"]).into(), case["width"].as_f64().unwrap(), case["height"].as_f64().unwrap()));
    }
    t.done("canvas page");
}

#[derive(Default)]
struct Store {
    assets: Vec<StoredAsset>,
    fail_list: bool,
    fail_create: bool,
    created: Vec<Value>,
}

impl ImageAssets for Store {
    fn list(&mut self, _: &str) -> Result<Vec<StoredAsset>, String> {
        if self.fail_list { Err("x".into()) } else { Ok(self.assets.clone()) }
    }

    fn create(&mut self, _: &str, name: &str, mime: &str, data: &[u8]) -> Result<String, String> {
        if self.fail_create && self.created.is_empty() {
            self.created.push(json!("failed"));
            return Err("disk".into());
        }
        self.created.push(json!({"name": name, "mime": mime, "sha": sha(data)}));
        Ok(format!("new-{}", self.created.len()))
    }

    fn resolve_file(&self, _: &str) -> Result<Option<PathBuf>, String> {
        Ok(None)
    }
}

#[test]
fn pictures_of_a_chat() {
    let Some(g) = golden("chat-images.json") else { return };
    let mut t = Tally::default();
    for case in list(&g["base64"]) {
        let out: String = chat_images::node_base64_decode(s(&case["s"])).iter().map(|b| format!("{b:02x}")).collect();
        t.eq(|| format!("base64 {}", case["s"]), out, s(&case["out"]).to_string());
    }
    for (i, case) in list(&g["externalize"]).iter().enumerate() {
        let messages = gora_canvas::json::parse(s(&case["messages"])).unwrap();
        let assets = list(&case["assets"])
            .iter()
            .map(|a| StoredAsset { id: s(&a["id"]).into(), sha256: a["sha256"].as_str().map(str::to_string), size: a["size"].as_u64().unwrap(), deleted: !a["deletedAt"].is_null() })
            .collect();
        let mut store = Store { assets, fail_list: case["failList"] == json!(true), fail_create: case["failCreate"] == json!(true), created: Vec::new() };
        let done = chat_images::externalize_inline_images(list(&messages), "sub", case["minChars"].as_u64().map(|n| n as usize), &mut store);
        let what = || format!("externalize {i}");
        t.eq(what, done.messages.is_none(), case["same"] == json!(true));
        t.eq(what, text_of(&done.messages.map_or(messages.clone(), Value::Array)), s(&case["out"]).to_string());
        t.eq(what, done.moved as u64, case["moved"].as_u64().unwrap());
        t.eq(what, text_of(&json!(store.created)), text_of(&case["created"]));
    }
    for case in list(&g["digests"]) {
        let out = chat_images::stored_image_digest(&case["d"], &Store::default());
        t.eq(|| format!("digest {}", case["d"]), out, case["out"].as_str().map(str::to_string));
    }
    t.eq(|| "digest of abc".into(), chat_images::base64_digest("abc"), s(&g["digestOfAbc"]).to_string());
    t.done("chat pictures");
}
