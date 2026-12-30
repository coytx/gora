//! The canvas maths: view transform, fit, hit-testing, snapping, move and resize with handles.
//!
//! Two spaces: world (the canvas) and board (a node's box, relative to its board). A screen delta divided by the zoom is the world
//! delta. Handles and snap thresholds are fixed in screen pixels.
use crate::js;
use crate::jsmath;
use crate::model::*;
use crate::transform::{IDENTITY, Lin, apply_lin, inv_lin, lin_of, mul_lin};
use indexmap::IndexMap;
use std::f64::consts::PI;

#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

/// screen = view.{x,y} + world * zoom
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct View {
    pub x: f64,
    pub y: f64,
    pub zoom: f64,
}

pub const ZOOM_MIN: f64 = 0.03;
pub const ZOOM_MAX: f64 = 4.0;

pub fn clamp_zoom(z: f64) -> f64 {
    js::min(ZOOM_MAX, js::max(ZOOM_MIN, z))
}

pub fn world_to_screen(v: View, p: Point) -> Point {
    Point { x: v.x + p.x * v.zoom, y: v.y + p.y * v.zoom }
}

pub fn screen_to_world(v: View, p: Point) -> Point {
    Point { x: (p.x - v.x) / v.zoom, y: (p.y - v.y) / v.zoom }
}

/// Zoom keeping the world point under `anchor` (a screen point) where it is.
pub fn zoom_at(v: View, zoom: f64, anchor: Point) -> View {
    let z = clamp_zoom(zoom);
    let w = screen_to_world(v, anchor);
    View { zoom: z, x: anchor.x - w.x * z, y: anchor.y - w.y * z }
}

/// The view that shows `bounds` centred with `padding` around it, never above 100%; `top_inset` px stay free at the top.
pub fn fit_view(bounds: Rect, w: f64, h: f64, padding: f64, top_inset: f64) -> View {
    let zoom = clamp_zoom(js::min(js::min((w - padding * 2.0) / js::max(1.0, bounds.w), (h - top_inset - padding * 2.0) / js::max(1.0, bounds.h)), 1.0));
    View { zoom, x: (w - bounds.w * zoom) / 2.0 - bounds.x * zoom, y: top_inset + (h - top_inset - bounds.h * zoom) / 2.0 - bounds.y * zoom }
}

pub fn bounds_of(boxes: &[Rect]) -> Option<Rect> {
    if boxes.is_empty() {
        return None;
    }
    let x0 = js::min_of(boxes.iter().map(|b| b.x));
    let y0 = js::min_of(boxes.iter().map(|b| b.y));
    let x1 = js::max_of(boxes.iter().map(|b| b.x + b.w));
    let y1 = js::max_of(boxes.iter().map(|b| b.y + b.h));
    Some(Rect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 })
}

/// Every node's box in board coordinates from the stored numbers. Rotation and auto-layout are ignored: the editor measures the real
/// boxes, this is the model-only estimate.
pub fn model_boxes(board: &Board) -> IndexMap<String, Rect> {
    let mut out: IndexMap<String, Rect> = IndexMap::new();
    for n in &board.nodes {
        let own = Rect { x: n.x.unwrap_or(0.0), y: n.y.unwrap_or(0.0), w: n.w.unwrap_or(0.0), h: n.h.unwrap_or(0.0) };
        let rect = match n.p.as_ref().and_then(|p| out.get(p)) {
            Some(parent) => Rect { x: own.x + parent.x, y: own.y + parent.y, ..own },
            None => Rect { x: 0.0, y: 0.0, ..own },
        };
        out.insert(n.id.clone(), rect);
    }
    out
}

/// The topmost visible, unlocked node under a board point: the last in line order.
pub fn hit_test<'a>(board: &'a Board, boxes: &IndexMap<String, Rect>, p: Point) -> Option<&'a Node> {
    board.nodes.iter().rev().find(|n| {
        n.visible != Some(false) && n.locked != Some(true) && boxes.get(&n.id).is_some_and(|b| p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h)
    })
}

/// A vector turned by `deg` clockwise on the screen (y down).
pub fn rotate_vec(v: Point, deg: f64) -> Point {
    let a = (deg * PI) / 180.0;
    let (c, s) = (jsmath::cos(a), jsmath::sin(a));
    Point { x: v.x * c - v.y * s, y: v.x * s + v.y * c }
}

