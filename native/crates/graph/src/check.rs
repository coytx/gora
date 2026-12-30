//! `canvas/layout-check.ts`: geometry of a finished layout, checked the way the owner looks at the map. The test oracle.
use indexmap::{IndexMap, IndexSet};
use serde::Serialize;

use crate::geom::{LayoutResult, Pt, Rect, SpecEdge, SpecNode};
use crate::js;
use crate::layout::{DRAWN_HEADER, absolute_rects};

const EPS: f64 = 0.5;
/// Two lines with no end in common that run on one line for at least this long read as one line.
const SHARED_RUN: f64 = 12.0;
/// A line this near to a card it does not end at reads as glued to it.
const HUG: f64 = 8.0;

pub fn overlaps(a: Rect, b: Rect) -> bool {
    a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS
}

/// Does the segment pass through the inside of the box (touching its border does not count)?
pub fn segment_hits(a: Pt, b: Pt, r: Rect) -> bool {
    let (x0, x1, y0, y1) = (r.x + EPS, r.x + r.w - EPS, r.y + EPS, r.y + r.h - EPS);
    if x1 <= x0 || y1 <= y0 {
        return false;
    }
    // Liang-Barsky
    let (mut t0, mut t1) = (0.0, 1.0);
    let (dx, dy) = (b.x - a.x, b.y - a.y);
    for (p, q) in [(-dx, a.x - x0), (dx, x1 - a.x), (-dy, a.y - y0), (dy, y1 - a.y)] {
        if p == 0.0 {
            if q <= 0.0 {
                return false;
            }
            continue;
        }
        let t = q / p;
        if p < 0.0 {
            if t > t1 {
                return false;
            }
            if t > t0 {
                t0 = t;
            }
        } else {
            if t < t0 {
                return false;
            }
            if t < t1 {
                t1 = t;
            }
        }
    }
    t1 - t0 > 1e-9
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutIssues {
    pub card_overlaps: Vec<String>,
    pub members_outside: Vec<String>,
    pub edges_through_cards: Vec<String>,
    pub edges_through_headers: Vec<String>,
    /// A line through a group neither of its ends is in.
    pub edges_through_groups: Vec<String>,
    /// A line closer than 8 px to a card it does not end at.
    pub hugging: Vec<String>,
    pub diagonal: Vec<String>,
    /// Two lines that share neither their source nor their target run on one line.
    pub foreign_shared: Vec<String>,
    pub label_on_card: Vec<String>,
    pub label_on_label: Vec<String>,
    /// A label box on a line it does not name.
    pub label_on_line: Vec<String>,
    /// A label across the border of a group, or inside a group neither end of its line is in.
    pub label_on_group: Vec<String>,
    pub missing: Vec<String>,
    pub bbox: Rect,
}

impl LayoutIssues {
    pub fn count(&self) -> usize {
        [
            &self.card_overlaps,
            &self.members_outside,
            &self.edges_through_cards,
            &self.edges_through_headers,
            &self.edges_through_groups,
            &self.hugging,
            &self.diagonal,
            &self.foreign_shared,
            &self.label_on_card,
            &self.label_on_label,
            &self.label_on_line,
            &self.label_on_group,
            &self.missing,
        ]
        .iter()
        .map(|list| list.len())
        .sum()
    }
}

struct Drawn<'a> {
    e: &'a SpecEdge,
    points: &'a [Pt],
    label: Option<Rect>,
}

struct Run {
    flat: bool,
    line: f64,
    a: f64,
    b: f64,
}

fn runs_of(points: &[Pt]) -> Vec<Run> {
    points
        .windows(2)
        .filter_map(|w| {
            let (p, q) = (w[0], w[1]);
            let flat = (p.y - q.y).abs() < EPS;
            if !flat && (p.x - q.x).abs() >= EPS {
                return None;
            }
            let (u, v) = if flat { (p.x, q.x) } else { (p.y, q.y) };
            Some(Run { flat, line: if flat { p.y } else { p.x }, a: js::min(u, v), b: js::max(u, v) })
        })
        .collect()
}

