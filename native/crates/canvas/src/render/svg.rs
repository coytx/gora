//! Helpers of the renderer for SVG: safe paths, path translation, gradients as SVG defs, a few generated shapes (`render-svg.ts`).
use crate::js;
use crate::jsmath;
use crate::model::{Paint, PaintType, Vec2};
use crate::variables::css_color;
use gora_jsval::{number_to_string, push_number};
use std::f64::consts::PI;

/// `px(n)`
pub fn px(n: f64) -> String {
    // room for any usual length: a page has tens of thousands of these
    let mut s = String::with_capacity(16);
    push_number(&mut s, js::round(n * 100.0) / 100.0);
    s.push_str("px");
    s
}

/// `num(n)`
pub fn num(n: f64) -> String {
    number_to_string(js::round(n * 1000.0) / 1000.0)
}

fn is_path_char(c: char) -> bool {
    matches!(c, 'M' | 'm' | 'L' | 'l' | 'H' | 'h' | 'V' | 'v' | 'C' | 'c' | 'S' | 's' | 'Q' | 'q' | 'T' | 't' | 'A' | 'a' | 'Z' | 'z' | '0'..='9' | 'e' | 'E' | '.' | ',' | '+' | '-') || js::is_space(c)
}

/// `PATH_RE`: path characters only, 1 to 200000 of them.
pub fn is_path(d: &str) -> bool {
    let mut n = 0usize;
    d.chars().all(|c| {
        n += 1;
        n <= 200_000 && is_path_char(c)
    }) && n >= 1
}

pub fn safe_path(d: &str) -> Option<&str> {
    is_path(d).then_some(d)
}

pub type Hex<'a> = dyn Fn(Option<&str>) -> Option<String> + 'a;

fn handles(p: &Paint) -> [Vec2; 3] {
    match p.gradient_handle_positions.as_deref() {
        Some([a, b, c, ..]) => [*a, *b, *c],
        _ => [Vec2 { x: 0.0, y: 0.5 }, Vec2 { x: 1.0, y: 0.5 }, Vec2 { x: 0.0, y: 1.0 }],
    }
}

fn stops_of(p: &Paint, hex: &Hex<'_>) -> Vec<(f64, String)> {
    p.gradient_stops.iter().flatten().filter_map(|s| hex(Some(&s.color)).map(|c| (s.position, css_color(&c, p.opacity.unwrap_or(1.0))))).collect()
}

/// A linear gradient whose third handle is not perpendicular to its axis in pixels.
pub fn is_skewed_linear(p: &Paint, w: f64, h: f64) -> bool {
    if p.paint_type != PaintType::GradientLinear || p.gradient_handle_positions.as_ref().is_none_or(|g| g.len() < 3) {
        return false;
    }
    let [h0, h1, h2] = handles(p);
    let (ax, ay, bx, by) = ((h1.x - h0.x) * w, (h1.y - h0.y) * h, (h2.x - h0.x) * w, (h2.y - h0.y) * h);
    let (la, lb) = (jsmath::hypot(ax, ay), jsmath::hypot(bx, by));
    la > 1e-6 && lb > 1e-6 && (ax * bx + ay * by).abs() / (la * lb) > 0.01
}

struct Points {
    p0: Vec2,
    p1: Vec2,
    p2: Vec2,
}

fn points(p: &Paint, w: f64, h: f64) -> Points {
    let [a, b, c] = handles(p);
    let at = |v: Vec2| Vec2 { x: v.x * w, y: v.y * h };
    Points { p0: at(a), p1: at(b), p2: at(c) }
}

/// A CSS gradient for a paint in a box `w` x `h`, or `None`.
pub fn gradient_css(p: &Paint, w: f64, h: f64, hex: &Hex<'_>) -> Option<String> {
    let stops = stops_of(p, hex);
    let first = stops.first()?;
    let Points { p0, p1, p2 } = points(p, w, h);
    let list = |scale: f64, unit: &str| stops.iter().map(|(t, c)| format!("{c} {}{unit}", num(t * scale))).collect::<Vec<_>>().join(",");
    if p.paint_type == PaintType::GradientLinear {
        let (dx, dy) = (p1.x - p0.x, p1.y - p0.y);
        let len = jsmath::hypot(dx, dy);
        if len < 1e-6 {
            return Some(format!("linear-gradient({},{})", first.1, first.1));
        }
        let (ux, uy) = (dx / len, dy / len);
        let theta = jsmath::atan2(ux, -uy);
        let l = (w * jsmath::sin(theta)).abs() + (h * jsmath::cos(theta)).abs();
        let (sx, sy) = (w / 2.0 - (ux * l) / 2.0, h / 2.0 - (uy * l) / 2.0);
        let base = ((p0.x - sx) * ux + (p0.y - sy) * uy) / l;
        let f = len / l;
        let at = stops.iter().map(|(t, c)| format!("{c} {}%", num((base + t * f) * 100.0))).collect::<Vec<_>>().join(",");
        return Some(format!("linear-gradient({}deg,{at})", num((theta * 180.0) / PI)));
    }
    if p.paint_type == PaintType::GradientAngular {
        let from = (jsmath::atan2(p1.x - p0.x, -(p1.y - p0.y)) * 180.0) / PI;
        return Some(format!("conic-gradient(from {}deg at {}px {}px,{})", num(from), num(p0.x), num(p0.y), list(360.0, "deg")));
    }
    let rx = js::max(0.01, jsmath::hypot(p1.x - p0.x, p1.y - p0.y));
    let ry = js::max(0.01, jsmath::hypot(p2.x - p0.x, p2.y - p0.y));
    Some(format!("radial-gradient(ellipse {}px {}px at {}px {}px,{})", num(rx), num(ry), num(p0.x), num(p0.y), list(100.0, "%")))
}

