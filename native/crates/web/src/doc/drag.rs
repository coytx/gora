//! A drag of the editor (`applyDrag`, `applyItems` of `canvas-editor-view.tsx`): the pointer's delta in, the snapped box,
//! the guides and the distance marks out as numbers, the preview board kept here and drawn by `render`.
use std::sync::Arc;

use gora_canvas::edit;
use gora_canvas::geometry::{self, Axis, DragMode, DragOptions, Guide, Handle, Rect, ResizeOptions, SnapOptions};
use gora_canvas::js;
use gora_canvas::transform::{Lin, is_identity};
use gora_canvas::{AxisSizing, Board, Field, FieldValue, LayoutMode, Node, NodeType, SizingMode, TextAutoResize, parse_field};
use serde::Deserialize;
use wasm_bindgen::prelude::*;

use super::{CanvasDoc, holds_components};
use super::changes::changes;
use crate::js_error;
use crate::measure::{Mark, distance_marks};
use crate::tree_ops::{self, round2};

#[derive(Clone, Copy, Deserialize)]
struct Box4 {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

impl From<Box4> for Rect {
    fn from(b: Box4) -> Rect {
        Rect { x: b.x, y: b.y, w: b.w, h: b.h }
    }
}

/// One node of a gesture: what it was when the pointer went down.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DragItem {
    id: String,
    start_box: Box4,
    local: Box4,
    lin: Lin,
    flow: bool,
    root: bool,
}

/// The keys held during a move of the pointer.
#[derive(Clone, Copy, Debug, Default)]
pub struct Keys {
    /// Cmd or Ctrl: no snapping.
    pub meta: bool,
    pub shift: bool,
    pub alt: bool,
}

pub(super) struct Drag {
    pub board_id: String,
    mode: DragMode,
    items: Vec<DragItem>,
    union: Rect,
    frame: Rect,
    others: Vec<Rect>,
    plain: bool,
    /// The board the gesture started from (the duplicated one after Alt).
    base: Arc<Board>,
    pub preview: Arc<Board>,
    pub rev: u64,
    /// The preview wrote nodes, so letting go takes an approval back.
    touched: bool,
    duplicated: bool,
}

fn mode_of(kind: &str) -> Option<DragMode> {
    if kind == "move" {
        return Some(DragMode::Move);
    }
    geometry::HANDLES.into_iter().find(|h: &Handle| h.as_str() == kind).map(DragMode::Resize)
}

type Patch = Vec<(Field, Option<FieldValue>)>;

/// A number through its schema, as `setFields` takes it: rounded to four decimals, dropped when it is not one.
fn number(patch: &mut Patch, field: Field, v: f64) {
    if let Ok(v) = parse_field(field, &v.into()) {
        patch.push((field, Some(v)));
    }
}

fn size_patch(node: &Node, start: Rect, to: Rect, patch: &mut Patch) {
    number(patch, Field::W, round2(to.w));
    number(patch, Field::H, round2(to.h));
    if (to.w - start.w).abs() > 0.01 {
        patch.push((Field::LayoutSizingHorizontal, Some(FieldValue::LayoutSizingHorizontal(SizingMode::Fixed))));
    }
    if (to.h - start.h).abs() > 0.01 {
        patch.push((Field::LayoutSizingVertical, Some(FieldValue::LayoutSizingVertical(SizingMode::Fixed))));
    }
    if matches!(node.layout_mode, Some(LayoutMode::Horizontal | LayoutMode::Vertical)) {
        patch.push((Field::PrimaryAxisSizingMode, Some(FieldValue::PrimaryAxisSizingMode(AxisSizing::Fixed))));
        patch.push((Field::CounterAxisSizingMode, Some(FieldValue::CounterAxisSizingMode(AxisSizing::Fixed))));
    }
    if node.node_type == NodeType::Text
        && let Some(style) = &node.style
    {
        let auto = if (to.h - start.h).abs() > 0.01 {
            Some(TextAutoResize::None)
        } else if style.text_auto_resize == Some(TextAutoResize::WidthAndHeight) && (to.w - start.w).abs() > 0.01 {
            Some(TextAutoResize::Height)
        } else {
            None
        };
        if let Some(auto) = auto {
            let mut style = style.clone();
            style.text_auto_resize = Some(auto);
            patch.push((Field::Style, Some(FieldValue::Style(style))));
        }
    }
}

