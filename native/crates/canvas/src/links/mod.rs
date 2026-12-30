//! Links and backend of the canvas. Two layers sit on a node and survive a re-import: the prototype (`interactions`, the Figma shape
//! kept verbatim) and the backend binding (`gora.bind`). This module reads, edits, checks and projects them.
mod arrows;
mod bind;
mod check;
mod edit;
mod journeys;
mod project;
mod suggest;

pub use arrows::*;
pub use bind::*;
pub use check::*;
pub use edit::*;
pub use journeys::*;
pub use project::*;
pub use suggest::*;

use crate::js;
use crate::model::*;
use crate::write::{Obj, WriteJson};
use indexmap::IndexMap;
use serde_json::{Map, Value};
use std::collections::HashMap;

pub const LINK_TRIGGERS: [&str; 10] = ["click", "press", "hover", "drag", "enter", "leave", "down", "up", "after", "key"];
pub const LINK_DOS: [&str; 9] = ["go", "replace", "overlay", "scroll", "back", "close", "url", "set", "cond"];
/// The Figma name of each trigger of `LINK_TRIGGERS`.
const TRIGGER_FIGMA: [&str; 10] = ["ON_CLICK", "ON_PRESS", "ON_HOVER", "ON_DRAG", "MOUSE_ENTER", "MOUSE_LEAVE", "MOUSE_DOWN", "MOUSE_UP", "AFTER_TIMEOUT", "ON_KEY_DOWN"];
/// The do's that name a place: a board (go, replace, overlay) or a node of a board (scroll).
pub const TARGET_DOS: [&str; 4] = ["go", "replace", "overlay", "scroll"];
const BOARD_DOS: [&str; 3] = ["go", "replace", "overlay"];
const MOTIONS: [&str; 7] = ["DISSOLVE", "SMART_ANIMATE", "MOVE_IN", "MOVE_OUT", "PUSH", "SLIDE_IN", "SLIDE_OUT"];

pub(crate) fn is_board_do(d: &str) -> bool {
    BOARD_DOS.contains(&d)
}

/// What an editor or an agent says about a link; `to` is a board id, a node id, a screen key `screen:web/cart` or a board name.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LinkSpec {
    pub on: String,
    pub do_: String,
    pub to: Option<String>,
    pub url: Option<String>,
    /// after: the delay in ms.
    pub ms: Option<f64>,
    /// key: the key code.
    pub key: Option<String>,
    /// A Figma transition type and its duration in ms.
    pub tr: Option<String>,
    pub tr_ms: Option<f64>,
    /// Route arguments (`{ id: "$row.id" }`): the value the destination reads.
    pub args: Option<IndexMap<String, String>>,
}

/// Some fields of a `LinkSpec`, laid over the link as it is.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LinkSpecPatch {
    pub on: Option<String>,
    pub do_: Option<String>,
    pub to: Option<String>,
    pub url: Option<String>,
    pub ms: Option<f64>,
    pub key: Option<String>,
    pub tr: Option<String>,
    pub tr_ms: Option<f64>,
    pub args: Option<IndexMap<String, String>>,
}

impl LinkSpecPatch {
    pub fn from_value(v: &Value) -> LinkSpecPatch {
        let text = |k: &str| v.get(k).filter(|v| !v.is_null()).map(js::string);
        let number = |k: &str| v.get(k).and_then(Value::as_f64);
        LinkSpecPatch {
            on: text("on"),
            do_: text("do"),
            to: text("to"),
            url: text("url"),
            ms: number("ms"),
            key: text("key"),
            tr: text("tr"),
            tr_ms: number("trMs"),
            args: v.get("args").and_then(Value::as_object).map(|m| gora_jsval::js_entries(m).into_iter().map(|(k, v)| (k.clone(), js::string(v))).collect()),
        }
    }
}

