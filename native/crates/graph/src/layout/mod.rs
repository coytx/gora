//! `canvas/layout.ts`: layered orthogonal layout with nested groups. Pure and deterministic.
//!
//! Columns left to right: what calls stands to the left of what is called. A rank too tall for the panel is wrapped
//! into several columns; of the ways to wrap, the one that shows the map biggest in the panel wins.
mod arrange;
mod label;
mod lines;
mod ranks;

use std::collections::HashMap;
use std::collections::hash_map::Entry;

use indexmap::{IndexMap, IndexSet};

use crate::geom::{EdgeRoute, LayoutResult, Pt, Rect, SpecEdge, SpecNode};
use crate::js;

pub use label::{label_box, label_lines, LabelBox};

/// Height of the header a container draws.
pub const DRAWN_HEADER: f64 = 28.0;
/// Space above the members of a compound node for its header: a member card may travel toward it with the pointer.
pub const GROUP_HEADER: f64 = 48.0;
pub const GROUP_PAD: f64 = 14.0;
/// The band a container's ports stand in: below the title row, not on it.
const CONTAINER_BAND: f64 = DRAWN_HEADER + 40.0;
/// Every card and every passing line starts on this grid, so rows line up across the columns.
const GRID: f64 = 12.0;
const GAP_Y: f64 = 24.0;
const GAP_X: f64 = 28.0;
/// Distance between two lanes of a channel.
const LANE: f64 = 8.0;
/// Free space between a lane and the cards beside the channel.
const CLEAR: f64 = 14.0;
const LABEL_PAD: f64 = 10.0;
const MIN_CHANNEL: f64 = 44.0;
const LOOSE_GAP: f64 = 48.0;
/// A wrapped column is never lower than this.
const MIN_CAP: f64 = 330.0;
const DEFAULT_ASPECT: f64 = 1.5;

fn snap(v: f64) -> f64 {
    ((v - 1e-6) / GRID).ceil() * GRID
}

/// The TypeScript would have thrown here; the map is then laid out without its lines.
#[derive(Debug)]
struct Broken;

type Laid<T> = Result<T, Broken>;

#[derive(Clone, Default)]
struct Arranged {
    rects: IndexMap<String, Rect>,
    edges: IndexMap<String, EdgeRoute>,
    w: f64,
    h: f64,
}

/// Puts the parts of a map together: the linked part, then the open groups nothing outside is linked to and the cards
/// nothing is linked to, under a linked part that is wider than the panel's shape and to the right of a taller one.
fn compose(main: &Arranged, apart: Option<&Arranged>, loose: &[&SpecNode], below: bool, aspect: f64) -> Arranged {
    let mut out = main.clone();
    let put = |out: &mut Arranged, part: &Arranged, dx: f64, dy: f64| {
        for (id, r) in &part.rects {
            out.rects.insert(id.clone(), Rect { x: r.x + dx, y: r.y + dy, w: r.w, h: r.h });
        }
        for (id, e) in &part.edges {
            out.edges.insert(
                id.clone(),
                EdgeRoute {
                    points: e.points.iter().map(|p| Pt { x: p.x + dx, y: p.y + dy }).collect(),
                    label: e.label.map(|l| Rect { x: l.x + dx, y: l.y + dy, ..l }),
                },
            );
        }
        out.w = js::max(out.w, dx + part.w);
        out.h = js::max(out.h, dy + part.h);
    };
    let n = loose.len();
    let tallest = js::max_of(loose.iter().map(|b| b.h));
    let cell_w = if n > 0 { js::max_of(loose.iter().map(|b| b.w)) + GAP_X } else { 0.0 };
    let cell_h = if n > 0 { snap(tallest + GAP_Y) } else { 0.0 };
    let grid = |out: &mut Arranged, x: f64, y: f64, per_row: f64| {
        for (i, node) in loose.iter().enumerate() {
            let i = i as f64;
            out.rects.insert(
                node.id.clone(),
                Rect { x: x + (i % per_row) * cell_w, y: y + (i / per_row).floor() * cell_h, w: node.w, h: node.h },
            );
        }
        let n = n as f64;
        out.w = js::max(out.w, x + js::min(n, per_row) * cell_w - GAP_X);
        out.h = js::max(out.h, y + (n / per_row).ceil() * cell_h - (cell_h - tallest));
    };
    let count = n as f64;
    if main.rects.is_empty() && apart.is_none() {
        if n > 0 {
            let per_row = js::min(count, js::max(1.0, js::round(((count * aspect * cell_h) / cell_w).sqrt())));
            grid(&mut out, 0.0, 0.0, per_row);
        }
    } else if below {
        let top = if main.rects.is_empty() { 0.0 } else { snap(main.h + LOOSE_GAP) };
        let mut x = 0.0;
        if let Some(apart) = apart {
            put(&mut out, apart, 0.0, top);
            x = apart.w + LOOSE_GAP;
        }
        if n > 0 {
            let fit = ((js::max(main.w, x) - x + GAP_X) / cell_w).floor();
            if fit >= 1.0 {
                grid(&mut out, x, top, fit);
            } else {
                let y = snap(top + apart.map_or(0.0, |a| a.h) + LOOSE_GAP);
                let per_row = js::max(1.0, ((js::max(main.w, apart.map_or(0.0, |a| a.w)) + GAP_X) / cell_w).floor());
                grid(&mut out, 0.0, y, per_row);
            }
        }
    } else {
        let left = if main.rects.is_empty() { 0.0 } else { main.w + LOOSE_GAP };
        let mut y = 0.0;
        if let Some(apart) = apart {
            put(&mut out, apart, left, 0.0);
            y = snap(apart.h + LOOSE_GAP);
        }
        if n > 0 {
            let rows = ((js::max(main.h, y) - y + GAP_Y) / cell_h).floor();
            if rows >= 1.0 {
                grid(&mut out, left, y, (count / rows).ceil());
            } else {
                let x = left + apart.map_or(0.0, |a| a.w) + LOOSE_GAP;
                let fit = js::max(1.0, ((js::max(main.h, apart.map_or(0.0, |a| a.h)) + GAP_Y) / cell_h).floor());
                grid(&mut out, x, 0.0, (count / fit).ceil());
            }
        }
    }
    out
}

