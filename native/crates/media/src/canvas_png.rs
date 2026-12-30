//! `canvas-png.ts` without the browser: the page to load, the script that measures it, and what comes back. The browser is the
//! caller's [`BoardCapture`].
use crate::canvas_fonts::canvas_font_css;
use gora_canvas::geometry::Rect;
use gora_canvas::model::Board;
use gora_canvas::render::{RenderOptions, board_document_html};
use indexmap::IndexMap;
use serde_json::Value;

/// Runs in the page: the box of every node relative to the board.
pub const MEASURE: &str = "(() => { const root = document.querySelector('[data-board]'); const o = root.getBoundingClientRect(); const boxes = {}; root.querySelectorAll('[data-id]').forEach((e) => { const r = e.getBoundingClientRect(); boxes[e.dataset.id] = [r.left - o.left, r.top - o.top, r.width, r.height] }); boxes[root.dataset.id] = [0, 0, o.width, o.height]; return { boxes, ran: typeof window.__gora_ran !== 'undefined' } })()";
pub const CAPTURE_TIMEOUT_MS: u64 = 60_000;

/// One viewport picture of a page at scale 1, after which `evaluate` runs in it.
#[derive(Clone, Debug, PartialEq)]
pub struct CaptureRequest {
    pub html: String,
    pub width: f64,
    pub height: f64,
    pub evaluate: &'static str,
    pub timeout_ms: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Captured {
    pub png: Vec<u8>,
    /// What `evaluate` returned.
    pub evaluated: Value,
    /// Addresses the page tried to load.
    pub blocked: Vec<String>,
}

/// A headless browser. An implementation MUST refuse every file and network load of the page (only `data:` resources) and record
/// the refused addresses.
pub trait BoardCapture {
    fn capture(&self, request: &CaptureRequest) -> Result<Captured, String>;
}

#[derive(Clone, Debug, PartialEq)]
pub struct MeasuredBoard {
    pub png: Vec<u8>,
    pub boxes: IndexMap<String, Rect>,
    pub blocked: Vec<String>,
    pub script_ran: bool,
}

/// The page of a board: the same tree the editor draws, with the embedded canvas fonts and the project's own.
pub fn capture_request(board: &Board, options: &RenderOptions<'_>, extra_font_css: &str) -> Result<CaptureRequest, String> {
    let font_css = format!("{}{extra_font_css}", canvas_font_css());
    let html = board_document_html(board, options, &font_css).map_err(|e| e.to_string())?;
    let root = board.nodes.first();
    let side = |v: Option<f64>| gora_canvas::js::max(1.0, gora_canvas::js::round(v.unwrap_or(1.0)));
    Ok(CaptureRequest { html, width: side(root.and_then(|n| n.w)), height: side(root.and_then(|n| n.h)), evaluate: MEASURE, timeout_ms: CAPTURE_TIMEOUT_MS })
}

pub fn parse_measured(captured: Captured) -> Result<MeasuredBoard, String> {
    let Some(boxes) = captured.evaluated.get("boxes").and_then(Value::as_object) else { return Err("the page returned no boxes".into()) };
    let boxes = gora_jsval::js_entries(boxes)
        .into_iter()
        .map(|(id, b)| {
            let at = |i: usize| crate::node::to_number(b.get(i));
            (id.clone(), Rect { x: at(0), y: at(1), w: at(2), h: at(3) })
        })
        .collect();
    let script_ran = captured.evaluated.get("ran").is_some_and(gora_canvas::js::truthy);
    Ok(MeasuredBoard { png: captured.png, boxes, blocked: captured.blocked, script_ran })
}

/// The picture and the boxes of a board, one viewport, its own size.
pub fn measure_board(board: &Board, options: &RenderOptions<'_>, extra_font_css: &str, browser: Option<&dyn BoardCapture>) -> Result<MeasuredBoard, String> {
    let browser = browser.ok_or("no headless browser is installed on this machine")?;
    parse_measured(browser.capture(&capture_request(board, options, extra_font_css)?)?)
}
