//! `#rrggbb[aa]` or a token `$name`.
use crate::js;
use crate::schema::{Cx, expected};
use serde_json::Value;
use std::borrow::Cow;

fn is_lower_hex(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `^#[0-9a-f]{6}([0-9a-f]{2})?$`
pub fn is_hex_color(s: &str) -> bool {
    s.strip_prefix('#').is_some_and(|d| (d.len() == 6 || d.len() == 8) && is_lower_hex(d))
}

/// `^\$[A-Za-z0-9_./-]{1,80}$`
pub fn is_token(s: &str) -> bool {
    s.strip_prefix('$').is_some_and(|n| (1..=80).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b'-')))
}

/// Trims, lowercases, expands `#rgb[a]` and drops an opaque alpha; a token stays as written.
pub fn normalize_color_str(v: &str) -> String {
    let s = js::trim(v);
    if s.starts_with('$') {
        return s.to_string();
    }
    let mut s = s.to_lowercase();
    if let Some(d) = s.strip_prefix('#')
        && (d.len() == 3 || d.len() == 4)
        && is_lower_hex(d)
    {
        s = std::iter::once('#').chain(d.chars().flat_map(|c| [c, c])).collect();
    }
    if s.len() == 9 && is_hex_color(&s) && s.ends_with("ff") {
        s.truncate(7);
    }
    s
}

fn to255(n: f64) -> u8 {
    js::min(255.0, js::max(0.0, js::round(n * 255.0))) as u8
}

/// The preprocessing of a colour: Figma's `{r,g,b,a}` (0..1) becomes hex, strings are normalised, anything else passes through.
pub fn normalize_color(v: &Value) -> Cow<'_, Value> {
    match v {
        Value::Object(c) => {
            let channel = |k: &str| c.get(k).and_then(Value::as_f64);
            let (Some(r), Some(g), Some(b)) = (channel("r"), channel("g"), channel("b")) else { return Cow::Borrowed(v) };
            let a = channel("a").map_or(255, to255);
            let alpha = if a == 255 { String::new() } else { format!("{a:02x}") };
            Cow::Owned(Value::String(format!("#{:02x}{:02x}{:02x}{alpha}", to255(r), to255(g), to255(b))))
        }
        Value::String(s) => Cow::Owned(Value::String(normalize_color_str(s))),
        other => Cow::Borrowed(other),
    }
}

pub(crate) fn color(v: &Value, cx: &mut Cx) -> Option<String> {
    let normalized = normalize_color(v);
    let Some(s) = normalized.as_str().filter(|s| crate::json::overflow(s).is_none()) else { return expected(cx, "string", &normalized) };
    if !is_hex_color(s) && !is_token(s) {
        cx.add("a colour is #rrggbb, #rrggbbaa or a token $name");
    }
    Some(s.to_string())
}