impl LinkSpec {
    pub fn from_value(v: &Value) -> LinkSpec {
        let p = LinkSpecPatch::from_value(v);
        LinkSpec { on: p.on.unwrap_or_default(), do_: p.do_.unwrap_or_default(), to: p.to, url: p.url, ms: p.ms, key: p.key, tr: p.tr, tr_ms: p.tr_ms, args: p.args }
    }
}

/// One reaction of a node as the editor reads it. `id` is `<node>#<interaction>` (`#<i>.<action>` for a further action of one).
#[derive(Clone, Debug, PartialEq)]
pub struct LinkRef {
    pub id: String,
    pub node: String,
    pub node_name: String,
    pub board: String,
    pub index: usize,
    pub on: &'static str,
    pub do_: &'static str,
    /// The destination as stored (a node id); `None` when there is none.
    pub to: Option<String>,
    /// The board of the destination; `None` when it does not exist.
    pub to_board: Option<String>,
    pub url: Option<String>,
    pub ms: Option<f64>,
    pub key: Option<String>,
    pub tr: Option<String>,
    pub tr_ms: Option<f64>,
    pub args: Option<IndexMap<String, String>>,
    /// A transition to a board or a node that is not in the document.
    pub dangling: bool,
}

impl WriteJson for LinkRef {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("id", &self.id).field("node", &self.node).field("nodeName", &self.node_name).field("board", &self.board);
        (self.index as f64).write(o.key("index"));
        o.field("on", self.on).field("do", self.do_);
        for (key, v) in [("to", &self.to), ("toBoard", &self.to_board)] {
            match v {
                Some(v) => v.write(o.key(key)),
                None => o.key(key).push_str("null"),
            }
        }
        o.opt("url", &self.url);
        if let Some(ms) = self.ms {
            ms.write(o.key("ms"));
        }
        o.opt("key", &self.key).opt("tr", &self.tr);
        if let Some(ms) = self.tr_ms {
            ms.write(o.key("trMs"));
        }
        o.opt("args", &self.args).field("dangling", &self.dangling);
        o.end();
    }
}

/// The place of every node: its board, and the node by id (a later one of the same id wins).
pub(crate) struct Index<'a> {
    pub board_of: HashMap<&'a str, &'a str>,
    pub boards: HashMap<&'a str, &'a Board>,
}

pub(crate) fn index_of(doc: &CanvasDocument) -> Index<'_> {
    let mut board_of = HashMap::new();
    let mut boards = HashMap::new();
    for b in &doc.boards {
        boards.insert(b.header.id.as_str(), b.as_ref());
        for n in &b.nodes {
            board_of.insert(n.id.as_str(), b.header.id.as_str());
        }
    }
    Index { board_of, boards }
}

/// The entries `Object.entries` gives for an object or an array.
fn entries(v: Option<&Value>) -> Vec<(String, &Value)> {
    match v {
        Some(Value::Object(m)) => gora_jsval::js_entries(m).into_iter().map(|(k, v)| (k.clone(), v)).collect(),
        Some(Value::Array(a)) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        _ => Vec::new(),
    }
}

/// `String(value ?? default)`
fn text_or(v: Option<&Value>, default: &str) -> String {
    v.filter(|v| !v.is_null()).map_or_else(|| default.to_string(), js::string)
}

struct Reaction {
    on: &'static str,
    do_: &'static str,
    to: Option<String>,
    url: Option<String>,
    ms: Option<f64>,
    key: Option<String>,
    tr: Option<String>,
    tr_ms: Option<f64>,
    args: Option<IndexMap<String, String>>,
}

