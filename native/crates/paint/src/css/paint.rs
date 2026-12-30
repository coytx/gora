//! Values that describe paint: gradients, shadows, filters, transforms, clip shapes, grid tracks.
use super::value::{Len, Rgba, call, color, degrees, length, number, px, split};

/// A colour stop; `at` is in the unit of the gradient line (a length, or degrees for a conic one).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Stop {
    pub color: Rgba,
    pub at: Option<Len>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum GradientKind {
    /// The CSS angle in degrees (0 = to the top, clockwise).
    Linear { angle: f32 },
    Radial { rx: f32, ry: f32, x: f32, y: f32 },
    Conic { from: f32, x: f32, y: f32 },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Gradient {
    pub kind: GradientKind,
    pub stops: Vec<Stop>,
    pub repeating: bool,
}

fn stops(parts: &[&str], conic: bool) -> Option<Vec<Stop>> {
    let mut out = Vec::new();
    for part in parts {
        let words = split(part, ' ');
        let (first, rest) = words.split_first()?;
        let c = color(first)?;
        let at = |w: &str| if conic { degrees(w).map(Len::px) } else { length(w) };
        match rest {
            [] => out.push(Stop { color: c, at: None }),
            [a] => out.push(Stop { color: c, at: Some(at(a)?) }),
            [a, b] => {
                out.push(Stop { color: c, at: Some(at(a)?) });
                out.push(Stop { color: c, at: Some(at(b)?) });
            }
            _ => return None,
        }
    }
    (!out.is_empty()).then_some(out)
}

/// `at Xpx Ypx` at the end of `words`.
fn at_point(words: &[&str]) -> Option<(f32, f32)> {
    match words {
        ["at", x, y] => Some((px(x)?, px(y)?)),
        _ => None,
    }
}

pub fn gradient(v: &str) -> Option<Gradient> {
    let (name, args) = call(v)?;
    let (name, repeating) = match name.strip_prefix("repeating-") {
        Some(n) => (n, true),
        None => (name, false),
    };
    let parts = split(args, ',');
    let head = split(parts.first()?, ' ');
    let (kind, from) = match name {
        "linear-gradient" => match head[..] {
            [a] if a.ends_with("deg") => (GradientKind::Linear { angle: degrees(a)? }, 1),
            _ => (GradientKind::Linear { angle: 180.0 }, 0),
        },
        "radial-gradient" => match head[..] {
            ["ellipse", rx, ry, ref rest @ ..] => {
                let (x, y) = at_point(rest)?;
                (GradientKind::Radial { rx: px(rx)?, ry: px(ry)?, x, y }, 1)
            }
            _ => return None,
        },
        "conic-gradient" => match head[..] {
            ["from", a, ref rest @ ..] => {
                let (x, y) = at_point(rest)?;
                (GradientKind::Conic { from: degrees(a)?, x, y }, 1)
            }
            _ => return None,
        },
        _ => return None,
    };
    Some(Gradient { kind, stops: stops(parts.get(from..)?, name == "conic-gradient")?, repeating })
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Shadow {
    pub inset: bool,
    pub x: f32,
    pub y: f32,
    pub blur: f32,
    pub spread: f32,
    pub color: Rgba,
}

/// One `box-shadow` or `text-shadow` entry, or the arguments of `drop-shadow()`.
pub fn shadow(v: &str) -> Option<Shadow> {
    let mut words = split(v, ' ');
    let inset = words.first() == Some(&"inset");
    if inset {
        words.remove(0);
    }
    let c = color(words.pop()?)?;
    let n: Vec<f32> = words.iter().map(|w| px(w)).collect::<Option<_>>()?;
    let [x, y, ..] = n[..] else { return None };
    Some(Shadow { inset, x, y, blur: n.get(2).copied().unwrap_or(0.0).max(0.0), spread: n.get(3).copied().unwrap_or(0.0), color: c })
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Filter {
    Blur(f32),
    DropShadow(Shadow),
}

pub fn filters(v: &str) -> Option<Vec<Filter>> {
    split(v, ' ')
        .into_iter()
        .map(|f| match call(f)? {
            ("blur", a) => Some(Filter::Blur(px(a)?.max(0.0))),
            ("drop-shadow", a) => Some(Filter::DropShadow(shadow(a)?)),
            _ => None,
        })
        .collect()
}

/// A 2x3 affine matrix `[a b c d e f]` as CSS writes it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Matrix(pub [f32; 6]);

impl Matrix {
    pub const IDENTITY: Matrix = Matrix([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);

    pub fn translate(x: f32, y: f32) -> Matrix {
        Matrix([1.0, 0.0, 0.0, 1.0, x, y])
    }

    pub fn scale(x: f32, y: f32) -> Matrix {
        Matrix([x, 0.0, 0.0, y, 0.0, 0.0])
    }

    /// `self * other`: `other` is applied to the point first.
    pub fn then(self, o: Matrix) -> Matrix {
        let [a, b, c, d, e, f] = self.0;
        let [g, h, i, j, k, l] = o.0;
        Matrix([a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f])
    }

    pub fn map(self, x: f32, y: f32) -> (f32, f32) {
        let [a, b, c, d, e, f] = self.0;
        (a * x + c * y + e, b * x + d * y + f)
    }

    pub fn is_identity(self) -> bool {
        self == Matrix::IDENTITY
    }
}

/// A `transform` value (percentages do not occur).
pub fn transform(v: &str) -> Option<Matrix> {
    let mut m = Matrix::IDENTITY;
    for f in split(v, ' ') {
        let (name, args) = call(f)?;
        let a = split(args, ',');
        let step = match (name, a.as_slice()) {
            ("rotate", [x]) => {
                let (s, c) = degrees(x)?.to_radians().sin_cos();
                Matrix([c, s, -s, c, 0.0, 0.0])
            }
            ("scaleX", [x]) => Matrix::scale(number(x)?, 1.0),
            ("scaleY", [x]) => Matrix::scale(1.0, number(x)?),
            ("translate", [x, y]) => Matrix::translate(px(x)?, px(y)?),
            ("translate", [x]) => Matrix::translate(px(x)?, 0.0),
            ("matrix", [a, b, c, d, e, f]) => Matrix([number(a)?, number(b)?, number(c)?, number(d)?, number(e)?, number(f)?]),
            _ => return None,
        };
        m = m.then(step);
    }
    Some(m)
}

#[derive(Clone, Debug, PartialEq)]
pub enum ClipShape {
    /// Insets from the four sides and the corner radii, both clockwise from the top (left).
    Inset { insets: [Len; 4], radii: [Len; 4] },
    Ellipse { rx: f32, ry: f32, x: f32, y: f32 },
    Path(String),
}

/// One to four values the way `padding` and `border-radius` read them.
pub fn four(words: &[&str]) -> Option<[Len; 4]> {
    let v: Vec<Len> = words.iter().map(|w| length(w)).collect::<Option<_>>()?;
    Some(match v[..] {
        [a] => [a, a, a, a],
        [a, b] => [a, b, a, b],
        [a, b, c] => [a, b, c, b],
        [a, b, c, d] => [a, b, c, d],
        _ => return None,
    })
}

pub fn clip_path(v: &str) -> Option<ClipShape> {
    let (name, args) = call(v)?;
    match name {
        "inset" => {
            let words = split(args, ' ');
            let at = words.iter().position(|w| *w == "round").unwrap_or(words.len());
            let radii = match words.get(at + 1..) {
                Some(r) if !r.is_empty() => four(r)?,
                _ => [Len::default(); 4],
            };
            Some(ClipShape::Inset { insets: four(&words[..at])?, radii })
        }
        "ellipse" => match split(args, ' ')[..] {
            [rx, ry, "at", x, y] => Some(ClipShape::Ellipse { rx: px(rx)?, ry: px(ry)?, x: px(x)?, y: px(y)? }),
            _ => None,
        },
        "path" => Some(ClipShape::Path(args.trim().strip_prefix('"')?.strip_suffix('"')?.to_string())),
        _ => None,
    }
}
