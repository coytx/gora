//! `syncCanvasScreens`: what the canvas says about transitions and bindings goes into the screen files and journeys of «Схема».
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::links::{ScreenProjector, journeys_of_flows};
use gora_canvas::{CanvasDocument, js};
use gora_design::keys::{FileKind, KeyParts, design_file_path, parse_design_key, rest_of};
use gora_design::lock::with_design_lock;
use gora_design::parse::serialize_design_file;
use gora_design::store::{read_design_model, write_design_file};
use gora_jsval::js_take;
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;

/// `DESIGN_LIMITS.text`
const TEXT: usize = 240;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct SyncResult {
    pub screens: Vec<String>,
    pub journeys: Vec<String>,
    pub skipped: Vec<String>,
}

#[derive(Clone, Copy, Debug)]
pub struct SyncOptions<'a> {
    /// Screens to touch (all when absent).
    pub only: Option<&'a HashSet<String>>,
    /// Screens that may get a draft file when a board names them and there is none (all when absent).
    pub create: Option<&'a HashSet<String>>,
    /// `false` leaves the journeys alone.
    pub journeys: bool,
}

impl Default for SyncOptions<'_> {
    fn default() -> Self {
        SyncOptions { only: None, create: None, journeys: true }
    }
}

/// Projects the canvas onto every screen file that has boards, and drafts a journey for each flow that has none yet.
pub fn sync_canvas_screens(store: &CanvasStore, root: &Path, options: &SyncOptions<'_>) -> Result<SyncResult, String> {
    let Some(text) = root.to_str() else { return Err("the project folder has no readable name".into()) };
    with_design_lock(text, || {
        let canvas = store.read_canvas(root).map_err(|e| e.to_string())?;
        sync_locked(text, &canvas.doc, options)
    })
}

fn sync_locked(root: &str, doc: &CanvasDocument, options: &SyncOptions<'_>) -> Result<SyncResult, String> {
    let mut out = SyncResult::default();
    if doc.boards.is_empty() {
        return Ok(out);
    }
    let loaded = read_design_model(root).map_err(|e| e.message)?;
    let mut drafts: IndexMap<String, Value> = IndexMap::new();
    for board in &doc.boards {
        let header = &board.header;
        let Some(key) = header.screen.as_deref().filter(|k| !k.is_empty()) else { continue };
        if header.page == "kit" || drafts.contains_key(key) || options.create.is_some_and(|c| !c.contains(key)) {
            continue;
        }
        if !matches!(parse_design_key(key), Some(KeyParts::Screen)) {
            continue;
        }
        // by the file, not by the parsed screen: a broken file is the author's to repair, never to be written over
        let Some(rel) = design_file_path(key) else { continue };
        if loaded.files.iter().any(|f| f.path == rel) {
            continue;
        }
        let slug = rest_of(key).split_once('/').map_or("", |(_, s)| s);
        let draft = json!({
            "key": key, "name": js_take(&header.name, 80), "route": format!("/{}", slug.replace('.', "/")), "purpose": js_take(&header.name, TEXT),
            "regions": [], "states": [], "data": [], "actions": [],
        });
        drafts.insert(key.to_string(), draft);
    }
    let key_of = |v: &Value| v.get("key").map(js::string).unwrap_or_default();
    let screens: Vec<&Value> = loaded
        .screens
        .iter()
        .chain(drafts.values())
        .filter(|screen| {
            let key = key_of(screen);
            options.only.is_none_or(|only| only.contains(&key)) && doc.boards.iter().any(|b| b.header.screen.as_deref() == Some(key.as_str()))
        })
        .collect();
    let mut projector = ScreenProjector::new(doc);
    for screen in screens {
        let (next, changed) = projector.project(screen);
        let key = key_of(screen);
        if !changed && !drafts.contains_key(&key) {
            continue;
        }
        let (Some(rel), Ok((text, _))) = (design_file_path(&key), serialize_design_file(FileKind::Screen, &next)) else {
            out.skipped.push(key);
            continue;
        };
        // a new file over the limit of screens is refused: that screen is skipped, the rest is written
        match write_design_file(root, &rel, &text, Some(&loaded)) {
            Ok(()) => out.screens.push(key),
            Err(_) => out.skipped.push(key),
        }
    }
    if !options.journeys {
        return Ok(out);
    }
    let have: HashSet<String> = loaded.journeys.iter().map(key_of).collect();
    for draft in journeys_of_flows(doc) {
        let key = key_of(&draft.journey);
        if have.contains(&key) {
            continue;
        }
        let (Some(rel), Ok((text, _))) = (design_file_path(&key), serialize_design_file(FileKind::Journey, &draft.journey)) else {
            out.skipped.push(key);
            continue;
        };
        write_design_file(root, &rel, &text, Some(&loaded)).map_err(|e| e.message)?;
        out.journeys.push(key);
    }
    Ok(out)
}
