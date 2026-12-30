//! Painting an inline `<svg>` (vectors and icons) into the box it was laid out in.
use super::gradient::color;
use crate::css::paint::Matrix;
use crate::svg::{Fill, Svg, SvgNode};
use skia_safe::gradient::{Colors, Gradient, Interpolation, shaders};
use skia_safe::{Canvas, Color4f, ClipOp, Matrix as SkMatrix, Paint, PaintCap, PaintJoin, PaintStyle, PathEffect, Rect, TileMode};

pub fn sk_matrix(m: Matrix) -> SkMatrix {
    let [a, b, c, d, e, f] = m.0;
    SkMatrix::new_all(a, c, e, b, d, f, 0.0, 0.0, 1.0)
}

fn paint_of(svg: &Svg, fill: &Fill) -> Option<Paint> {
    let mut p = Paint::default();
    p.set_anti_alias(true);
    match fill {
        Fill::None => return None,
        Fill::Color(c) => {
            p.set_color(color(*c));
        }
        Fill::Gradient(id) => {
            let g = svg.gradients.get(id)?;
            let (first, last) = (g.stops.first()?, g.stops.last()?);
            if g.stops.len() == 1 {
                p.set_color(color(first.1));
                return Some(p);
            }
            let colors: Vec<Color4f> = g.stops.iter().map(|s| Color4f::from(color(s.1))).collect();
            let mut at: Vec<f32> = g.stops.iter().map(|s| s.0).collect();
            for i in 1..at.len() {
                at[i] = at[i].max(at[i - 1]);
            }
            let gradient = Gradient::new(Colors::new(&colors, Some(&at), TileMode::Clamp, None), Interpolation::default());
            let m = sk_matrix(g.transform);
            let [x1, y1, x2, y2] = g.at;
            let shader = if g.linear {
                if (x1, y1) == (x2, y2) {
                    p.set_color(color(last.1));
                    return Some(p);
                }
                shaders::linear_gradient(((x1, y1), (x2, y2)), &gradient, &m)
            } else {
                shaders::radial_gradient(((x1, y1), x2.max(1e-4)), &gradient, &m)
            };
            p.set_shader(shader?);
            p.set_dither(true);
        }
    }
    Some(p)
}

fn node(canvas: &Canvas, svg: &Svg, n: &SvgNode) {
    if n.opacity <= 0.0 {
        return;
    }
    let saved = canvas.save();
    if !n.transform.is_identity() {
        canvas.concat(&sk_matrix(n.transform));
    }
    if n.opacity < 1.0 {
        canvas.save_layer_alpha_f(None, n.opacity);
    }
    let pr = &n.presentation;
    if let Some(path) = &n.path {
        if let Some(fill) = paint_of(svg, &pr.fill) {
            canvas.draw_path(path, &fill);
        }
        if pr.width > 0.0
            && let Some(mut stroke) = paint_of(svg, &pr.stroke)
        {
            stroke.set_style(PaintStyle::Stroke);
            stroke.set_stroke_width(pr.width);
            stroke.set_stroke_miter(4.0);
            stroke.set_stroke_cap(match pr.cap {
                1 => PaintCap::Round,
                2 => PaintCap::Square,
                _ => PaintCap::Butt,
            });
            stroke.set_stroke_join(match pr.join {
                1 => PaintJoin::Round,
                2 => PaintJoin::Bevel,
                _ => PaintJoin::Miter,
            });
            if pr.dash.iter().any(|d| *d > 0.0) {
                let mut dash = pr.dash.clone();
                if dash.len() % 2 == 1 {
                    dash.extend_from_slice(&pr.dash);
                }
                stroke.set_path_effect(PathEffect::dash(&dash, 0.0));
            }
            canvas.draw_path(path, &stroke);
        }
    }
    for k in &n.kids {
        node(canvas, svg, k);
    }
    canvas.restore_to_count(saved);
}

/// Draws `svg` into `area`; `clip` keeps it inside.
pub fn draw(canvas: &Canvas, svg: &Svg, area: Rect, clip: bool) {
    let saved = canvas.save();
    if clip {
        canvas.clip_rect(area, ClipOp::Intersect, true);
    }
    canvas.translate((area.left, area.top));
    if let Some([x, y, w, h]) = svg.view_box {
        let s = (area.width() / w).min(area.height() / h);
        canvas.translate(((area.width() - w * s) / 2.0, (area.height() - h * s) / 2.0));
        canvas.scale((s, s));
        canvas.translate((-x, -y));
    }
    node(canvas, svg, &svg.root);
    canvas.restore_to_count(saved);
}