/// The layered layout. `aspect` is width / height of the panel: the layout wraps toward the shape that shows it biggest
/// there. Without it nothing is wrapped. The map shows whatever happens: should the routing fail, the cards are laid
/// out without their lines; only if that fails too (repeated ids) is there nothing to give.
pub fn layout_structure(nodes: &[SpecNode], edges: &[SpecEdge], aspect: Option<f64>) -> Result<LayoutResult, crate::Error> {
    layout(nodes, edges, aspect)
        .or_else(|Broken| layout(nodes, &[], aspect))
        .map_err(|Broken| crate::Error::Invalid("the map cannot be laid out"))
}

fn walk_owners<'a>(list: &'a [SpecNode], owner: Option<&'a str>, out: &mut HashMap<&'a str, &'a str>) {
    for n in list {
        let top = owner.unwrap_or(&n.id);
        out.insert(&n.id, top);
        walk_owners(n.kids(), Some(top), out);
    }
}

fn layout(nodes: &[SpecNode], edges: &[SpecEdge], aspect: Option<f64>) -> Laid<LayoutResult> {
    if nodes.is_empty() {
        return Ok(LayoutResult::default());
    }
    // the top-level node every node sits in
    let mut owner_of: HashMap<&str, &str> = HashMap::new();
    walk_owners(nodes, None, &mut owner_of);
    let usable: Vec<&SpecEdge> = edges
        .iter()
        .filter(|e| e.from != e.to && owner_of.contains_key(e.from.as_str()) && owner_of.contains_key(e.to.as_str()))
        .collect();
    let mut links: IndexSet<(&str, &str)> = IndexSet::new();
    for e in &usable {
        let from = owner_of[e.from.as_str()];
        let to = owner_of[e.to.as_str()];
        if from != to {
            links.insert((from, to));
        }
    }
    let touched: IndexSet<&str> = links.iter().flat_map(|&(a, b)| [a, b]).collect();
    let linked: Vec<&SpecNode> = nodes.iter().filter(|n| touched.contains(n.id.as_str())).collect();
    let ids: Vec<&str> = linked.iter().map(|n| n.id.as_str()).collect();
    let rank = ranks::rank_nodes(&ids, &links)?;
    let mut by_rank: Vec<Vec<&SpecNode>> = Vec::new();
    for n in &linked {
        let r = *rank.get(n.id.as_str()).ok_or(Broken)?;
        let r = usize::try_from(r).map_err(|_| Broken)?;
        if by_rank.len() <= r {
            by_rank.resize_with(r + 1, Vec::new);
        }
        by_rank[r].push(n);
    }
    // an open group nothing outside is linked to still shows its members and the lines between them: a part of its own
    let (apart, loose): (Vec<&SpecNode>, Vec<&SpecNode>) =
        nodes.iter().filter(|n| !touched.contains(n.id.as_str())).partition(|n| !n.kids().is_empty());
    by_rank.retain(|r| !r.is_empty());
    let filled = by_rank;
    let wanted = aspect.filter(|a| *a != 0.0 && !a.is_nan());
    let total = owner_of.len();
    let caps = match wanted {
        Some(aspect) => ranks::candidate_caps(&filled, aspect, if total > 250 { 4 } else if total > 90 { 6 } else { 9 }),
        None => vec![f64::INFINITY],
    };
    let shape = aspect.unwrap_or(DEFAULT_ASPECT);
    // the groups apart are wrapped too: every way to cut the tallest of them into equal columns is tried with the map
    let mut apart_caps: Vec<f64> = Vec::new();
    if !apart.is_empty() && wanted.is_some() {
        let tallest = js::max_of(apart.iter().map(|n| ranks::rough_height(n)));
        for parts in [1.0, 2.0, 3.0, 4.0, 6.0, 8.0, 12.0, 16.0, 24.0] {
            let cap = js::max(MIN_CAP, (tallest / parts / GRID).ceil() * GRID);
            if !apart_caps.contains(&cap) {
                apart_caps.push(cap);
            }
        }
    } else if !apart.is_empty() {
        apart_caps.push(f64::INFINITY);
    }
    let apart_ranks = [apart];
    let mut side: HashMap<u64, Arranged> = HashMap::new();
    let mut best: Option<Arranged> = None;
    let mut best_zoom = 0.0;
    for cap in caps {
        let main = arrange::arrange(&usable, &filled, cap)?;
        let below = main.rects.is_empty() || main.w / js::max(main.h, 1.0) >= shape;
        let tries = if apart_caps.is_empty() { vec![None] } else { apart_caps.iter().copied().map(Some).collect() };
        for apart_cap in tries {
            let apart: Option<&Arranged> = match apart_cap {
                Some(cap) => {
                    Some(match side.entry(js::key(cap)) {
                        Entry::Occupied(known) => known.into_mut(),
                        Entry::Vacant(free) => free.insert(arrange::arrange(&usable, &apart_ranks, cap)?),
                    })
                }
                None => None,
            };
            let a = compose(&main, apart, &loose, below, shape);
            // how big the map shows in a panel of that shape; a tie goes to the fewer columns
            let zoom = match wanted {
                Some(aspect) => js::min(aspect / js::max(a.w, 1.0), 1.0 / js::max(a.h, 1.0)),
                None => 1.0,
            };
            if best.is_none() || zoom > best_zoom * 1.03 {
                best = Some(a);
                best_zoom = zoom;
            }
        }
    }
    let best = best.ok_or(Broken)?;
    // members relative to their container
    let mut local = IndexMap::new();
    place_local(nodes, Pt { x: 0.0, y: 0.0 }, &best.rects, &mut local);
    Ok(LayoutResult { nodes: local, edges: best.edges })
}

