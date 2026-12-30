//! CSS gradients as Skia shaders, interpolated premultiplied as CSS does.
use crate::css::paint::{Gradient, GradientKind};
use crate::css::value::Rgba;
use skia_safe::gradient::{Colors, Gradient as SkGradient, Interpolation, interpolation, shaders};
use skia_safe::{Color, Color4f, Matrix, Point, Rect, Shader, TileMode};

pub fn color(c: Rgba) -> Color {
    Color::from_argb(c.a, c.r, c.g, c.b)
}

/// Positions of the stops in pixels (or degrees) along a line `length` long: missing ones are spread evenly, none goes back.
fn positions(g: &Gradient, length: f32) -> Vec<f32> {
    let n = g.stops.len();
    let mut at: Vec<Option<f32>> = g.stops.iter().map(|s| s.at.map(|l| l.resolve(length))).collect();
    if let Some(first) = at.first_mut() {
        first.get_or_insert(0.0);
    }
    if let Some(last) = at.last_mut() {
        last.get_or_insert(length);
    }
    let mut max = f32::MIN;
    for p in at.iter_mut().flatten() {
        *p = p.max(max);
        max = *p;
    }
    let mut out = vec![0.0; n];
    let mut i = 0;
    while i < n {
        match at[i] {
            Some(p) => {
                out[i] = p;
                i += 1;
            }
            None => {
                let next = (i..n).find(|&j| at[j].is_some()).unwrap_or(n - 1);
                let (a, b) = (out[i.saturating_sub(1)], at[next].unwrap_or(length));
                let gap = (next - i + 1) as f32;
                for (k, slot) in out[i..next].iter_mut().enumerate() {
                    *slot = a + (b - a) * (k + 1) as f32 / gap;
                }
                i = next;
            }
        }
    }
    out
}

fn make<T>(colors: &[Color4f], at: &[f32], tile: TileMode, f: impl FnOnce(&SkGradient) -> T) -> T {
    let interpolation = Interpolation { in_premul: interpolation::InPremul::Yes, ..Interpolation::default() };
    f(&SkGradient::new(Colors::new(colors, Some(at), tile, None), interpolation))
}

/// The shader of `g` over the box `area`.
pub fn shader(g: &Gradient, area: Rect) -> Option<Shader> {
    let (w, h) = (area.width(), area.height());
    if g.stops.is_empty() || w <= 0.0 || h <= 0.0 {
        return None;
    }
    let mut colors: Vec<Color4f> = g.stops.iter().map(|s| Color4f::from(color(s.color))).collect();
    let tile = if g.repeating { TileMode::Repeat } else { TileMode::Clamp };
    let length = match g.kind {
        GradientKind::Linear { angle } => {
            let (s, c) = angle.to_radians().sin_cos();
            (w * s).abs() + (h * c).abs()
        }
        GradientKind::Radial { rx, .. } => rx,
        GradientKind::Conic { .. } => 360.0,
    };
    let mut at = positions(g, length);
    if at.len() == 1 {
        at.push(at[0]);
        colors.push(colors[0]);
    }
    let (mut first, last) = (at[0], at[at.len() - 1]);
    if matches!(g.kind, GradientKind::Radial { .. } | GradientKind::Conic { .. }) && !g.repeating {
        // the line starts at the centre
        first = 0.0;
    }
    let span = last - first;
    if span <= 1e-4 {
        // all stops at one place: a hard edge there, the last colour past it
        return g.stops.last().map(|s| skia_safe::shaders::color(color(s.color)));
    }
    let unit: Vec<f32> = at.iter().map(|p| ((p - first) / span).clamp(0.0, 1.0)).collect();
    match g.kind {
        GradientKind::Linear { angle } => {
            let (s, c) = angle.to_radians().sin_cos();
            let dir = (s, -c);
            let start = (area.center_x() - dir.0 * length / 2.0, area.center_y() - dir.1 * length / 2.0);
            let p = |t: f32| Point::new(start.0 + dir.0 * t, start.1 + dir.1 * t);
            make(&colors, &unit, tile, |g| shaders::linear_gradient((p(first), p(last)), g, None))
        }
        GradientKind::Radial { rx, ry, x, y } => {
            let centre = Point::new(area.left + x, area.top + y);
            let mut m = Matrix::translate((centre.x, centre.y));
            m.pre_scale((1.0, (ry / rx.max(0.01)).max(1e-4)), None);
            m.pre_translate((-centre.x, -centre.y));
            make(&colors, &unit, tile, |g| shaders::radial_gradient((centre, (first + span).max(0.01)), g, &m))
        }
        GradientKind::Conic { from, x, y } => {
            let centre = Point::new(area.left + x, area.top + y);
            // Skia's sweep starts at three o'clock, CSS at twelve
            let mut m = Matrix::translate((centre.x, centre.y));
            m.pre_rotate(from - 90.0, None);
            m.pre_translate((-centre.x, -centre.y));
            make(&colors, &unit, tile, |g| shaders::sweep_gradient(centre, (first, first + span), g, &m))
        }
    }
}
