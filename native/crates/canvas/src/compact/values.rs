//! The value parsers of the keys: numbers, colours, paints.
use super::text::{is_plain_number, is_unsigned, num_text, quote};
use super::vocab::{self, get};
use crate::model::{is_hex_color, is_token, normalize_color_str};
use crate::{js, jsmath};
use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;

/// A value the key cannot take.
#[derive(Debug)]
pub(crate) struct Bad {
    pub message: String,
    pub hint: Option<String>,
}

impl Bad {
    pub fn new(message: impl Into<String>) -> Bad {
        Bad { message: message.into(), hint: None }
    }

    pub fn hint(message: impl Into<String>, hint: impl Into<String>) -> Bad {
        Bad { message: message.into(), hint: Some(hint.into()) }
    }
}

/// How a draft value carries the numbers JSON cannot: `Infinity` as `json` marks it, `NaN` as its own mark.
pub(crate) const NAN_MARK: &str = "\u{F0801}";

pub(crate) fn jnum(n: f64) -> Value {
    if n.is_finite() {
        Value::from(n)
    } else if n.is_nan() {
        Value::String(NAN_MARK.into())
    } else if n > 0.0 {
        Value::String("\u{F0800}".into())
    } else {
        Value::String("\u{F0800}-".into())
    }
}

/// `-?\d*\.?\d+` as a number.
/// `Number(s)` as a draft value.
pub(crate) fn number_value(s: &str) -> Value {
    jnum(number_of(s))
}

pub(crate) fn number_of(s: &str) -> f64 {
    js::number(s).unwrap_or(f64::NAN)
}

pub(crate) fn num_as(v: &str, what: &str) -> Result<f64, Bad> {
    let t = js::trim(v);
    let body = t.strip_suffix("px").unwrap_or(t);
    if !is_plain_number(body) {
        return Err(Bad::hint(format!("{} is not {what}", quote(v)), "numbers are plain: 12, -4, 0.5 (px is allowed)"));
    }
    Ok(number_of(body))
}

pub(crate) fn num(v: &str) -> Result<f64, Bad> {
    num_as(v, "a number")
}

/// Size words in `Object.keys` order.
pub(crate) type Words = Vec<(String, f64)>;

pub(crate) fn nums(v: &str, min: usize, max: usize, what: &str, words: Option<&Words>) -> Result<Vec<f64>, Bad> {
    let parts: Vec<&str> = v.split(',').map(js::trim).filter(|s| !s.is_empty()).collect();
    if parts.len() < min || parts.len() > max {
        let range = if min == max { min.to_string() } else { format!("{min}-{max}") };
        return Err(Bad::new(format!("{what} takes {range} numbers, got {}", parts.len())));
    }
    parts
        .into_iter()
        .map(|p| {
            if let Some(words) = words {
                let lower = p.to_lowercase();
                if let Some(w) = words.iter().find(|w| w.0 == lower) {
                    return Ok(w.1);
                }
                let bytes = p.as_bytes();
                if bytes.first().is_some_and(u8::is_ascii_alphabetic) && bytes.iter().all(u8::is_ascii_alphanumeric) {
                    let names: Vec<&str> = words.iter().map(|w| w.0.as_str()).collect();
                    return Err(Bad::hint(
                        format!("{what}={v}: \"{p}\" is not a size word"),
                        format!("{what} words: {}; or a number", names.join(" ")),
                    ));
                }
            }
            num(p)
        })
        .collect()
}

static RGB: LazyLock<Regex> = LazyLock::new(|| {
    let s = js::SPACE_CLASS;
    let ch = r"(-?[0-9.]+%?)";
    Regex::new(&format!(r"^(?i:rgba?)\({s}*{ch}{s}*(?:,|{s}){s}*{ch}{s}*(?:,|{s}){s}*{ch}{s}*(?:[,/]{s}*{ch}{s}*)?\)$")).expect("a fixed pattern")
});

