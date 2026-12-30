//! The geometry of the arrows on the overview (the editor draws them).
use super::{LinkRef, is_board_do};
use crate::geometry::{Point, Rect};
use crate::js;
use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq)]
pub struct Arrow {
    pub id: String,
    pub link: LinkRef,
    /// The element the arrow starts from, in world units.
    pub el: Rect,
    /// Start (on the element), end (on the target board) and the two control points, in world units.
    pub a: Point,
    pub b: Point,
    pub c1: Point,
    pub c2: Point,
    /// The label sits here.
    pub mid: Point,
    pub path: String,
}

pub trait ArrowGeometry {
    /// A board's box in world units.
    fn board(&self, id: &str) -> Option<Rect>;
    /// A node's box in world units; `None` falls back to the board.
    fn node(&self, board_id: &str, node_id: &str) -> Option<Rect>;
    /// Every board's box: with it an arrow that would run through a board in between goes over the row instead.
    fn all(&self) -> Vec<Rect> {
        Vec::new()
    }
    /// World units per screen pixel (1 / zoom).
    fn unit(&self) -> f64 {
        1.0
    }
}

fn point(x: f64, y: f64) -> Point {
    Point { x, y }
}

fn at(x: f64, y: f64) -> String {
    let r1 = |n: f64| gora_jsval::number_to_string(js::round(n * 10.0) / 10.0);
    format!("{} {}", r1(x), r1(y))
}

/// The arrow of one link: from the edge of the element that faces the target to the edge of the target board that faces the element,
/// as a cubic curve. Links with no target board and links inside one board have no arrow.
pub fn arrow_of(link: &LinkRef, geo: &dyn ArrowGeometry) -> Option<Arrow> {
    let to_board = link.to_board.as_deref().filter(|t| !t.is_empty() && *t != link.board && is_board_do(link.do_))?;
    let fb = geo.board(&link.board)?;
    let tb = geo.board(to_board)?;
    let el = geo.node(&link.board, &link.node).unwrap_or(fb);
    let to_right = tb.x >= fb.x + fb.w - 1.0;
    let to_left = tb.x + tb.w <= fb.x + 1.0;
    let (a, b, c1, c2);
    if to_right || to_left {
        a = point(if to_right { el.x + el.w } else { el.x }, el.y + el.h / 2.0);
        b = point(if to_right { tb.x } else { tb.x + tb.w }, js::min(tb.y + tb.h - 24.0, js::max(tb.y + 24.0, tb.y + (a.y - fb.y))));
        let d = js::max(60.0, (b.x - a.x).abs() / 2.0);
        c1 = point(a.x + if to_right { d } else { -d }, a.y);
        c2 = point(b.x + if to_right { -d } else { d }, b.y);
    } else {
        let below = tb.y >= fb.y;
        a = point(el.x + el.w / 2.0, if below { el.y + el.h } else { el.y });
        b = point(tb.x + tb.w / 2.0, if below { tb.y } else { tb.y + tb.h });
        let d = js::max(60.0, (b.y - a.y).abs() / 2.0);
        c1 = point(a.x, a.y + if below { d } else { -d });
        c2 = point(b.x, b.y + if below { -d } else { d });
    }
    let mid = point((a.x + 3.0 * c1.x + 3.0 * c2.x + b.x) / 8.0, (a.y + 3.0 * c1.y + 3.0 * c2.y + b.y) / 8.0);
    let path = format!("M {} C {}, {}, {}", at(a.x, a.y), at(c1.x, c1.y), at(c2.x, c2.y), at(b.x, b.y));
    Some(Arrow { id: link.id.clone(), link: link.clone(), el, a, b, c1, c2, mid, path })
}

fn crosses(b: &Rect, x1: f64, x2: f64, y1: f64, y2: f64) -> bool {
    b.x < js::max(x1, x2) && b.x + b.w > js::min(x1, x2) && b.y < js::max(y1, y2) + 4.0 && b.y + b.h > js::min(y1, y2) - 4.0
}

/// Up from the element, along a lane above every board, down onto the top edge of the target, with rounded corners.
fn over_row(arrow: Arrow, top: f64, tb: Rect, lane: usize, slot: usize, unit: f64) -> Arrow {
    let lane_y = top - (46.0 + lane as f64 * 26.0) * unit;
    let a = point(arrow.el.x + arrow.el.w / 2.0, arrow.el.y);
    let shift = if slot % 2 == 1 { 1.0 } else { -1.0 } * (slot as f64 / 2.0).ceil() * 16.0 * unit;
    let b = point(js::min(tb.x + tb.w - 12.0 * unit, js::max(tb.x + 12.0 * unit, tb.x + tb.w * 0.7 + shift)), tb.y);
    let dir = if b.x - a.x < 0.0 { -1.0 } else { 1.0 };
    let r = js::min(10.0 * unit, (b.x - a.x).abs() / 2.0);
    let path = format!(
        "M {} L {} Q {}, {} L {} Q {}, {} L {}",
        at(a.x, a.y),
        at(a.x, lane_y + r),
        at(a.x, lane_y),
        at(a.x + dir * r, lane_y),
        at(b.x - dir * r, lane_y),
        at(b.x, lane_y),
        at(b.x, lane_y + r),
        at(b.x, b.y),
    );
    Arrow { a, b, c1: point(a.x, lane_y), c2: point(b.x, b.y - 20.0 * unit), mid: point((a.x + b.x) / 2.0, lane_y), path, ..arrow }
}

/// The arrows of all links. Where a straight run would cut through a board that stands between the two, the arrow goes over the row,
/// each on its own lane when their spans overlap, and onto its own spot of the target's top edge.
pub fn overview_arrows(links: &[LinkRef], geo: &dyn ArrowGeometry) -> Vec<Arrow> {
    let boards = geo.all();
    let unit = geo.unit();
    let top = if boards.is_empty() { 0.0 } else { js::min_of(boards.iter().map(|b| b.y)) };
    let mut lanes: Vec<Vec<(f64, f64)>> = Vec::new();
    let mut slots: HashMap<String, usize> = HashMap::new();
    let mut out = Vec::new();
    for l in links {
        let Some(arrow) = arrow_of(l, geo) else { continue };
        let target = l.to_board.as_deref().unwrap_or("");
        let fb = geo.board(&l.board);
        let tb = geo.board(target);
        let (Some(fb), Some(tb)) = (fb, tb) else {
            out.push(arrow);
            continue;
        };
        let horizontal = tb.x >= fb.x + fb.w - 1.0 || tb.x + tb.w <= fb.x + 1.0;
        let (lo, hi) = (js::min(arrow.a.x, arrow.b.x), js::max(arrow.a.x, arrow.b.x));
        let blocked = horizontal && boards.iter().any(|b| *b != fb && *b != tb && crosses(b, arrow.a.x, arrow.b.x, arrow.a.y, arrow.b.y));
        if !blocked {
            out.push(arrow);
            continue;
        }
        let lane = lanes.iter().position(|spans| spans.iter().all(|&(s, e)| hi < s || lo > e)).unwrap_or_else(|| {
            lanes.push(Vec::new());
            lanes.len() - 1
        });
        lanes[lane].push((lo - 90.0 * unit, hi + 90.0 * unit));
        let slot = slots.entry(target.to_string()).or_insert(0);
        out.push(over_row(arrow, top, tb, lane, *slot, unit));
        *slot += 1;
    }
    out
}