fn reaction(i: &Interaction, a: &Map<String, Value>) -> Option<Reaction> {
    let trig = i.trigger.as_ref();
    let figma = text_or(trig.and_then(|t| t.get("type")), "");
    let on = LINK_TRIGGERS[TRIGGER_FIGMA.iter().position(|t| *t == figma)?];
    let do_ = match text_or(a.get("type"), "").as_str() {
        "NODE" => match text_or(a.get("navigation"), "NAVIGATE").as_str() {
            "NAVIGATE" => "go",
            "SWAP" | "CHANGE_TO" => "replace",
            "OVERLAY" => "overlay",
            "SCROLL_TO" => "scroll",
            _ => return None,
        },
        "BACK" => "back",
        "CLOSE" => "close",
        "URL" => "url",
        "SET_VARIABLE" | "SET_VARIABLE_MODE" => "set",
        "CONDITIONAL" => "cond",
        _ => return None,
    };
    let tr = a.get("transition");
    let tr_type = tr.and_then(|t| t.get("type")).and_then(Value::as_str);
    let args: IndexMap<String, String> = entries(a.get("args")).into_iter().map(|(k, v)| (k, js::string(v))).collect();
    Some(Reaction {
        on,
        do_,
        to: a.get("destinationId").and_then(Value::as_str).map(str::to_string),
        url: (do_ == "url").then(|| text_or(a.get("url"), "")),
        ms: trig.and_then(|t| t.get("timeout")).and_then(Value::as_f64).filter(|_| on == "after").map(|t| js::round(t * 1000.0)),
        key: trig.and_then(|t| t.get("keyCodes")).and_then(Value::as_array).and_then(|k| k.first()).filter(|_| on == "key").map(js::string),
        tr: tr_type.map(str::to_string),
        tr_ms: tr.filter(|_| tr_type.is_some()).and_then(|t| t.get("duration")).and_then(Value::as_f64),
        args: (!args.is_empty()).then_some(args),
    })
}

pub fn read_links(doc: &CanvasDocument) -> Vec<LinkRef> {
    let index_of_doc = index_of(doc);
    let mut out = Vec::new();
    for b in &doc.boards {
        for n in &b.nodes {
            for (index, i) in n.interactions.iter().flatten().enumerate() {
                for (j, a) in i.actions.iter().flatten().enumerate() {
                    let Some(r) = reaction(i, a) else { continue };
                    let to_board = r.to.as_deref().filter(|t| !t.is_empty()).and_then(|t| index_of_doc.board_of.get(t)).map(|b| b.to_string());
                    let id = if j > 0 { format!("{}#{index}.{j}", n.id) } else { format!("{}#{index}", n.id) };
                    out.push(LinkRef {
                        id,
                        node: n.id.clone(),
                        node_name: n.name.clone(),
                        board: b.header.id.clone(),
                        index,
                        on: r.on,
                        do_: r.do_,
                        dangling: TARGET_DOS.contains(&r.do_) && to_board.is_none(),
                        to: r.to,
                        to_board,
                        url: r.url,
                        ms: r.ms,
                        key: r.key,
                        tr: r.tr,
                        tr_ms: r.tr_ms,
                        args: r.args,
                    });
                }
            }
        }
    }
    out
}

pub fn links_of_node(doc: &CanvasDocument, node_id: &str) -> Vec<LinkRef> {
    read_links(doc).into_iter().filter(|l| l.node == node_id).collect()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub board: String,
    pub node: String,
}

/// A board id, a node id, a screen key or a board name (in this order) to the node id the interaction stores.
pub fn resolve_target(doc: &CanvasDocument, reference: &str) -> Option<Target> {
    let r = js::trim(reference);
    if r.is_empty() {
        return None;
    }
    let root = |b: &Board| Target { board: b.header.id.clone(), node: b.header.id.clone() };
    if let Some(board) = index_of(doc).board_of.get(r).filter(|b| !b.is_empty()) {
        return Some(Target { board: board.to_string(), node: r.to_string() });
    }
    if let Some(b) = doc.boards.iter().find(|b| b.header.screen.as_deref() == Some(r)) {
        return Some(root(b));
    }
    // a name shared by two sizes of one screen is ambiguous: the first (the phone) is taken
    let low = r.to_lowercase();
    doc.boards.iter().find(|b| b.header.name.to_lowercase() == low).map(|b| root(b))
}
