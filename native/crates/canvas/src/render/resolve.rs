//! Instances: every `INSTANCE` replaced by its component's nodes (ids `I<instance>;<id>`) with the overrides applied.
use super::{MAX_DEPTH, RenderError};
use crate::model::*;
use indexmap::IndexMap;
use serde_json::{Map, Value};
use std::borrow::Borrow;
use std::collections::{HashMap, HashSet};
use std::ops::Deref;

/// Every node of a document by id. Build it once when several boards of one document are drawn.
pub struct Library<'a> {
    pub(crate) by_id: HashMap<&'a str, &'a Node>,
    kids: HashMap<&'a str, Vec<&'a Node>>,
}

impl<'a> Library<'a> {
    pub fn new<B: Borrow<Board>>(boards: &'a [B]) -> Self {
        Self::of(boards.iter().map(Borrow::borrow))
    }

    pub(super) fn of(boards: impl Iterator<Item = &'a Board> + Clone) -> Self {
        let mut by_id: HashMap<&str, &Node> = HashMap::new();
        for b in boards.clone() {
            for n in &b.nodes {
                by_id.entry(n.id.as_str()).or_insert(n);
            }
        }
        let mut kids: HashMap<&str, Vec<&Node>> = HashMap::new();
        for b in boards {
            for n in &b.nodes {
                if let Some(p) = n.p.as_deref()
                    && by_id.contains_key(p)
                {
                    kids.entry(p).or_default().push(n);
                }
            }
        }
        Library { by_id, kids }
    }

    /// As much of the index as drawing `board` needs when nothing keeps one: without a component to look up, only the children of its
    /// own ids (they may stand on any board). Much cheaper than the whole index, and the same answer.
    pub(super) fn for_board(boards: impl Iterator<Item = &'a Board> + Clone, board: &'a Board) -> Self {
        let wanted: HashSet<&str> = board.nodes.iter().filter(|n| n.node_type == NodeType::Instance).filter_map(|n| n.component_id.as_deref()).collect();
        let own: HashSet<&str> = board.nodes.iter().map(|n| n.id.as_str()).collect();
        let mut kids: HashMap<&str, Vec<&Node>> = HashMap::new();
        for b in boards.clone() {
            for n in &b.nodes {
                if !wanted.is_empty() && wanted.contains(n.id.as_str()) {
                    return Self::of(boards);
                }
                if let Some(p) = n.p.as_deref()
                    && own.contains(p)
                {
                    kids.entry(p).or_default().push(n);
                }
            }
        }
        Library { by_id: HashMap::new(), kids }
    }

    fn kids_of(&self, id: &str) -> &[&'a Node] {
        self.kids.get(id).map_or(&[], Vec::as_slice)
    }
}

/// A node of a resolved tree: the stored one, or a copy made for an instance.
#[derive(Debug)]
pub enum NodeRef<'a> {
    Stored(&'a Node),
    Made(Box<Node>),
}

impl Deref for NodeRef<'_> {
    type Target = Node;

    fn deref(&self) -> &Node {
        match self {
            NodeRef::Stored(n) => n,
            NodeRef::Made(n) => n,
        }
    }
}

#[derive(Debug)]
pub struct Resolved<'a> {
    pub node: NodeRef<'a>,
    pub kids: Vec<Resolved<'a>>,
}

type Overrides = IndexMap<String, Map<String, Value>>;

struct State<'a> {
    top: String,
    ov: Overrides,
    prefix: String,
    depth: usize,
    chain: Vec<&'a str>,
}

/// TypeScript has no limit and dies of memory on instances that multiply without end; this is far above any real board.
pub(super) const MAX_RESOLVED: usize = 500_000;

fn apply_override(n: &mut Node, ov: &Map<String, Value>) {
    for (k, v) in ov {
        let Some(field) = Field::from_name(k) else { continue };
        if matches!(field, Field::Ext | Field::Gora) {
            continue;
        }
        if let Ok(value) = parse_field(field, v) {
            n.set(value);
        }
    }
}

const NOT_INHERITED: [Field; 9] = [Field::X, Field::Y, Field::Interactions, Field::Gora, Field::Ext, Field::ComponentId, Field::Overrides, Field::ComponentProperties, Field::VariantProperties];

pub(super) fn resolve<'a>(n0: &'a Node, lib: &Library<'a>) -> Result<Resolved<'a>, RenderError> {
    let mut budget = MAX_RESOLVED;
    walk(n0, lib, None, 0, &mut budget)
}

fn walk<'a>(n0: &'a Node, lib: &Library<'a>, st: Option<&State<'a>>, level: usize, budget: &mut usize) -> Result<Resolved<'a>, RenderError> {
    *budget = budget.checked_sub(1).ok_or(RenderError::TooLarge)?;
    let mut key = String::new();
    let mut n = NodeRef::Stored(n0);
    if let Some(st) = st {
        key = if st.prefix.is_empty() { n0.id.clone() } else { format!("{};{}", st.prefix, n0.id) };
        let mut copy = Box::new(n0.clone());
        copy.id = format!("I{};{key}", st.top);
        if let Some(ov) = st.ov.get(&key) {
            apply_override(&mut copy, ov);
        }
        n = NodeRef::Made(copy);
    }
    let depth = st.map_or(0, |s| s.depth);
    if n.node_type == NodeType::Instance
        && depth < 10
        && level < MAX_DEPTH
        && let Some(comp) = n.component_id.as_deref().filter(|c| !c.is_empty()).and_then(|c| lib.by_id.get(c).copied())
        && !st.is_some_and(|s| s.chain.contains(&comp.id.as_str()))
        && comp.id != n.id
    {
        let top = st.map_or_else(|| n.id.clone(), |s| s.top.clone());
        let mut ov: Overrides = st.map(|s| s.ov.clone()).unwrap_or_default();
        for (k, v) in n.overrides.iter().flatten() {
            let full = if st.is_some() { format!("{key};{k}") } else { k.clone() };
            // the outer instance wins over the inner one
            let mut merged = v.clone();
            for (f, val) in ov.get(&full).into_iter().flatten() {
                merged.insert(f.clone(), val.clone());
            }
            ov.insert(full, merged);
        }
        // the effective root: the component's fields under the instance's own
        let mut eff = match n {
            NodeRef::Made(b) => b,
            NodeRef::Stored(s) => Box::new(s.clone()),
        };
        for &field in Field::ALL {
            if NOT_INHERITED.contains(&field) || eff.has(field) {
                continue;
            }
            if let Some(v) = comp.get(field) {
                eff.set(v);
            }
        }
        let mut chain = st.map(|s| s.chain.clone()).unwrap_or_default();
        chain.push(comp.id.as_str());
        let child = State { top, ov, prefix: if st.is_some() { key } else { String::new() }, depth: depth + 1, chain };
        let mut kids = Vec::new();
        for c in lib.kids_of(&comp.id) {
            kids.push(walk(c, lib, Some(&child), level + 1, budget)?);
        }
        return Ok(Resolved { node: NodeRef::Made(eff), kids });
    }
    if level >= MAX_DEPTH {
        return Ok(Resolved { node: n, kids: Vec::new() });
    }
    let mut kids = Vec::new();
    for c in lib.kids_of(&n0.id) {
        kids.push(walk(c, lib, st, level + 1, budget)?);
    }
    Ok(Resolved { node: n, kids })
}
