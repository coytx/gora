//! The editor's edits of one board: fields (`edit.ts`) and structure (`tree-ops.ts`). Every one answers with what changed
//! (see `changes`), after `revokeApproval`.
use std::collections::HashMap;

use gora_canvas::edit;
use gora_canvas::geometry::Rect;
use gora_canvas::uikit::is_ui_kit_board;
use gora_canvas::write::to_json;
use gora_canvas::{Board, BoardStatus, Field, Paint, parse_field};
use serde_json::{Map, Value};
use wasm_bindgen::prelude::*;

use super::CanvasDoc;
use super::changes::changes;
use crate::js_error;
use crate::tree_ops::{self, Align, ShapeKind};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = Math, js_name = random)]
    fn math_random() -> f64;
}

type Extra<'a> = Vec<(&'a str, String)>;

fn ids_json(ids: &[String]) -> String {
    to_json(ids)
}

/// `setFields` with a patch object; `unset` names the keys that were `undefined`.
fn set_patch(board: &mut Board, id: &str, patch: &Map<String, Value>, unset: &[String]) -> bool {
    let fields: Vec<(Field, Option<Value>)> = patch
        .iter()
        .filter_map(|(k, v)| Some((Field::from_name(k)?, Some(v.clone()))))
        .chain(unset.iter().filter_map(|k| Some((Field::from_name(k)?, None))))
        .collect();
    edit::set_fields(board, id, &fields)
}

impl CanvasDoc {
    /// Stores the board an edit of the editor made. `touched`: its nodes were written, which takes an approval back.
    pub fn commit(&mut self, prev: &Board, mut next: Board, touched: bool, extra: &[(&str, String)]) -> String {
        // `unplaced`: the UI kit is shown where the editor lays it out, its boards keep their own place
        if is_ui_kit_board(prev) {
            next.header.x = prev.header.x;
            next.header.y = prev.header.y;
        }
        if touched && prev.header.status == Some(BoardStatus::Approved) && next.header.status == Some(BoardStatus::Approved) {
            next.header.status = Some(BoardStatus::Draft);
        }
        let out = changes(prev, &next, touched, extra);
        self.put(next);
        out
    }

