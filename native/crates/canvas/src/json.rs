//! `JSON.parse` and `JSON.stringify` as the stored files need them.
//!
//! JavaScript strings may hold half of a surrogate pair (a `slice` through an emoji writes `\ud83d`); a Rust string cannot. Such a
//! half is carried as a character of the private plane 15 (U+F0000 + offset) and turned back into its escape on the way out.
use serde::Deserialize;
use serde_json::{Map, Value};

const CARRIER: u32 = 0xF0000;
/// A number too large for a double (`1e400`) is `Infinity` in JavaScript; [`parse_overflow`] carries it as this string (with `-` when
/// negative) so that validation can name it, and it is written back as `null`.
const INFINITY: char = '\u{F0800}';

/// The overflowed number a value stands for, if it is one.
pub(crate) fn overflow(s: &str) -> Option<f64> {
    match s.strip_prefix(INFINITY)? {
        "" => Some(f64::INFINITY),
        "-" => Some(f64::NEG_INFINITY),
        _ => None,
    }
}

/// Levels of objects and arrays that are read. TypeScript parses any depth but cannot write a node back beyond some 4000
/// levels (its stack ends), so every file it can edit is below this. Reading, copying, writing and dropping a value recurse:
/// the threads of `gora-core` have the stack for it; wasm has one small stack.
pub const MAX_JSON_DEPTH: usize = if cfg!(feature = "native") { 5000 } else { 500 };

/// Whether the text nests deeper than [`MAX_JSON_DEPTH`].
pub fn too_deep(text: &[u8]) -> bool {
    let (mut i, mut depth, mut in_string) = (0, 0usize, false);
    while i < text.len() {
        match text[i] {
            b'\\' if in_string => i += 1,
            b'"' => in_string = !in_string,
            b'{' | b'[' if !in_string => {
                depth += 1;
                if depth > MAX_JSON_DEPTH {
                    return true;
                }
            }
            b'}' | b']' if !in_string => depth = depth.saturating_sub(1),
            _ => {}
        }
        i += 1;
    }
    false
}

/// serde's own limit of 128 levels is off: the caller has looked at the depth.
fn read(text: &str) -> Option<Value> {
    let mut de = serde_json::Deserializer::from_str(text);
    de.disable_recursion_limit();
    Value::deserialize(&mut de).and_then(|v| de.end().map(|()| v)).ok()
}

/// `JSON.parse(text)`; `None` where it would throw, or beyond [`MAX_JSON_DEPTH`].
pub fn parse(text: &str) -> Option<Value> {
    if too_deep(text.as_bytes()) {
        return None;
    }
    read(text).or_else(|| read(&lenient(text, false)?))
}

/// [`parse`] for board files, whose validation messages tell `Infinity` from `null`.
pub(crate) fn parse_overflow(text: &str) -> Option<Value> {
    if too_deep(text.as_bytes()) {
        return None;
    }
    read(text).or_else(|| read(&lenient(text, true)?))
}

