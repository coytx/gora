//! `design/canvas/measure.ts`: the distances shown while a box is dragged.
use gora_canvas::geometry::Rect;
use gora_canvas::js;

/// A line between the box and its nearest neighbour (or the frame's edge). `length` is the number its label shows.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Mark {
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    pub length: f64,
}

const EPS: f64 = 0.01;

#[derive(Clone, Copy, PartialEq)]
enum Side {
    Right,
    Left,
    Down,
    Up,
}

fn mark(x1: f64, y1: f64, x2: f64, y2: f64, gap: f64) -> Mark {
    Mark { x1, y1, x2, y2, length: js::round(gap * 10.0) / 10.0 }
}

/// The gaps around `b`: to the nearest box on each side that overlaps it along the other axis, else to the frame's own
/// edge. Gaps of zero (touching) are left out.
pub fn distance_marks(b: Rect, others: &[Rect], frame: Rect) -> Vec<Mark> {
    let mut out = Vec::new();
    let overlap_y = |o: &Rect| o.y < b.y + b.h - EPS && o.y + o.h > b.y + EPS;
    let overlap_x = |o: &Rect| o.x < b.x + b.w - EPS && o.x + o.w > b.x + EPS;
    let mid_y = |o: &Rect| (js::max(o.y, b.y) + js::min(o.y + o.h, b.y + b.h)) / 2.0;
    let mid_x = |o: &Rect| (js::max(o.x, b.x) + js::min(o.x + o.w, b.x + b.w)) / 2.0;
    let (right, bottom) = (b.x + b.w, b.y + b.h);
    for side in [Side::Right, Side::Left, Side::Down, Side::Up] {
        let mut best: Option<(f64, Rect)> = None;
        for o in others {
            let gap = match side {
                Side::Right => o.x - right,
                Side::Left => b.x - (o.x + o.w),
                Side::Down => o.y - bottom,
                Side::Up => b.y - (o.y + o.h),
            };
            if gap < -EPS {
                continue;
            }
            let level = matches!(side, Side::Right | Side::Left);
            if !(if level { overlap_y(o) } else { overlap_x(o) }) {
                continue;
            }
            if best.is_none_or(|(least, _)| gap < least) {
                best = Some((gap, *o));
            }
        }
        if let Some((gap, o)) = best {
            if gap <= EPS {
                continue;
            }
            out.push(match side {
                Side::Right => mark(right, mid_y(&o), o.x, mid_y(&o), gap),
                Side::Left => mark(o.x + o.w, mid_y(&o), b.x, mid_y(&o), gap),
                Side::Down => mark(mid_x(&o), bottom, mid_x(&o), o.y, gap),
                Side::Up => mark(mid_x(&o), o.y + o.h, mid_x(&o), b.y, gap),
            });
            continue;
        }
        let (cx, cy) = (b.x + b.w / 2.0, b.y + b.h / 2.0);
        let (gap, line) = match side {
            Side::Right => (frame.x + frame.w - right, (right, cy, frame.x + frame.w, cy)),
            Side::Left => (b.x - frame.x, (frame.x, cy, b.x, cy)),
            Side::Down => (frame.y + frame.h - bottom, (cx, bottom, cx, frame.y + frame.h)),
            Side::Up => (b.y - frame.y, (cx, frame.y, cx, b.y)),
        };
        if gap > EPS {
            out.push(mark(line.0, line.1, line.2, line.3, gap));
        }
    }
    out
}
