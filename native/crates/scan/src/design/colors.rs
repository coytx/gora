//! `colors.ts`: CSS colour values to sRGB and OKLab, and a perceptual comparison. `cos`, `sin`, `cbrt`, `pow` come from
//! `libm` (the fdlibm family V8 uses), so borderline comparisons agree with the TypeScript.
use super::fdlibm;
use super::js;
use crate::jsre;

#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Rgba {
    pub r: f64,
    pub g: f64,
    pub b: f64,
    /// 0-1
    pub a: f64,
}

pub struct Oklab {
    pub l: f64,
    pub a: f64,
    pub b: f64,
}

fn named(v: &str) -> Option<&'static str> {
    const NAMED: [(&str, &str); 32] = [
        ("white", "#ffffff"), ("black", "#000000"), ("red", "#ff0000"), ("green", "#008000"), ("blue", "#0000ff"), ("yellow", "#ffff00"),
        ("orange", "#ffa500"), ("purple", "#800080"), ("pink", "#ffc0cb"), ("gray", "#808080"), ("grey", "#808080"), ("silver", "#c0c0c0"),
        ("navy", "#000080"), ("teal", "#008080"), ("cyan", "#00ffff"), ("aqua", "#00ffff"), ("magenta", "#ff00ff"), ("fuchsia", "#ff00ff"),
        ("lime", "#00ff00"), ("maroon", "#800000"), ("olive", "#808000"), ("brown", "#a52a2a"), ("gold", "#ffd700"), ("indigo", "#4b0082"),
        ("violet", "#ee82ee"), ("coral", "#ff7f50"), ("crimson", "#dc143c"), ("tomato", "#ff6347"), ("salmon", "#fa8072"), ("khaki", "#f0e68c"),
        ("ivory", "#fffff0"), ("beige", "#f5f5dc"),
    ];
    NAMED.iter().find(|n| n.0 == v).map(|n| n.1)
}

fn clamp(n: f64, lo: f64, hi: f64) -> f64 {
    if n.is_nan() { n } else { n.max(lo).min(hi) }
}
fn byte(n: f64) -> f64 {
    js::round(clamp(n, 0.0, 255.0))
}

fn from_hex(raw: &str) -> Option<Rgba> {
    let h = raw.strip_prefix('#')?;
    if !matches!(h.len(), 3 | 4 | 6 | 8) || !h.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let h: String = if h.len() <= 4 { h.chars().flat_map(|c| [c, c]).collect() } else { h.to_owned() };
    let at = |i: usize| h.get(i..i + 2).and_then(|x| u8::from_str_radix(x, 16).ok()).map(f64::from);
    let a = if h.len() == 8 { js::round((at(6)? / 255.0) * 1000.0) / 1000.0 } else { 1.0 };
    Some(Rgba { r: at(0)?, g: at(2)?, b: at(4)?, a })
}

/// Splits the inside of a colour function on commas, spaces and `/`.
fn parts(inner: &str) -> Vec<&str> {
    js::trim(inner).split(|c: char| js::is_js_space(c) || c == ',' || c == '/').filter(|p| !p.is_empty()).collect()
}

fn num(s: Option<&&str>, percent_of: f64) -> Option<f64> {
    let m = jsre!(r"^([+-]?(?:\d+\.?\d*|\.\d+))(%|deg|turn|rad)?$", "i").captures(s?)?;
    let mut v: f64 = m[1].parse().ok()?;
    match m.get(2).map(|u| u.as_str()) {
        Some("%") => v = (v / 100.0) * percent_of,
        Some("turn") => v *= 360.0,
        Some("rad") => v = (v * 180.0) / std::f64::consts::PI,
        _ => {}
    }
    v.is_finite().then_some(v)
}

fn alpha_of(s: Option<&&str>) -> Option<f64> {
    match s {
        None => Some(1.0),
        some => num(some, 1.0),
    }
}

fn hsl_to_rgb(h: f64, s: f64, l: f64, a: f64) -> Rgba {
    let hh = (((h % 360.0) + 360.0) % 360.0) / 360.0;
    let ss = clamp(s, 0.0, 1.0);
    let ll = clamp(l, 0.0, 1.0);
    let q = if ll < 0.5 { ll * (1.0 + ss) } else { ll + ss - ll * ss };
    let p = 2.0 * ll - q;
    let f = |t: f64| {
        let x = if t < 0.0 { t + 1.0 } else if t > 1.0 { t - 1.0 } else { t };
        if x < 1.0 / 6.0 {
            p + (q - p) * 6.0 * x
        } else if x < 1.0 / 2.0 {
            q
        } else if x < 2.0 / 3.0 {
            p + (q - p) * (2.0 / 3.0 - x) * 6.0
        } else {
            p
        }
    };
    Rgba { r: byte(f(hh + 1.0 / 3.0) * 255.0), g: byte(f(hh) * 255.0), b: byte(f(hh - 1.0 / 3.0) * 255.0), a: clamp(a, 0.0, 1.0) }
}

fn gamma(v: f64) -> f64 {
    if v <= 0.0031308 { 12.92 * v } else { 1.055 * v.powf(1.0 / 2.4) - 0.055 }
}
/// Channels are whole bytes: every parser rounds them.
fn linear(c: f64) -> f64 {
    fdlibm::linear_byte(c as u8)
}

