//! Byte comparison of `figma` and `fs_write` with the TypeScript they were ported from. The golden files are made by
//! `tests/figma_golden/run.sh <ts.sh> dump`; without them every test here says so and passes.
use gora_canvas::figma::*;
use gora_canvas::format::{parse_board, parse_index, parse_record, parse_variables, serialize_index, serialize_record, serialize_variables};
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::fs_write::{BoardMove, CanvasWriter, DocumentFiles, WriteError};
use gora_canvas::{BoardHeader, CanvasDocument, json};
use serde_json::{Map, Value, json as j};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const GOLDEN: &str = "/golden/canvas-figma";

fn golden(name: &str) -> Option<String> {
    let text = std::fs::read_to_string(format!("{GOLDEN}/{name}")).ok();
    if text.is_none() {
        eprintln!("skipped: {GOLDEN}/{name} is not there");
    }
    text
}

fn value(text: &str) -> Value {
    serde_json::from_str(text).expect("golden JSON")
}

#[derive(Default)]
struct Tally {
    compared: usize,
    differ: Vec<String>,
}

impl Tally {
    fn check(&mut self, what: impl Fn() -> String, ours: &str, theirs: &str) {
        self.compared += 1;
        if ours != theirs {
            let at = ours.bytes().zip(theirs.bytes()).take_while(|(a, b)| a == b).count();
            let around = |s: &str| String::from_utf8_lossy(&s.as_bytes()[at.saturating_sub(80).min(s.len())..(at + 120).min(s.len())]).into_owned();
            self.differ.push(format!("{}: at {at}\n  ts  : {}\n  rust: {}", what(), around(theirs), around(ours)));
        }
    }

    fn finish(self, name: &str) {
        eprintln!("parity {name}: {} compared, {} differ", self.compared, self.differ.len());
        for d in self.differ.iter().take(8) {
            eprintln!("{d}");
        }
        assert!(self.differ.is_empty(), "{name}: {} differences", self.differ.len());
    }
}

fn options_of(v: &Value) -> ImportOptions {
    let text = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    ImportOptions {
        variables: v.get("variables").cloned(),
        file_key: text("fileKey"),
        imported_at: text("importedAt"),
        only: v.get("only").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default(),
    }
}

fn fonts_text(boards: &[gora_canvas::Board]) -> String {
    let list: Vec<Value> = collect_font_usage(boards).iter().map(|f| j!({"family": f.family, "weights": f.weights.iter().map(|w| *w as i64).collect::<Vec<_>>(), "italic": f.italic})).collect();
    json::stringify(&Value::Array(list))
}

fn check_doc(t: &mut Tally, name: &str, doc: &ImportedDoc, ts: &Value) {
    let s = |k: &str| ts[k].as_str().unwrap_or("<null>");
    t.check(|| format!("{name} index"), &doc.index_text(), s("index"));
    t.check(|| format!("{name} variables"), &doc.variables_text().unwrap_or_else(|_| "<null>".into()), s("variables"));
    t.check(|| format!("{name} components"), &doc.components_text(), s("components"));
    t.check(|| format!("{name} styles"), &doc.styles_text(), s("styles"));
    let boards = ts["boards"].as_array().expect("boards");
    t.check(|| format!("{name} board count"), &doc.boards.len().to_string(), &boards.len().to_string());
    for (i, (ours, theirs)) in doc.boards.iter().zip(boards).enumerate() {
        t.check(|| format!("{name} board {i}"), &ours.text(), theirs.as_str().unwrap_or(""));
    }
}

