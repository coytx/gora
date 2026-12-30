//! `canvas.*`: the canvas of a working copy. Reads answer with ready JSON in the body; writes of one working copy run in the
//! order they came.
use crate::registry::{Plan, Service};
use crate::reply::{Reply, Request, fail, no_method, params};
use crate::sched::Lane;
use crate::services::canvas_figma;
use crate::services::canvas_tool::tool;
use crate::services::canvas_view::{self, read};
use crate::services::design_lock::with_design_lock;
use gora_canvas::figma::{ImportOptions, ImportResult, import_figma_file, parse_json};
use gora_canvas::format::serialize_board;
use gora_canvas::fs_store::{LoadedCanvas, StoreError};
use gora_canvas::fs_write::{BoardMove, DocumentFiles, WriteError};
use gora_canvas::write::to_value;
use gora_canvas_tool::bind::{SyncOptions, sync_canvas_screens};
use gora_canvas::{Board, CanvasIndex, json as js_json};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The reader, the writer and the turns are the ones of the agents' tool (`canvas_tool`): one of each for the process.
pub struct Canvas;

/// A step that changes files of a working copy: in the turn of the agents' tool and the owner's changes, then in the line of
/// the design writers.
pub(crate) fn writing<R>(root: &Path, step: impl FnOnce() -> R) -> R {
    tool().turns.exclusive(root, || match root.to_str() {
        Some(text) => with_design_lock(text, step),
        None => step(),
    })
}

#[derive(Deserialize)]
struct Root {
    root: PathBuf,
}

#[derive(Deserialize)]
struct Doc {
    root: PathBuf,
    /// Board file path to the key the caller already holds.
    #[serde(default)]
    known: HashMap<String, String>,
}

#[derive(Deserialize)]
struct Ids {
    root: PathBuf,
    ids: Vec<String>,
}

#[derive(Deserialize)]
struct Refs {
    root: PathBuf,
    refs: Vec<String>,
}

#[derive(Deserialize)]
struct WriteBoard {
    root: PathBuf,
    page: String,
    id: Option<String>,
}

