//! The JavaScript string behaviour the design layer depends on.
pub use gora_canvas::js::{cmp_utf16, to_fixed};
pub use gora_scan::js::{is_js_space, squash_spaces, take, trim};

/// `s.length`
pub fn len(s: &str) -> usize {
    gora_jsval::js_len(s)
}

/// `[...list].sort()`
pub fn sort_strings(list: &mut [String]) {
    list.sort_by(|a, b| cmp_utf16(a, b));
}

/// `number.toString()`
pub fn num(n: f64) -> String {
    gora_jsval::number_to_string(n)
}
