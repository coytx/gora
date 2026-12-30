//! Findings: a dangling transition, an unknown request, a read without states.
use super::bind::{BindRef, read_binds};
use super::{index_of, is_board_do, read_links};
use crate::model::*;
use crate::write::{Obj, WriteJson};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, PartialEq)]
pub struct LinkFinding {
    pub id: &'static str,
    /// `warn` or `hint`.
    pub severity: &'static str,
    pub board: String,
    pub node: String,
    pub message: String,
    pub args: IndexMap<String, String>,
}

impl WriteJson for LinkFinding {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("id", self.id).field("severity", self.severity).field("board", &self.board).field("node", &self.node).field("message", &self.message).field("args", &self.args);
        o.end();
    }
}

fn finding(id: &'static str, severity: &'static str, board: &str, node: &str, message: String, args: &[(&str, &str)]) -> LinkFinding {
    let args = args.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    LinkFinding { id, severity, board: board.into(), node: node.into(), message, args }
}

/// `endpoints`: request keys the server layer knows; `None` when the project has no server to judge by.
pub fn check_links(doc: &CanvasDocument, endpoints: Option<&HashSet<String>>) -> Vec<LinkFinding> {
    let mut out = Vec::new();
    let index = index_of(doc);
    let header = |id: &str| index.boards.get(id).map(|b| &b.header);
    for l in read_links(doc) {
        let to = l.to_board.as_deref().filter(|t| !t.is_empty());
        if l.dangling {
            let what = if l.do_ == "scroll" { "node" } else { "board" };
            let message = format!("\"{}\" goes to a {what} that is not in the document", l.node_name);
            out.push(finding("links.dangling", "warn", &l.board, &l.node, message, &[("name", &l.node_name)]));
        } else if let Some(to) = to.filter(|_| is_board_do(l.do_))
            && header(to).and_then(|h| h.screen.as_deref()).is_none_or(str::is_empty)
        {
            let name = header(to).map_or("", |h| h.name.as_str());
            let message = format!("\"{}\" goes to \"{name}\", which is not linked to a screen: Схема does not see this transition", l.node_name);
            out.push(finding("links.board-unlinked", "hint", &l.board, &l.node, message, &[("name", &l.node_name), ("board", name)]));
        }
    }
    let binds = read_binds(doc);
    let mut children: HashMap<&str, HashSet<&str>> = HashMap::new();
    for BindRef { board, node, node_name: name, bind } in &binds {
        let parents = children.entry(board).or_insert_with(|| index.boards.get(board.as_str()).into_iter().flat_map(|b| &b.nodes).filter_map(|n| n.p.as_deref()).collect());
        let endpoint = bind.endpoint.as_deref().filter(|e| !e.is_empty());
        let read = matches!(bind.kind, BindKind::List | BindKind::Value);
        if (read || bind.kind == BindKind::Call) && endpoint.is_none() {
            let message = format!("\"{name}\" is bound ({}) but names no request", bind.kind.as_str());
            out.push(finding("bind.no-endpoint", "warn", board, node, message, &[("name", name)]));
        }
        if let Some(e) = endpoint
            && endpoints.is_some_and(|known| !known.contains(e))
            && bind.planned != Some(true)
        {
            let message = format!("\"{name}\" is bound to {e}, which neither the code nor the server plan has");
            out.push(finding("bind.unknown-endpoint", "warn", board, node, message, &[("name", name), ("endpoint", e)]));
        }
        if bind.kind == BindKind::List && !parents.contains(node.as_str()) {
            out.push(finding("bind.list-no-template", "warn", board, node, format!("list \"{name}\" has no element to repeat"), &[("name", name)]));
        }
        let framed = |s: Option<&String>| s.is_some_and(|s| !s.is_empty());
        if read && !bind.states.as_ref().is_some_and(|s| framed(s.loading.as_ref()) || framed(s.empty.as_ref()) || framed(s.error.as_ref())) {
            let message = format!("\"{name}\" reads data and has no loading, empty or error frame");
            out.push(finding("bind.read-no-states", "hint", board, node, message, &[("name", name)]));
        }
    }
    let mut by_board: IndexMap<&str, Vec<&BindRef>> = IndexMap::new();
    for r in &binds {
        by_board.entry(&r.board).or_default().push(r);
    }
    for (board, list) in by_board {
        let sends = |r: &BindRef| r.bind.endpoint.as_deref().is_some_and(|e| !e.is_empty());
        let has_form = list.iter().any(|r| r.bind.kind == BindKind::Form);
        let has_call_bind = list.iter().any(|r| r.bind.kind == BindKind::Call);
        let has_call = has_call_bind || list.iter().any(|r| r.bind.kind == BindKind::Form && sends(r));
        for r in &list {
            let name = &r.node_name;
            if r.bind.kind == BindKind::Field && !has_form && !has_call {
                out.push(finding("bind.field-no-form", "warn", board, &r.node, format!("field \"{name}\" has no form or button that sends it"), &[("name", name)]));
            }
            if r.bind.kind == BindKind::Form && !sends(r) && !has_call_bind {
                out.push(finding("bind.form-no-call", "warn", board, &r.node, format!("form \"{name}\" has no request to send"), &[("name", name)]));
            }
        }
    }
    out
}
