//! What an edit changed of a board, for the window that holds the same board as objects: a node it already has is named by
//! its old place, so it keeps its identity (React, `WeakMap`s and the undo history rely on that).
use std::collections::HashMap;

use gora_canvas::format::header_line;
use gora_canvas::write::to_json;
use gora_canvas::{Board, Field, Node};

/// The node as the window holds it: every field it has, defaults included.
fn write_node(out: &mut String, n: &Node) {
    out.push_str("{\"id\":");
    out.push_str(&to_json(&n.id));
    out.push_str(",\"type\":");
    out.push_str(&to_json(&n.node_type));
    out.push_str(",\"name\":");
    out.push_str(&to_json(&n.name));
    if let Some(p) = &n.p {
        out.push_str(",\"p\":");
        out.push_str(&to_json(p));
    }
    for &field in Field::ALL {
        let Some(value) = n.get(field) else { continue };
        out.push_str(",\"");
        out.push_str(field.name());
        out.push_str("\":");
        out.push_str(&gora_canvas::json::stringify(&value.to_value()));
    }
    out.push('}');
}

/// `{"changed":…,"header"?:{…},"nodes"?:[old place | node]` plus the `extra` members of the call. `written`: the edit
/// wrote nodes, which is a new board for the TypeScript (an undo step, a save) even when every value stayed.
pub fn changes(prev: &Board, next: &Board, written: bool, extra: &[(&str, String)]) -> String {
    let header = prev.header != next.header;
    let nodes = prev.nodes != next.nodes;
    let mut out = format!("{{\"changed\":{}", written || header || nodes);
    if header {
        out.push_str(",\"header\":");
        out.push_str(&header_line(&next.header));
    }
    if nodes {
        let before: HashMap<&str, (usize, &Node)> = prev.nodes.iter().enumerate().map(|(i, n)| (n.id.as_str(), (i, n))).collect();
        out.push_str(",\"nodes\":[");
        for (i, n) in next.nodes.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            match before.get(n.id.as_str()) {
                Some(&(at, old)) if old == n => out.push_str(&at.to_string()),
                _ => write_node(&mut out, n),
            }
        }
        out.push(']');
    }
    for (key, value) in extra {
        out.push_str(",\"");
        out.push_str(key);
        out.push_str("\":");
        out.push_str(value);
    }
    out.push('}');
    out
}