/// The solid colour of a paint as a CSS colour, or `None`.
pub fn solid_css(p: &Paint, hex: &Hex<'_>) -> Option<String> {
    let c = if p.paint_type == PaintType::Solid { hex(p.color.as_deref()) } else { None };
    c.map(|c| css_color(&c, p.opacity.unwrap_or(1.0)))
}

#[derive(Debug, Clone)]
pub struct SvgDef {
    pub linear: bool,
    pub attrs: Vec<(&'static str, String)>,
    /// Offset and colour.
    pub stops: Vec<(String, String)>,
}

/// A paint as an SVG `fill` value; gradients push their `<defs>` entry.
pub fn svg_fill(p: &Paint, id: &str, w: f64, h: f64, hex: &Hex<'_>, defs: &mut Vec<SvgDef>) -> String {
    if p.paint_type == PaintType::Solid {
        return solid_css(p, hex).unwrap_or_else(|| "none".into());
    }
    let stops = stops_of(p, hex);
    if stops.is_empty() {
        return "none".into();
    }
    let Points { p0, p1, p2 } = points(p, w, h);
    let stops: Vec<(String, String)> = stops.into_iter().map(|(t, c)| (num(t), c)).collect();
    let matrix = || format!("matrix({} {} {} {} {} {})", num(p1.x - p0.x), num(p1.y - p0.y), num(p2.x - p0.x), num(p2.y - p0.y), num(p0.x), num(p0.y));
    let units = || "userSpaceOnUse".to_string();
    match p.paint_type {
        PaintType::GradientLinear => {
            let det = (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
            let attrs = if det.abs() < 1e-9 {
                vec![("id", id.into()), ("gradientUnits", units()), ("x1", num(p0.x)), ("y1", num(p0.y)), ("x2", num(p1.x)), ("y2", num(p1.y))]
            } else {
                vec![("id", id.into()), ("gradientUnits", units()), ("x1", "0".into()), ("y1", "0".into()), ("x2", "1".into()), ("y2", "0".into()), ("gradientTransform", matrix())]
            };
            defs.push(SvgDef { linear: true, attrs, stops });
        }
        PaintType::GradientRadial | PaintType::GradientDiamond | PaintType::GradientAngular => {
            let attrs = vec![("id", id.into()), ("gradientUnits", units()), ("cx", "0".into()), ("cy", "0".into()), ("r", "1".into()), ("gradientTransform", matrix())];
            defs.push(SvgDef { linear: false, attrs, stops });
        }
        _ => return "none".into(),
    }
    format!("url(#{id})")
}

/// The numbers of one command: `-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`, all matches.
fn numbers(s: &str) -> Vec<f64> {
    let b = s.as_bytes();
    let digits = |mut i: usize| {
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        i
    };
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let from = i + usize::from(b[i] == b'-');
        let int = digits(from);
        let mut end = if int > from {
            if b.get(int) == Some(&b'.') { digits(int + 1) } else { int }
        } else if b.get(from) == Some(&b'.') && digits(from + 1) > from + 1 {
            digits(from + 1)
        } else {
            i += 1;
            continue;
        };
        if matches!(b.get(end), Some(b'e' | b'E')) {
            let sign = usize::from(matches!(b.get(end + 1), Some(b'+' | b'-')));
            let exp = digits(end + 1 + sign);
            if exp > end + 1 + sign {
                end = exp;
            }
        }
        // the slice is ASCII and a valid Rust float literal
        out.push(s[i..end].parse().unwrap_or(f64::NAN));
        i = end;
    }
    out
}

fn arg_count(up: u8) -> usize {
    match up {
        b'M' | b'L' | b'T' => 2,
        b'H' | b'V' => 1,
        b'C' => 6,
        b'S' | b'Q' => 4,
        b'A' => 7,
        _ => 0,
    }
}

fn is_command(b: u8) -> bool {
    matches!(b.to_ascii_uppercase(), b'M' | b'L' | b'H' | b'V' | b'C' | b'S' | b'Q' | b'T' | b'A' | b'Z')
}

/// Absolute commands move by (dx, dy), relative ones stay.
pub fn translate_path(d: &str, dx: f64, dy: f64) -> Option<String> {
    if !is_path(d) {
        return None;
    }
    let b = d.as_bytes();
    let mut out: Vec<String> = Vec::new();
    let mut first = true;
    let mut at = 0;
    while at < b.len() {
        if !is_command(b[at]) {
            at += 1;
            continue;
        }
        let cmd = b[at];
        let end = b[at + 1..].iter().position(|&c| is_command(c)).map_or(b.len(), |p| at + 1 + p);
        let nums = numbers(&d[at + 1..end]);
        at = end;
        let up = cmd.to_ascii_uppercase();
        if up == b'Z' {
            out.push("Z".into());
            continue;
        }
        let n = arg_count(up);
        let abs = cmd == up;
        let mut i = 0;
        while i + n <= nums.len() {
            let mut a = nums[i..i + n].to_vec();
            if abs || (first && up == b'M') {
                match up {
                    b'H' => a[0] += dx,
                    b'V' => a[0] += dy,
                    b'A' => {
                        a[5] += dx;
                        a[6] += dy;
                    }
                    _ => {
                        for pair in a.as_chunks_mut::<2>().0 {
                            pair[0] += dx;
                            pair[1] += dy;
                        }
                    }
                }
            }
            let c = match up {
                b'M' if first => 'M',
                b'M' if cmd == b'M' => 'L',
                b'M' => 'l',
                _ => cmd as char,
            };
            let mut part = String::from(c);
            for (k, v) in a.iter().enumerate() {
                if k > 0 {
                    part.push(' ');
                }
                part.push_str(&num(*v));
            }
            out.push(part);
            first = false;
            i += n;
        }
    }
    Some(out.join(" "))
}

/// The outline of a regular polygon or a star in a `w` x `h` box.
pub fn polygon_path(w: f64, h: f64, points: f64, inner_ratio: Option<f64>) -> String {
    let n = js::max(3.0, js::min(60.0, js::round(points)));
    let (cx, cy, rx, ry) = (w / 2.0, h / 2.0, w / 2.0, h / 2.0);
    let steps = if inner_ratio.is_none() { n } else { n * 2.0 };
    let mut pts = Vec::new();
    let mut i = 0.0;
    while i < steps {
        let r = match inner_ratio {
            Some(ratio) if i % 2.0 != 0.0 => ratio,
            _ => 1.0,
        };
        let a = -PI / 2.0 + (i * 2.0 * PI) / steps;
        pts.push(format!("{}{} {}", if i == 0.0 { "M" } else { "L" }, num(cx + jsmath::cos(a) * rx * r), num(cy + jsmath::sin(a) * ry * r)));
        i += 1.0;
    }
    format!("{} Z", pts.join(" "))
}

/// An ellipse arc (a pie or a ring) as a path; angles in radians from 3 o'clock, clockwise.
pub fn arc_path(w: f64, h: f64, start: f64, end: f64, inner: f64) -> String {
    let (cx, cy, rx, ry) = (w / 2.0, h / 2.0, w / 2.0, h / 2.0);
    let pt = |a: f64, k: f64| format!("{} {}", num(cx + jsmath::cos(a) * rx * k), num(cy + jsmath::sin(a) * ry * k));
    let sweep = end - start;
    if sweep.abs() >= PI * 2.0 - 1e-3 {
        let outer = format!("M{x0} {y} A{a} {b} 0 1 1 {x1} {y} A{a} {b} 0 1 1 {x0} {y} Z", x0 = num(cx - rx), x1 = num(cx + rx), y = num(cy), a = num(rx), b = num(ry));
        if inner > 0.0 {
            return format!("{outer} M{x0} {y} A{a} {b} 0 1 0 {x1} {y} A{a} {b} 0 1 0 {x0} {y} Z", x0 = num(cx - rx * inner), x1 = num(cx + rx * inner), y = num(cy), a = num(rx * inner), b = num(ry * inner));
        }
        return outer;
    }
    let large = u8::from(sweep.abs() > PI);
    let dir = u8::from(sweep >= 0.0);
    let mut d = format!("M{} A{} {} 0 {large} {dir} {}", pt(start, 1.0), num(rx), num(ry), pt(end, 1.0));
    if inner > 0.0 {
        d.push_str(&format!(" L{} A{} {} 0 {large} {} {} Z", pt(end, inner), num(rx * inner), num(ry * inner), 1 - dir, pt(start, inner)));
    } else {
        d.push_str(&format!(" L{} {} Z", num(cx), num(cy)));
    }
    d
}