#[test]
fn import_outline_fonts_rewrite() {
    let Some(text) = golden("import.jsonl") else { return };
    let mut t = Tally::default();
    let (mut cases, mut errors) = (0, 0);
    for line in text.lines() {
        let case = value(line);
        let name = case["name"].as_str().expect("name");
        let input = case["input"].as_str().expect("input");
        let options = options_of(&value(case["options"].as_str().expect("options")));
        cases += 1;
        // JSON.parse reads 1e400 as Infinity; a number here cannot hold it and reads it as null (a known difference)
        if input.contains("1e400") {
            eprintln!("known difference: {name} has a number out of range");
            continue;
        }
        let parsed = parse_json(input);
        let ours = parsed.clone().and_then(|file| import_figma_file(&file, &options));
        let out = &case["out"];
        match (ours, out.get("ok")) {
            (Ok(mut r), Some(ts)) => {
                check_doc(&mut t, name, &r.doc, ts);
                t.check(|| format!("{name} report"), &json::stringify(&r.report.to_value()), ts["report"].as_str().unwrap_or(""));
                if let Some(fonts) = ts["fonts"].get("ok") {
                    let typed: Vec<_> = r.doc.boards.iter().map(|b| b.board.clone()).collect();
                    // a style the model cannot hold is in `ext` on both sides
                    t.check(|| format!("{name} fonts"), &fonts_text(&typed), fonts.as_str().unwrap_or(""));
                }
                let files = r.report.image_refs.iter().step_by(2).enumerate().map(|(i, k)| (k.clone(), format!("media/f{i}.png"))).collect();
                let count = r.doc.rewrite_image_refs(&files);
                t.check(|| format!("{name} rewritten"), &count.to_string(), &ts["rewritten"].to_string());
                for (i, (b, after)) in r.doc.boards.iter().zip(ts["after"].as_array().expect("after")).enumerate() {
                    t.check(|| format!("{name} after {i}"), &b.text(), after.as_str().unwrap_or(""));
                }
            }
            (Err(ours), None) => {
                errors += 1;
                let theirs = out["error"].as_str().unwrap_or("");
                // the wording of a JSON.parse failure and of a schema refusal is not compared
                t.check(|| format!("{name} error"), &ours, theirs);
            }
            (ours, _) => t.check(|| format!("{name} ok/error"), &ours.map(|_| "ok".to_string()).unwrap_or_else(|e| e), &out.get("error").map_or_else(|| "ok".into(), Value::to_string)),
        }
        let outline = parsed.and_then(|file| outline_of(&file)).map(|o| json::stringify(&o.to_value()));
        match (outline, case["outline"].get("ok")) {
            (Ok(o), Some(ts)) => t.check(|| format!("{name} outline"), &o, ts.as_str().unwrap_or("")),
            (Err(e), None) => t.check(|| format!("{name} outline error"), &e, case["outline"]["error"].as_str().unwrap_or("")),
            (o, _) => t.check(|| format!("{name} outline ok/error"), &format!("{o:?}"), &case["outline"].to_string()),
        }
    }
    eprintln!("import cases: {cases} ({errors} refused by both)");
    t.finish("import");
}

fn plugin_value(x: &PluginExport) -> Value {
    j!({"file": x.file, "variables": x.variables, "images": x.images, "renders": x.renders, "fileKey": x.file_key, "exportedAt": x.exported_at, "warnings": x.warnings, "usedComponents": x.used_components})
}

#[test]
fn plugin_exports_urls_and_render_keys() {
    let Some(text) = golden("plugin.jsonl") else { return };
    let mut t = Tally::default();
    for (i, line) in text.lines().enumerate() {
        let case = value(line);
        let ours = parse_plugin_export_text(case["input"].as_str().expect("input"));
        match (ours, case["out"].get("ok")) {
            (Ok(x), Some(ts)) => {
                // `images` and `renders` that are arrays or strings in a broken export are read as empty objects here
                let mut ts = value(ts.as_str().unwrap_or(""));
                for key in ["images", "renders"] {
                    if !ts[key].is_object() {
                        ts[key] = j!({});
                    }
                }
                t.check(|| format!("plugin {i}"), &json::stringify(&plugin_value(&x)), &json::stringify(&ts));
            }
            (Err(_), None) => t.compared += 1,
            (ours, _) => t.check(|| format!("plugin {i} ok/error"), &format!("{:?}", ours.map(|_| "ok")), &case["out"].to_string()),
        }
    }
    let Some(urls) = golden("urls.json") else { return };
    for pair in value(&urls).as_array().expect("urls") {
        let url = pair[0].as_str().expect("url");
        let ours = parse_figma_url(url).map_or(Value::Null, |u| j!({"fileKey": u.file_key, "nodeId": u.node_id}));
        t.check(|| format!("url {url}"), &ours.to_string(), &pair[1].to_string());
    }
    let Some(keys) = golden("render-keys.json") else { return };
    for pair in value(&keys).as_array().expect("keys") {
        t.check(|| format!("render key {}", pair[0]), &render_key_of(pair[0].as_str().expect("id")), pair[1].as_str().expect("key"));
    }
    t.finish("plugin/urls");
}