pub fn oklab_to_rgba(l: f64, a: f64, b: f64, alpha: f64) -> Rgba {
    let cube = |x: f64| x.powf(3.0);
    let l_ = cube(l + 0.3963377774 * a + 0.2158037573 * b);
    let m_ = cube(l - 0.1055613458 * a - 0.0638541728 * b);
    let s_ = cube(l - 0.0894841775 * a - 1.291485548 * b);
    let r = 4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_;
    let g = -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_;
    let bl = -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_;
    let out = |x: f64| byte(gamma(clamp(x, 0.0, 1.0)) * 255.0);
    Rgba { r: out(r), g: out(g), b: out(bl), a: clamp(alpha, 0.0, 1.0) }
}

pub fn to_oklab(c: &Rgba) -> Oklab {
    let (r, g, b) = (linear(c.r), linear(c.g), linear(c.b));
    let l = fdlibm::cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    let m = fdlibm::cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    let s = fdlibm::cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    Oklab {
        l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
        a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
        b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    }
}

/// `hsl_triplet`: also read a bare `222.2 47.4% 11.2%` (the shadcn way of writing `hsl(var(--x))` values).
pub fn parse_color(value: &str, hsl_triplet: bool) -> Option<Rgba> {
    let lower = js::trim(value).to_lowercase();
    let v = match lower.strip_suffix("!important") {
        Some(rest) => js::trim_end(rest),
        None => &lower,
    };
    if v.is_empty() || js::len(v) > 120 {
        return None;
    }
    if v == "transparent" {
        return Some(Rgba { r: 0.0, g: 0.0, b: 0.0, a: 0.0 });
    }
    if v.starts_with('#') {
        return from_hex(v);
    }
    if let Some(hex) = named(v) {
        return from_hex(hex);
    }
    if let Some(f) = jsre!(r"^(rgba?|hsla?|hwb|oklch|oklab)\(\s*([^()]*)\)$").captures(v) {
        let p = parts(f.get(2).map_or("", |g| g.as_str()));
        if p.iter().any(|x| x.contains("var") || *x == "none") {
            return None;
        }
        let at = |i: usize, percent_of: f64| num(p.get(i), percent_of);
        let alpha = alpha_of(p.get(3));
        return match &f[1] {
            "rgb" | "rgba" => {
                let channel = |i: usize| if p.get(i).is_some_and(|x| x.ends_with('%')) { at(i, 255.0) } else { at(i, 1.0) };
                Some(Rgba { r: byte(channel(0)?), g: byte(channel(1)?), b: byte(channel(2)?), a: clamp(alpha?, 0.0, 1.0) })
            }
            "hsl" | "hsla" => Some(hsl_to_rgb(at(0, 1.0)?, at(1, 1.0)?, at(2, 1.0)?, alpha?)),
            "hwb" => {
                let (h, w, bk, a) = (at(0, 1.0)?, at(1, 1.0)?, at(2, 1.0)?, alpha?);
                let sum = w + bk;
                let (ww, bb) = if sum > 1.0 { (w / sum, bk / sum) } else { (w, bk) };
                let base = hsl_to_rgb(h, 1.0, 0.5, a);
                let mix = |c: f64| byte((c / 255.0) * (1.0 - ww - bb) * 255.0 + ww * 255.0);
                Some(Rgba { r: mix(base.r), g: mix(base.g), b: mix(base.b), a: base.a })
            }
            "oklch" => {
                let (l, c, h, a) = (at(0, 1.0)?, at(1, 0.4)?, at(2, 1.0)?, alpha?);
                let angle = (h * std::f64::consts::PI) / 180.0;
                Some(oklab_to_rgba(l, c * libm::cos(angle), c * libm::sin(angle), a))
            }
            _ => Some(oklab_to_rgba(at(0, 1.0)?, at(1, 0.4)?, at(2, 0.4)?, alpha?)),
        };
    }
    if hsl_triplet {
        let re = jsre!(r"^(-?\d+(?:\.\d+)?)(?:deg)?[\s,]+(\d+(?:\.\d+)?)%[\s,]+(\d+(?:\.\d+)?)%(?:\s*\/\s*(\d*\.?\d+%?))?$");
        let m = re.captures(v)?;
        let n = |s: &str| s.parse::<f64>().unwrap_or(f64::NAN);
        let a = match m.get(4).map(|g| g.as_str()) {
            None => 1.0,
            Some(s) => match s.strip_suffix('%') {
                Some(pct) => n(pct) / 100.0,
                None => n(s),
            },
        };
        return Some(hsl_to_rgb(n(&m[1]), n(&m[2]) / 100.0, n(&m[3]) / 100.0, a));
    }
    None
}

fn hex2(n: f64) -> String {
    format!("{:02x}", byte(n) as u8)
}

/// `#rrggbb`, or `#rrggbbaa` when the colour is not opaque.
pub fn to_hex(c: &Rgba) -> String {
    let alpha = if c.a < 1.0 { hex2(c.a * 255.0) } else { String::new() };
    format!("#{}{}{}{alpha}", hex2(c.r), hex2(c.g), hex2(c.b))
}

/// OKLab distance times 100 (about 2 is the smallest difference an eye notices), plus the alpha difference times 100.
pub fn color_delta(x: &Rgba, y: &Rgba) -> f64 {
    let (p, q) = (to_oklab(x), to_oklab(y));
    100.0 * (js::hypot(&[p.l - q.l, p.a - q.a, p.b - q.b]) + (x.a - y.a).abs())
}

pub const COLOR_TOLERANCE: f64 = 2.0;

/// True when both parse as colours and are within the tolerance.
pub fn same_color(a: &str, b: &str, hsl_triplet: bool) -> bool {
    match (parse_color(a, hsl_triplet), parse_color(b, hsl_triplet)) {
        (Some(x), Some(y)) => color_delta(&x, &y) <= COLOR_TOLERANCE,
        _ => false,
    }
}
