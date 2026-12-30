//! The browser side of the tool: a board is laid out by the host's browser and measured and photographed; numbered marks, the
//! contact sheet of many boards and the first screen of a tall picture.
use crate::fonts::CANVAS_FONT_CSS;
use crate::host::{Host, Page};
use gora_canvas::geometry::Rect;
use gora_canvas::raster::{Raster, decode_png, encode_png};
use gora_canvas::render::{RenderOptions, board_document_html};
use gora_canvas::review::{Boxes, TextMetric, TextMetrics};
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::{Board, Field, Node, NodeType, PaintType, js, parse_field};
use gora_jsval::js_entries;
use indexmap::IndexMap;
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const MEASURE: &str = "(() => { const root = document.querySelector('[data-board]'); const o = root.getBoundingClientRect(); const boxes = {}; const text = {};
root.querySelectorAll('[data-id]').forEach((e) => { const r = e.getBoundingClientRect(); boxes[e.dataset.id] = [r.left - o.left, r.top - o.top, r.width, r.height];
const t = e.querySelector(':scope > [data-text]'); if (t) text[e.dataset.id] = [t.scrollWidth, t.scrollHeight, e.clientWidth, e.clientHeight] });
boxes[root.dataset.id] = [0, 0, o.width, o.height]; return { boxes, text } })()";

const MAX_H: f64 = 6000.0;
const TAKEN_BYTES: usize = 48 * 1024 * 1024;

#[derive(Clone, Debug, Default)]
pub struct Measure {
    pub png: Vec<u8>,
    pub boxes: Boxes,
    pub text: TextMetrics,
    pub width: u32,
    pub height: u32,
}

/// The last pictures by what was drawn: the UI kit is looked at again and again while one element of it changes.
#[derive(Default)]
pub(crate) struct PictureCache {
    taken: IndexMap<[u8; 20], Arc<Measure>>,
}

impl PictureCache {
    fn keep(&mut self, key: [u8; 20], m: Arc<Measure>) {
        self.taken.shift_remove(&key);
        self.taken.insert(key, m);
        let mut bytes: usize = self.taken.values().map(|x| x.png.len()).sum();
        while bytes > TAKEN_BYTES && self.taken.first().is_some_and(|(k, _)| *k != key) {
            if let Some((_, old)) = self.taken.shift_remove_index(0) {
                bytes -= old.png.len();
            }
        }
    }
}

fn pixels(v: f64) -> u32 {
    // sizes of a board are 1..20000; `as` saturates what is not
    v as u32
}

fn quads(raw: &Value, key: &str) -> impl Iterator<Item = (String, [f64; 4])> {
    raw.get(key).and_then(Value::as_object).into_iter().flat_map(|o| js_entries(o)).map(|(id, v)| (id.clone(), std::array::from_fn(|i| v.get(i).and_then(Value::as_f64).unwrap_or(f64::NAN))))
}

/// What is to be drawn, for a host that draws it itself.
pub struct Drawing<'a, 'b> {
    pub board: &'a Board,
    pub options: &'b RenderOptions<'a>,
    /// The `@font-face` rules of the page.
    pub css: &'b str,
    pub scale: f64,
}

/// The browser's way to the same picture.
pub type ByBrowser<'w, T> = dyn FnMut() -> Result<T, String> + 'w;

/// Boards whose height hugs the content are laid out tall first, then taken again at their real height.
pub(crate) fn measure_board<'a>(host: &dyn Host, cache: &Mutex<PictureCache>, board: &'a Board, options: &RenderOptions<'a>, scale: f64, extra_css: &str) -> Result<Arc<Measure>, String> {
    let css = format!("{}{extra_css}", *CANVAS_FONT_CSS);
    let html = board_document_html(board, options, &css).map_err(|e| e.to_string())?;
    let Some(root) = board.nodes.first() else { return Err("a board without nodes".into()) };
    let width = pixels(js::max(1.0, js::round(root.w.unwrap_or(1.0))));
    let hug = root.layout_sizing_vertical.is_some_and(|s| s.as_str() == "HUG") || !root.h.is_some_and(|h| h > 0.0);
    let key: [u8; 20] = Sha1::new().chain_update(format!("{width}|{:?}|{hug}|{scale}|{}|", root.h, host.paints())).chain_update(&html).finalize().into();
    let known = crate::runner::lock(cache).taken.get(&key).cloned();
    if let Some(known) = known {
        crate::runner::lock(cache).keep(key, known.clone());
        return Ok(known);
    }
    let out = Arc::new(host.draw(&Drawing { board, options, css: &css, scale }, &mut || browser_measure(host, &html, board, width, hug, scale))?);
    crate::runner::lock(cache).keep(key, out.clone());
    Ok(out)
}

