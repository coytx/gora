//! The prototype of a document as transitions between boards: the Figma `interactions` read as "this node, on this trigger, goes to
//! that board".
use crate::js;
use crate::model::*;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, PartialEq)]
pub struct Transition {
    /// Any truthy value of the file; a string in practice.
    pub kind: Value,
    pub duration: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BoardTransition {
    pub from_board: String,
    pub from_node: String,
    pub trigger: String,
    /// NAVIGATE, SWAP, OVERLAY, SCROLL_TO, CHANGE_TO, BACK, CLOSE, URL
    pub kind: String,
    pub to_board: Option<String>,
    pub to_node: Option<String>,
    pub url: Option<String>,
    pub transition: Option<Transition>,
}

pub fn project_interactions(doc: &CanvasDocument) -> Vec<BoardTransition> {
    let mut board_of: HashMap<&str, &str> = HashMap::new();
    let mut ids: HashSet<&str> = HashSet::new();
    for b in &doc.boards {
        for n in &b.nodes {
            board_of.insert(&n.id, &b.header.id);
            ids.insert(&n.id);
        }
    }
    let text = |v: Option<&Value>, default: &str| v.filter(|v| !v.is_null()).map_or_else(|| default.to_string(), js::string);
    let mut out = Vec::new();
    for b in &doc.boards {
        for n in &b.nodes {
            for i in n.interactions.iter().flatten() {
                let trigger = text(i.trigger.as_ref().and_then(|t| t.get("type")), "NONE");
                for a in i.actions.iter().flatten() {
                    let kind = text(a.get("type"), "undefined");
                    let base = BoardTransition {
                        from_board: b.header.id.clone(),
                        from_node: n.id.clone(),
                        trigger: trigger.clone(),
                        kind: kind.clone(),
                        to_board: None,
                        to_node: None,
                        url: None,
                        transition: None,
                    };
                    match kind.as_str() {
                        "NODE" => {
                            let dest = a.get("destinationId").and_then(Value::as_str).filter(|d| !d.is_empty());
                            let transition = a.get("transition").and_then(|t| {
                                let kind = t.get("type").filter(|k| js::truthy(k))?;
                                Some(Transition { kind: kind.clone(), duration: t.get("duration").and_then(Value::as_f64) })
                            });
                            out.push(BoardTransition {
                                kind: text(a.get("navigation"), "NAVIGATE"),
                                to_board: dest.and_then(|d| board_of.get(d)).map(|s| s.to_string()),
                                to_node: dest.filter(|d| ids.contains(d)).map(str::to_string),
                                transition,
                                ..base
                            });
                        }
                        "URL" => out.push(BoardTransition { url: Some(text(a.get("url"), "")), ..base }),
                        "BACK" | "CLOSE" => out.push(base),
                        _ => {}
                    }
                }
            }
        }
    }
    out
}
