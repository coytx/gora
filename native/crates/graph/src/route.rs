//! `canvas/route.ts`: lines drawn on demand over a finished layout. A* over the sparse grid of street lines.
use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};

use crate::Error;
use crate::geom::{Pt, Rect};
use crate::js;
use crate::layout::DRAWN_HEADER;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RouteRequest {
    pub id: String,
    pub from: String,
    pub to: String,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteOptions {
    /// How far from the cards a street runs, across and down.
    #[serde(default)]
    pub street_x: Option<f64>,
    #[serde(default)]
    pub street_y: Option<f64>,
    /// Lines with no end in common never share a stretch: one that finds no way of its own is left out.
    #[serde(default)]
    pub apart: bool,
}

/// A street runs this far from the cards beside it.
const STREET: f64 = 10.0;
/// Nothing is drawn nearer than this to a card the line does not end at.
const KEEP: f64 = 4.0;
const BEND: f64 = 26.0;
/// Running along a line that shares neither end costs this much more per stretch.
const FOREIGN: f64 = 40.0;
/// Search states; the TypeScript fails to allocate its arrays not far above this.
const MAX_STATES: usize = 1 << 26;

fn uniq(mut values: Vec<f64>) -> Vec<f64> {
    for v in &mut values {
        *v = js::round(*v);
    }
    values.sort_by(|a, b| js::by_number(*a, *b));
    let mut out: Vec<f64> = Vec::new();
    for v in values {
        if out.last().is_none_or(|last| v - last >= 2.0) {
            out.push(v);
        }
    }
    out
}

/// Index of the value nearest to `v` in a non-empty sorted list.
fn nearest(list: &[f64], v: f64) -> usize {
    let lo = list.partition_point(|x| *x < v).min(list.len() - 1);
    if lo > 0 && (list[lo - 1] - v).abs() <= (list[lo] - v).abs() { lo - 1 } else { lo }
}

/// Binary heap of (cost + guess, state), with the TypeScript's order among equals.
#[derive(Default)]
struct Heap {
    items: Vec<(f64, usize)>,
}

impl Heap {
    fn push(&mut self, f: f64, s: usize) {
        let mut i = self.items.len();
        self.items.push((f, s));
        while i > 0 {
            let p = (i - 1) >> 1;
            if self.items[p].0 <= f {
                break;
            }
            self.items[i] = self.items[p];
            i = p;
        }
        self.items[i] = (f, s);
    }

    fn pop(&mut self) -> Option<usize> {
        let top = self.items.first()?.1;
        let last = self.items.pop()?;
        let n = self.items.len();
        if n > 0 {
            let mut i = 0;
            loop {
                let mut c = i * 2 + 1;
                if c >= n {
                    break;
                }
                if c + 1 < n && self.items[c + 1].0 < self.items[c].0 {
                    c += 1;
                }
                if self.items[c].0 >= last.0 {
                    break;
                }
                self.items[i] = self.items[c];
                i = c;
            }
            self.items[i] = last;
        }
        Some(top)
    }
}

struct Search {
    dist: Vec<f64>,
    prev: Vec<usize>,
    stamp: Vec<u32>,
    closed: Vec<u32>,
    heap: Heap,
    round: u32,
}

const NONE: usize = usize::MAX;

impl Search {
    fn visit(&mut self, state: usize, cost: f64, from: usize, guess: f64) {
        if cost == f64::INFINITY || (self.stamp[state] == self.round && self.dist[state] <= cost) {
            return;
        }
        self.stamp[state] = self.round;
        self.dist[state] = cost;
        self.prev[state] = from;
        self.heap.push(cost + guess, state);
    }
}

/// Routes every request over the boxes of a layout. `rects` are absolute (see [`crate::layout::absolute_rects`]); of a
/// container only the header is in the way. A request whose end is unknown is left out.
pub fn route_around(
    rects: &IndexMap<String, Rect>,
    containers: &IndexSet<String>,
    requests: &[RouteRequest],
    opts: RouteOptions,
) -> Result<IndexMap<String, Vec<Pt>>, Error> {
    let mut out: IndexMap<String, Vec<Pt>> = IndexMap::new();
    let street_x = opts.street_x.unwrap_or(STREET);
    let street_y = opts.street_y.unwrap_or(STREET + 2.0);
    let keep = js::min(js::min(KEEP, street_x - 2.0), street_y - 2.0);
    let box_of = |id: &str| -> Option<Rect> {
        let r = *rects.get(id)?;
        Some(if containers.contains(id) { Rect { h: DRAWN_HEADER, ..r } } else { r })
    };
    // (request, its two boxes)
    let wanted: Vec<(&RouteRequest, Rect, Rect)> = requests
        .iter()
        .filter(|q| q.from != q.to)
        .filter_map(|q| Some((q, box_of(&q.from)?, box_of(&q.to)?)))
        .collect();
    if wanted.is_empty() {
        return Ok(out);
    }
    let boxes: Vec<Rect> = rects.keys().filter_map(|id| box_of(id)).collect();
    let xs = uniq(boxes.iter().flat_map(|b| [b.x - street_x, b.x + b.w + street_x]).collect());
    let ys = uniq(
        boxes
            .iter()
            .flat_map(|b| [b.y - street_y, b.y + b.h + street_y])
            .chain(wanted.iter().flat_map(|(_, a, b)| [a.y + a.h / 2.0, b.y + b.h / 2.0]))
            .collect(),
    );
    let nx = xs.len();
    let ny = ys.len();
    let size = nx.saturating_mul(ny).saturating_mul(2);
    if size > MAX_STATES {
        return Err(Error::Invalid("too many cards to route around"));
    }
    // blocked steps: from (i, j) to the right, and from (i, j) down
    let mut right = vec![false; nx * ny];
    let mut down = vec![false; nx * ny];
    let first_above = |list: &[f64], v: f64| list.partition_point(|x| *x <= v);
    for b in &boxes {
        let (x0, x1, y0, y1) = (b.x - keep, b.x + b.w + keep, b.y - keep, b.y + b.h + keep);
        // xs[i0..i1] lie inside (x0, x1)
        let (i0, i1) = (first_above(&xs, x0), first_above(&xs, x1 - 0.001));
        let (j0, j1) = (first_above(&ys, y0), first_above(&ys, y1 - 0.001));
        // a step to the right on a row inside the box, whose stretch reaches into it
        for j in j0..j1 {
            for i in i0.saturating_sub(1)..(nx - 1).min(i1) {
                right[j * nx + i] = true;
            }
        }
        for i in i0..i1 {
            for j in j0.saturating_sub(1)..(ny - 1).min(j1) {
                down[j * nx + i] = true;
            }
        }
    }
    // who runs on a stretch: `2 * node + (0: to the right, 1: down)` to the ends (is target, id) of the lines there
    let mut used: HashMap<usize, HashSet<(bool, &str)>> = HashMap::new();
    let mut search = Search {
        dist: vec![0.0; size],
        prev: vec![NONE; size],
        stamp: vec![0; size],
        closed: vec![0; size],
        heap: Heap::default(),
        round: 0,
    };
    // the lines of one card one after another: they find each other's way
    let mut order = wanted;
    order.sort_by(|a, b| js::cmp_utf16(&a.0.from, &b.0.from).then_with(|| js::cmp_utf16(&a.0.to, &b.0.to)));
    for (q, a, b) in order {
        // the side that faces the other card; both on the right when one stands over the other
        // (negated as in the TypeScript: a box with NaN counts as not left of the other)
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        let a_right = a.x + a.w <= b.x || !(b.x + b.w <= a.x);
        let b_left = a.x + a.w <= b.x;
        let mut start = Pt { x: if a_right { a.x + a.w } else { a.x }, y: a.y + a.h / 2.0 };
        let mut end = Pt { x: if b_left { b.x } else { b.x + b.w }, y: b.y + b.h / 2.0 };
        let si = nearest(&xs, start.x + if a_right { street_x } else { -street_x });
        let sj = nearest(&ys, start.y);
        let ti = nearest(&xs, end.x + if b_left { -street_x } else { street_x });
        let tj = nearest(&ys, end.y);
        // (two street lines nearer than 2 px are one: the stub follows it)
        if (ys[sj] - start.y).abs() < 3.0 {
            start.y = ys[sj];
        }
        if (ys[tj] - end.y).abs() < 3.0 {
            end.y = ys[tj];
        }
        let mine: [(bool, &str); 2] = [(false, q.from.as_str()), (true, q.to.as_str())];
        let step_cost = |used: &HashMap<usize, HashSet<(bool, &str)>>, key: usize, length: f64| match used.get(&key) {
            None => length,
            Some(on) if on.contains(&mine[0]) || on.contains(&mine[1]) => length * 0.999,
            Some(_) if opts.apart => f64::INFINITY,
            Some(_) => length + FOREIGN,
        };
        search.round += 1;
        search.heap.items.clear();
        let guess = |i: usize, j: usize| (xs[i] - xs[ti]).abs() + (ys[j] - ys[tj]).abs();
        // state: 2 * node + (0: arrived level, 1: arrived upright); the line leaves the card level
        search.visit((sj * nx + si) * 2, 0.0, NONE, guess(si, sj));
        let mut goal = NONE;
        while let Some(state) = search.heap.pop() {
            if search.closed[state] == search.round {
                continue;
            }
            search.closed[state] = search.round;
            let node = state >> 1;
            let upright = state & 1 == 1;
            let i = node % nx;
            let j = node / nx;
            let cost = search.dist[state];
            if i == ti && j == tj {
                if !upright {
                    goal = state;
                    break;
                }
                search.visit(node * 2, cost + BEND, state, guess(i, j));
                continue;
            }
            let turn_level = if upright { BEND } else { 0.0 };
            let turn_upright = if upright { 0.0 } else { BEND };
            // level
            if i + 1 < nx && !right[node] {
                let c = cost + step_cost(&used, node * 2, xs[i + 1] - xs[i]) + turn_level;
                search.visit((node + 1) * 2, c, state, guess(i + 1, j));
            }
            if i > 0 && !right[node - 1] {
                let c = cost + step_cost(&used, (node - 1) * 2, xs[i] - xs[i - 1]) + turn_level;
                search.visit((node - 1) * 2, c, state, guess(i - 1, j));
            }
            // upright
            if j + 1 < ny && !down[node] {
                let c = cost + step_cost(&used, node * 2 + 1, ys[j + 1] - ys[j]) + turn_upright;
                search.visit((node + nx) * 2 + 1, c, state, guess(i, j + 1));
            }
            if j > 0 && !down[node - nx] {
                let c = cost + step_cost(&used, (node - nx) * 2 + 1, ys[j] - ys[j - 1]) + turn_upright;
                search.visit((node - nx) * 2 + 1, c, state, guess(i, j - 1));
            }
        }
        let mut points: Vec<Pt> = Vec::new();
        if goal != NONE {
            let mut walk: Vec<usize> = Vec::new();
            let mut s = goal;
            while s != NONE {
                walk.push(s >> 1);
                s = search.prev[s];
            }
            walk.reverse();
            for (k, &node) in walk.iter().enumerate() {
                points.push(Pt { x: xs[node % nx], y: ys[node / nx] });
                let Some(&next) = walk.get(k + 1) else { continue };
                if next == node {
                    continue;
                }
                let key = if next == node + 1 {
                    node * 2
                } else if node > 0 && next == node - 1 {
                    next * 2
                } else if next == node + nx {
                    node * 2 + 1
                } else {
                    next * 2 + 1
                };
                used.entry(key).or_default().extend(mine);
            }
        } else if opts.apart {
            continue;
        } else {
            // no way through: a plain elbow
            points.push(Pt { x: xs[si], y: start.y });
            points.push(Pt { x: xs[si], y: end.y });
        }
        // the stubs at the cards stay level
        let first = points.first().map_or(start.x, |p| p.x);
        let last = points.last().map_or(end.x, |p| p.x);
        let mut line = vec![start, Pt { x: first, y: start.y }];
        line.append(&mut points);
        line.push(Pt { x: last, y: end.y });
        line.push(end);
        out.insert(q.id.clone(), tidy(line));
    }
    Ok(out)
}

/// Drops doubled points and the points on a straight run.
pub(crate) fn tidy(points: Vec<Pt>) -> Vec<Pt> {
    let mut out: Vec<Pt> = Vec::with_capacity(points.len());
    for p in points {
        if let Some(&b) = out.last() {
            if (b.x - p.x).abs() < 0.01 && (b.y - p.y).abs() < 0.01 {
                continue;
            }
            if out.len() >= 2 {
                let a = out[out.len() - 2];
                if ((a.x - b.x).abs() < 0.01 && (b.x - p.x).abs() < 0.01) || ((a.y - b.y).abs() < 0.01 && (b.y - p.y).abs() < 0.01) {
                    out.pop();
                }
            }
        }
        out.push(p);
    }
    out
}
