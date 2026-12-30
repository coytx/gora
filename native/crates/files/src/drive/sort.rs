//! `Intl.Collator("ru", { numeric: true, sensitivity: "base" })`, folders first.
use super::{EntryKind, FileEntry, SortKey};
use crate::jsutil::extname;
use icu_collator::options::{CollatorOptions, Strength};
use icu_collator::preferences::CollationNumericOrdering;
use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences};
use std::cmp::Ordering;
use std::sync::OnceLock;

pub fn collator() -> Option<&'static CollatorBorrowed<'static>> {
    static COLLATOR: OnceLock<Option<CollatorBorrowed<'static>>> = OnceLock::new();
    COLLATOR.get_or_init(|| {
        let mut preferences = CollatorPreferences::from(icu_locale_core::locale!("ru"));
        preferences.numeric_ordering = Some(CollationNumericOrdering::True);
        let mut options = CollatorOptions::default();
        options.strength = Some(Strength::Primary);
        Collator::try_new(preferences, options).ok()
    })
    .as_ref()
}

pub fn compare_names(a: &str, b: &str) -> Ordering {
    match collator() {
        Some(collator) => collator.compare(a, b),
        // The data is compiled in, so this does not happen.
        None => a.cmp(b),
    }
}

pub fn sort_entries(entries: &mut [FileEntry], sort: SortKey, descending: bool) {
    entries.sort_by(|a, b| {
        if a.kind != b.kind {
            return if a.kind == EntryKind::Dir { Ordering::Less } else { Ordering::Greater };
        }
        let delta = match sort {
            SortKey::Mtime => a.mtime_ms.cmp(&b.mtime_ms),
            SortKey::Size => a.size.cmp(&b.size),
            SortKey::Kind => compare_names(extname(&a.name), extname(&b.name)),
            SortKey::Name => Ordering::Equal,
        };
        let order = delta.then_with(|| compare_names(&a.name, &b.name));
        if descending { order.reverse() } else { order }
    });
}
