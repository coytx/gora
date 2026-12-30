//! The pure model builders of the tab: `structure-{map,er,units,filter}-model.ts` and the helpers they share.
//!
//! Items are read into [`Item`], only the fields the builders use; functions that hand items back answer with their
//! indexes, so the caller keeps its own objects.
pub mod er;
pub mod filter;
pub mod map;
pub mod units;

use serde::Deserialize;

/// The fields of a `StructureItemView` the builders read.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Item {
    pub key: String,
    pub kind: String,
    pub status: String,
    pub name: String,
    pub method: Option<String>,
    pub path: Option<String>,
    pub summary: String,
    pub resource: Option<String>,
    pub likely: bool,
    pub unit: Option<String>,
    pub details: Details,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Details {
    pub columns: Option<Vec<Field>>,
    pub relations: Option<Vec<Relation>>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub relation: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Field {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub primary_key: Option<bool>,
    #[serde(rename = "ref")]
    pub reference: Option<String>,
    pub nullable: Option<bool>,
    pub optional: Option<bool>,
    pub unique: Option<bool>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Relation {
    pub kind: String,
    pub to: String,
    pub via: Option<String>,
}

/// An absent value and an empty string are both "no" in the TypeScript.
pub(crate) fn said(v: &Option<String>) -> Option<&str> {
    v.as_deref().filter(|s| !s.is_empty())
}

pub const STRUCTURE_NODE_KINDS: [&str; 4] = ["endpoint", "table", "service", "queue"];
pub const STRUCTURE_STATUSES: [&str; 5] = ["draft", "live", "in_work", "diverged", "found"];
pub const MAP_RELATIONS: [&str; 6] = ["requests", "calls", "reads", "writes", "publishes", "consumes"];

/// The look of a node on the map and in the data view (`structure-deviation.ts`).
pub fn shown_status(status: &str) -> &'static str {
    match status {
        "diverged" => "attention",
        "draft" | "in_work" => "planned",
        _ => "ok",
    }
}

/// The owner-facing status (`shared/structure.ts`).
pub fn owner_status(status: &str) -> &'static str {
    match status {
        "live" => "ok",
        "draft" | "in_work" => "planned",
        _ => "attention",
    }
}

/// The plain (unscoped) table key of a name (`shared/structure.ts` `tableKey`).
pub fn table_key(name: &str) -> String {
    let last = name.rsplit('.').next().unwrap_or(name).to_lowercase();
    let plain: String = last.chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).collect();
    format!("table:{plain}")
}

/// A summary that is only a place in code (`views.py:953`) names nothing to the owner.
fn code_spot(s: &str) -> bool {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    // ^[\w./\\-]+\.\w{1,5}:\d+(-\d+)?$
    let Some((path, lines)) = s.split_once(':') else { return false };
    let lines_ok = match lines.split_once('-') {
        Some((a, b)) => digits(a) && digits(b),
        None => digits(lines),
    };
    let Some((stem, ext)) = path.rsplit_once('.') else { return false };
    lines_ok
        && !stem.is_empty()
        && stem.chars().all(|c| word(c) || matches!(c, '.' | '/' | '\\' | '-'))
        && (1..=5).contains(&ext.len())
        && ext.chars().all(word)
}

/// The plain title of an item: its summary, else its name, else its technical label.
pub(crate) fn plain_title<'a>(item: &'a Item, tech: &'a str) -> &'a str {
    let summary = crate::js::trim(&item.summary);
    if !summary.is_empty() && !code_spot(summary) {
        return summary;
    }
    let name = crate::js::trim(&item.name);
    if !name.is_empty() && name != tech && !code_spot(name) { name } else { tech }
}

const STATIC_EXT: [&str; 17] = [
    "ico", "png", "jpg", "jpeg", "svg", "webp", "gif", "txt", "xml", "json", "webmanifest", "js", "css", "map", "woff", "woff2",
    "glb",
];
const STATIC_FIRST: [&str; 5] = ["static", "assets", "img", "images", "fonts"];

fn is_get(method: &Option<String>) -> bool {
    method.as_deref().unwrap_or("GET").to_uppercase() == "GET"
}

/// A GET endpoint that serves a file rather than a piece of the product's logic.
pub fn is_static_file_route(item: &Item) -> bool {
    let Some(path) = said(&item.path) else { return false };
    if !is_get(&item.method) {
        return false;
    }
    let segments: Vec<&str> = path.split('?').next().unwrap_or_default().split('/').filter(|s| !s.is_empty()).collect();
    let (Some(first), Some(last)) = (segments.first(), segments.last()) else { return false };
    let file = last.rsplit_once('.').is_some_and(|(_, ext)| {
        STATIC_EXT.iter().chain(&["gltf"]).any(|known| ext.eq_ignore_ascii_case(known))
    });
    file || STATIC_FIRST.iter().any(|d| first.eq_ignore_ascii_case(d))
        // favicon.* (any rest without a line break)
        || (first.get(..7).is_some_and(|p| p.eq_ignore_ascii_case("favicon"))
            && !first.contains(['\n', '\r', '\u{2028}', '\u{2029}']))
}

/// A page of the site: a GET outside the API.
pub(crate) fn is_page_route(item: &Item) -> bool {
    let api = |seg: &str| {
        ["api", "graphql", "rpc"].iter().any(|k| seg.eq_ignore_ascii_case(k))
            || seg.strip_prefix(['v', 'V']).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    };
    is_get(&item.method) && said(&item.path).is_some_and(|p| !p.split('/').any(api))
}
