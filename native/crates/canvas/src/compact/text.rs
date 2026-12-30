//! JavaScript string lengths, slices and quoting, as the scene and the plan need them.
use crate::{js, json};
use serde_json::Value;

/// Lone surrogate halves are carried as these characters (see `json`): one UTF-16 unit each.
const CARRIER: u32 = 0xF0000;

fn width(c: char) -> usize {
    if (CARRIER..CARRIER + 0x800).contains(&(c as u32)) { 1 } else { c.len_utf16() }
}

/// `s.length`
pub(crate) fn units(s: &str) -> usize {
    s.chars().map(width).sum()
}

/// `s.slice(0, max)`; a cut through a pair leaves its first half, as in JavaScript.
pub(crate) fn slice_units(s: &str, max: usize) -> String {
    // never more units than bytes
    if s.len() <= max {
        return s.to_string();
    }
    let mut used = 0;
    for (at, c) in s.char_indices() {
        let w = width(c);
        if used + w > max {
            let mut out = s[..at].to_string();
            if used < max {
                let half = (c as u32).wrapping_sub(0x10000) >> 10;
                out.extend(char::from_u32(CARRIER + half));
            }
            return out;
        }
        used += w;
    }
    s.to_string()
}

/// `JSON.stringify(string)`
pub(crate) fn quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    json::push_str(&mut out, s);
    json::restore(out)
}

/// The string as it is, or quoted when it is empty or holds a space or a quote.
pub(crate) fn quote_if(s: &str) -> String {
    if s.is_empty() || s.chars().any(|c| c == '"' || js::is_space(c)) { quote(s) } else { s.to_string() }
}

/// `String(number)`
pub(crate) fn num_text(n: f64) -> String {
    gora_jsval::number_to_string(n)
}

/// `JSON.stringify` of a value with sorted keys: equal texts are what `compact.ts` calls the same.
pub(crate) fn canonical(v: &Value) -> String {
    json::stringify(&json::sort_keys(v))
}

/// `-?\d*\.?\d+`
pub(crate) fn is_plain_number(s: &str) -> bool {
    is_unsigned(s.strip_prefix('-').unwrap_or(s))
}

/// `\d*\.?\d+`
pub(crate) fn is_unsigned(s: &str) -> bool {
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    match s.split_once('.') {
        Some((int, frac)) => digits(int) && !frac.is_empty() && digits(frac),
        None => !s.is_empty() && digits(s),
    }
}

/// `^#[A-Za-z0-9_.:;-]+$`
pub(crate) fn id_token(s: &str) -> Option<&str> {
    let id = s.strip_prefix('#')?;
    (!id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b';' | b'-'))).then_some(id)
}