#[derive(Deserialize)]
struct WriteMedia {
    root: PathBuf,
    ext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteFile {
    root: PathBuf,
    rel: String,
    max_bytes: usize,
}

#[derive(Deserialize)]
struct Place {
    root: PathBuf,
    moves: Vec<Move>,
}

#[derive(Deserialize)]
struct Move {
    id: String,
    x: f64,
    y: f64,
    /// Absent keeps the section, `null` takes the board out of it.
    #[serde(default, deserialize_with = "present")]
    section: Option<Option<String>>,
}

fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Deserialize)]
struct Delete {
    root: PathBuf,
    page: String,
    id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportJson {
    root: PathBuf,
    file_key: Option<String>,
    imported_at: String,
    replace: bool,
}

/// `design.canvasImportJson`: the body is the Figma file the owner handed in.
fn import_json(p: &ImportJson, body: &[u8]) -> anyhow::Result<Reply> {
    let not_figma = |why: &str| fail("NOT_FIGMA", format!("This is not a Figma file JSON: {why}"));
    // Node words a text that is not JSON as `JSON.parse` does; one nested too deep is JSON to it
    let file = parse_json(&String::from_utf8_lossy(body))
        .map_err(|why| if why.starts_with("The file is nested deeper") { not_figma(&why) } else { fail("NOT_JSON", "not JSON") })?;
    if !file.get("document").is_some_and(|d| d.is_object() || d.is_array()) {
        return Err(not_figma("no `document`"));
    }
    writing(&p.root, || {
        let existing = tool().store.read_canvas(&p.root).map_err(store_error)?;
        if !existing.doc.boards.is_empty() && !p.replace {
            return Err(fail("CONFLICT", "The canvas already has boards: importing again would replace them. Pass replace to confirm."));
        }
        let options = ImportOptions { file_key: p.file_key.clone(), imported_at: Some(p.imported_at.clone()), ..ImportOptions::default() };
        let ImportResult { doc, report } = import_figma_file(&file, &options).map_err(anyhow::Error::msg)?;
        if doc.boards.is_empty() {
            return Err(fail("NO_FRAMES", "The file has no frames to import"));
        }
        let files = DocumentFiles {
            index: &doc.index,
            index_text: doc.index_text(),
            variables_text: doc.variables_text(),
            components_text: doc.components_text(),
            styles_text: doc.styles_text(),
            boards: doc.boards.iter().map(|b| (&b.board.header, b.text())).collect(),
        };
        let written = tool().writer.write_document_files(&p.root, files, p.replace).map_err(write_error)?;
        let skipped: Vec<Value> = written.skipped.iter().map(|s| json!({ "id": s.id, "name": s.name, "reason": s.reason })).collect();
        Ok(Reply::json(js_json::stringify(&json!({
            "boards": written.boards, "skipped": skipped, "removed": written.removed, "nodes": report.nodes, "issues": report.issues.len(),
            "images": report.image_refs.len(), "fontsSubstituted": report.fonts_substituted, "unsupported": report.unsupported.len(), "truncated": report.truncated,
        }))))
    })
}

#[derive(Deserialize)]
struct Turn {
    root: PathBuf,
    call: u64,
}

/// A read-change-write step of a TypeScript writer: it runs in Node while this call holds the turn and the design lock.
fn turn(request: &Request) -> anyhow::Result<Reply> {
    let p: Turn = params(&request.params)?;
    writing(&p.root, || request.host.call("canvas.turn.held", &json!({ "call": p.call }), &[], HELD))?;
    Ok(Value::Null.into())
}

/// As long as Node waits for the step (`folder-turn.ts`).
const HELD: Duration = Duration::from_secs(20 * 60);

#[derive(Deserialize)]
struct Sync {
    root: PathBuf,
    only: Option<HashSet<String>>,
    create: Option<HashSet<String>>,
    journeys: Option<bool>,
}

fn store_error(e: StoreError) -> anyhow::Error {
    fail(e.code(), e.to_string())
}

fn write_error(e: WriteError) -> anyhow::Error {
    fail(e.code, e.message)
}

/// The index as `parseIndex` returns it.
fn index_value(index: &CanvasIndex) -> Value {
    let mut out = Map::new();
    out.insert("v".into(), 2.into());
    if let Some(source) = &index.source {
        out.insert("source".into(), source.clone());
    }
    let pages = index.pages.iter().map(|p| {
        let mut o = Map::new();
        o.insert("id".into(), p.id.as_str().into());
        o.insert("name".into(), p.name.as_str().into());
        o.insert("dir".into(), p.dir.as_str().into());
        if let Some(color) = &p.background_color {
            o.insert("backgroundColor".into(), color.as_str().into());
        }
        if let Some(points) = &p.flow_starting_points {
            o.insert("flowStartingPoints".into(), Value::Array(points.clone()));
        }
        if let Some(device) = &p.prototype_device {
            o.insert("prototypeDevice".into(), device.clone());
        }
        Value::Object(o)
    });
    out.insert("pages".into(), pages.collect());
    out.into()
}

/// The boards as `canvasDoc` hands them out; `wanted` chooses by id and file.
fn boards_value(loaded: &LoadedCanvas, wanted: impl Fn(&Board, Option<(&str, &str)>) -> bool) -> Vec<Value> {
    let files: HashMap<&str, _> = loaded.files.iter().map(|f| (f.id.as_str(), f)).collect();
    loaded
        .doc
        .boards
        .iter()
        .filter_map(|board| {
            let file = files.get(board.header.id.as_str());
            if !wanted(board, file.map(|f| (f.path.as_str(), f.key.as_str()))) {
                return None;
            }
            Some(json!({
                "id": board.header.id, "page": board.header.page, "path": file.map_or(board.header.id.as_str(), |f| f.path.as_str()),
                "key": file.map_or("", |f| f.key.as_str()), "text": serialize_board(board), "v1": file.is_some_and(|f| f.v1),
            }))
        })
        .collect()
}

/// The body of `design.canvasDoc`.
fn doc_json(rev: &str, loaded: &LoadedCanvas, known: &HashMap<String, String>) -> String {
    let doc = &loaded.doc;
    let paths: HashMap<&str, &str> = loaded.files.iter().map(|f| (f.id.as_str(), f.path.as_str())).collect();
    let paths: Vec<&str> = doc.boards.iter().map(|b| paths.get(b.header.id.as_str()).copied().unwrap_or(&b.header.id)).collect();
    let boards = boards_value(loaded, |_, file| file.is_none_or(|(path, key)| known.get(path).map(String::as_str) != Some(key)));
    let gaps: Vec<Value> = loaded.gaps.iter().map(|g| json!({ "path": g.path, "message": g.message })).collect();
    js_json::stringify(&json!({
        "rev": rev, "index": index_value(&doc.index), "variables": to_value(&doc.variables), "components": doc.components,
        "styles": doc.styles, "paths": paths, "boards": boards, "gaps": gaps,
    }))
}

fn media_json(media: impl IntoIterator<Item = (String, String)>) -> Reply {
    let media: Map<String, Value> = media.into_iter().map(|(k, v)| (k, v.into())).collect();
    Reply::json(js_json::stringify(&json!({ "media": media })))
}

impl Service for Canvas {
    fn plan(&self, method: &str, params: &Value) -> Option<Plan> {
        let write = || Plan { lane: Lane::Heavy, key: Some(format!("canvas:{}", params["root"].as_str().unwrap_or(""))) };
        match method {
            "revision" | "variables" | "plan" => Some(Lane::Quick.into()),
            "doc" | "boards" | "media" | "boardMedia" | "boardList" | "viewPage" | "linkChecks" | "figmaOutline" => Some(Lane::Heavy.into()),
            // network and pictures; only the write of the document takes the canvas's turn
            "figmaImport" => Some(Lane::Long.into()),
            // `turn` holds the writers' line while Node does a step of its own (`canvas.turn.held`)
            "writeBoard" | "writeMedia" | "writeDesignFile" | "place" | "deleteBoard" | "importJson" | "syncScreens" | "turn" => Some(write()),
            _ => None,
        }
    }

