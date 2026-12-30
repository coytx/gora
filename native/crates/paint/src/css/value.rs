//! The small grammar of CSS values the board renderer writes: lengths, colours, comma and space lists.

/// An RGBA colour, straight alpha, 0..=255.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rgba {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

impl Rgba {
    pub const TRANSPARENT: Rgba = Rgba { r: 0, g: 0, b: 0, a: 0 };
    pub const BLACK: Rgba = Rgba { r: 0, g: 0, b: 0, a: 255 };
}

/// A length: pixels plus a share of the containing block (`calc(50% + 3px)` is both).
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Len {
    pub px: f32,
    pub pc: f32,
}

impl Len {
    pub const fn px(px: f32) -> Len {
        Len { px, pc: 0.0 }
    }

    pub fn resolve(self, base: f32) -> f32 {
        self.px + self.pc * base
    }
}

/// Splits at `sep` outside parentheses and quotes; `sep == ' '` splits at any white space and drops empty parts.
pub fn split(v: &str, sep: char) -> Vec<&str> {
    let mut out = Vec::new();
    let (mut depth, mut quote, mut from) = (0i32, false, 0usize);
    for (i, c) in v.char_indices() {
        match c {
            '"' => quote = !quote,
            '(' if !quote => depth += 1,
            ')' if !quote => depth -= 1,
            _ if !quote && depth <= 0 && (c == sep || (sep == ' ' && c.is_ascii_whitespace())) => {
                out.push(&v[from..i]);
                from = i + c.len_utf8();
            }
            _ => {}
        }
    }
    out.push(&v[from..]);
    if sep == ' ' {
        out.retain(|p| !p.is_empty());
    } else {
        for p in &mut out {
            *p = p.trim();
        }
    }
    out
}

/// `name(args)` as `(name, args)`.
pub fn call(v: &str) -> Option<(&str, &str)> {
    let v = v.trim();
    let open = v.find('(')?;
    let args = v[open + 1..].strip_suffix(')')?;
    Some((v[..open].trim(), args))
}

pub fn number(v: &str) -> Option<f32> {
    // bounded, so that sums of sizes stay finite
    v.trim().parse::<f32>().ok().filter(|n| n.is_finite()).map(|n| n.clamp(-1e7, 1e7))
}

fn with_unit(v: &str, unit: &str) -> Option<f32> {
    number(v.trim().strip_suffix(unit)?)
}

/// `12px`, `0`.
pub fn px(v: &str) -> Option<f32> {
    let v = v.trim();
    with_unit(v, "px").or_else(|| number(v).filter(|n| *n == 0.0))
}

/// `12px`, `50%`, `0`, `calc(50% + -3px)`.
pub fn length(v: &str) -> Option<Len> {
    let v = v.trim();
    if let Some(p) = with_unit(v, "%") {
        return Some(Len { px: 0.0, pc: p / 100.0 });
    }
    if let Some(("calc", args)) = call(v) {
        let parts = split(args, ' ');
        return match parts[..] {
            [a, "+", b] => {
                let (a, b) = (length(a)?, length(b)?);
                Some(Len { px: a.px + b.px, pc: a.pc + b.pc })
            }
            [a, "-", b] => {
                let (a, b) = (length(a)?, length(b)?);
                Some(Len { px: a.px - b.px, pc: a.pc - b.pc })
            }
            _ => None,
        };
    }
    px(v).map(Len::px)
}

/// `12deg`, `0`.
pub fn degrees(v: &str) -> Option<f32> {
    let v = v.trim();
    with_unit(v, "deg").or_else(|| number(v).filter(|n| *n == 0.0))
}

fn hex_color(h: &str) -> Option<Rgba> {
    if !h.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let n = |i: usize, len: usize| u8::from_str_radix(&h[i..i + len], 16).ok();
    match h.len() {
        3 | 4 => {
            let d = |i: usize| n(i, 1).map(|v| v * 17);
            Some(Rgba { r: d(0)?, g: d(1)?, b: d(2)?, a: if h.len() == 4 { d(3)? } else { 255 } })
        }
        6 | 8 => Some(Rgba { r: n(0, 2)?, g: n(2, 2)?, b: n(4, 2)?, a: if h.len() == 8 { n(6, 2)? } else { 255 } }),
        _ => None,
    }
}

pub fn color(v: &str) -> Option<Rgba> {
    let v = v.trim();
    if let Some(h) = v.strip_prefix('#') {
        return hex_color(h);
    }
    match v {
        "transparent" => return Some(Rgba::TRANSPARENT),
        "black" => return Some(Rgba::BLACK),
        "white" => return Some(Rgba { r: 255, g: 255, b: 255, a: 255 }),
        _ => {}
    }
    let (name, args) = call(v)?;
    if name != "rgb" && name != "rgba" {
        return None;
    }
    let parts: Vec<&str> = args.split([',', '/']).map(str::trim).filter(|p| !p.is_empty()).collect();
    if parts.len() < 3 {
        return None;
    }
    let channel = |p: &str| match p.strip_suffix('%') {
        Some(x) => number(x).map(|n| (n * 2.55).round().clamp(0.0, 255.0) as u8),
        None => number(p).map(|n| n.round().clamp(0.0, 255.0) as u8),
    };
    let alpha = match parts.get(3) {
        None => 255,
        Some(p) => {
            let a = match p.strip_suffix('%') {
                Some(x) => number(x)? / 100.0,
                None => number(p)?,
            };
            (a.clamp(0.0, 1.0) * 255.0).round() as u8
        }
    };
    Some(Rgba { r: channel(parts[0])?, g: channel(parts[1])?, b: channel(parts[2])?, a: alpha })
}

/// The address inside `url("...")`.
pub fn url(v: &str) -> Option<&str> {
    let v = v.trim().strip_prefix("url(")?.strip_suffix(')')?;
    Some(v.strip_prefix('"').and_then(|x| x.strip_suffix('"')).unwrap_or(v))
}
