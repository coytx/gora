//! Writing links: one function for the canvas tool and the editor's panel, the same checks.
use super::*;
use crate::edit::set_fields;
use std::sync::Arc;

fn is_url(s: &str) -> bool {
    s.strip_prefix("https://").or_else(|| s.strip_prefix("http://")).is_some_and(|rest| !rest.is_empty() && gora_jsval::js_len(rest) <= 2000 && !rest.chars().any(js::is_space))
}

/// `keep_url`: the address the link has now, so a trigger edit of an imported mailto:/tel: link is not refused.
pub fn validate_spec(doc: &CanvasDocument, spec: &LinkSpec, keep_url: Option<&str>) -> Option<String> {
    if !LINK_TRIGGERS.contains(&spec.on.as_str()) {
        return Some(format!("on must be one of {}", LINK_TRIGGERS.join(", ")));
    }
    if !LINK_DOS.contains(&spec.do_.as_str()) {
        return Some(format!("do must be one of {}", LINK_DOS.join(", ")));
    }
    if spec.tr.as_deref().is_some_and(|tr| !tr.is_empty() && !MOTIONS.contains(&tr)) {
        return Some(format!("tr must be one of {}", MOTIONS.join(", ")));
    }
    let to = spec.to.as_deref().filter(|t| !t.is_empty());
    if is_board_do(&spec.do_) {
        if to.and_then(|t| resolve_target(doc, t)).is_none() {
            return Some(format!("{} needs \"to\": a board id, a screen key or a board name that exists", spec.do_));
        }
    } else if spec.do_ == "scroll" {
        if !to.is_some_and(|t| index_of(doc).board_of.contains_key(t)) {
            return Some("scroll needs \"to\": the id of a node that exists".into());
        }
    } else if spec.do_ == "url" && spec.url.as_deref() != keep_url && !is_url(spec.url.as_deref().unwrap_or("")) {
        return Some("url needs an http(s) address".into());
    }
    None
}

/// The Figma interaction a spec stands for. `to` must already be a node id (see `resolve_target`). Only the action at
/// `action_index` is rewritten: the other actions of the same Figma interaction stay as they were.
pub fn interaction_of(spec: &LinkSpec, keep: Option<&Interaction>, action_index: usize) -> Value {
    let mut trigger = keep.and_then(|k| k.trigger.clone()).unwrap_or_default();
    let figma = LINK_TRIGGERS.iter().position(|t| *t == spec.on).map(|i| TRIGGER_FIGMA[i]);
    if let Some(figma) = figma {
        trigger.insert("type".into(), figma.into());
    }
    if spec.on == "after" {
        trigger.insert("timeout".into(), number(spec.ms.unwrap_or(1000.0) / 1000.0));
    } else {
        trigger.shift_remove("timeout");
    }
    if spec.on == "key" {
        trigger.insert("keyCodes".into(), Value::Array(vec![spec.key.clone().unwrap_or_else(|| "Enter".into()).into()]));
    } else {
        trigger.shift_remove("keyCodes");
    }
    let mut action = Map::new();
    match spec.do_.as_str() {
        "back" => {
            action.insert("type".into(), "BACK".into());
        }
        "close" => {
            action.insert("type".into(), "CLOSE".into());
        }
        "url" => {
            action.insert("type".into(), "URL".into());
            action.insert("url".into(), spec.url.clone().unwrap_or_default().into());
            action.insert("openInNewTab".into(), true.into());
        }
        d => {
            action.insert("type".into(), "NODE".into());
            action.insert("destinationId".into(), spec.to.clone().map_or(Value::Null, Value::String));
            let nav = match d {
                "replace" => "SWAP",
                "overlay" => "OVERLAY",
                "scroll" => "SCROLL_TO",
                _ => "NAVIGATE",
            };
            action.insert("navigation".into(), nav.into());
            let transition = spec.tr.as_ref().filter(|t| !t.is_empty()).map_or(Value::Null, |tr| {
                let mut t = Map::new();
                t.insert("type".into(), tr.clone().into());
                if let Some(ms) = spec.tr_ms.filter(|ms| *ms != 0.0 && !ms.is_nan()) {
                    t.insert("duration".into(), number(ms));
                }
                Value::Object(t)
            });
            action.insert("transition".into(), transition);
        }
    }
    if let Some(args) = spec.args.as_ref().filter(|a| !a.is_empty()) {
        action.insert("args".into(), Value::Object(args.iter().map(|(k, v)| (k.clone(), Value::String(v.clone()))).collect()));
    }
    let mut actions: Vec<Value> = keep.and_then(|k| k.actions.as_ref()).into_iter().flatten().cloned().map(Value::Object).collect();
    match actions.get_mut(action_index) {
        Some(slot) => *slot = Value::Object(action),
        None => actions.push(Value::Object(action)),
    }
    let mut out = Map::new();
    out.insert("trigger".into(), Value::Object(trigger));
    out.insert("actions".into(), Value::Array(actions));
    if let Some(keep) = keep {
        out.extend(keep.extra.clone());
    }
    Value::Object(out)
}

