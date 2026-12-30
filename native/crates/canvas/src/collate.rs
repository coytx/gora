//! `String.prototype.localeCompare` with the server's default locale.
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use std::cmp::Ordering;
use std::sync::LazyLock;

static EN: LazyLock<Option<CollatorBorrowed<'static>>> = LazyLock::new(|| {
    let locale: icu_locale_core::Locale = "en-US".parse().ok()?;
    Collator::try_new((&locale).into(), CollatorOptions::default()).ok()
});

/// Falls back to UTF-16 order only if the compiled collation data is unusable.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    match EN.as_ref() {
        Some(c) => c.compare(a, b),
        None => crate::js::cmp_utf16(a, b),
    }
}