pub fn check_layout(nodes: &[SpecNode], edges: &[SpecEdge], result: &LayoutResult) -> LayoutIssues {
    let found = absolute_rects(nodes, result);
    let (rects, parent_of, containers) = (&found.rects, &found.parent_of, &found.containers);
    let mut issues = LayoutIssues {
        card_overlaps: vec![],
        members_outside: vec![],
        edges_through_cards: vec![],
        edges_through_headers: vec![],
        edges_through_groups: vec![],
        hugging: vec![],
        diagonal: vec![],
        foreign_shared: vec![],
        label_on_card: vec![],
        label_on_label: vec![],
        label_on_line: vec![],
        label_on_group: vec![],
        missing: vec![],
        bbox: Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 },
    };
    let ancestors: IndexMap<&str, IndexSet<&str>> = rects
        .keys()
        .map(|id| {
            let mut out = IndexSet::new();
            let mut p = parent_of.get(id);
            while let Some(parent) = p {
                // (a repeated id could make a circle)
                if !out.insert(parent.as_str()) {
                    break;
                }
                p = parent_of.get(parent);
            }
            (id.as_str(), out)
        })
        .collect();
    let within = |a: &str, b: &str| ancestors.get(a).is_some_and(|set| set.contains(b));
    let all: Vec<(&str, Rect)> = rects.iter().map(|(id, r)| (id.as_str(), *r)).collect();
    for (i, &(a, ra)) in all.iter().enumerate() {
        for &(b, rb) in &all[i + 1..] {
            if within(a, b) || within(b, a) {
                continue;
            }
            if overlaps(ra, rb) {
                issues.card_overlaps.push(format!("{a} x {b}"));
            }
        }
    }
    for (id, parent) in parent_of {
        let (Some(r), Some(p)) = (rects.get(id), rects.get(parent)) else { continue };
        if r.x < p.x - EPS || r.x + r.w > p.x + p.w + EPS || r.y + r.h > p.y + p.h + EPS || r.y < p.y + DRAWN_HEADER - EPS {
            issues.members_outside.push(format!("{id} in {parent}"));
        }
    }
    let cards: Vec<(&str, Rect)> = all.iter().copied().filter(|(id, _)| !containers.contains(*id)).collect();
    let headers: Vec<(&str, Rect)> = containers
        .iter()
        .filter_map(|id| rects.get(id).map(|r| (id.as_str(), Rect { h: DRAWN_HEADER, ..*r })))
        .collect();
    let mut labels: Vec<(&str, Rect)> = Vec::new();
    let mut drawn: Vec<Drawn> = Vec::new();
    for e in edges {
        if e.from == e.to || !rects.contains_key(&e.from) || !rects.contains_key(&e.to) {
            continue;
        }
        let Some(routed) = result.edges.get(&e.id).filter(|r| r.points.len() >= 2) else {
            issues.missing.push(e.id.clone());
            continue;
        };
        let points = &routed.points[..];
        drawn.push(Drawn { e, points, label: routed.label });
        let own = |id: &str| id == e.from || id == e.to || within(&e.from, id) || within(&e.to, id);
        for w in points.windows(2) {
            let (a, b) = (w[0], w[1]);
            if (a.x - b.x).abs() > EPS && (a.y - b.y).abs() > EPS {
                issues.diagonal.push(e.id.clone());
            }
            for &(id, r) in &cards {
                if id == e.from || id == e.to {
                    continue;
                }
                let grown = Rect { x: r.x - HUG, y: r.y - HUG, w: r.w + HUG * 2.0, h: r.h + HUG * 2.0 };
                if segment_hits(a, b, r) {
                    issues.edges_through_cards.push(format!("{} through {id}", e.id));
                } else if segment_hits(a, b, grown) {
                    issues.hugging.push(format!("{} by {id}", e.id));
                }
            }
            for &(id, rect) in &headers {
                if id != e.from && id != e.to && segment_hits(a, b, rect) {
                    issues.edges_through_headers.push(format!("{} through header of {id}", e.id));
                }
            }
            for id in containers {
                if !own(id) && rects.get(id).is_some_and(|r| segment_hits(a, b, *r)) {
                    issues.edges_through_groups.push(format!("{} through {id}", e.id));
                }
            }
        }
        if e.label.is_some() && routed.label.is_none() {
            issues.missing.push(format!("label of {}", e.id));
        }
        if let Some(label) = routed.label {
            for &(id, r) in &cards {
                if overlaps(label, r) {
                    issues.label_on_card.push(format!("{} on {id}", e.id));
                }
            }
            for &(id, rect) in &headers {
                if overlaps(label, rect) {
                    issues.label_on_card.push(format!("{} on header of {id}", e.id));
                }
            }
            for id in containers {
                let Some(&g) = rects.get(id) else { continue };
                if !overlaps(label, g) {
                    continue;
                }
                let inside = label.x >= g.x && label.y >= g.y && label.x + label.w <= g.x + g.w && label.y + label.h <= g.y + g.h;
                if !inside || !own(id) {
                    issues.label_on_group.push(format!("{} on {id}", e.id));
                }
            }
            // lines of one port that say the same share one label: the very same box
            for &(id, rect) in &labels {
                if overlaps(label, rect) && !(rect.x == label.x && rect.y == label.y && rect.w == label.w) {
                    issues.label_on_label.push(format!("{} on {id}", e.id));
                }
            }
            labels.push((&e.id, label));
        }
    }
    // a label box and the lines it does not name
    let mut seen_box: IndexSet<(u64, u64, u64)> = IndexSet::new();
    for d in &drawn {
        let Some(label) = d.label else { continue };
        if !seen_box.insert((js::key(label.x), js::key(label.y), js::key(label.w))) {
            continue;
        }
        let text = d.e.label.as_ref().and_then(|l| l.text.as_deref());
        for other in &drawn {
            if other.label.is_some_and(|a| a.x == label.x && a.y == label.y && a.w == label.w) {
                continue;
            }
            // a line of the same card that says the same is named by this label too
            if text.is_some()
                && other.e.label.as_ref().and_then(|l| l.text.as_deref()) == text
                && (other.e.from == d.e.from || other.e.to == d.e.to)
            {
                continue;
            }
            if other.points.windows(2).any(|w| segment_hits(w[0], w[1], label)) {
                issues.label_on_line.push(format!("label of {} on {}", d.e.id, other.e.id));
            }
        }
    }
    // lines with no end in common on one stretch
    let runs: Vec<Vec<Run>> = drawn.iter().map(|d| runs_of(d.points)).collect();
    for i in 0..drawn.len() {
        for j in i + 1..drawn.len() {
            let (a, b) = (drawn[i].e, drawn[j].e);
            if a.from == b.from || a.to == b.to {
                continue;
            }
            let mut shared = 0.0;
            for r in &runs[i] {
                for s in &runs[j] {
                    if r.flat == s.flat && (r.line - s.line).abs() < 2.0 {
                        shared += js::max(0.0, js::min(r.b, s.b) - js::max(r.a, s.a));
                    }
                }
            }
            if shared >= SHARED_RUN {
                let px = gora_jsval::number_to_string(js::round(shared));
                issues.foreign_shared.push(format!("{} with {} for {px} px", a.id, b.id));
            }
        }
    }
    let top: Vec<Rect> = nodes.iter().filter_map(|n| rects.get(&n.id).copied()).collect();
    if !top.is_empty() {
        let x = js::min_of(top.iter().map(|r| r.x));
        let y = js::min_of(top.iter().map(|r| r.y));
        issues.bbox = Rect { x, y, w: js::max_of(top.iter().map(|r| r.x + r.w)) - x, h: js::max_of(top.iter().map(|r| r.y + r.h)) - y };
    }
    issues
}