fn number(n: f64) -> Value {
    serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number)
}

fn interaction_value(i: &Interaction) -> Value {
    crate::write::to_value(i)
}

/// Writes a link on a node; `spec.to` is resolved to a node id here. An invalid spec leaves the board as it was.
pub fn set_link(doc: &CanvasDocument, board_id: &str, node_id: &str, spec: &LinkSpec, index: Option<usize>, action_index: usize, keep_url: Option<&str>) -> Option<Board> {
    let mut board = doc.board(board_id)?.clone();
    let node = board.node(node_id)?;
    if validate_spec(doc, spec, keep_url).is_some() {
        return None;
    }
    let mut spec = spec.clone();
    if is_board_do(&spec.do_) {
        spec.to = resolve_target(doc, spec.to.as_deref().unwrap_or("")).map(|t| t.node);
    }
    let current = node.interactions.as_deref().unwrap_or_default();
    let mut list: Vec<Value> = current.iter().map(interaction_value).collect();
    match index.filter(|i| *i < current.len()) {
        Some(i) => list[i] = interaction_of(&spec, Some(&current[i]), action_index),
        None => list.push(interaction_of(&spec, None, 0)),
    }
    set_fields(&mut board, node_id, &[(Field::Interactions, Some(Value::Array(list)))]).then_some(board)
}

/// Removes a link; with `action_index`, only that action of an interaction that has several.
pub fn remove_link(board: &mut Board, node_id: &str, index: usize, action_index: Option<usize>) -> bool {
    let Some(current) = board.node(node_id).and_then(|n| n.interactions.as_ref()).filter(|l| index < l.len()) else { return false };
    let mut next = current.clone();
    let actions = next[index].actions.as_ref().map_or(0, Vec::len);
    match action_index.filter(|j| actions > 1 && *j < actions) {
        Some(j) => {
            if let Some(list) = next[index].actions.as_mut() {
                list.remove(j);
            }
        }
        None => {
            next.remove(index);
        }
    }
    let values = next.iter().map(interaction_value).collect();
    set_fields(board, node_id, &[(Field::Interactions, Some(Value::Array(values)))])
}

#[derive(Clone, Debug, PartialEq)]
pub struct LinkId {
    pub node: String,
    /// As `Number()` reads the digits.
    pub index: f64,
    pub action: f64,
}

/// Which of the links a node has points at an id from `read_links`.
pub fn parse_link_id(id: &str) -> Option<LinkId> {
    let (node, tail) = id.rsplit_once('#')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let (index, action) = match tail.split_once('.') {
        Some((i, a)) => (i, Some(a)),
        None => (tail, None),
    };
    if node.is_empty() || node.contains(['\n', '\r', '\u{2028}', '\u{2029}']) || !digits(index) || !action.is_none_or(digits) {
        return None;
    }
    Some(LinkId { node: node.to_string(), index: index.parse().ok()?, action: action.map_or(Some(0.0), |a| a.parse().ok())? })
}

#[derive(Clone, Debug, PartialEq)]
pub enum LinkOp {
    Add { node: String, spec: LinkSpec },
    Set { link: String, spec: LinkSpecPatch },
    Remove { link: String },
    Clear { node: String },
}

/// The new document, the boards that changed and the link the operation is about.
#[derive(Clone, Debug)]
pub struct OpDone {
    pub doc: CanvasDocument,
    pub changed: Vec<String>,
    pub link: Option<LinkRef>,
}

pub(crate) fn replace_board(doc: &CanvasDocument, next: Board) -> CanvasDocument {
    let next = Arc::new(next);
    let mut out = doc.clone();
    for b in out.boards.iter_mut().filter(|b| b.header.id == next.header.id) {
        *b = next.clone();
    }
    out
}