/// A pointer's screen delta in the local axes of a node whose ancestors and itself turn `rotation_ccw` degrees in total.
pub fn local_delta(screen_dx: f64, screen_dy: f64, zoom: f64, rotation_ccw: f64) -> Point {
    rotate_vec(Point { x: screen_dx / zoom, y: screen_dy / zoom }, rotation_ccw)
}

/// x/y (parent's space) and w/h of a node resized by a handle with a pointer delta in screen pixels; the opposite corner stays put.
pub fn resize_rotated(node: Rect, rotation: f64, handle: Handle, screen_dx: f64, screen_dy: f64, zoom: f64, o: ResizeOptions) -> Rect {
    let d = local_delta(screen_dx, screen_dy, zoom, rotation);
    let local = resize_box(Rect { x: 0.0, y: 0.0, w: node.w, h: node.h }, handle, d.x, d.y, o);
    let shift = rotate_vec(Point { x: local.x, y: local.y }, -rotation);
    Rect { x: node.x + shift.x, y: node.y + shift.y, w: local.w, h: local.h }
}

/// The linear map from a node's parent space to the board: the ancestors' own transforms, outermost first.
pub fn ancestor_lin(chain: &[(Option<f64>, Option<Flip>)]) -> Lin {
    chain.iter().fold(IDENTITY, |m, &(rotation, flip)| mul_lin(m, lin_of(rotation, flip)))
}

/// A delta measured on the board as a delta in the space of a node whose ancestors turn or flip as `parent` says.
pub fn parent_space_delta(parent: Lin, dx: f64, dy: f64) -> Point {
    let (x, y) = apply_lin(inv_lin(parent), dx, dy);
    Point { x, y }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Handle {
    Nw,
    N,
    Ne,
    E,
    Se,
    S,
    Sw,
    W,
}

pub const HANDLES: [Handle; 8] = [Handle::Nw, Handle::N, Handle::Ne, Handle::E, Handle::Se, Handle::S, Handle::Sw, Handle::W];

impl Handle {
    pub const fn as_str(self) -> &'static str {
        match self {
            Handle::Nw => "nw",
            Handle::N => "n",
            Handle::Ne => "ne",
            Handle::E => "e",
            Handle::Se => "se",
            Handle::S => "s",
            Handle::Sw => "sw",
            Handle::W => "w",
        }
    }
    fn west(self) -> bool {
        matches!(self, Handle::Nw | Handle::Sw | Handle::W)
    }
    fn east(self) -> bool {
        matches!(self, Handle::Ne | Handle::Se | Handle::E)
    }
    fn north(self) -> bool {
        matches!(self, Handle::Nw | Handle::Ne | Handle::N)
    }
    fn south(self) -> bool {
        matches!(self, Handle::Sw | Handle::Se | Handle::S)
    }
}

pub fn handle_point(b: Rect, h: Handle) -> Point {
    let (mx, my, r, bt) = (b.x + b.w / 2.0, b.y + b.h / 2.0, b.x + b.w, b.y + b.h);
    let (x, y) = match h {
        Handle::Nw => (b.x, b.y),
        Handle::N => (mx, b.y),
        Handle::Ne => (r, b.y),
        Handle::E => (r, my),
        Handle::Se => (r, bt),
        Handle::S => (mx, bt),
        Handle::Sw => (b.x, bt),
        Handle::W => (b.x, my),
    };
    Point { x, y }
}

