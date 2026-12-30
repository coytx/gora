//! What the viewers of `design.canvas*` read besides the document: the board list, the page of one board as the browser draws
//! it, and the findings of the links.
use crate::reply::{Reply, fail, params};
use crate::services::canvas_tool::tool;
use gora_canvas::fs_store::LoadedCanvas;
use gora_canvas::links::{check_links, suggest_binds};
use gora_canvas::render::{DocRef, RenderOptions, board_document_html};
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::uikit::is_ui_kit_board;
use gora_canvas::write::to_value;
use gora_canvas::{Board, NodeType, js, json as js_json};
use gora_canvas_tool::fonts::CANVAS_FONT_CSS;
use gora_media::google_fonts::FontSheets;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

/// The downloaded fonts of the last working copies, read again when their files change.
pub(crate) static FONT_SHEETS: LazyLock<FontSheets> = LazyLock::new(FontSheets::default);

pub(crate) fn read(root: &Path) -> anyhow::Result<(String, Arc<LoadedCanvas>)> {
    tool().store.read_canvas_shared(root).map_err(|e| fail(e.code(), e.to_string()))
}

/// `deviceOf`: the device key of the board, else its width.
fn device_of(dev: Option<&str>, width: f64) -> Value {
    match dev.filter(|d| !d.is_empty()) {
        Some(d) if d.starts_with('m') => "phone".into(),
        Some(_) => "desktop".into(),
        None if width >= 700.0 => "desktop".into(),
        None if width > 0.0 => "phone".into(),
        None => Value::Null,
    }
}

#[derive(Deserialize)]
struct Root {
    root: PathBuf,
}

/// The body of `design.canvasBoards`.
pub(crate) fn board_list(p: &Value) -> anyhow::Result<Reply> {
    let p: Root = params(p)?;
    let (rev, loaded) = read(&p.root)?;
    let keys: HashMap<&str, &str> = loaded.files.iter().map(|f| (f.id.as_str(), f.key.as_str())).collect();
    let boards: Vec<Value> = loaded
        .doc
        .boards
        .iter()
        .map(|b| {
            let root = b.nodes.first();
            let size = |v: Option<f64>| js::round(v.unwrap_or(0.0));
            let width = size(root.and_then(|n| n.w));
            json!({
                "id": b.header.id, "name": b.header.name, "page": b.header.page, "kit": is_ui_kit_board(b),
                "width": width, "height": size(root.and_then(|n| n.h)), "device": device_of(b.header.dev.as_deref(), width),
                "status": b.header.status.map_or("draft", |s| s.as_str()), "key": keys.get(b.header.id.as_str()).copied().unwrap_or(""),
                "x": b.header.x, "y": b.header.y,
            })
        })
        .collect();
    let used: HashSet<&str> = loaded.doc.boards.iter().map(|b| b.header.page.as_str()).collect();
    let pages: Vec<Value> = loaded.doc.index.pages.iter().filter(|p| used.contains(p.id.as_str())).map(|p| json!({ "id": p.id, "name": p.name })).collect();
    Ok(Reply::json(js_json::stringify(&json!({ "rev": rev, "pages": pages, "boards": boards }))))
}

#[derive(Deserialize)]
struct Page {
    root: PathBuf,
    id: String,
    theme: String,
    /// The pictures of every board, not only of this one and of the boards its instances may come from.
    #[serde(default)]
    all: bool,
    /// Only the value: the size of the root, before the page is built.
    #[serde(default)]
    probe: bool,
}

/// The page of one board, with what the browser needs to know before it has drawn it: `value` the root's size, the body the HTML.
pub(crate) fn view_page(p: &Value) -> anyhow::Result<Reply> {
    let p: Page = params(p)?;
    let (rev, loaded) = read(&p.root)?;
    let boards = &loaded.doc.boards;
    let Some(board) = boards.iter().find(|b| b.header.id == p.id) else { return Err(fail("NOT_FOUND", "No such board")) };
    let Some(root) = board.nodes.first() else { return Err(fail("RENDER", "a board without nodes")) };
    let hug = root.layout_sizing_vertical.is_some_and(|s| s.as_str() == "HUG") || !root.h.is_some_and(|h| h > 0.0);
    let value = json!({ "rev": rev, "rootId": root.id, "w": root.w, "h": root.h, "hug": hug });
    if p.probe {
        return Ok(value.into());
    }
    let shown: Vec<&Board> = if p.all {
        boards.iter().map(|b| &**b).collect()
    } else {
        let components = boards.iter().filter(|b| !Arc::ptr_eq(b, board) && b.nodes.iter().any(|n| matches!(n.node_type, NodeType::Component | NodeType::ComponentSet)));
        std::iter::once(board).chain(components).map(|b| &**b).collect()
    };
    let html = with_options(&p.root, DocRef::from(&loaded.doc), &shown, &p.theme, |options, css| board_document_html(board, options, css).map_err(|e| fail("RENDER", e.to_string())))?;
    Ok(Reply::new(value, html))
}

/// The render options and `@font-face` text of a page of this working copy, with the pictures of the boards `shown`.
pub(crate) fn with_options<T>(root: &Path, doc: DocRef<'_>, shown: &[&Board], theme: &str, f: impl FnOnce(&RenderOptions<'_>, &str) -> anyhow::Result<T>) -> anyhow::Result<T> {
    let media = tool().store.media_of_boards(root, shown).map_err(|e| fail(e.code(), e.to_string()))?;
    let fonts = FONT_SHEETS.get(root);
    let lookup = |src: &str| media.get(src).cloned();
    let options = RenderOptions {
        theme: if theme == "dark" { CanvasTheme::Dark } else { CanvasTheme::Light },
        doc: Some(doc),
        media: Some(&lookup),
        fonts: &fonts.families,
        library: None,
    };
    f(&options, &format!("{}{}", *CANVAS_FONT_CSS, fonts.css))
}

#[derive(Deserialize)]
struct Checks {
    root: PathBuf,
    /// Absent: the project has no server to judge by.
    endpoints: Option<Vec<String>>,
}

/// The body of `design.canvasLinkChecks`.
pub(crate) fn link_checks(p: &Value) -> anyhow::Result<Reply> {
    let p: Checks = params(p)?;
    let (_, loaded) = read(&p.root)?;
    let known: Option<HashSet<String>> = p.endpoints.as_ref().map(|e| e.iter().cloned().collect());
    let mut findings = check_links(&loaded.doc, known.as_ref());
    findings.truncate(200);
    let mut suggestions = suggest_binds(&loaded.doc, p.endpoints.as_deref().unwrap_or(&[]));
    suggestions.truncate(100);
    let findings: Vec<Value> = findings.iter().map(to_value).collect();
    let suggestions: Vec<Value> = suggestions.iter().map(to_value).collect();
    Ok(Reply::json(js_json::stringify(&json!({ "findings": findings, "suggestions": suggestions }))))
}