fn hex2(n: f64) -> String {
    if n.is_nan() { "NaN".into() } else { format!("{:02x}", n as u32) }
}

pub(crate) fn color_of(v: &str) -> Result<String, Bad> {
    let s = js::trim(v);
    if s.starts_with('$') {
        return if is_token(s) { Ok(s.to_string()) } else { Err(Bad::new(format!("{s} is not a token name"))) };
    }
    if let Some(rgb) = RGB.captures(s) {
        let channel = |t: &str, percent: f64, plain: f64| {
            let n = if t.ends_with('%') { js::parse_float(t) / 100.0 * percent } else { js::parse_float(t) * plain };
            js::min(255.0, js::max(0.0, js::round(n)))
        };
        let c = |i: usize| channel(&rgb[i], 255.0, 1.0);
        let a = rgb.get(4).map_or(255.0, |m| channel(m.as_str(), 255.0, 255.0));
        let alpha = if a == 255.0 { String::new() } else { hex2(a) };
        return Ok(format!("#{}{}{}{alpha}", hex2(c(1)), hex2(c(2)), hex2(c(3))));
    }
    if let Some(named) = get(&vocab::NAMED, &s.to_lowercase()) {
        return Ok(named.to_string());
    }
    let normal = normalize_color_str(s);
    if is_hex_color(&normal) {
        return Ok(normal);
    }
    Err(Bad::hint(
        format!("{} is not a colour", quote(v)),
        "use #rrggbb, #rgb, rgb(r,g,b), a name (white, black, red ...) or a token like $accent",
    ))
}

/// Split on top-level separators (not inside parentheses or quotes).
pub(crate) fn split_top(v: &str, sep: char) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0i64;
    let mut cur = String::new();
    let mut quoted = false;
    for c in v.chars() {
        if c == '"' {
            quoted = !quoted;
        }
        if !quoted {
            match c {
                '(' | '[' | '{' => depth += 1,
                ')' | ']' | '}' => depth -= 1,
                _ => {}
            }
        }
        if c == sep && depth == 0 && !quoted {
            out.push(std::mem::take(&mut cur));
        } else {
            cur.push(c);
        }
    }
    out.push(cur);
    out
}

fn r4(n: f64) -> f64 {
    js::round4(n)
}

/// `^(.*)<sep>(\d*\.?\d+%?)$`: the text before the last separator and the number after it.
fn number_suffix(s: &str, sep: char) -> Option<(&str, &str)> {
    let (head, tail) = s.rsplit_once(sep)?;
    let ok = is_unsigned(tail.strip_suffix('%').unwrap_or(tail)) && !head.contains(['\n', '\r', '\u{2028}', '\u{2029}']);
    ok.then_some((head, tail))
}

/// A number or a percentage as a fraction.
fn fraction(s: &str) -> f64 {
    match s.strip_suffix('%') {
        Some(p) => js::parse_float(p) / 100.0,
        None => number_of(s),
    }
}

/// A colour of a gradient stop, with an opacity after a slash: `$bg/0`, `#ffb36b/0.4`.
fn stop_color_of(v: &str) -> Result<String, Bad> {
    let t = js::trim(v);
    let is_rgb = t.get(..4).is_some_and(|p| p.eq_ignore_ascii_case("rgb(")) || t.get(..5).is_some_and(|p| p.eq_ignore_ascii_case("rgba("));
    let Some((head, tail)) = number_suffix(t, '/').filter(|_| !is_rgb) else { return color_of(v) };
    let o = js::min(1.0, fraction(tail));
    let c = color_of(head)?;
    Ok(if c.starts_with('$') {
        format!("{c}/{}", num_text(r4(o)))
    } else {
        format!("{}{}", c.get(..7).unwrap_or(&c), hex2(js::round(o * 255.0)))
    })
}