/// The handle within `tolerance` screen pixels of a frame point (corners win over edges).
pub fn hit_handle(b: Rect, p: Point, zoom: f64, tolerance: f64) -> Option<Handle> {
    let tol = tolerance / zoom;
    let mut best: Option<(Handle, f64)> = None;
    for h in HANDLES {
        let at = handle_point(b, h);
        let d = js::max((at.x - p.x).abs(), (at.y - p.y).abs());
        if d <= tol && best.is_none_or(|b| d < b.1) {
            best = Some((h, d));
        }
    }
    best.map(|b| b.0)
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ResizeOptions {
    /// 1 when unset.
    pub min: Option<f64>,
    pub keep_ratio: bool,
    pub from_center: bool,
}

/// The box after dragging `handle` by (dx, dy) in frame units. Opposite edges stay put, or mirror with `from_center`.
pub fn resize_box(b: Rect, handle: Handle, dx: f64, dy: f64, o: ResizeOptions) -> Rect {
    let min = o.min.unwrap_or(1.0);
    let (has_w, has_e, has_n, has_s) = (handle.west(), handle.east(), handle.north(), handle.south());
    let (mut l, mut t, mut r, mut bt) = (b.x, b.y, b.x + b.w, b.y + b.h);
    if has_w {
        l += dx;
        if o.from_center {
            r -= dx;
        }
    }
    if has_e {
        r += dx;
        if o.from_center {
            l -= dx;
        }
    }
    if has_n {
        t += dy;
        if o.from_center {
            bt -= dy;
        }
    }
    if has_s {
        bt += dy;
        if o.from_center {
            t -= dy;
        }
    }
    if o.keep_ratio && (has_w || has_e) && (has_n || has_s) && b.w > 0.0 && b.h > 0.0 {
        let scale = js::max((r - l) / b.w, (bt - t) / b.h);
        let (w, h) = (b.w * scale, b.h * scale);
        if o.from_center {
            let (cx, cy) = (b.x + b.w / 2.0, b.y + b.h / 2.0);
            (l, r, t, bt) = (cx - w / 2.0, cx + w / 2.0, cy - h / 2.0, cy + h / 2.0);
        } else {
            if has_w {
                l = r - w;
            } else {
                r = l + w;
            }
            if has_n {
                t = bt - h;
            } else {
                bt = t + h;
            }
        }
    }
    if r - l < min {
        if has_w && !has_e {
            l = r - min;
        } else if has_e && !has_w {
            r = l + min;
        } else {
            let c = (l + r) / 2.0;
            (l, r) = (c - min / 2.0, c + min / 2.0);
        }
    }
    if bt - t < min {
        if has_n && !has_s {
            t = bt - min;
        } else if has_s && !has_n {
            bt = t + min;
        } else {
            let c = (t + bt) / 2.0;
            (t, bt) = (c - min / 2.0, c + min / 2.0);
        }
    }
    Rect { x: l, y: t, w: r - l, h: bt - t }
}

pub fn move_box(b: Rect, dx: f64, dy: f64) -> Rect {
    Rect { x: b.x + dx, y: b.y + dy, ..b }
}

pub fn round_box(b: Rect) -> Rect {
    Rect { x: js::round(b.x), y: js::round(b.y), w: js::max(1.0, js::round(b.w)), h: js::max(1.0, js::round(b.h)) }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Axis {
    X,
    Y,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Guide {
    pub axis: Axis,
    pub at: f64,
    pub from: f64,
    pub to: f64,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct SnapOptions {
    /// Pull distance in screen pixels; 6 when unset.
    pub threshold: Option<f64>,
    /// Round to this step when nothing else pulls (0 = off).
    pub grid: f64,
    /// Cmd held: no snapping at all.
    pub disabled: bool,
}

const THRESHOLD: f64 = 6.0;

fn lines(b: &Rect, axis: Axis) -> [f64; 3] {
    match axis {
        Axis::X => [b.x, b.x + b.w / 2.0, b.x + b.w],
        Axis::Y => [b.y, b.y + b.h / 2.0, b.y + b.h],
    }
}

#[derive(Clone, Copy)]
struct Pull {
    delta: f64,
    at: f64,
}

fn best_pull(mine: &[f64], theirs: &[f64], reach: f64) -> Option<Pull> {
    let mut best: Option<Pull> = None;
    for &m in mine {
        for &t in theirs {
            let d = t - m;
            if d.abs() <= reach && best.is_none_or(|b| d.abs() < b.delta.abs()) {
                best = Some(Pull { delta: d, at: t });
            }
        }
    }
    best
}

fn guides_for(b: &Rect, targets: &[Rect], x: Option<Pull>, y: Option<Pull>) -> Vec<Guide> {
    let mut out = Vec::new();
    let all = std::iter::once(b).chain(targets);
    for (axis, pull) in [(Axis::X, x), (Axis::Y, y)] {
        let Some(pull) = pull else { continue };
        let hit = all.clone().filter(|o| lines(o, axis).iter().any(|v| (v - pull.at).abs() < 0.01));
        let span = |o: &Rect| match axis {
            Axis::X => (o.y, o.y + o.h),
            Axis::Y => (o.x, o.x + o.w),
        };
        out.push(Guide { axis, at: pull.at, from: js::min_of(hit.clone().map(|o| span(o).0)), to: js::max_of(hit.map(|o| span(o).1)) });
    }
    out
}

fn targets_of(frame: Rect, others: &[Rect]) -> (Vec<Rect>, Vec<f64>, Vec<f64>) {
    let targets: Vec<Rect> = std::iter::once(frame).chain(others.iter().copied()).collect();
    let tx = targets.iter().flat_map(|t| lines(t, Axis::X)).collect();
    let ty = targets.iter().flat_map(|t| lines(t, Axis::Y)).collect();
    (targets, tx, ty)
}

fn snap_to(v: f64, grid: f64) -> f64 {
    js::round(v / grid) * grid
}

/// Snaps a moving box (already at its dragged position) to the edges and centres of the frame and the others, then to the grid.
pub fn snap_move(b: Rect, frame: Rect, others: &[Rect], zoom: f64, o: SnapOptions) -> (Rect, Vec<Guide>) {
    if o.disabled {
        return (b, Vec::new());
    }
    let reach = o.threshold.unwrap_or(THRESHOLD) / zoom;
    let (targets, tx, ty) = targets_of(frame, others);
    let px = best_pull(&lines(&b, Axis::X), &tx, reach);
    let py = best_pull(&lines(&b, Axis::Y), &ty, reach);
    let mut x = b.x + px.map_or(0.0, |p| p.delta);
    let mut y = b.y + py.map_or(0.0, |p| p.delta);
    let grid = o.grid != 0.0 && !o.grid.is_nan();
    if px.is_none() && grid {
        x = snap_to(x, o.grid);
    }
    if py.is_none() && grid {
        y = snap_to(y, o.grid);
    }
    let out = Rect { x, y, ..b };
    (out, guides_for(&out, &targets, px, py))
}

/// Snaps only the edges a resize is moving.
pub fn snap_resize(b: Rect, handle: Handle, frame: Rect, others: &[Rect], zoom: f64, o: SnapOptions) -> (Rect, Vec<Guide>) {
    if o.disabled {
        return (b, Vec::new());
    }
    let reach = o.threshold.unwrap_or(THRESHOLD) / zoom;
    let (targets, tx, ty) = targets_of(frame, others);
    let Rect { mut x, mut y, mut w, mut h } = b;
    let (mut pull_x, mut pull_y) = (None, None);
    if handle.west() {
        if let Some(p) = best_pull(&[x], &tx, reach) {
            x += p.delta;
            w -= p.delta;
            pull_x = Some(p);
        }
    } else if handle.east()
        && let Some(p) = best_pull(&[x + w], &tx, reach)
    {
        w += p.delta;
        pull_x = Some(p);
    }
    if handle.north() {
        if let Some(p) = best_pull(&[y], &ty, reach) {
            y += p.delta;
            h -= p.delta;
            pull_y = Some(p);
        }
    } else if handle.south()
        && let Some(p) = best_pull(&[y + h], &ty, reach)
    {
        h += p.delta;
        pull_y = Some(p);
    }
    let grid = o.grid != 0.0 && !o.grid.is_nan();
    if pull_x.is_none() && grid && (handle.west() || handle.east()) {
        if handle.west() {
            let nx = snap_to(x, o.grid);
            w -= nx - x;
            x = nx;
        } else {
            w = snap_to(x + w, o.grid) - x;
        }
    }
    if pull_y.is_none() && grid && (handle.north() || handle.south()) {
        if handle.north() {
            let ny = snap_to(y, o.grid);
            h -= ny - y;
            y = ny;
        } else {
            h = snap_to(y + h, o.grid) - y;
        }
    }
    let out = Rect { x, y, w: js::max(1.0, w), h: js::max(1.0, h) };
    (out, guides_for(&out, &targets, pull_x, pull_y))
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum DragMode {
    Move,
    Resize(Handle),
}

#[derive(Clone, Copy, Debug, Default)]
pub struct DragOptions {
    pub snap: SnapOptions,
    pub resize: ResizeOptions,
}

/// One whole gesture: from the box at pointer-down and the pointer's screen delta to the box to show, snapped.
#[allow(clippy::too_many_arguments)]
pub fn drag_gesture(start: Rect, mode: DragMode, screen_dx: f64, screen_dy: f64, zoom: f64, frame: Rect, others: &[Rect], o: DragOptions) -> (Rect, Vec<Guide>) {
    let (dx, dy) = (screen_dx / zoom, screen_dy / zoom);
    match mode {
        DragMode::Move => snap_move(move_box(start, dx, dy), frame, others, zoom, o.snap),
        DragMode::Resize(handle) => {
            let resized = resize_box(start, handle, dx, dy, o.resize);
            if o.resize.keep_ratio || o.resize.from_center {
                (resized, Vec::new())
            } else {
                snap_resize(resized, handle, frame, others, zoom, o.snap)
            }
        }
    }
}