fn place_local(list: &[SpecNode], origin: Pt, rects: &IndexMap<String, Rect>, out: &mut IndexMap<String, Rect>) {
    for node in list {
        let Some(&r) = rects.get(&node.id) else { continue };
        out.insert(node.id.clone(), Rect { x: r.x - origin.x, y: r.y - origin.y, w: r.w, h: r.h });
        if !node.kids().is_empty() {
            place_local(node.kids(), Pt { x: r.x, y: r.y }, rects, out);
        }
    }
}

#[derive(Debug, Default)]
pub struct Absolute {
    pub rects: IndexMap<String, Rect>,
    pub parent_of: IndexMap<String, String>,
    pub containers: IndexSet<String>,
}

/// Absolute boxes of every node of a result (a member's box is relative to its container there).
pub fn absolute_rects(nodes: &[SpecNode], result: &LayoutResult) -> Absolute {
    fn walk(list: &[SpecNode], origin: Pt, parent: Option<&str>, result: &LayoutResult, out: &mut Absolute) {
        for n in list {
            let Some(&r) = result.nodes.get(&n.id) else { continue };
            let abs = Rect { x: origin.x + r.x, y: origin.y + r.y, w: r.w, h: r.h };
            out.rects.insert(n.id.clone(), abs);
            if let Some(parent) = parent {
                out.parent_of.insert(n.id.clone(), parent.to_owned());
            }
            if !n.kids().is_empty() {
                out.containers.insert(n.id.clone());
                walk(n.kids(), Pt { x: abs.x, y: abs.y }, Some(&n.id), result, out);
            }
        }
    }
    let mut out = Absolute::default();
    walk(nodes, Pt { x: 0.0, y: 0.0 }, None, result, &mut out);
    out
}
