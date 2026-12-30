//! `String.prototype.localeCompare` with no arguments: the server process runs with the `en-US` default.
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use std::cmp::Ordering;
use std::sync::LazyLock;

static COLLATOR: LazyLock<Option<CollatorBorrowed<'static>>> = LazyLock::new(|| {
    let locale: icu_locale_core::Locale = "en-US".parse().ok()?;
    Collator::try_new((&locale).into(), CollatorOptions::default()).ok()
});

pub fn locale_compare(a: &str, b: &str) -> Ordering {
    // the data is compiled in, so the collator is always there; code units are the fallback the compiler asks for
    COLLATOR.as_ref().map_or_else(|| crate::js::cmp_utf16(a, b), |c| c.compare(a, b))
}
