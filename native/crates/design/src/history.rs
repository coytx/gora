//! `direction.ts`: the brand history (`brand.options/<slug>.json`): the brand a new one replaces is kept, the last five.
use crate::error::{DesignError, Result};
use crate::js;
use crate::keys::{FileKind, design_file_path};
use crate::model::{opt_text, text};
use crate::parse::serialize_design_file;
use crate::schema::limits;
use crate::store::{LoadedDesign, delete_design_file, write_design_file};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub fn history_key(slug: &str) -> String {
    format!("brand-option:{slug}")
}

/// `yyyymmdd-hhmmss` in UTC.
pub fn history_slug(at_ms: i64) -> String {
    let secs = at_ms.div_euclid(1000);
    let (days, rest) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // the civil date of a day number (proleptic Gregorian)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}{month:02}{day:02}-{:02}{:02}{:02}", rest / 3600, rest / 60 % 60, rest % 60)
}

/// The history entry a brand becomes.
pub fn history_entry_of(brand: &Value, slug: &str, at: i64) -> Value {
    let mut entry = brand.as_object().cloned().unwrap_or_default();
    entry.insert("key".into(), history_key(slug).into());
    entry.insert("archivedAt".into(), at.into());
    Value::Object(entry)
}

fn archived_at(v: &Value) -> i64 {
    v.get("archivedAt").and_then(Value::as_i64).unwrap_or(0)
}

/// Oldest first: by `archivedAt` (none = oldest), ties by key.
pub fn oldest_first(entries: &mut [&Value]) {
    entries.sort_by(|a, b| archived_at(a).cmp(&archived_at(b)).then_with(|| js::cmp_utf16(text(a, "key"), text(b, "key"))));
}

/// Newest first, the order the owner reads the list in.
pub fn newest_first(entries: &[Value]) -> Vec<&Value> {
    let mut out: Vec<&Value> = entries.iter().collect();
    oldest_first(&mut out);
    out.reverse();
    out
}

pub struct Archived {
    pub archived: String,
    /// Pushed out to keep the last five, the oldest first.
    pub evicted: Vec<String>,
}

fn history_paths(loaded: &LoadedDesign) -> Vec<&str> {
    loaded.files.iter().map(|f| f.path.as_str()).filter(|p| p.starts_with("brand.options/") && p.ends_with(".json")).collect()
}

fn slug_of_path(path: &str) -> &str {
    path.strip_prefix("brand.options/").and_then(|p| p.strip_suffix(".json")).unwrap_or("")
}

/// Keep `loaded.brand` as a history entry, deleting the oldest first. Call it under the design lock.
pub fn archive_brand(root: &str, loaded: &LoadedDesign, at: i64) -> Result<Option<Archived>> {
    let Some(brand) = loaded.brand.as_ref() else { return Ok(None) };
    let paths = history_paths(loaded);
    let taken: HashSet<&str> = paths.iter().map(|p| slug_of_path(p)).collect();
    let mut slug = history_slug(at);
    let mut n = 2;
    while taken.contains(slug.as_str()) {
        slug = format!("{}-{n}", history_slug(at));
        n += 1;
    }
    let (made, _) = serialize_design_file(FileKind::BrandOption, &history_entry_of(brand, &slug, at)).map_err(|r| {
        let why: Vec<String> =
            r.issues.iter().take(3).map(|i| if i.path.is_empty() { i.message.clone() } else { format!("{}: {}", i.path, i.message) }).collect();
        DesignError::new("INVALID", format!("The brand cannot be kept in the history: {}", why.join("; ")))
    })?;

    let valid: HashMap<String, &Value> =
        loaded.brand_options.iter().map(|o| (design_file_path(text(o, "key")).unwrap_or_default(), o)).collect();
    let entries: Vec<(String, Value)> = paths
        .iter()
        .map(|path| {
            let known = valid.get(*path);
            let key = known.and_then(|o| opt_text(o, "key")).map_or_else(|| history_key(slug_of_path(path)), str::to_owned);
            let at = known.and_then(|o| o.get("archivedAt")).cloned().unwrap_or(Value::Null);
            ((*path).to_owned(), json!({ "key": key, "archivedAt": at }))
        })
        .collect();
    let room = limits::BRAND_HISTORY - 1;
    let drop = entries.len().saturating_sub(room);
    let mut ordered: Vec<&Value> = entries.iter().map(|e| &e.1).collect();
    oldest_first(&mut ordered);
    let mut evicted = Vec::new();
    for old in ordered.into_iter().take(drop) {
        let path = entries.iter().find(|e| &e.1 == old).map(|e| e.0.as_str()).unwrap_or_default();
        if delete_design_file(root, path)? {
            evicted.push(text(old, "key").to_owned());
        }
    }
    let gone: HashSet<String> = evicted.iter().filter_map(|k| design_file_path(k)).collect();
    let mut after = loaded.clone();
    after.files.retain(|f| !gone.contains(&f.path));
    write_design_file(root, &format!("brand.options/{slug}.json"), &made, Some(&after))?;
    Ok(Some(Archived { archived: history_key(&slug), evicted }))
}
