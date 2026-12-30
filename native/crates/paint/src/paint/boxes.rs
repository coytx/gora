//! Rounded boxes, borders and box shadows.
use super::gradient::color;
use crate::css::paint::Shadow;
use crate::css::style::Radius;
use crate::css::value::{Len, Rgba};
use crate::limit::Deadline;
use skia_safe::{BlurStyle, Canvas, ClipOp, MaskFilter, Paint, PaintStyle, Path, PathBuilder, PathEffect, Point, RRect, Rect};

/// The corner radii of a box as ellipses, top-left first, clockwise.
pub type Corners = [Point; 4];

pub fn corners(radius: &[Radius; 4], inherited: &[Len; 4], w: f32, h: f32) -> (Corners, [Len; 4]) {
    let lens: [Len; 4] = std::array::from_fn(|i| match radius[i] {
        Radius::Len(l) => l,
        Radius::Inherit => inherited[i],
    });
    (lens.map(|l| Point::new(l.resolve(w).max(0.0), l.resolve(h).max(0.0))), lens)
}

pub fn rrect(rect: Rect, radii: &Corners) -> RRect {
    // radii too large for the box are scaled down together, by Skia as by CSS
    let mut r = RRect::new();
    r.set_rect_radii(rect, radii);
    r
}

/// The radii after `set_rect_radii` scaled them.
fn scaled(rect: Rect, radii: &Corners) -> Corners {
    let r = rrect(rect, radii);
    use skia_safe::rrect::Corner;
    [r.radii(Corner::UpperLeft), r.radii(Corner::UpperRight), r.radii(Corner::LowerRight), r.radii(Corner::LowerLeft)]
}

/// The box inside `border` (top, right, bottom, left) of `outer`.
pub fn inner(outer: Rect, radii: &Corners, border: [f32; 4]) -> RRect {
    let [t, r, b, l] = border;
    let rect = Rect::new(outer.left + l, outer.top + t, (outer.right - r).max(outer.left + l), (outer.bottom - b).max(outer.top + t));
    let c = scaled(outer, radii);
    let cut = |p: Point, x: f32, y: f32| Point::new((p.x - x).max(0.0), (p.y - y).max(0.0));
    rrect(rect, &[cut(c[0], l, t), cut(c[1], r, t), cut(c[2], r, b), cut(c[3], l, b)])
}

/// The box grown by a shadow's spread; a sharp corner stays sharp, a small radius grows by less (CSS).
fn spread(outer: Rect, radii: &Corners, by: f32) -> RRect {
    let rect = Rect::new(outer.left - by, outer.top - by, outer.right + by, outer.bottom + by);
    if rect.width() <= 0.0 || rect.height() <= 0.0 {
        return RRect::new_rect(Rect::new(outer.center_x(), outer.center_y(), outer.center_x(), outer.center_y()));
    }
    let grow = |r: f32| {
        if r <= 0.0 {
            0.0
        } else if by > 0.0 && r < by {
            r + by * (1.0 + (r / by - 1.0).powi(3))
        } else {
            (r + by).max(0.0)
        }
    };
    let c = scaled(outer, radii);
    rrect(rect, &c.map(|p| Point::new(grow(p.x), grow(p.y))))
}

fn shadow_paint(c: Rgba, blur: f32) -> Paint {
    let mut p = Paint::default();
    p.set_anti_alias(true);
    p.set_color(color(c));
    if blur > 0.0 {
        // CSS: the standard deviation is half the blur radius
        p.set_mask_filter(MaskFilter::blur(BlurStyle::Normal, blur * 0.5, true));
    }
    p
}

pub fn outer_shadows(canvas: &Canvas, outer: Rect, radii: &Corners, shadows: &[Shadow], deadline: Deadline) {
    for s in shadows.iter().rev().filter(|s| !s.inset && s.color.a > 0) {
        if deadline.over() {
            return;
        }
        let shape = spread(outer, radii, s.spread).with_offset((s.x, s.y));
        canvas.save();
        canvas.clip_rrect(rrect(outer, radii), ClipOp::Difference, true);
        canvas.draw_rrect(shape, &shadow_paint(s.color, s.blur));
        canvas.restore();
    }
}