/// Rewrites what JavaScript accepts and serde does not: lone surrogate escapes and numbers too large for a double.
fn lenient(text: &str, mark: bool) -> Option<String> {
    let b = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let (mut i, mut copied, mut in_string, mut changed) = (0, 0, false, false);
    let hex = |at: usize| -> Option<u32> {
        let s = b.get(at..at + 4)?;
        if !s.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        u32::from_str_radix(std::str::from_utf8(s).ok()?, 16).ok()
    };
    while i < b.len() {
        let c = b[i];
        if in_string {
            if c == b'\\' {
                if b.get(i + 1) == Some(&b'u')
                    && let Some(unit) = hex(i + 2)
                    && (0xD800..0xE000).contains(&unit)
                {
                    let paired = unit < 0xDC00 && b.get(i + 6..i + 8) == Some(b"\\u") && hex(i + 8).is_some_and(|l| (0xDC00..0xE000).contains(&l));
                    if paired {
                        i += 12;
                        continue;
                    }
                    out.push_str(&text[copied..i]);
                    out.push(char::from_u32(CARRIER + unit - 0xD800)?);
                    i += 6;
                    copied = i;
                    changed = true;
                    continue;
                }
                i += 2;
                continue;
            }
            if c == b'"' {
                in_string = false;
            }
        } else if c == b'"' {
            in_string = true;
        } else if c == b'-' || c.is_ascii_digit() {
            let end = i + b[i..].iter().position(|c| !matches!(c, b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')).unwrap_or(b.len() - i);
            if let Some(n) = text[i..end].parse::<f64>().ok().filter(|n| n.is_infinite()) {
                out.push_str(&text[copied..i]);
                if mark {
                    out.push('"');
                    out.push(INFINITY);
                    out.push_str(if n < 0.0 { "-\"" } else { "\"" });
                } else {
                    // what JSON.stringify writes for Infinity
                    out.push_str("null");
                }
                copied = end;
                changed = true;
            }
            i = end;
            continue;
        }
        i += 1;
    }
    changed.then(|| {
        out.push_str(text.get(copied..).unwrap_or(""));
        out
    })
}

/// Turns carried surrogate halves of an already written JSON text back into `\udxxx`.
pub(crate) fn restore(text: String) -> String {
    let carried = |c: char| (CARRIER..CARRIER + 0x800).contains(&(c as u32));
    // every carrier and the overflow mark start with these two UTF-8 bytes
    if !crate::render::units::has_carrier_lead(text.as_bytes()) {
        return text;
    }
    let text = if text.contains(INFINITY) { text.replace("\"\u{F0800}-\"", "null").replace("\"\u{F0800}\"", "null") } else { text };
    if !text.chars().any(carried) {
        return text;
    }
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if carried(c) {
            out.push_str(&format!("\\u{:04x}", c as u32 - CARRIER + 0xD800));
        } else {
            out.push(c);
        }
    }
    out
}

/// `JSON.stringify(value)`
pub fn stringify(value: &Value) -> String {
    restore(gora_jsval::stringify(value))
}

/// `JSON.stringify(value, null, 2) + "\n"`: the form of the small files.
pub fn pretty_file(value: &Value) -> String {
    let mut out = restore(gora_jsval::stringify_pretty(value, 2));
    out.push('\n');
    out
}

pub(crate) fn push_str(out: &mut String, s: &str) {
    out.push('"');
    let mut from = 0;
    for (i, b) in s.bytes().enumerate() {
        if b >= 0x20 && b != b'"' && b != b'\\' {
            continue;
        }
        out.push_str(&s[from..i]);
        from = i + 1;
        match b {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            0x08 => out.push_str("\\b"),
            0x0C => out.push_str("\\f"),
            b'\n' => out.push_str("\\n"),
            b'\r' => out.push_str("\\r"),
            b'\t' => out.push_str("\\t"),
            c => {
                const HEX: &[u8; 16] = b"0123456789abcdef";
                out.push_str("\\u00");
                out.push(HEX[usize::from(c >> 4)] as char);
                out.push(HEX[usize::from(c & 15)] as char);
            }
        }
    }
    out.push_str(&s[from..]);
    out.push('"');
}

pub(crate) fn push_num(out: &mut String, n: f64) {
    if !n.is_finite() {
        out.push_str("null");
    } else if n.fract() == 0.0 && n.abs() < 1e15 {
        // the common case, without the float formatter
        use std::fmt::Write;
        let _ = write!(out, "{}", n as i64);
    } else {
        out.push_str(&gora_jsval::number_to_string(n));
    }
}

/// `Object.keys` order puts array indices first.
pub(crate) fn is_index(key: &str) -> bool {
    !key.is_empty() && key.len() <= 10 && (key.len() == 1 || !key.starts_with('0')) && key.bytes().all(|b| b.is_ascii_digit()) && key.parse::<u32>().is_ok_and(|n| n != u32::MAX)
}

/// Deep key sort (arrays keep their order): the canonical form of the open `ext` bag.
pub fn sort_keys(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(sort_keys).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().filter(|k| *k != "__proto__").collect();
            keys.sort_by(|a, b| crate::js::cmp_utf16(a, b));
            Value::Object(keys.into_iter().map(|k| (k.clone(), sort_keys(&map[k]))).collect::<Map<_, _>>())
        }
        other => other.clone(),
    }
}