/// `itemPatch`: what one node takes when its box becomes `to`.
fn item_patch(item: &DragItem, node: &Node, to: Rect, resize: bool) -> Patch {
    let mut patch = Patch::new();
    let start = Rect::from(item.start_box);
    if item.root {
        if resize {
            size_patch(node, start, to, &mut patch);
        }
        return patch;
    }
    if (resize && !is_identity(item.lin)) || (!resize && item.flow) {
        return patch;
    }
    let l = geometry::parent_space_delta(item.lin, to.x - start.x, to.y - start.y);
    if !resize || !item.flow {
        number(&mut patch, Field::X, round2(item.local.x + l.x));
        number(&mut patch, Field::Y, round2(item.local.y + l.y));
    }
    if resize {
        size_patch(node, start, to, &mut patch);
    }
    patch
}

impl Drag {
    /// Sets the preview to the items moved or scaled from their union at the start to `to`. True when it wrote nodes.
    fn apply(&mut self, to: Rect, resize: bool) -> bool {
        let base = self.base.clone();
        let preview = Arc::make_mut(&mut self.preview);
        preview.header.clone_from(&base.header);
        let from = self.union;
        let sx = if from.w > 0.0 { to.w / from.w } else { 1.0 };
        let sy = if from.h > 0.0 { to.h / from.h } else { 1.0 };
        let mut wrote = false;
        for item in &self.items {
            let start = Rect::from(item.start_box);
            let nb = if self.items.len() == 1 {
                to
            } else {
                Rect { x: to.x + (start.x - from.x) * sx, y: to.y + (start.y - from.y) * sy, w: start.w * sx, h: start.h * sy }
            };
            if item.root && !resize {
                preview.header.x = js::round(base.header.x + (nb.x - start.x));
                preview.header.y = js::round(base.header.y + (nb.y - start.y));
            }
            let Some(node) = base.node(&item.id) else { continue };
            let patch = item_patch(item, node, nb, resize);
            if !patch.is_empty() {
                wrote |= edit::set_values(preview, &item.id, patch);
            }
        }
        wrote
    }

    /// Puts the dragged nodes back as they were at the start.
    fn restore(&mut self) {
        let preview = Arc::make_mut(&mut self.preview);
        for item in &self.items {
            if let Some(was) = self.base.node(&item.id) {
                for n in preview.nodes.iter_mut().filter(|n| n.id == item.id) {
                    n.clone_from(was);
                }
            }
        }
    }
}

impl CanvasDoc {
    pub fn begin_drag(&mut self, board: &str, kind: &str, items: &str, frame: &[f64], others: &[f64], plain: bool) -> Result<(), String> {
        let items: Vec<DragItem> = serde_json::from_str(items).map_err(|e| e.to_string())?;
        if items.is_empty() {
            return Err("nothing to drag".to_owned());
        }
        let mode = mode_of(kind).ok_or("unknown drag")?;
        let base = self.stored(board)?;
        let union = tree_ops::union_of(&items.iter().map(|i| Rect::from(i.start_box)).collect::<Vec<_>>());
        let rect = |&[x, y, w, h]: &[f64; 4]| Rect { x, y, w, h };
        let frame = frame.first_chunk().map(rect).ok_or("no frame")?;
        let others = others.as_chunks().0.iter().map(rect).collect();
        let rev = self.boards.get(board).map_or(0, |s| s.rev);
        self.drag = Some(Drag { board_id: board.to_owned(), mode, items, union, frame, others, plain, preview: base.clone(), base, rev, touched: false, duplicated: false });
        Ok(())
    }