    fn call(&self, request: Request) -> anyhow::Result<Reply> {
        match request.method.as_str() {
            "figmaOutline" => return canvas_figma::outline(&request),
            "figmaImport" => return canvas_figma::import(request),
            "turn" => return turn(&request),
            _ => {}
        }
        let Request { method, params: p, body, .. } = request;
        match method.as_str() {
            "revision" => {
                let p: Root = params(&p)?;
                let revision = tool().store.canvas_revision(&p.root).map_err(store_error)?;
                let boards = revision.files.keys().filter(|k| k.ends_with(".jsonl")).count();
                let value = json!({ "rev": revision.rev, "boards": boards });
                Ok(Reply::new(value, gora_canvas::write::to_json(&revision)))
            }
            "variables" => {
                let p: Root = params(&p)?;
                let variables = tool().store.read_variables(&p.root).map_err(store_error)?;
                Ok(Reply::json(variables.map_or_else(|| "null".into(), |v| gora_canvas::write::to_json(&v))))
            }
            // the body is the text of plan.json
            "plan" => {
                let p: Root = params(&p)?;
                let text = tool().store.read_plan_text(&p.root).map_err(store_error)?;
                Ok(Reply::new(json!({ "found": text.is_some() }), text.unwrap_or_default()))
            }
            "doc" => {
                let p: Doc = params(&p)?;
                let (rev, loaded) = read(&p.root)?;
                Ok(Reply::new(json!({ "rev": rev }), doc_json(&rev, &loaded, &p.known)))
            }
            "boards" => {
                let p: Ids = params(&p)?;
                let (rev, loaded) = read(&p.root)?;
                let ids: HashSet<&str> = p.ids.iter().map(String::as_str).collect();
                let boards = boards_value(&loaded, |b, _| ids.contains(b.header.id.as_str()));
                Ok(Reply::new(json!({ "rev": rev }), js_json::stringify(&json!({ "rev": rev, "boards": boards }))))
            }
            "media" => {
                let p: Refs = params(&p)?;
                Ok(media_json(tool().store.media_of_refs(&p.root, &p.refs).map_err(store_error)?))
            }
            "boardMedia" => {
                let p: Ids = params(&p)?;
                let (_, loaded) = read(&p.root)?;
                let ids: HashSet<&str> = p.ids.iter().map(String::as_str).collect();
                let boards: Vec<&Board> = loaded.doc.boards.iter().filter(|b| ids.contains(b.header.id.as_str())).map(|b| &**b).collect();
                Ok(media_json(tool().store.media_of_boards(&p.root, &boards).map_err(store_error)?))
            }
            "boardList" => canvas_view::board_list(&p),
            "viewPage" => canvas_view::view_page(&p),
            "linkChecks" => canvas_view::link_checks(&p),
            "importJson" => {
                let p: ImportJson = params(&p)?;
                import_json(&p, &body)
            }
            "syncScreens" => {
                let p: Sync = params(&p)?;
                let options = SyncOptions { only: p.only.as_ref(), create: p.create.as_ref(), journeys: p.journeys.unwrap_or(true) };
                let done = writing(&p.root, || sync_canvas_screens(&tool().store, &p.root, &options)).map_err(|e| fail("INVALID", e))?;
                Ok(Reply::json(js_json::stringify(&json!({ "screens": done.screens, "journeys": done.journeys, "skipped": done.skipped }))))
            }
            "writeBoard" => {
                let p: WriteBoard = params(&p)?;
                let text = String::from_utf8_lossy(&body);
                let done = writing(&p.root, || tool().writer.write_canvas_board(&p.root, &p.page, &text, p.id.as_deref())).map_err(write_error)?;
                Ok(Reply::new(json!({ "path": done.path, "warnings": done.warnings.len() }), done.text))
            }
            "writeMedia" => {
                let p: WriteMedia = params(&p)?;
                let reference = writing(&p.root, || tool().writer.write_canvas_media(&p.root, &body, &p.ext)).map_err(write_error)?;
                Ok(json!({ "ref": reference }).into())
            }
            "writeDesignFile" => {
                let p: WriteFile = params(&p)?;
                writing(&p.root, || tool().writer.write_design_atomic(&p.root, &p.rel, &body, p.max_bytes)).map_err(write_error)?;
                Ok(Value::Null.into())
            }
            "place" => {
                let p: Place = params(&p)?;
                let moves: Vec<BoardMove> = p.moves.into_iter().map(|m| BoardMove { id: m.id, x: m.x, y: m.y, section: m.section }).collect();
                let placed = writing(&p.root, || tool().writer.place_canvas_boards(&tool().store, &p.root, &moves)).map_err(write_error)?;
                Ok(Reply::json(gora_canvas::write::to_json(&placed)))
            }
            "deleteBoard" => {
                let p: Delete = params(&p)?;
                let deleted = writing(&p.root, || tool().writer.delete_canvas_board(&p.root, &p.page, &p.id, &p.name)).map_err(write_error)?;
                Ok(json!({ "deleted": deleted }).into())
            }
            other => Err(no_method(other)),
        }
    }
}
