//! `canvas/grid.ts`: the grid of a busy drawing and of a big schema, with no line in it.
use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};

use crate::geom::{LayoutResult, Rect};
use crate::{fdlibm, js};
use crate::layout::GROUP_HEADER;

/// One street runs in the middle of each gap.
pub const GRID_COL_GAP: f64 = 24.0;
pub const GRID_ROW_GAP: f64 = 14.0;
/// Between two bands: wide enough to read as a border.
const BAND_GAP: f64 = 56.0;
const BAND_GAP_DOWN: f64 = 34.0;
/// Inside a container: beside its members and under them.
const PAD_X: f64 = 20.0;
const PAD_BOTTOM: f64 = 16.0;
/// A container is never narrower than its header needs.
const MIN_CONTAINER: f64 = 210.0;
/// Far above what any real drawing takes; the TypeScript would hang on the sizes that reach it.
const MAX_TRIES: u32 = 1_000_000;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GridNode {
    pub id: String,
    pub w: f64,
    pub h: f64,
    /// Bands stand left to right in the order of their numbers (0 when not given).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub band: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<GridNode>>,
}

impl GridNode {
    fn kids(&self) -> &[GridNode] {
        self.children.as_deref().unwrap_or_default()
    }
    fn band(&self) -> f64 {
        self.band.unwrap_or(0.0)
    }
}

#[derive(Clone, Copy)]
struct Size {
    w: f64,
    h: f64,
}

fn fill(sizes: &[Size], limit: f64) -> Vec<Vec<usize>> {
    let mut out: Vec<Vec<usize>> = Vec::new();
    let mut height = 0.0;
    for (i, s) in sizes.iter().enumerate() {
        match out.last_mut() {
            Some(last) if height + GRID_ROW_GAP + s.h <= limit => {
                last.push(i);
                height += GRID_ROW_GAP + s.h;
            }
            _ => {
                out.push(vec![i]);
                height = s.h;
            }
        }
    }
    out
}

fn count_columns(sizes: &[Size], limit: f64) -> usize {
    let mut columns = 0;
    let mut height = 0.0;
    for s in sizes {
        if columns > 0 && height + GRID_ROW_GAP + s.h <= limit {
            height += GRID_ROW_GAP + s.h;
        } else {
            columns += 1;
            height = s.h;
        }
    }
    columns
}

/// Items top to bottom into columns no taller than `cap`; the columns are then evened out without adding one.
fn columns(sizes: &[Size], cap: f64) -> Vec<Vec<usize>> {
    let first = count_columns(sizes, cap);
    if first < 2 {
        return fill(sizes, cap);
    }
    let total = sizes.iter().fold(-GRID_ROW_GAP, |n, s| n + s.h + GRID_ROW_GAP);
    let tallest = js::max_of(sizes.iter().map(|s| s.h));
    let mut limit = js::max(tallest, (total / first as f64).ceil());
    let mut tries = 0;
    // (a height so large that 12 more does not change it would never end)
    while limit < cap && limit + 12.0 > limit && tries < MAX_TRIES {
        if count_columns(sizes, limit) <= first {
            return fill(sizes, limit);
        }
        limit += 12.0;
        tries += 1;
    }
    fill(sizes, cap)
}

/// How the bands stand: at the top level and inside the containers, side by side or under each other.
#[derive(Clone, Copy)]
struct Way {
    cap: f64,
    inner: bool,
}

type Boxes<'a> = IndexMap<&'a str, Rect>;