/// The document with the board replaced, or unchanged when there is nothing new.
pub(crate) fn done(doc: &CanvasDocument, board_id: &str, next: Option<Board>, link: impl FnOnce(&CanvasDocument) -> Option<LinkRef>) -> OpDone {
    let changed = next.iter().map(|_| board_id.to_string()).collect();
    let doc = match next {
        Some(next) => replace_board(doc, next),
        None => doc.clone(),
    };
    let link = link(&doc);
    OpDone { doc, changed, link }
}

pub fn apply_link_op(doc: &CanvasDocument, op: &LinkOp) -> Result<OpDone, String> {
    let index = index_of(doc);
    let board_of = |node: &str| index.board_of.get(node).filter(|b| !b.is_empty()).map(|b| b.to_string()).ok_or_else(|| format!("No node {node}"));
    let board_copy = |id: &str| doc.board(id).cloned().ok_or_else(|| format!("No node {id}"));
    match op {
        LinkOp::Clear { node } => {
            let board_id = board_of(node)?;
            let mut board = board_copy(&board_id)?;
            let changed = set_fields(&mut board, node, &[(Field::Interactions, Some(Value::Array(Vec::new())))]);
            Ok(done(doc, &board_id, changed.then_some(board), |_| None))
        }
        LinkOp::Add { node, spec } => {
            let board_id = board_of(node)?;
            if let Some(error) = validate_spec(doc, spec, None) {
                return Err(error);
            }
            let next = set_link(doc, &board_id, node, spec, None, 0, None);
            let mut out = done(doc, &board_id, next, |_| None);
            // the board is reported as changed even when nothing could be written
            out.changed = vec![board_id.clone()];
            let count = out.doc.board(&board_id).and_then(|b| b.node(node)).and_then(|n| n.interactions.as_ref()).map_or(1, Vec::len);
            out.link = read_links(&out.doc).into_iter().find(|l| l.node == *node && Some(l.index) == count.checked_sub(1) && !l.id.contains('.'));
            Ok(out)
        }
        LinkOp::Remove { link } | LinkOp::Set { link, .. } => {
            let at = parse_link_id(link).ok_or_else(|| format!("\"{link}\" is not a link id (node#index)"))?;
            let board_id = board_of(&at.node)?;
            let number = gora_jsval::number_to_string;
            let wanted = if at.action != 0.0 { format!("{}#{}.{}", at.node, number(at.index), number(at.action)) } else { format!("{}#{}", at.node, number(at.index)) };
            let current = read_links(doc).into_iter().find(|l| l.id == wanted).ok_or_else(|| format!("{} has no link {}", at.node, number(at.index)))?;
            // the link exists, so both numbers are places
            let (i, j) = (at.index as usize, at.action as usize);
            let LinkOp::Set { spec: patch, .. } = op else {
                let mut board = board_copy(&board_id)?;
                let changed = remove_link(&mut board, &at.node, i, Some(j));
                let mut out = done(doc, &board_id, changed.then_some(board), |_| None);
                out.changed = vec![board_id.clone()];
                return Ok(out);
            };
            if current.do_ == "set" || current.do_ == "cond" {
                let kind = if current.do_ == "set" { "variable" } else { "conditional" };
                return Err(format!("{link} is a Figma {kind} action: it is kept as it is and cannot be edited here"));
            }
            let p = patch.clone();
            let merged = LinkSpec {
                on: p.on.unwrap_or_else(|| current.on.to_string()),
                do_: p.do_.unwrap_or_else(|| current.do_.to_string()),
                to: p.to.or_else(|| current.to.clone().filter(|t| !t.is_empty())),
                url: p.url.or_else(|| current.url.clone()),
                ms: p.ms.or(current.ms),
                key: p.key.or_else(|| current.key.clone()),
                tr: p.tr.or_else(|| current.tr.clone()),
                tr_ms: p.tr_ms.or(current.tr_ms),
                args: p.args.or_else(|| current.args.clone()),
            };
            if let Some(error) = validate_spec(doc, &merged, current.url.as_deref()) {
                return Err(error);
            }
            let next = set_link(doc, &board_id, &at.node, &merged, Some(i), j, current.url.as_deref());
            Ok(done(doc, &board_id, next, |d| read_links(d).into_iter().find(|l| l.id == current.id)))
        }
    }
}
