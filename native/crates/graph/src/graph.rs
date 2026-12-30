//! `canvas/graph.ts`: what a busy drawing shows instead of every line (bundles, the links of the looked-at cards), the
//! path focus, and the grid a busy drawing is laid out in.
use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};

use crate::grid::GridNode;
use crate::{Collation, Error, js};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct GraphNode {
    pub id: String,
    /// "leaf" is a card, "group" a container whose inner edges stay out of the bundles; anything else is a frame.
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GraphEdge {
    pub id: String,
    pub from: String,
    pub to: String,
    pub relations: Vec<String>,
    pub count: f64,
    pub planned: bool,
    pub likely: bool,
}

/// One drawn line of a busy drawing: every link between two neighbours, as one.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Bundle {
    pub id: String,
    pub from: String,
    pub to: String,
    pub relations: Vec<String>,
    pub count: f64,
    pub planned: bool,
    pub likely: bool,
    /// Ids of the displayed edges it stands for.
    pub members: Vec<String>,
}

/// More merged edges than this and the edges stay hidden until a node is hovered.
pub const DENSE_EDGES: usize = 24;
/// More links than this at one card and they are drawn to the containers of the other ends.
pub const MAX_CARD_LINES: usize = 24;

pub fn is_busy(edges: usize, large: bool) -> bool {
    large || edges > DENSE_EDGES
}

/// Nesting and size past which a list of nodes is not a tree (the TypeScript overflows its stack on a circle).
const MAX_DEPTH: usize = 512;
const MAX_VISITS: usize = 1_000_000;
const NOT_A_TREE: Error = Error::Invalid("the nodes do not form a tree");

fn sort_by_order(mut list: Vec<String>, order: Option<&[&str]>) -> Vec<String> {
    if let Some(order) = order {
        let rank = |r: &str| order.iter().position(|o| *o == r).map_or(-1, |i| i as i64);
        list.sort_by_cached_key(|r| rank(r));
    }
    list
}

pub(crate) struct ById<'a>(HashMap<&'a str, &'a GraphNode>);

impl<'a> ById<'a> {
    pub(crate) fn new(nodes: impl IntoIterator<Item = &'a GraphNode>) -> Self {
        ById(nodes.into_iter().map(|n| (n.id.as_str(), n)).collect())
    }

    /// The containers of a node, outermost first, the node itself last (at most eight).
    fn chain(&self, id: &'a str) -> Vec<&'a str> {
        let mut out = vec![id];
        let mut p = self.0.get(id).and_then(|n| n.parent.as_deref());
        while let Some(parent) = p
            && out.len() < 8
        {
            out.push(parent);
            p = self.0.get(parent).and_then(|n| n.parent.as_deref());
        }
        out.reverse();
        out
    }

    /// A container node's children, when it is open.
    fn open(&self, id: &str) -> Option<&'a [String]> {
        let node = *self.0.get(id)?;
        if node.kind == "leaf" { None } else { node.children.as_deref() }
    }

    fn inside(&self, id: &'a str, with_self: bool, depth: usize, out: &mut Vec<&'a str>) -> Result<(), Error> {
        if depth > MAX_DEPTH || out.len() > MAX_VISITS {
            return Err(NOT_A_TREE);
        }
        match self.open(id) {
            Some(children) => {
                if with_self {
                    out.push(id);
                }
                for child in children {
                    self.inside(child, with_self, depth + 1, out)?;
                }
            }
            None => out.push(id),
        }
        Ok(())
    }
}

/// Where the paths from the top to two nodes part.
fn parting(a: &[&str], b: &[&str]) -> usize {
    let mut i = 0;
    while i + 1 < a.len() && i + 1 < b.len() && a[i] == b[i] {
        i += 1;
    }
    i
}

struct Merging {
    bundle: Bundle,
    said: IndexSet<String>,
}