/// Lays a list out at `origin`; writes the boxes and returns the size taken.
fn block<'a>(list: &'a [GridNode], way: Way, stacked: bool, origin: (f64, f64), out: &mut Boxes<'a>) -> Size {
    let mut bands: Vec<f64> = list.iter().map(GridNode::band).collect::<Vec<_>>();
    bands.sort_by(|a, b| js::by_number(*a, *b));
    bands.dedup();
    let (mut x, mut top) = origin;
    let mut right = origin.0;
    let mut bottom = origin.1;
    for (b, band) in bands.iter().enumerate() {
        let items: Vec<&GridNode> = list.iter().filter(|n| n.band() == *band).collect();
        let sizes: Vec<Size> = items.iter().map(|n| size_of(n, way, out)).collect();
        if b > 0 {
            if stacked {
                x = origin.0;
                top = bottom + BAND_GAP_DOWN;
            } else {
                x += BAND_GAP;
            }
        }
        for (c, column) in columns(&sizes, way.cap).iter().enumerate() {
            if c > 0 {
                x += GRID_COL_GAP;
            }
            let mut y = top;
            let mut width = 0.0;
            for &i in column {
                let s = sizes[i];
                out.insert(items[i].id.as_str(), Rect { x, y, w: s.w, h: s.h });
                y += s.h + GRID_ROW_GAP;
                width = js::max(width, s.w);
            }
            bottom = js::max(bottom, y - GRID_ROW_GAP);
            x += width;
        }
        right = js::max(right, x);
    }
    Size { w: right - origin.0, h: bottom - origin.1 }
}

fn size_of<'a>(node: &'a GridNode, way: Way, out: &mut Boxes<'a>) -> Size {
    if node.kids().is_empty() {
        return Size { w: node.w, h: node.h };
    }
    let inner = block(node.kids(), way, way.inner, (PAD_X, GROUP_HEADER), out);
    Size { w: js::max(MIN_CONTAINER, inner.w + PAD_X * 2.0), h: GROUP_HEADER + inner.h + PAD_BOTTOM }
}

/// Total and lowest height of the cards.
fn measure(nodes: &[GridNode], height: &mut f64, lowest: &mut f64) {
    for n in nodes {
        if !n.kids().is_empty() {
            measure(n.kids(), height, lowest);
            continue;
        }
        *height += n.h + GRID_ROW_GAP;
        *lowest = js::min(*lowest, n.h);
    }
}

fn banded(list: &[GridNode]) -> bool {
    list.iter().map(|n| js::key(n.band())).collect::<IndexSet<_>>().len() > 1
}

fn nested(list: &[GridNode]) -> bool {
    list.iter().any(|n| !n.kids().is_empty() && (banded(n.kids()) || nested(n.kids())))
}

/// The grid. Positions are relative to the container for a member, like in the layered layout; `edges` is empty.
/// `width` and `height` are the room the drawing is shown in, in screen px.
pub fn layout_grid(nodes: &[GridNode], width: f64, height: f64) -> LayoutResult {
    let mut result = LayoutResult::default();
    if nodes.is_empty() {
        return result;
    }
    let (mut total, mut lowest) = (0.0, f64::INFINITY);
    measure(nodes, &mut total, &mut lowest);
    let width = js::max(width, 120.0);
    let room = js::max(height, 120.0);
    // column heights from two cards to everything in one column
    let from = lowest * 2.0 + GRID_ROW_GAP;
    const STEPS: u32 = 36;
    let caps = (0..=STEPS).map(|i| js::round(from * libm::pow(js::max(total, from) / from, f64::from(i) / f64::from(STEPS))));

    let mut ways = vec![(false, false)];
    if banded(nodes) {
        ways.push((true, false));
    }
    if nested(nodes) {
        for w in ways.clone() {
            ways.push((w.0, true));
        }
    }
    let mut best: Option<(f64, f64, Boxes)> = None;
    let mut last = -1.0;
    for cap in caps {
        for (index, &(top, inner)) in ways.iter().enumerate() {
            if cap == last && index == 0 {
                continue;
            }
            last = cap;
            let mut boxes = Boxes::default();
            let size = block(nodes, Way { cap, inner }, top, (0.0, 0.0), &mut boxes);
            // how big it shows (never more than full size); of two that show the same, the one shaped like the panel
            let score = js::min(js::min(1.0, width / size.w), room / size.h);
            let shape = -fdlibm::log((size.w / size.h) / (width / room)).abs();
            let better = match &best {
                None => true,
                Some((s, sh, _)) => score > s + 1e-6 || ((score - s).abs() <= 1e-6 && shape > *sh),
            };
            if better {
                best = Some((score, shape, boxes));
            }
        }
    }
    if let Some((_, _, boxes)) = best {
        result.nodes = boxes.into_iter().map(|(id, r)| (id.to_owned(), r)).collect();
    }
    result
}