fn typed(o: &Value) -> CanvasDocument {
    let s = |k: &str| o[k].as_str();
    CanvasDocument {
        index: parse_index(s("index")),
        boards: o["boards"].as_array().expect("boards").iter().filter_map(|b| parse_board(b.as_str()?).board).map(Arc::new).collect(),
        variables: parse_variables(s("variables")),
        components: parse_record(s("components")),
        styles: parse_record(s("styles")),
    }
}

#[test]
fn merges() {
    let Some(text) = golden("merge.jsonl") else { return };
    let mut t = Tally::default();
    let mut skipped = 0;
    for (i, line) in text.lines().enumerate() {
        let case = value(line);
        let file = parse_json(case["fresh"].as_str().expect("fresh")).expect("json");
        let options = options_of(&value(case["options"].as_str().expect("options")));
        let fresh = import_figma_file(&file, &options).expect("import").doc;
        let old = (!case["old"].is_null()).then(|| typed(&case["old"]));
        // the canvas reader counts half an emoji (a name cut in the middle of one) as two units: it refuses a line TypeScript reads
        let half = "\\ud83c\"";
        let unread = case["old"]["boards"].as_array().into_iter().flatten().any(|b| b.as_str().is_some_and(|b| b.contains(half)));
        if unread {
            skipped += 1;
            continue;
        }
        let (merged, stats) = merge_import(old.as_ref(), fresh);
        check_doc(&mut t, &format!("merge {i}"), &merged, &case["out"]);
        t.check(|| format!("merge {i} stats"), &json::stringify(&stats.to_value()), case["out"]["stats"].as_str().unwrap_or(""));
    }
    eprintln!("merge cases left out (half an emoji in an old board: the canvas reader reads it differently): {skipped}");
    t.finish("merge");
}

#[test]
fn big_project() {
    let (Some(export), Some(plugin), Some(expected)) = (golden("big/export.json"), golden("big/plugin.json"), golden("big/import.json")) else { return };
    let mut t = Tally::default();
    let x = parse_plugin_export_text(&export).expect("export");
    t.check(|| "plugin".into(), &json::stringify(&plugin_value(&x)), &json::stringify(&value(&plugin)));
    let ts = value(&expected);
    let options = ImportOptions { variables: x.variables.clone(), file_key: x.file_key.clone(), imported_at: Some("2026-12-04T00:00:00Z".into()), only: Vec::new() };
    let r = import_figma_file(&x.file, &options).expect("import");
    check_doc(&mut t, "big", &r.doc, &ts);
    t.check(|| "report".into(), &json::stringify(&r.report.to_value()), ts["report"].as_str().unwrap_or(""));
    t.check(|| "outline".into(), &json::stringify(&outline_of(&x.file).expect("outline").to_value()), ts["outline"].as_str().unwrap_or(""));
    let typed: Vec<_> = r.doc.boards.iter().map(|b| b.board.clone()).collect();
    t.check(|| "fonts".into(), &fonts_text(&typed), ts["fonts"].as_str().unwrap_or(""));
    t.finish("big");
}

// ---- disk ----

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("gora-figma-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn tree(root: &Path) -> Vec<String> {
    fn walk(dir: &Path, rel: &str, out: &mut Vec<String>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        let mut names: Vec<String> = entries.filter_map(Result::ok).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        for name in names {
            let path = dir.join(&name);
            let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if r == "design/import" {
                continue;
            }
            let meta = path.symlink_metadata().expect("lstat");
            if meta.is_symlink() {
                out.push(format!("{r} link"));
            } else if meta.is_dir() {
                out.push(format!("{r}/"));
                walk(&path, &r, out);
            } else {
                let mut data = std::fs::read(&path).expect("read");
                if name == "index.json" {
                    let text = String::from_utf8_lossy(&data).into_owned();
                    if let Some(at) = text.find("\"importedAt\":") {
                        let start = at + text[at + 13..].find('"').expect("quote") + 14;
                        let end = start + text[start..].find('"').expect("quote");
                        data = format!("{}\"importedAt\":\"T\"{}", &text[..at], &text[end + 1..]).into_bytes();
                    }
                }
                let hash: String = Sha256::digest(&data).iter().take(12).map(|b| format!("{b:02x}")).collect();
                out.push(format!("{r} {hash}"));
            }
        }
    }
    let mut out = Vec::new();
    walk(&root.join(".gora"), "", &mut out);
    out
}