fn browser_measure(host: &dyn Host, html: &str, board: &Board, width: u32, hug: bool, scale: f64) -> Result<Measure, String> {
    let Some(root) = board.nodes.first() else { return Err("a board without nodes".into()) };
    let first = pixels(if hug { MAX_H } else { js::max(1.0, js::round(root.h.unwrap_or(1.0))) });
    let mut out: Option<Measure> = None;
    host.picture(html, width, first, scale, &mut |page: &mut dyn Page| {
        let mut raw = page.evaluate(MEASURE)?;
        let own = raw.get("boxes").and_then(|b| b.get(&root.id)).and_then(|b| b.get(3)).and_then(Value::as_f64);
        let mut height = js::round(own.or(root.h).unwrap_or(1.0));
        if hug {
            height = js::max(1.0, js::min(MAX_H, height));
            page.resize(pixels(height))?;
            raw = page.evaluate(MEASURE)?;
        }
        let boxes = quads(&raw, "boxes").map(|(id, [x, y, w, h])| (id, Rect { x, y, w, h })).collect();
        let text = quads(&raw, "text").map(|(id, [sw, sh, cw, ch])| (id, TextMetric { sw, sh, cw, ch })).collect();
        out = Some(Measure { png: page.screenshot()?, boxes, text, width, height: pixels(height) });
        Ok(())
    })?;
    out.ok_or_else(|| "the browser took no picture".to_string())
}

fn is_leafy(n: &Node) -> bool {
    n.node_type == NodeType::Text
        || n.node_type == NodeType::Instance
        || n.gora.as_ref().is_some_and(|g| g.role.as_deref().is_some_and(|r| !r.is_empty()) || g.icon.as_deref().is_some_and(|i| !i.is_empty()))
        || n.interactions.as_ref().is_some_and(|i| !i.is_empty())
        || n.fills.iter().flatten().any(|f| f.paint_type == PaintType::Image)
}

/// The nodes that get a mark, in drawing order, at most 40. A child of a pressable node is part of it.
pub(crate) fn markable<'a>(board: &'a Board, boxes: &Boxes) -> Vec<&'a Node> {
    let by_id: HashMap<&str, &Node> = board.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    // bounded by the number of nodes: a parent chain of a hostile file may be a ring
    let chain = |n: &'a Node| std::iter::successors(Some(n), |c| c.p.as_deref().and_then(|p| by_id.get(p).copied())).take(board.nodes.len());
    let hidden = |n: &'a Node| chain(n).any(|c| c.visible == Some(false));
    let pressable = |n: &'a Node| chain(n).skip(1).any(|c| c.gora.as_ref().and_then(|g| g.role.as_deref()).is_some_and(|r| matches!(r, "button" | "link" | "tab")));
    board.nodes.iter().enumerate().filter(|(i, n)| *i > 0 && is_leafy(n) && boxes.contains_key(&n.id) && !hidden(n) && !pressable(n)).map(|(_, n)| n).take(40).collect()
}

fn node(id: String, node_type: NodeType, name: &str, parent: &str, fields: &[(Field, Value)]) -> Node {
    let mut out = Node::new(id, node_type, name);
    out.p = Some(parent.to_string());
    for (field, value) in fields {
        if let Ok(value) = parse_field(*field, value) {
            out.set(value);
        }
    }
    out
}