    /// An edit that gives a new board, or `None` when there is nothing to do.
    fn structural(&mut self, id: &str, op: impl FnOnce(&Board) -> Option<(Board, Extra<'static>)>) -> Result<String, String> {
        let prev = self.stored(id)?;
        Ok(match op(&prev) {
            Some((next, extra)) => self.commit(&prev, next, true, &extra),
            None => "{\"changed\":false}".to_owned(),
        })
    }

    /// `[[node id, patch, unset?], …]`, applied one after another.
    pub fn apply_patches(&mut self, id: &str, patches: &str) -> Result<String, String> {
        #[derive(serde::Deserialize)]
        struct One(String, Map<String, Value>, #[serde(default)] Vec<String>);
        let patches: Vec<One> = serde_json::from_str(patches).map_err(|e| e.to_string())?;
        let prev = self.stored(id)?;
        let mut next = (*prev).clone();
        let mut hit = false;
        for One(node, patch, unset) in &patches {
            hit |= set_patch(&mut next, node, patch, unset);
        }
        Ok(if hit { self.commit(&prev, next, true, &[]) } else { "{\"changed\":false}".to_owned() })
    }

    fn field_edit(&mut self, id: &str, op: impl FnOnce(&mut Board) -> bool) -> Result<String, String> {
        let prev = self.stored(id)?;
        let mut next = (*prev).clone();
        Ok(if op(&mut next) { self.commit(&prev, next, true, &[]) } else { "{\"changed\":false}".to_owned() })
    }
}

#[wasm_bindgen]
impl CanvasDoc {
    /// `setFields` of one or several nodes (also the children an instance draws, through its overrides).
    #[wasm_bindgen(js_name = setFields)]
    pub fn set_fields(&mut self, board: &str, patches: &str) -> Result<String, JsError> {
        self.apply_patches(board, patches).map_err(js_error)
    }

    #[wasm_bindgen(js_name = setText)]
    pub fn set_text(&mut self, board: &str, node: &str, characters: &str) -> Result<String, JsError> {
        self.field_edit(board, |b| edit::set_text(b, node, characters)).map_err(js_error)
    }

    /// `current`: the fills as they are drawn (JSON), for a node that is not in the file.
    #[wasm_bindgen(js_name = setSolidFill)]
    pub fn set_solid_fill(&mut self, board: &str, node: &str, color: &str, current: Option<String>) -> Result<String, JsError> {
        let fills: Option<Vec<Paint>> = current
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|v| match parse_field(Field::Fills, &v) {
                Ok(gora_canvas::FieldValue::Fills(f)) => Some(f),
                _ => None,
            });
        self.field_edit(board, |b| edit::set_solid_fill(b, node, color, fills.as_deref())).map_err(js_error)
    }

    /// The board's place on its page.
    #[wasm_bindgen(js_name = setPosition)]
    pub fn set_position(&mut self, board: &str, x: f64, y: f64) -> Result<String, JsError> {
        let prev = self.stored(board).map_err(js_error)?;
        let mut next = (*prev).clone();
        next.header.x = x;
        next.header.y = y;
        let out = changes(&prev, &next, false, &[]);
        self.put(next);
        Ok(out)
    }

    #[wasm_bindgen(js_name = deleteNodes)]
    pub fn delete_nodes(&mut self, board: &str, ids: Vec<String>) -> Result<String, JsError> {
        self.structural(board, |b| Some((tree_ops::delete_nodes(b, &ids)?, Vec::new()))).map_err(js_error)
    }

    #[wasm_bindgen(js_name = duplicateNodes)]
    pub fn duplicate_nodes(&mut self, board: &str, ids: Vec<String>, dx: f64, dy: f64) -> Result<String, JsError> {
        self.structural(board, |b| {
            let (next, made) = tree_ops::duplicate_nodes(b, &ids, (dx, dy), &mut math_random)?;
            Some((next, vec![("ids", ids_json(&made))]))
        })
        .map_err(js_error)
    }

    /// Keeps the copy here: it may be pasted into another board.
    #[wasm_bindgen(js_name = copyNodes)]
    pub fn copy_nodes(&mut self, board: &str, ids: Vec<String>) -> Result<bool, JsError> {
        let prev = self.stored(board).map_err(js_error)?;
        let clip = tree_ops::copy_nodes(&prev, &ids);
        let made = clip.is_some();
        if made {
            self.clip = clip;
        }
        Ok(made)
    }

    #[wasm_bindgen(js_name = pasteNodes)]
    pub fn paste_nodes(&mut self, board: &str, parent: Option<String>, dx: f64, dy: f64) -> Result<String, JsError> {
        let Some(clip) = self.clip.clone() else { return Ok("{\"changed\":false}".to_owned()) };
        self.structural(board, |b| {
            let (next, made) = tree_ops::paste_nodes(b, &clip, parent.as_deref(), (dx, dy), &mut math_random)?;
            Some((next, vec![("ids", ids_json(&made))]))
        })
        .map_err(js_error)
    }

    /// `boxes` are x, y, w, h of the nodes `box_ids`, as the browser laid them out.
    #[wasm_bindgen(js_name = moveNodes)]
    pub fn move_nodes(&mut self, board: &str, ids: Vec<String>, parent: &str, index: Option<f64>, box_ids: Vec<String>, boxes: &[f64]) -> Result<String, JsError> {
        let abs: HashMap<String, Rect> = box_ids.into_iter().zip(boxes.as_chunks().0.iter().map(|&[x, y, w, h]: &[f64; 4]| Rect { x, y, w, h })).collect();
        self.structural(board, |b| Some((tree_ops::move_nodes(b, &ids, parent, index, Some(&abs))?, Vec::new()))).map_err(js_error)
    }

    #[wasm_bindgen(js_name = shiftOrder)]
    pub fn shift_order(&mut self, board: &str, ids: Vec<String>, direction: i32) -> Result<String, JsError> {
        self.structural(board, |b| Some((tree_ops::shift_order(b, &ids, direction > 0)?, Vec::new()))).map_err(js_error)
    }

    #[wasm_bindgen(js_name = groupNodes)]
    pub fn group_nodes(&mut self, board: &str, ids: Vec<String>, name: &str) -> Result<String, JsError> {
        self.structural(board, |b| {
            let (next, id) = tree_ops::group_nodes(b, &ids, name, &mut math_random)?;
            Some((next, vec![("id", to_json(&id))]))
        })
        .map_err(js_error)
    }

    #[wasm_bindgen(js_name = ungroupNode)]
    pub fn ungroup_node(&mut self, board: &str, id: &str) -> Result<String, JsError> {
        self.structural(board, |b| {
            let (next, made) = tree_ops::ungroup_node(b, id)?;
            Some((next, vec![("ids", ids_json(&made))]))
        })
        .map_err(js_error)
    }

    /// A shape drawn on the board (`newId`, `makeNode`, `insertNode`). `kind`: FRAME, RECTANGLE, ELLIPSE or TEXT.
    #[wasm_bindgen(js_name = insertShape)]
    #[allow(clippy::too_many_arguments)]
    pub fn insert_shape(&mut self, board: &str, kind: &str, x: f64, y: f64, w: f64, h: f64, name: &str, parent: &str) -> Result<String, JsError> {
        let kind = ShapeKind::from_name(kind).ok_or_else(|| js_error("unknown shape"))?;
        self.structural(board, |b| {
            let id = tree_ops::new_id(b, &Default::default(), &mut math_random);
            let node = tree_ops::make_node(kind, Rect { x, y, w, h }, name, &id, parent);
            Some((tree_ops::insert_node(b, node)?, vec![("id", to_json(&id))]))
        })
        .map_err(js_error)
    }

    #[wasm_bindgen(js_name = renameNode)]
    pub fn rename_node(&mut self, board: &str, id: &str, name: &str) -> Result<String, JsError> {
        self.structural(board, |b| Some((tree_ops::rename_node(b, id, name)?, Vec::new()))).map_err(js_error)
    }

    /// `how`: left, hcenter, right, top, vcenter or bottom.
    #[wasm_bindgen(js_name = alignNodes)]
    pub fn align_nodes(&mut self, board: &str, ids: Vec<String>, how: &str) -> Result<String, JsError> {
        self.structural(board, |b| Some((tree_ops::align_nodes(b, &ids, Align::from_name(how))?, Vec::new()))).map_err(js_error)
    }
}