fn merge(merged: &mut IndexMap<String, Merging>, from: &str, to: &str, e: &GraphEdge) {
    let id = format!("{from}>{to}");
    match merged.get_mut(&id) {
        Some(m) => {
            m.bundle.count += e.count;
            m.bundle.planned = m.bundle.planned && e.planned;
            m.bundle.likely = m.bundle.likely && e.likely;
            m.said.extend(e.relations.iter().cloned());
            m.bundle.members.push(e.id.clone());
        }
        None => {
            let bundle = Bundle {
                id: id.clone(),
                from: from.to_owned(),
                to: to.to_owned(),
                relations: Vec::new(),
                count: e.count,
                planned: e.planned,
                likely: e.likely,
                members: vec![e.id.clone()],
            };
            merged.insert(id, Merging { bundle, said: e.relations.iter().cloned().collect() });
        }
    }
}

fn said(m: Merging, order: Option<&[&str]>) -> Bundle {
    Bundle { relations: sort_by_order(m.said.into_iter().collect(), order), ..m.bundle }
}

/// The lines a busy drawing draws: each edge is lifted to the two neighbours under the nearest container both its ends
/// sit in, and all the edges between the same two neighbours become one line with their count.
pub fn bundle_edges(nodes: &[GraphNode], edges: &[GraphEdge], order: Option<&[&str]>) -> Vec<Bundle> {
    let by_id = ById::new(nodes);
    let mut merged = IndexMap::new();
    for e in edges {
        let a = by_id.chain(&e.from);
        let b = by_id.chain(&e.to);
        let i = parting(&a, &b);
        let (from, to) = (a[i], b[i]);
        if from == to {
            continue;
        }
        if i > 0 && from == e.from && to == e.to && by_id.0.get(a[i - 1]).is_some_and(|n| n.kind == "group") {
            continue;
        }
        merge(&mut merged, from, to, e);
    }
    merged.into_values().map(|m| said(m, order)).collect()
}

/// The lines of the cards that are looked at. Never more than `max` lines; the biggest stay.
pub fn lines_of(
    nodes: &[GraphNode],
    edges: &[GraphEdge],
    starts: &[String],
    max: usize,
    order: Option<&[&str]>,
) -> Result<Vec<Bundle>, Error> {
    let by_id = ById::new(nodes);
    // what stands for a start on screen: itself (its members' links are drawn from it)
    let mut start_of: HashMap<&str, &str> = HashMap::new();
    for s in starts {
        let mut inside = Vec::new();
        by_id.inside(s, true, 0, &mut inside)?;
        for id in inside {
            start_of.entry(id).or_insert(s);
        }
    }
    let own: Vec<&GraphEdge> =
        edges.iter().filter(|e| start_of.contains_key(e.from.as_str()) != start_of.contains_key(e.to.as_str())).collect();
    let stand = |id| start_of.get(id).copied();
    let distinct: HashSet<String> = own
        .iter()
        .map(|e| format!("{}>{}", stand(e.from.as_str()).unwrap_or(&e.from), stand(e.to.as_str()).unwrap_or(&e.to)))
        .collect();
    let lift = distinct.len() > max;
    let mut merged = IndexMap::new();
    for e in own {
        let out = start_of.contains_key(e.from.as_str());
        let (near_end, far_end) = if out { (&e.from, &e.to) } else { (&e.to, &e.from) };
        let Some(near) = stand(near_end.as_str()) else { continue };
        let mut far = far_end.as_str();
        if lift {
            let a = by_id.chain(near);
            let b = by_id.chain(far);
            far = b[parting(&a, &b)];
        }
        if far == near {
            continue;
        }
        let (from, to) = if out { (near, far) } else { (far, near) };
        merge(&mut merged, from, to, e);
    }
    let mut lines: Vec<Merging> = merged.into_values().collect();
    lines.sort_by(|a, b| js::by_number(b.bundle.count, a.bundle.count));
    lines.truncate(max);
    Ok(lines.into_iter().map(|m| said(m, order)).collect())
}

/// How a busy drawing places one node: the band (column), the rank inside the band, the name that orders groups of one
/// rank (none keeps the order they came in), and its size when it is not the usual one.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Placing {
    pub band: f64,
    pub rank: f64,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub size: Option<(f64, f64)>,
}