/// A copy of the board with numbered badges at the marked boxes.
pub(crate) fn with_marks(board: &Board, marks: &[Rect]) -> Board {
    let mut out = board.clone();
    let Some(root) = board.nodes.first() else { return out };
    for (i, b) in marks.iter().enumerate() {
        let n = i + 1;
        // beside the box (to its left), else above it, so the label stays readable
        let mut x = b.x - 22.0;
        let mut y = b.y + js::max(0.0, js::min(b.h - 20.0, (b.h - 20.0) / 2.0));
        if x < 1.0 {
            x = b.x;
            y = b.y - 22.0;
        }
        if y < 1.0 {
            x = js::max(1.0, b.x + b.w + 2.0);
            y = js::max(1.0, b.y);
        }
        x = js::max(1.0, js::min(root.w.unwrap_or(390.0) - 21.0, x));
        let at = |y: f64, h: f64| vec![(Field::X, json!(x)), (Field::Y, json!(y)), (Field::W, json!(20)), (Field::H, json!(h)), (Field::LayoutPositioning, json!("ABSOLUTE"))];
        let solid = |color: &str| json!([{ "type": "SOLID", "color": color }]);
        let mut badge = at(y, 20.0);
        badge.extend([(Field::Fills, solid("#e5484d")), (Field::Strokes, solid("#ffffff")), (Field::StrokeWeight, json!(1.5))]);
        out.nodes.push(node(format!("mk{n}"), NodeType::Ellipse, &format!("mark {n}"), &root.id, &badge));
        let mut label = at(y + 3.0, 14.0);
        let style = json!({ "fontFamily": "PT Sans", "fontWeight": 700, "fontSize": 11, "textAlignHorizontal": "CENTER", "textAutoResize": "NONE" });
        label.extend([(Field::Characters, json!(n.to_string())), (Field::Style, style), (Field::Fills, solid("#ffffff"))]);
        out.nodes.push(node(format!("mt{n}"), NodeType::Text, &format!("mark {n}"), &root.id, &label));
    }
    out
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

pub struct SheetItem {
    pub measure: Arc<Measure>,
    pub label: String,
}

pub struct Picture {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// All the boards side by side in one picture: a few columns, the name under each, boards scaled to one cell width.
pub(crate) fn contact_sheet(host: &dyn Host, items: &[SheetItem], theme: CanvasTheme) -> Result<Picture, String> {
    host.sheet(items, theme, &mut || browser_sheet(host, items, theme))
}

fn browser_sheet(host: &dyn Host, items: &[SheetItem], theme: CanvasTheme) -> Result<Picture, String> {
    use base64::Engine;
    let cols = items.len().min(if items.len() <= 3 { 3 } else { 6 }).max(1);
    let cell: f64 = if items.len() <= 3 { 260.0 } else { 195.0 };
    let (gap, label, pad) = (12.0, 22.0, 16.0);
    let scaled: Vec<f64> = items.iter().map(|i| js::round(f64::from(i.measure.height) * cell / f64::from(i.measure.width.max(1)))).collect();
    let mut height = pad * 2.0;
    for row in scaled.chunks(cols) {
        height += js::max_of(row.iter().copied()) + label + gap;
    }
    let width = pad * 2.0 + cols as f64 * cell + (cols - 1) as f64 * gap;
    let dark = theme == CanvasTheme::Dark;
    let cells: String = items
        .iter()
        .zip(&scaled)
        .map(|(i, scaled)| {
            let (outline, ink) = if dark { ("#3a3d45", "#c8ccd4") } else { ("#d4d7de", "#3a3f4b") };
            let data = base64::engine::general_purpose::STANDARD.encode(&i.measure.png);
            format!(
                "<div style=\"width:{cell}px\"><img src=\"data:image/png;base64,{data}\" style=\"display:block;width:{cell}px;height:{scaled}px;border-radius:6px;outline:1px solid {outline}\"><div style=\"height:{label}px;line-height:{label}px;font:600 11px 'PT Sans',sans-serif;color:{ink};white-space:nowrap;overflow:hidden;text-overflow:ellipsis\">{}</div></div>",
                escape_html(&i.label)
            )
        })
        .collect();
    let back = if dark { "#0b0c0e" } else { "#eceef2" };
    let html = format!("<!doctype html><meta charset=\"utf-8\"><body style=\"margin:0;background:{back}\"><div style=\"padding:{pad}px;display:grid;grid-template-columns:repeat({cols},{cell}px);gap:{gap}px;align-items:start\">{cells}</div>");
    let (width, height) = (pixels(width), pixels(height));
    let mut png = Vec::new();
    host.picture(&html, width, height, 1.0, &mut |page: &mut dyn Page| {
        png = page.screenshot()?;
        Ok(())
    })?;
    Ok(Picture { png, width, height })
}

/// The top of a tall picture, as high as a window or a phone; `None` when the board is no taller, or the picture cannot be cut.
pub(crate) fn first_screen(m: &Measure) -> Option<Vec<u8>> {
    let h = if m.width < 700 { 844.0 } else { js::round(f64::from(m.width) * 0.625) };
    if f64::from(m.height) <= h * 1.2 {
        return None;
    }
    let r = decode_png(&m.png).ok()?;
    let rows = r.height.min(pixels(js::round(h * f64::from(r.width) / f64::from(m.width))));
    let mut data = r.data;
    data.truncate(r.width as usize * 4 * rows as usize);
    encode_png(&Raster { width: r.width, height: rows, data }).ok()
}