fn gradient_of(paint_type: &str, body: &str) -> Result<Value, Bad> {
    let parts_all = split_top(body, ',');
    let mut parts: Vec<&str> = parts_all.iter().map(|s| js::trim(s)).filter(|s| !s.is_empty()).collect();
    let mut angle = 180.0;
    let linear = paint_type == "GRADIENT_LINEAR";
    if linear
        && let Some(first) = parts.first()
        && is_plain_number(first.strip_suffix("deg").unwrap_or(first))
    {
        angle = num(&parts.remove(0).replacen("deg", "", 1))?;
    }
    if parts.len() < 2 {
        return Err(Bad::hint("a gradient needs at least two colours", "lin(90,#fff,#000)"));
    }
    let count = parts.len();
    let mut stops = Vec::with_capacity(count);
    for (i, p) in parts.iter().enumerate() {
        let at = number_suffix(p, '@');
        let pos = match at {
            Some((_, tail)) => fraction(tail),
            None => i as f64 / (count - 1) as f64,
        };
        let color = stop_color_of(at.map_or(p, |a| a.0))?;
        stops.push(json!({ "position": jnum(r4(pos)), "color": color }));
    }
    let handles: [(f64, f64); 3] = if linear {
        let t = angle * std::f64::consts::PI / 180.0;
        let (dx, dy) = (jsmath::sin(t), -jsmath::cos(t));
        let k = (dx.abs() + dy.abs()) / 2.0;
        let (sx, sy, ex, ey) = (0.5 - dx * k, 0.5 - dy * k, 0.5 + dx * k, 0.5 + dy * k);
        [(sx, sy), (ex, ey), (sx - dy * k, sy + dx * k)]
    } else {
        [(0.5, 0.5), (1.0, 0.5), (0.5, 1.0)]
    };
    let handles: Vec<Value> = handles.iter().map(|h| json!({ "x": jnum(r4(h.0)), "y": jnum(r4(h.1)) })).collect();
    Ok(json!({ "type": paint_type, "gradientStops": stops, "gradientHandlePositions": handles }))
}

/// `^([a-z]+)\(([\s\S]*)\)$` (any case)
fn call(s: &str) -> Option<(&str, &str)> {
    let (name, rest) = s.split_once('(')?;
    let body = rest.strip_suffix(')')?;
    (!name.is_empty() && name.bytes().all(|b| b.is_ascii_alphabetic())).then_some((name, body))
}

pub(crate) fn paint_of(v: &str) -> Result<Value, Bad> {
    let s = js::trim(v);
    if let Some((name, body)) = call(s) {
        let kind = name.to_ascii_lowercase();
        if let Some(paint_type) = get(&vocab::GRADIENTS, &kind) {
            return gradient_of(paint_type, body);
        }
    }
    if s.get(..4).is_some_and(|p| p.eq_ignore_ascii_case("img:")) {
        let body = &s[4..];
        let slash = body.rfind('/').filter(|i| *i > 0);
        let mode = slash.and_then(|i| get(&vocab::SCALE_MODES, &body[i + 1..].to_lowercase()));
        let image = match (mode, slash) {
            (Some(_), Some(i)) => &body[..i],
            _ => body,
        };
        return Ok(json!({ "type": "IMAGE", "scaleMode": mode.unwrap_or("FILL"), "imageRef": image }));
    }
    if let Some((head, tail)) = number_suffix(s, '/') {
        let color = color_of(head)?;
        return Ok(json!({ "type": "SOLID", "color": color, "opacity": jnum(r4(fraction(tail))) }));
    }
    let color = color_of(s)?;
    Ok(json!({ "type": "SOLID", "color": color }))
}

pub(crate) fn paints_of(v: &str) -> Result<Vec<Value>, Bad> {
    let t = js::trim(v);
    if t == "none" || t.is_empty() {
        return Ok(Vec::new());
    }
    split_top(v, ',').iter().map(|p| paint_of(p)).collect()
}