pub fn inset_shadows(canvas: &Canvas, padding: RRect, shadows: &[Shadow], deadline: Deadline) {
    for s in shadows.iter().rev().filter(|s| s.inset && s.color.a > 0) {
        if deadline.over() {
            return;
        }
        let rect = *padding.rect();
        use skia_safe::rrect::Corner;
        let radii = [padding.radii(Corner::UpperLeft), padding.radii(Corner::UpperRight), padding.radii(Corner::LowerRight), padding.radii(Corner::LowerLeft)];
        let hole = spread(rect, &radii, -s.spread).with_offset((s.x, s.y));
        let room = s.blur * 3.0 + s.spread.abs() + s.x.abs() + s.y.abs() + 8.0;
        let frame = RRect::new_rect(Rect::new(rect.left - room, rect.top - room, rect.right + room, rect.bottom + room));
        canvas.save();
        canvas.clip_rrect(padding, ClipOp::Intersect, true);
        canvas.draw_drrect(frame, hole, &shadow_paint(s.color, s.blur));
        canvas.restore();
    }
}

/// Dashes of a side as Blink spaces them: whole dashes from corner to corner.
fn dashes(width: f32, length: f32) -> Option<PathEffect> {
    let (dash, gap) = if width >= 3.0 { (2.0 * width, width) } else { (3.0 * width, 2.0 * width) };
    if dash <= 0.0 || length <= 2.0 * dash {
        return None;
    }
    let count = ((length + gap) / (dash + gap)).floor().max(2.0);
    let gap = (length - count * dash) / (count - 1.0);
    PathEffect::dash(&[dash, gap.max(0.01)], 0.0)
}

pub fn border(canvas: &Canvas, outer: Rect, radii: &Corners, width: [f32; 4], dashed: bool, c: Rgba) {
    if c.a == 0 || width.iter().all(|w| *w <= 0.0) {
        return;
    }
    let mut paint = Paint::default();
    paint.set_anti_alias(true);
    paint.set_color(color(c));
    let whole = rrect(outer, radii);
    let inside = inner(outer, radii, width);
    if !dashed {
        canvas.draw_drrect(whole, inside, &paint);
        return;
    }
    paint.set_style(PaintStyle::Stroke);
    let square = radii.iter().all(|r| r.x <= 0.0 && r.y <= 0.0);
    if square {
        let [t, r, b, l] = width;
        let sides = [
            ((outer.left, outer.top + t / 2.0), (outer.right, outer.top + t / 2.0), t),
            ((outer.right - r / 2.0, outer.top), (outer.right - r / 2.0, outer.bottom), r),
            ((outer.right, outer.bottom - b / 2.0), (outer.left, outer.bottom - b / 2.0), b),
            ((outer.left + l / 2.0, outer.bottom), (outer.left + l / 2.0, outer.top), l),
        ];
        for (from, to, w) in sides {
            if w <= 0.0 {
                continue;
            }
            let length = (to.0 - from.0).abs() + (to.1 - from.1).abs();
            let mut side: Path = {
                let mut p = PathBuilder::new();
                p.move_to(from);
                p.line_to(to);
                p.detach()
            };
            side.set_is_volatile(true);
            paint.set_stroke_width(w);
            paint.set_path_effect(dashes(w, length));
            canvas.draw_path(&side, &paint);
        }
    } else {
        let w = width[0];
        let middle = inner(outer, radii, [w / 2.0; 4]);
        let rect = middle.rect();
        paint.set_stroke_width(w);
        paint.set_path_effect(dashes(w, 2.0 * (rect.width() + rect.height())));
        canvas.draw_rrect(middle, &paint);
    }
}