/// The grid of a busy drawing: the nodes in the order the placing names, each container's members after it in their
/// own order.
pub fn grid_spec_of<'a>(
    nodes: &[&'a GraphNode],
    placing: impl Fn(&'a GraphNode) -> Placing,
    size: (f64, f64),
    collation: &Collation,
) -> Result<Vec<GridNode>, Error> {
    struct Build<'a, 'b> {
        by_id: ById<'a>,
        placings: HashMap<&'a str, Placing>,
        size: (f64, f64),
        collation: &'b Collation,
        made: usize,
    }
    impl<'a> Build<'a, '_> {
        fn sorted(&self, list: Vec<&'a GraphNode>) -> Vec<&'a GraphNode> {
            let mut order: Vec<usize> = (0..list.len()).collect();
            js::v8_sort(&mut order, &|a: usize, b: usize| {
                let (pa, pb) = (&self.placings[list[a].id.as_str()], &self.placings[list[b].id.as_str()]);
                js::by_number(pa.rank - pb.rank, 0.0)
                    .then_with(|| match (&pa.label, &pb.label) {
                        (Some(x), Some(y)) => self.collation.compare(x, y),
                        _ => std::cmp::Ordering::Equal,
                    })
                    .then(a.cmp(&b))
            });
            order.into_iter().map(|i| list[i]).collect()
        }

        fn spec(&mut self, n: &'a GraphNode, depth: usize) -> Result<GridNode, Error> {
            self.made += 1;
            if depth > MAX_DEPTH || self.made > MAX_VISITS {
                return Err(NOT_A_TREE);
            }
            let placing = &self.placings[n.id.as_str()];
            let (w, h) = placing.size.unwrap_or(self.size);
            let band = Some(placing.band);
            let children = match n.children.as_deref() {
                Some(ids) if !ids.is_empty() => {
                    let members: Option<Vec<&GraphNode>> = ids.iter().map(|c| self.by_id.0.get(c.as_str()).copied()).collect();
                    let members = members.ok_or(Error::Invalid("a child that is not among the nodes"))?;
                    let mut out = Vec::with_capacity(ids.len());
                    for member in self.sorted(members) {
                        out.push(self.spec(member, depth + 1)?);
                    }
                    Some(out)
                }
                _ => None,
            };
            Ok(GridNode { id: n.id.clone(), w, h, band, children })
        }
    }
    let by_id = ById::new(nodes.iter().copied());
    let placings = by_id.0.iter().map(|(id, n)| (*id, placing(n))).collect();
    let mut build = Build { by_id, placings, size, collation, made: 0 };
    let top = build.sorted(nodes.iter().copied().filter(|n| n.parent.as_deref().is_none_or(str::is_empty)).collect());
    top.into_iter().map(|n| build.spec(n, 0)).collect()
}

/// Node ids to start from for a displayed node: an open container stands for everything inside it.
pub fn focus_starts(nodes: &[GraphNode], id: &str) -> Result<Vec<String>, Error> {
    let by_id = ById::new(nodes);
    let mut out = Vec::new();
    by_id.inside(id, false, 0, &mut out)?;
    Ok(out.into_iter().map(str::to_owned).collect())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Link {
    pub id: String,
    pub from: String,
    pub to: String,
}

#[derive(Debug, Serialize)]
pub struct Focus {
    pub nodes: IndexSet<String>,
    pub edges: IndexSet<String>,
}

/// Path focus: everything downstream of the start nodes and everything upstream of them.
pub fn focus_closure(edges: &[Link], starts: &[String]) -> Focus {
    let mut out: HashMap<&str, Vec<&Link>> = HashMap::new();
    let mut inn: HashMap<&str, Vec<&Link>> = HashMap::new();
    for e in edges {
        out.entry(&e.from).or_default().push(e);
        inn.entry(&e.to).or_default().push(e);
    }
    let mut focus = Focus { nodes: starts.iter().cloned().collect(), edges: IndexSet::new() };
    for (adjacent, forward) in [(&out, true), (&inn, false)] {
        let mut seen: HashSet<&str> = starts.iter().map(String::as_str).collect();
        let mut queue: Vec<&str> = starts.iter().map(String::as_str).collect();
        let mut i = 0;
        while let Some(&at) = queue.get(i) {
            i += 1;
            for e in adjacent.get(at).into_iter().flatten() {
                focus.edges.insert(e.id.clone());
                let next: &str = if forward { &e.to } else { &e.from };
                focus.nodes.insert(next.to_owned());
                if seen.insert(next) {
                    queue.push(next);
                }
            }
        }
    }
    focus
}
