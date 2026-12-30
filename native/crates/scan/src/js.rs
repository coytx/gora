//! JavaScript behaviour the output depends on: UTF-16 order, `trim`, `String()`, `Number()`, `path.posix`.
pub use gora_jsval::{js_entries, js_len, js_take, number_to_string};
use serde_json::{Map, Value};
use std::cmp::Ordering;

pub type Obj = Map<String, Value>;

/// The default `Array.prototype.sort` order of strings: UTF-16 code units.
pub fn cmp_utf16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

pub fn sort_strings(v: &mut [String]) {
    v.sort_by(|a, b| cmp_utf16(a, b));
}

/// `\s` of a JavaScript regex and what `String.prototype.trim` removes.
pub fn is_js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

pub fn trim_start(s: &str) -> &str {
    s.trim_start_matches(is_js_space)
}

pub fn trim_end(s: &str) -> &str {
    s.trim_end_matches(is_js_space)
}

/// `s.replace(/\s+/g, " ")`
pub fn squash_spaces(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut space = false;
    for c in s.chars() {
        if is_js_space(c) {
            if !space {
                out.push(' ');
            }
            space = true;
        } else {
            out.push(c);
            space = false;
        }
    }
    out
}

/// `s.slice(0, max)` as an owned string.
pub fn take(s: &str, max: usize) -> String {
    js_take(s, max).to_owned()
}

/// `String(value)` for a value read from JSON or YAML.
pub fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.as_f64().map_or_else(|| "null".into(), number_to_string),
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `Number(string)`.
pub fn js_number_str(s: &str) -> f64 {
    let t = trim(s);
    if t.is_empty() {
        return 0.0;
    }
    let radix = |digits: &str, r: u32| {
        if digits.is_empty() {
            return f64::NAN;
        }
        digits.chars().try_fold(0.0_f64, |acc, c| c.to_digit(r).map(|d| acc * f64::from(r) + f64::from(d))).unwrap_or(f64::NAN)
    };
    for (p, r) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(d) = t.strip_prefix(p) {
            return radix(d, r);
        }
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    if !t.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-')) {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

/// `Number(value)`; `None` is `undefined`.
pub fn js_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => js_number_str(s),
        Some(v @ Value::Array(_)) => js_number_str(&js_string(v)),
        Some(Value::Object(_)) => f64::NAN,
    }
}

/// A number as JSON holds it: integers stay integers.
pub fn num(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9.0e15 {
        Value::from(n as i64)
    } else {
        serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number)
    }
}

// ---- path.posix ----
fn normalize_parts(path: &str, absolute: bool) -> Vec<&str> {
    let mut out: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => match out.last() {
                Some(&last) if last != ".." => {
                    out.pop();
                }
                _ if !absolute => out.push(".."),
                _ => {}
            },
            s => out.push(s),
        }
    }
    out
}

pub fn normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let mut out = normalize_parts(path, absolute).join("/");
    if out.is_empty() {
        return if absolute {
            "/".into()
        } else if path.ends_with('/') {
            "./".into()
        } else {
            ".".into()
        };
    }
    if path.ends_with('/') {
        out.push('/');
    }
    if absolute {
        out.insert(0, '/');
    }
    out
}

pub fn join(parts: &[&str]) -> String {
    let joined = parts.iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join("/");
    normalize(&joined)
}

pub fn dirname(path: &str) -> &str {
    if path.is_empty() {
        return ".";
    }
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return "/";
    }
    match trimmed.rfind('/') {
        None => ".",
        Some(0) => "/",
        Some(i) => &trimmed[..i],
    }
}

pub fn basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or(trimmed)
}

/// `path.relative(from, to)` for absolute posix paths.
pub fn relative(from: &str, to: &str) -> String {
    let a = normalize_parts(from, true);
    let b = normalize_parts(to, true);
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    std::iter::repeat_n("..", a.len() - common).chain(b[common..].iter().copied()).collect::<Vec<_>>().join("/")
}

/// Keeps the first occurrence of each item: `[...new Set(list)]`.
pub fn unique<T: Clone + std::hash::Hash + Eq>(list: impl IntoIterator<Item = T>) -> Vec<T> {
    let mut seen = std::collections::HashSet::new();
    list.into_iter().filter(|x| seen.insert(x.clone())).collect()
}

/// `s.slice(from)` with `from` in UTF-16 units.
pub fn slice_from(s: &str, from: usize) -> &str {
    &s[js_take(s, from).len()..]
}

/// Builds a JSON object with keys in the order written.
#[macro_export]
macro_rules! obj {
    ($($k:expr => $v:expr),* $(,)?) => {{
        #[allow(unused_mut)]
        let mut m = serde_json::Map::new();
        $( m.insert(String::from($k), serde_json::Value::from($v)); )*
        m
    }};
    ($($k:literal : $v:expr),* $(,)?) => {{
        $crate::obj!($($k => $v),*)
    }};
}

/// `obj[key]` as a string, empty when absent.
pub fn str_of<'a>(o: &'a Obj, key: &str) -> &'a str {
    o.get(key).and_then(Value::as_str).unwrap_or("")
}