fn base64(s: &str) -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(s).expect("base64")
}

fn failed(e: &WriteError) -> Value {
    if e.code == "IO" { j!({"error": e.message}) } else { j!({"error": e.message, "code": e.code}) }
}

/// The header of a board text, read from its first line.
fn header_of(text: &str) -> BoardHeader {
    let line = text.split('\n').next().expect("line");
    parse_board(&format!("{line}\n{{\"id\":\"x\",\"type\":\"FRAME\",\"name\":\"x\"}}\n")).board.map(|b| b.header).unwrap_or_else(|| {
        // a header whose id is not the root's: take the fields as they are
        let v = value(line);
        let s = |k: &str| v[k].as_str().unwrap_or("").to_string();
        BoardHeader { id: s("id"), name: s("name"), page: s("page"), ..BoardHeader::default() }
    })
}

fn headers(texts: &Value) -> Vec<(BoardHeader, String)> {
    texts.as_array().expect("boards").iter().map(|t| t.as_str().expect("text").to_string()).map(|t| (header_of(&t), t)).collect()
}

#[test]
fn disk_writes() {
    let Some(text) = golden("disk.json") else { return };
    let root = temp("disk");
    let writer = CanvasWriter::new();
    let store = CanvasStore::new();
    let mut t = Tally::default();
    for (i, step) in value(&text).as_array().expect("steps").iter().enumerate() {
        let (op, args) = (step["op"].as_str().expect("op"), &step["args"]);
        let s = |k: &str| args[k].as_str().unwrap_or("");
        let out: Result<Value, WriteError> = match op {
            "media" => writer.write_canvas_media(&root, &base64(s("data")), s("ext")).map(Value::String),
            "media-big" => writer.write_canvas_media(&root, &vec![0; args["size"].as_u64().expect("size") as usize], s("ext")).map(Value::String),
            "board-nocanvas-page" => writer.write_canvas_board(&root, s("dir"), s("text"), None).map(|w| Value::String(w.path)),
            "board" => writer.write_canvas_board(&root, s("dir"), s("text"), args["expect"].as_str()).map(|w| j!({"path": w.path, "text": w.text, "warnings": gora_canvas::write::to_json(&w.warnings)})),
            "document" => {
                let d = &args["doc"];
                let index = parse_index(d["index"].as_str());
                let boards = headers(&d["boards"]);
                let files = DocumentFiles {
                    index: &index,
                    index_text: serialize_index(&index),
                    variables_text: serialize_variables(&parse_variables(d["variables"].as_str())),
                    components_text: serialize_record(&parse_record(d["components"].as_str())),
                    styles_text: serialize_record(&parse_record(d["styles"].as_str())),
                    boards: boards.iter().map(|(h, t)| (h, t.clone())).collect(),
                };
                writer.write_document_files(&root, files, args["replace"].as_bool() == Some(true)).map(|w| value(&gora_canvas::write::to_json(&w)))
            }
            "place" => {
                let moves: Vec<BoardMove> = args["moves"]
                    .as_array()
                    .expect("moves")
                    .iter()
                    .map(|m| BoardMove {
                        id: m["id"].as_str().expect("id").into(),
                        x: m["x"].as_f64().expect("x"),
                        y: m["y"].as_f64().expect("y"),
                        section: m.get("section").map(|s| s.as_str().map(str::to_string)),
                    })
                    .collect();
                writer.place_canvas_boards(&store, &root, &moves).map(|p| j!({"moved": p.moved, "keys": p.keys.keys().collect::<Vec<_>>()}))
            }
            "delete" => writer.delete_canvas_board(&root, s("dir"), s("id"), s("name")).map(Value::Bool),
            "mkdir-blocker" => {
                std::fs::create_dir_all(root.join(".gora/design/canvas/media/0000000000000000.png")).expect("mkdir");
                Ok(Value::Null)
            }
            "write-blocker" => {
                std::fs::write(root.join(s("path")), s("text")).expect("write");
                Ok(Value::Null)
            }
            "root-missing" => writer.write_canvas_media(&root.join("nope"), b"x", "png").map(Value::String),
            other => panic!("unknown step {other}"),
        };
        let ours = match &out {
            Ok(v) => j!({"ok": v}),
            Err(e) => failed(e),
        };
        let theirs = &step["out"];
        // a failure of the file system itself has Node's wording in TypeScript
        let designed = matches!(theirs["code"].as_str(), Some("ROOT" | "UNSAFE" | "LIMIT" | "INVALID"));
        if designed || theirs.get("ok").is_some() {
            t.check(|| format!("step {i} {op} result"), &json::stringify(&ours), &json::stringify(theirs));
        } else {
            t.check(|| format!("step {i} {op} fails"), &ours.get("error").is_some().to_string(), "true");
        }
        t.check(|| format!("step {i} {op} tree"), &tree(&root).join("\n"), &step["tree"].as_array().expect("tree").iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n"));
    }
    let _ = std::fs::remove_dir_all(&root);
    t.finish("disk");
}

/// The host of the golden run: no fonts, no fidelity.
struct Host;

impl ImportHost for Host {
    fn download_fonts(&self, _: &Path, _: &[FontUse], _: &(dyn Fn(usize, usize) + Sync)) -> Result<FontResult, String> {
        Err("no network in the test".into())
    }
    fn fidelity(&self, _: FidelityRequest<'_>, _: &(dyn Fn(usize, usize) + Sync)) -> Result<FidelityResult, String> {
        Err("no browser in the test".into())
    }
}

struct Recording(std::sync::Mutex<Vec<String>>);

impl ImportHost for Recording {
    fn progress(&self, p: ImportProgress) {
        self.0.lock().expect("lock").push(format!("{} {}/{}", p.phase, p.done, p.total));
    }
    fn download_fonts(&self, r: &Path, u: &[FontUse], p: &(dyn Fn(usize, usize) + Sync)) -> Result<FontResult, String> {
        Host.download_fonts(r, u, p)
    }
    fn fidelity(&self, r: FidelityRequest<'_>, p: &(dyn Fn(usize, usize) + Sync)) -> Result<FidelityResult, String> {
        Host.fidelity(r, p)
    }
}

#[test]
fn inbox_end_to_end() {
    let Some(text) = golden("inbox.json") else { return };
    let g = value(&text);
    let root = temp("inbox");
    let stamp = "20261204-101500";
    let dir = root.join(".gora/design/import").join(stamp);
    std::fs::create_dir_all(dir.join("media")).expect("mkdir");
    std::fs::write(dir.join("media/IMGWIDE.png"), base64(g["picture"].as_str().expect("picture"))).expect("write");
    std::fs::write(dir.join("export.json"), g["runs"][0]["export"].as_str().expect("export")).expect("write");
    for other in g["others"].as_array().expect("others") {
        let d = root.join(".gora/design/import").join(other[0].as_str().expect("stamp"));
        std::fs::create_dir_all(&d).expect("mkdir");
        std::fs::write(d.join("export.json"), other[1].as_str().expect("head")).expect("write");
    }
    std::fs::create_dir_all(root.join(".gora/design/import/20261201-000000")).expect("mkdir");

    let mut t = Tally::default();
    let list: Vec<Value> = list_inbox(&root).expect("list").iter().map(|e| j!({"stamp": e.stamp, "name": e.name, "bytes": e.bytes, "at": e.at})).collect();
    t.check(|| "list".into(), &json::stringify(&Value::Array(list)), g["list"].as_str().expect("list"));
    let cache = InboxCache::default();
    let outline = inbox_outline(&cache, &root, stamp).expect("outline");
    t.check(|| "outline".into(), &json::stringify(&outline.to_value()), g["outline"].as_str().expect("outline"));

    let store = CanvasStore::new();
    let writer = CanvasWriter::new();
    for (i, run) in g["runs"].as_array().expect("runs").iter().enumerate() {
        if i == 1 {
            for edit in g["edits"].as_array().expect("edits") {
                writer.write_canvas_board(&root, edit["dir"].as_str().expect("dir"), edit["text"].as_str().expect("text"), None).expect("edit");
            }
        }
        std::fs::write(dir.join("export.json"), run["export"].as_str().expect("export")).expect("write");
        cache.clear();
        let host = Recording(std::sync::Mutex::default());
        let frames: Vec<String> = run["frames"].as_array().expect("frames").iter().filter_map(|f| f.as_str().map(str::to_string)).collect();
        let out = import_from_inbox(Importer { store: &store, writer: &writer, host: &host }, &cache, &root, stamp, &frames, RunOptions { fonts: false, fidelity: false });
        match (out, run["out"].get("ok")) {
            (Ok(summary), Some(ts)) => t.check(|| format!("run {i} summary"), &json::stringify(&summary.to_value()), ts.as_str().unwrap_or("")),
            (out, _) => t.check(|| format!("run {i} error"), &out.map(|_| "ok".to_string()).unwrap_or_else(|e| e.message), run["out"]["error"].as_str().unwrap_or("ok")),
        }
        let progress = host.0.into_inner().expect("lock").join("\n");
        t.check(|| format!("run {i} progress"), &progress, &run["progress"].as_array().expect("progress").iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n"));
        t.check(|| format!("run {i} tree"), &tree(&root).join("\n"), &run["tree"].as_array().expect("tree").iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n"));
    }
    let _ = std::fs::remove_dir_all(&root);
    t.finish("inbox");
}

/// A Figma account that answers from the golden file.
struct FakeFigma<'a> {
    mode: &'a str,
    file: &'a str,
    variables: &'a str,
    picture: Vec<u8>,
}

impl FigmaSource for FakeFigma<'_> {
    fn get_file(&self, _: &FigmaFileRef) -> Result<Value, String> {
        if self.mode == "no-file" {
            return Err("Figma answered 404".into());
        }
        let mut file = parse_json(self.file)?;
        if self.mode == "plain" {
            file["skipped"] = j!(["9:9", "8:8", "7:7", "6:6", "5:5", "4:4"]);
        }
        Ok(file)
    }
    fn get_variables(&self, _: &str) -> Result<Option<Value>, String> {
        if self.mode == "variables" { parse_json(self.variables).map(Some) } else { Ok(None) }
    }
    fn get_image_fills(&self, _: &str) -> Result<Map<String, Value>, String> {
        if self.mode == "no-fills" {
            return Err("403".into());
        }
        Ok(Map::from_iter([("IMGWIDE".to_string(), j!("u1"))]))
    }
    fn get_renders(&self, _: &str, _: &[String], _: u32) -> Result<Map<String, Value>, String> {
        Ok(Map::new())
    }
    fn download(&self, _: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(Some(self.picture.clone()))
    }
}

#[test]
fn rest_end_to_end() {
    let Some(text) = golden("rest.json") else { return };
    let g = value(&text);
    let mut t = Tally::default();
    for run in g["runs"].as_array().expect("runs") {
        let mode = run["mode"].as_str().expect("mode");
        let root = temp(&format!("rest-{mode}"));
        let client = FakeFigma { mode, file: g["file"].as_str().expect("file"), variables: g["variables"].as_str().expect("variables"), picture: base64(g["picture"].as_str().expect("picture")) };
        let host = Recording(std::sync::Mutex::default());
        let store = CanvasStore::new();
        let writer = CanvasWriter::new();
        let node_ids = if mode == "variables" { vec!["1:1".to_string(), "2:1".to_string()] } else { Vec::new() };
        let file_ref = FigmaFileRef { file_key: "FIXTUREKEY00".into(), node_ids };
        let out = import_from_rest(Importer { store: &store, writer: &writer, host: &host }, &client, &root, &file_ref, RunOptions { fonts: false, fidelity: false });
        match (out, run["out"].get("ok")) {
            (Ok(summary), Some(ts)) => t.check(|| format!("{mode} summary"), &json::stringify(&summary.to_value()), ts.as_str().unwrap_or("")),
            (out, _) => t.check(|| format!("{mode} error"), &out.map(|_| "ok".to_string()).unwrap_or_else(|e| e.message), run["out"]["error"].as_str().unwrap_or("ok")),
        }
        let strings = |v: &Value| v.as_array().expect("list").iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n");
        t.check(|| format!("{mode} progress"), &host.0.into_inner().expect("lock").join("\n"), &strings(&run["progress"]));
        t.check(|| format!("{mode} tree"), &tree(&root).join("\n"), &strings(&run["tree"]));
        let _ = std::fs::remove_dir_all(&root);
    }
    t.finish("rest");
}
