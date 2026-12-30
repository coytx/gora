//! The places where JavaScript numbers and strings behave unlike Rust's.
use std::cmp::Ordering;

use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::Locale;

/// `Math.round`: halves go toward +infinity.
pub(crate) fn round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 { floor + 1.0 } else { floor }
}

/// `Math.max` of two: NaN wins.
pub(crate) fn max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if b > a {
        b
    } else {
        a
    }
}

/// `Math.min` of two: NaN wins.
pub(crate) fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if b < a {
        b
    } else {
        a
    }
}

/// `Math.max(...list)`: -Infinity when empty.
pub(crate) fn max_of(list: impl IntoIterator<Item = f64>) -> f64 {
    list.into_iter().fold(f64::NEG_INFINITY, max)
}

/// `Math.min(...list)`: Infinity when empty.
pub(crate) fn min_of(list: impl IntoIterator<Item = f64>) -> f64 {
    list.into_iter().fold(f64::INFINITY, min)
}

/// A comparator `(a, b) => a - b` as `Array.prototype.sort` reads it (NaN counts as equal).
pub(crate) fn by_number(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}

/// A number usable as a `Map`/`Set` key (-0 and 0 are one key).
pub(crate) fn key(x: f64) -> u64 {
    (x + 0.0).to_bits()
}

/// `a < b` for strings: UTF-16 code units.
pub(crate) fn cmp_utf16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `\s` and what `trim` removes.
pub(crate) fn is_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub(crate) fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s.slice(from, to)` in UTF-16 units; half of a cut pair becomes U+FFFD, which is how it would be drawn.
pub(crate) fn slice(units: &[u16], from: usize, to: usize) -> String {
    let to = to.min(units.len());
    String::from_utf16_lossy(&units[from.min(to)..to])
}

/// `String.prototype.localeCompare` for one locale (the runtime's default locale in the TypeScript).
pub struct Collation(CollatorBorrowed<'static>);

impl Collation {
    /// `locale` is a BCP 47 tag such as `ru-RU`; an absent or unreadable one reads as `en-US`.
    pub fn new(locale: Option<&str>) -> Result<Self, crate::Error> {
        let locale: Locale = locale
            .and_then(|tag| tag.parse().ok())
            .unwrap_or_else(|| "en-US".parse().unwrap_or(Locale::UNKNOWN));
        Collator::try_new((&locale).into(), CollatorOptions::default())
            .map(Collation)
            .map_err(|_| crate::Error::Invalid("no collation data for the locale"))
    }

    pub fn compare(&self, a: &str, b: &str) -> Ordering {
        self.0.compare(a, b)
    }
}

/// Stable sort that never panics, for comparators that may not be a total order.
pub(crate) fn merge_sort<T: Copy>(list: &mut Vec<T>, cmp: &impl Fn(T, T) -> Ordering) {
    if list.len() < 2 {
        return;
    }
    let mut right = list.split_off(list.len() / 2);
    merge_sort(list, cmp);
    merge_sort(&mut right, cmp);
    let left = std::mem::take(list);
    list.reserve(left.len() + right.len());
    let (mut i, mut j) = (0, 0);
    while i < left.len() && j < right.len() {
        if cmp(right[j], left[i]) == Ordering::Less {
            list.push(right[j]);
            j += 1;
        } else {
            list.push(left[i]);
            i += 1;
        }
    }
    list.extend_from_slice(&left[i..]);
    list.extend_from_slice(&right[j..]);
}

/// `Array.prototype.sort` for short lists, step for step (V8: a natural run, then binary insertion), so that a
/// comparator that contradicts itself leaves the same order. From 64 elements V8 merges runs; a consistent comparator
/// gives the same order there with any stable sort.
pub(crate) fn v8_sort<T: Copy>(list: &mut Vec<T>, cmp: &impl Fn(T, T) -> Ordering) {
    let n = list.len();
    if n < 2 {
        return;
    }
    if n >= 64 {
        return merge_sort(list, cmp);
    }
    let descending = cmp(list[1], list[0]) == Ordering::Less;
    let mut run = 2;
    while run < n && (cmp(list[run], list[run - 1]) == Ordering::Less) == descending {
        run += 1;
    }
    if descending {
        list[..run].reverse();
    }
    for at in run..n {
        let pivot = list[at];
        let (mut left, mut right) = (0, at);
        while left < right {
            let mid = left + (right - left) / 2;
            if cmp(pivot, list[mid]) == Ordering::Less {
                right = mid;
            } else {
                left = mid + 1;
            }
        }
        list.copy_within(left..at, left + 1);
        list[left] = pivot;
    }
}
