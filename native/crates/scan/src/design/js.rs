//! The bits of JavaScript behaviour this module needs on top of `crate::js`.
pub use crate::js::{cmp_utf16, is_js_space, js_len as len, js_take as take_str, squash_spaces, trim, trim_end, trim_start};
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use std::cmp::Ordering;
use std::sync::LazyLock;

/// `s.slice(0, max)`
pub fn take(s: &str, max: usize) -> String {
    take_str(s, max).to_owned()
}

/// `Math.round`: halves go up.
pub fn round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 { floor + 1.0 } else { floor }
}

/// `Math.hypot` as V8 computes it: scaled by the largest value, with a compensated sum.
pub fn hypot(values: &[f64]) -> f64 {
    if values.iter().any(|v| v.is_infinite()) {
        return f64::INFINITY;
    }
    let max = values.iter().fold(0.0_f64, |m, v| m.max(v.abs()));
    if values.iter().any(|v| v.is_nan()) {
        return f64::NAN;
    }
    if max == 0.0 {
        return 0.0;
    }
    let (mut sum, mut compensation) = (0.0_f64, 0.0_f64);
    for v in values {
        let n = v.abs() / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sum.sqrt() * max
}

static EN: LazyLock<Option<CollatorBorrowed<'static>>> = LazyLock::new(|| {
    let locale: icu_locale_core::Locale = "en-US".parse().ok()?;
    Collator::try_new((&locale).into(), CollatorOptions::default()).ok()
});

/// `String.prototype.localeCompare` with the server's default locale.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    match EN.as_ref() {
        Some(c) => c.compare(a, b),
        None => cmp_utf16(a, b),
    }
}

/// `text.slice(0, offset).split("\n").length`: the 1-based line of a byte offset.
pub fn line_at(starts: &[usize], offset: usize) -> u32 {
    starts.partition_point(|&s| s <= offset).max(1) as u32
}

pub fn line_starts(text: &str) -> Vec<usize> {
    std::iter::once(0).chain(text.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i + 1)).collect()
}

pub fn dir_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

pub fn base_of(path: &str) -> &str {
    path.rfind('/').map_or(path, |i| &path[i + 1..])
}
