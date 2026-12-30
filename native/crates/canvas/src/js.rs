//! JavaScript number and string behaviour that Gora's files, hashes and messages depend on.
use serde_json::Value;
use std::cmp::Ordering;

/// `\s` and what `String.prototype.trim` removes (not the same set as Rust's `char::is_whitespace`).
pub fn is_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// The regex class of `\s`, for the `regex` crate.
pub(crate) const SPACE_CLASS: &str = r"[\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s.replace(/\s+/g, " ")`
pub fn collapse_spaces(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if is_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

/// `Math.round`: halves go toward +infinity.
pub fn round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 { floor + 1.0 } else { floor }
}

/// `Math.round(n * 10000) / 10000`
pub fn round4(n: f64) -> f64 {
    round(n * 10_000.0) / 10_000.0
}

/// `Math.max` of two: NaN wins.
pub fn max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if b > a || (a == 0.0 && b == 0.0 && a.is_sign_negative()) {
        b
    } else {
        a
    }
}

/// `Math.min` of two: NaN wins.
pub fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if b < a || (a == 0.0 && b == 0.0 && b.is_sign_negative()) {
        b
    } else {
        a
    }
}

/// `Math.max(...list)`: -Infinity when empty.
pub fn max_of(list: impl IntoIterator<Item = f64>) -> f64 {
    list.into_iter().fold(f64::NEG_INFINITY, max)
}

/// `Math.min(...list)`: Infinity when empty.
pub fn min_of(list: impl IntoIterator<Item = f64>) -> f64 {
    list.into_iter().fold(f64::INFINITY, min)
}

/// A comparator `(a, b) => a - b` as `Array.prototype.sort` reads it (NaN counts as equal).
pub fn by_number(a: f64, b: f64) -> Ordering {
    let d = a - b;
    if d < 0.0 {
        Ordering::Less
    } else if d > 0.0 {
        Ordering::Greater
    } else {
        Ordering::Equal
    }
}

/// `a < b` for strings: UTF-16 code units (the default `sort()`).
pub fn cmp_utf16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Stable sort that never panics, for comparators that are not a total order (NaN from infinite sizes).
pub fn sort_by<T: Clone>(list: &mut [T], cmp: impl Fn(&T, &T) -> Ordering) {
    fn merge<T: Clone>(list: &mut [T], cmp: &impl Fn(&T, &T) -> Ordering) {
        if list.len() < 2 {
            return;
        }
        let mid = list.len() / 2;
        merge(&mut list[..mid], cmp);
        merge(&mut list[mid..], cmp);
        let left: Vec<T> = list[..mid].to_vec();
        let (mut i, mut j, mut k) = (0, mid, 0);
        while i < left.len() && j < list.len() {
            if cmp(&list[j], &left[i]) == Ordering::Less {
                list[k] = list[j].clone();
                j += 1;
            } else {
                list[k] = left[i].clone();
                i += 1;
            }
            k += 1;
        }
        while i < left.len() {
            list[k] = left[i].clone();
            i += 1;
            k += 1;
        }
    }
    merge(list, &cmp);
}

/// `Number(s)`; `None` is NaN.
pub fn number(s: &str) -> Option<f64> {
    let s = trim(s);
    if s.is_empty() {
        return Some(0.0);
    }
    let radix = match s.get(..2) {
        Some("0x" | "0X") => Some(16),
        Some("0o" | "0O") => Some(8),
        Some("0b" | "0B") => Some(2),
        _ => None,
    };
    if let Some(radix) = radix {
        let digits = &s[2..];
        if digits.is_empty() {
            return None;
        }
        return digits.chars().try_fold(0.0, |n, c| Some(n * f64::from(radix) + f64::from(c.to_digit(radix)?)));
    }
    let unsigned = s.strip_prefix(['+', '-']).unwrap_or(s);
    if unsigned == "Infinity" {
        return Some(if s.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY });
    }
    (decimal_prefix(unsigned) == unsigned.len()).then(|| s.parse().ok()).flatten()
}

/// Length of the longest prefix that is an unsigned decimal literal (`12`, `1.`, `.5`, `1e-3`); 0 when there is none.
fn decimal_prefix(s: &str) -> usize {
    let b = s.as_bytes();
    let digits = |mut i: usize| {
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        i
    };
    let mut end = digits(0);
    let mut any = end > 0;
    if b.get(end) == Some(&b'.') {
        let frac = digits(end + 1);
        any |= frac > end + 1;
        end = frac;
    }
    if !any {
        return 0;
    }
    if matches!(b.get(end), Some(b'e' | b'E')) {
        let sign = usize::from(matches!(b.get(end + 1), Some(b'+' | b'-')));
        let exp = digits(end + 1 + sign);
        if exp > end + 1 + sign {
            end = exp;
        }
    }
    end
}

/// `parseFloat(s)`
pub fn parse_float(s: &str) -> f64 {
    let s = s.trim_start_matches(is_space);
    let sign = usize::from(s.starts_with(['+', '-']));
    if s[sign..].starts_with("Infinity") {
        return if s.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    let end = decimal_prefix(&s[sign..]);
    if end == 0 {
        return f64::NAN;
    }
    s[..sign + end].parse().unwrap_or(f64::NAN)
}

/// `x.toFixed(digits)`: ties round away from zero (Rust's own formatting rounds them to even).
pub fn to_fixed(x: f64, digits: usize) -> String {
    if !x.is_finite() || x.abs() >= 1e21 {
        return gora_jsval::number_to_string(x);
    }
    let exact = format!("{:.60}", x.abs());
    let (int, frac) = exact.split_once('.').unwrap_or((&exact, ""));
    let mut all: Vec<u8> = int.bytes().chain(frac.bytes().take(digits)).collect();
    if frac.as_bytes().get(digits).is_some_and(|d| *d >= b'5') {
        let mut i = all.len();
        loop {
            if i == 0 {
                all.insert(0, b'1');
                break;
            }
            i -= 1;
            if all[i] == b'9' {
                all[i] = b'0';
            } else {
                all[i] += 1;
                break;
            }
        }
    }
    let point = all.len() - digits.min(all.len());
    let mut out = String::with_capacity(all.len() + 2);
    if x < 0.0 {
        out.push('-');
    }
    out.extend(all[..point].iter().map(|&b| b as char));
    if digits > 0 {
        out.push('.');
        out.extend(all[point..].iter().map(|&b| b as char));
    }
    out
}

/// `String(value)` for a value that came from JSON.
pub fn string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => gora_jsval::number_to_string(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|i| if i.is_null() { String::new() } else { string(i) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// Names every plain JavaScript object answers to, although nobody set them (`name in {}` is true).
pub(crate) fn is_object_prototype_key(name: &str) -> bool {
    matches!(name, "constructor" | "hasOwnProperty" | "isPrototypeOf" | "propertyIsEnumerable" | "toLocaleString" | "toString" | "valueOf" | "__proto__" | "__defineGetter__" | "__defineSetter__" | "__lookupGetter__" | "__lookupSetter__")
}
