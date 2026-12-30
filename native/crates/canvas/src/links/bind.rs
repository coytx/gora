//! The binding of a node to the server: reading, writing, the data id of a read.
use super::edit::{OpDone, done};
use super::index_of;
use super::journeys::slug_of;
use crate::design_keys::canonical_endpoint_ref;
use crate::edit::set_fields;
use crate::js;
use crate::model::*;
use crate::schema::Cx;
use crate::write::{Obj, WriteJson, to_value};
use serde_json::{Map, Value};

#[derive(Clone, Debug, PartialEq)]
pub struct BindRef {
    pub board: String,
    pub node: String,
    pub node_name: String,
    pub bind: Bind,
}

impl WriteJson for BindRef {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("board", &self.board).field("node", &self.node).field("nodeName", &self.node_name).field("bind", &self.bind);
        o.end();
    }
}

fn prefixed(endpoint: &str) -> String {
    if endpoint.starts_with("endpoint:") { endpoint.to_string() } else { format!("endpoint:{endpoint}") }
}

/// A node's binding as an object: an old string value is a request key (a call), anything else that does not parse is ignored.
pub fn bind_of(node: &Node) -> Option<Bind> {
    match node.gora.as_ref()?.bind.as_ref()? {
        BindValue::Key(key) if key.is_empty() => None,
        BindValue::Key(key) => {
            let endpoint = canonical_endpoint_ref(&prefixed(key))?;
            Some(Bind { endpoint: Some(endpoint), on: Some(BindOn::Click), ..Bind::new(BindKind::Call) })
        }
        BindValue::Bind(bind) => bind.validated(),
    }
}

pub fn read_binds(doc: &CanvasDocument) -> Vec<BindRef> {
    let mut out = Vec::new();
    for b in &doc.boards {
        for n in &b.nodes {
            if let Some(bind) = bind_of(n) {
                out.push(BindRef { board: b.header.id.clone(), node: n.id.clone(), node_name: n.name.clone(), bind });
            }
        }
    }
    out
}

/// `data` id of a read: a slug of the resource (`/api/orders/:id` is `orders`).
pub fn data_id_of(endpoint: Option<&str>, fallback: &str) -> String {
    // the last run without spaces, when it is a path
    let path = endpoint
        .and_then(|e| e.char_indices().rfind(|(_, c)| js::is_space(*c)).map(|(i, c)| &e[i + c.len_utf8()..]))
        .filter(|tail| tail.starts_with('/'))
        .unwrap_or("");
    let segment = path.split('/').find(|s| !s.is_empty() && *s != "api" && !s.starts_with(':') && !s.starts_with('{'));
    slug_of(segment.unwrap_or(fallback))
}

fn valid(value: &Value) -> Option<Bind> {
    let mut cx = Cx::default();
    Bind::parse(value, &mut cx).filter(|_| cx.count == 0)
}

/// Writes (or, with `None`, clears) the binding of a node. The endpoint is canonicalised; a list or a value gets its data id.
/// Returns false and leaves the board as it was when the binding is not valid.
pub fn set_bind(board: &mut Board, node_id: &str, bind: Option<&Value>) -> bool {
    let Some(node) = board.node(node_id) else { return false };
    let mut gora: Map<String, Value> = match node.gora.as_ref().map(to_value) {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let Some(bind) = bind else {
        if gora.shift_remove("bind").is_none() {
            return false;
        }
        return set_fields(board, node_id, &[(Field::Gora, Some(Value::Object(gora)))]);
    };
    let mut next = bind.as_object().cloned().unwrap_or_default();
    match next.get("endpoint").and_then(Value::as_str).filter(|e| !e.is_empty()) {
        Some(e) => {
            let Some(c) = canonical_endpoint_ref(&prefixed(e)) else { return false };
            next.insert("endpoint".into(), c.into());
        }
        None => {
            next.shift_remove("endpoint");
        }
    }
    if matches!(next.get("kind").and_then(Value::as_str), Some("list" | "value")) && !next.get("data").is_some_and(js::truthy) {
        let id = data_id_of(next.get("endpoint").and_then(Value::as_str), &node.name);
        next.insert("data".into(), id.into());
    }
    next.retain(|_, v| v.as_str() != Some(""));
    let Some(parsed) = valid(&Value::Object(next)) else { return false };
    gora.insert("bind".into(), to_value(&parsed));
    set_fields(board, node_id, &[(Field::Gora, Some(Value::Object(gora)))])
}

#[derive(Clone, Debug, PartialEq)]
pub enum BindOp {
    Set { node: String, bind: Value, by: Option<String> },
    Clear { node: String },
    /// The `bind` of a suggestion.
    Apply { node: String, bind: Value, by: Option<String> },
}

pub fn apply_bind_op(doc: &CanvasDocument, op: &BindOp) -> Result<OpDone, String> {
    let (node, bind) = match op {
        BindOp::Set { node, bind, by } | BindOp::Apply { node, bind, by } => {
            let mut bind = bind.as_object().cloned().unwrap_or_default();
            bind.insert("by".into(), by.as_deref().unwrap_or("owner").into());
            (node, Some(Value::Object(bind)))
        }
        BindOp::Clear { node } => (node, None),
    };
    let board_id = index_of(doc).board_of.get(node.as_str()).filter(|b| !b.is_empty()).map(|b| b.to_string()).ok_or_else(|| format!("No node {node}"))?;
    if let Some(bind) = &bind {
        if valid(bind).is_none() {
            return Err("bind is not valid: kind is list, value, form, field, call or route".into());
        }
        if let Some(e) = bind.get("endpoint").and_then(Value::as_str).filter(|e| !e.is_empty())
            && canonical_endpoint_ref(&prefixed(e)).is_none()
        {
            return Err(format!("\"{e}\" is not a request: write METHOD /path"));
        }
    }
    let mut board = doc.board(&board_id).cloned().ok_or_else(|| format!("No node {node}"))?;
    let changed = set_bind(&mut board, node, bind.as_ref());
    Ok(done(doc, &board_id, changed.then_some(board), |_| None))
}