    /// `[x, y, w, h, board x, board y, guides, (axis, at, from, to)*, marks, (x1, y1, x2, y2, length)*]`
    pub fn move_drag(&mut self, screen_dx: f64, screen_dy: f64, zoom: f64, keys: Keys) -> Result<Vec<f64>, String> {
        let rev = self.tick();
        let drag = self.drag.as_mut().ok_or("no drag")?;
        let (mut dx, mut dy) = (screen_dx, screen_dy);
        let moving = drag.mode == DragMode::Move;
        if moving && keys.shift {
            if dx.abs() > dy.abs() {
                dy = 0.0;
            } else {
                dx = 0.0;
            }
        }
        let options = DragOptions {
            snap: SnapOptions { threshold: None, grid: 0.0, disabled: keys.meta || !drag.plain },
            resize: ResizeOptions { min: Some(1.0), keep_ratio: keys.shift && !moving, from_center: keys.alt && !moving },
        };
        let (to, guides): (Rect, Vec<Guide>) = geometry::drag_gesture(drag.union, drag.mode, dx, dy, zoom, drag.frame, &drag.others, options);
        let before: Vec<Node> = drag.items.iter().filter_map(|i| drag.preview.node(&i.id).cloned()).collect();
        drag.restore();
        drag.touched = drag.apply(to, !moving) || drag.duplicated;
        let after = drag.items.iter().filter_map(|i| drag.preview.node(&i.id));
        if !after.eq(before.iter()) {
            drag.rev = rev;
        }
        let marks: Vec<Mark> = if drag.plain { distance_marks(to, &drag.others, drag.frame) } else { Vec::new() };
        let mut out = Vec::with_capacity(8 + guides.len() * 4 + marks.len() * 5);
        out.extend([to.x, to.y, to.w, to.h, drag.preview.header.x, drag.preview.header.y, guides.len() as f64]);
        for g in guides {
            out.extend([f64::from(u8::from(g.axis == Axis::Y)), g.at, g.from, g.to]);
        }
        out.push(marks.len() as f64);
        for m in marks {
            out.extend([m.x1, m.y1, m.x2, m.y2, m.length]);
        }
        Ok(out)
    }

    /// Alt: the copies stay where the originals are and are dragged. The ids of the dragged items, in their order.
    pub fn duplicate_drag(&mut self, random: &mut tree_ops::Random<'_>) -> Result<Vec<String>, String> {
        let rev = self.tick();
        let drag = self.drag.as_mut().ok_or("no drag")?;
        let ids: Vec<String> = drag.items.iter().map(|i| i.id.clone()).collect();
        if let Some((copy, made)) = tree_ops::duplicate_nodes(&drag.base, &ids, (0.0, 0.0), random) {
            let top = tree_ops::top_level_ids(&drag.base, &ids);
            for item in &mut drag.items {
                if let Some(new) = top.iter().position(|id| *id == item.id).and_then(|at| made.get(at)) {
                    item.id.clone_from(new);
                }
            }
            drag.base = Arc::new(copy);
            drag.preview = drag.base.clone();
            drag.rev = rev;
            drag.touched = true;
            drag.duplicated = true;
            if holds_components(&drag.base) {
                self.owners = None;
            }
        }
        Ok(self.drag.iter().flat_map(|d| d.items.iter().map(|i| i.id.clone())).collect())
    }

    /// Lets go: `commit` stores the preview and answers what changed; else it is dropped.
    pub fn end_drag_with(&mut self, commit: bool) -> Result<String, String> {
        let Some(drag) = self.drag.take() else { return Ok("{\"changed\":false}".to_owned()) };
        // the ids of copies made with Alt leave the index again
        if holds_components(&drag.preview) {
            self.owners = None;
        }
        let stored = self.stored(&drag.board_id)?;
        if !commit {
            return Ok(changes(&stored, &stored, false, &[]));
        }
        let next = Arc::unwrap_or_clone(drag.preview);
        Ok(self.commit(&stored, next, drag.touched, &[]))
    }
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = Math, js_name = random)]
    fn math_random() -> f64;
}

#[wasm_bindgen]
impl CanvasDoc {
    /// `kind`: "move" or a handle. `items`: JSON of the gesture's items. `frame` and `others` are x, y, w, h.
    #[wasm_bindgen(js_name = dragStart)]
    pub fn drag_start(&mut self, board: &str, kind: &str, items: &str, frame: &[f64], others: &[f64], plain: bool) -> Result<(), JsError> {
        self.begin_drag(board, kind, items, frame, others, plain).map_err(js_error)
    }

    #[wasm_bindgen(js_name = dragDuplicate)]
    pub fn drag_duplicate(&mut self) -> Result<Vec<String>, JsError> {
        self.duplicate_drag(&mut math_random).map_err(js_error)
    }

    #[wasm_bindgen(js_name = dragMove)]
    pub fn drag_move(&mut self, dx: f64, dy: f64, zoom: f64, meta: bool, shift: bool, alt: bool) -> Result<Vec<f64>, JsError> {
        self.move_drag(dx, dy, zoom, Keys { meta, shift, alt }).map_err(js_error)
    }

    #[wasm_bindgen(js_name = dragEnd)]
    pub fn drag_end(&mut self, commit: bool) -> Result<String, JsError> {
        self.end_drag_with(commit).map_err(js_error)
    }
}
