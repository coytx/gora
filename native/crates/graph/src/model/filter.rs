//! `structure-filter-model.ts`: filters, grouping, counts and the reading of the saved choices. What the TypeScript
//! takes from the runtime (the translated «other» label, the phone check, localStorage) comes in as arguments.
use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::{Item, STRUCTURE_STATUSES, owner_status, said};
use crate::js;

pub const TAB_MODES: [&str; 4] = ["map", "data", "processes", "list"];
const LEGACY_MODES: [&str; 2] = ["map", "data"];
pub const OWNER_STATUSES: [&str; 3] = ["ok", "planned", "attention"];

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct Kinds {
    pub endpoint: bool,
    pub table: bool,
    pub service: bool,
    pub queue: bool,
}

impl Kinds {
    fn all() -> Self {
        Kinds { endpoint: true, table: true, service: true, queue: true }
    }
    fn on(&self, kind: &str) -> bool {
        match kind {
            "endpoint" => self.endpoint,
            "table" => self.table,
            "service" => self.service,
            "queue" => self.queue,
            _ => false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterState {
    /// The owner statuses that are shown.
    pub owner_statuses: Vec<String>,
    pub kinds: Kinds,
    pub search: String,
    pub group_by_resource: bool,
    /// Keys of the project's own services that are shown; empty means all of them.
    pub units: Vec<String>,
}

impl Default for FilterState {
    fn default() -> Self {
        FilterState {
            owner_statuses: OWNER_STATUSES.map(String::from).to_vec(),
            kinds: Kinds::all(),
            search: String::new(),
            group_by_resource: true,
            units: Vec::new(),
        }
    }
}

impl FilterState {
    fn shows(&self, status: &str) -> bool {
        self.owner_statuses.iter().any(|s| s == status)
    }
}

/// True when status, kind or service filters narrow the view (the search is not counted).
pub fn filters_active(state: &FilterState) -> bool {
    let k = state.kinds;
    OWNER_STATUSES.iter().any(|s| !state.shows(s)) || !(k.endpoint && k.table && k.service && k.queue) || !state.units.is_empty()
}

pub fn is_default_filter(state: &FilterState) -> bool {
    js::trim(&state.search).is_empty() && !filters_active(state)
}

fn matches_search(item: &Item, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    let hay: Vec<&str> = [Some(item.name.as_str()), item.path.as_deref(), Some(item.summary.as_str()), item.method.as_deref(), item.resource.as_deref()]
        .into_iter()
        .flatten()
        .filter(|s| !s.is_empty())
        .collect();
    hay.join("\n").to_lowercase().contains(needle)
}

/// With services picked, the keys of the node items that stay. None: no service filter.
pub fn unit_scope(items: &[Item], units: &[String]) -> Option<IndexSet<String>> {
    if units.is_empty() {
        return None;
    }
    let mut scope: IndexSet<String> = IndexSet::new();
    let mut loose: HashSet<&str> = HashSet::new();
    for item in items {
        if item.kind == "link" {
            continue;
        }
        match said(&item.unit) {
            Some(unit) if units.iter().any(|u| u == unit) => {
                scope.insert(item.key.clone());
            }
            Some(_) => {}
            None => {
                loose.insert(&item.key);
            }
        }
    }
    let mut near: Vec<&str> = Vec::new();
    for item in items {
        if item.kind != "link" {
            continue;
        }
        let (Some(from), Some(to)) = (said(&item.details.from), said(&item.details.to)) else { continue };
        if scope.contains(from) && loose.contains(to) {
            near.push(to);
        }
        if scope.contains(to) && loose.contains(from) {
            near.push(from);
        }
    }
    scope.extend(near.into_iter().map(str::to_owned));
    Some(scope)
}

/// Status, kind, service and search filters; a link stays when both of its ends do. Indexes of the items kept.
pub fn apply_filters(items: &[Item], state: &FilterState) -> Vec<usize> {
    let needle = js::trim(&state.search).to_lowercase();
    let scope = unit_scope(items, &state.units);
    let mut visible: HashSet<&str> = HashSet::new();
    for item in items {
        if item.kind == "link" || scope.as_ref().is_some_and(|s| !s.contains(&item.key)) {
            continue;
        }
        if state.shows(owner_status(&item.status)) && state.kinds.on(&item.kind) && matches_search(item, &needle) {
            visible.insert(&item.key);
        }
    }
    (0..items.len())
        .filter(|&i| {
            let item = &items[i];
            if item.kind != "link" {
                return visible.contains(item.key.as_str());
            }
            let (Some(from), Some(to)) = (said(&item.details.from), said(&item.details.to)) else { return false };
            state.shows(owner_status(&item.status)) && visible.contains(from) && visible.contains(to)
        })
        .collect()
}

/// Problems first: diverged, in work, draft, found in code; whatever already works goes last.
pub fn attention_rank(status: &str) -> Option<u8> {
    match status {
        "diverged" => Some(0),
        "in_work" => Some(1),
        "draft" => Some(2),
        "found" => Some(3),
        "live" => Some(4),
        _ => None,
    }
}

/// Stable sort of the cards at `list`: problem statuses first. An unknown status compares equal by rank, as `NaN`
/// does in the TypeScript.
pub fn sort_by_attention(items: &[Item], list: &mut Vec<usize>) {
    let ranks: Vec<Option<u8>> = list.iter().map(|&i| attention_rank(&items[i].status)).collect();
    let mut order: Vec<usize> = (0..list.len()).collect();
    js::v8_sort(&mut order, &|a: usize, b: usize| match (ranks[a], ranks[b]) {
        (Some(x), Some(y)) if x != y => x.cmp(&y),
        _ => a.cmp(&b),
    });
    *list = order.into_iter().map(|i| list[i]).collect();
}

/// The common leading path segments of the endpoints of a group, never ending on a parameter.
pub fn path_prefix<'a>(items: impl IntoIterator<Item = &'a Item>) -> Option<String> {
    let paths: Vec<Vec<&str>> = items
        .into_iter()
        .filter(|i| i.kind == "endpoint")
        .filter_map(|i| said(&i.path))
        .map(|p| p.split('?').next().unwrap_or_default().split('/').filter(|s| !s.is_empty()).collect())
        .collect();
    let first = paths.first()?;
    let common: Vec<&str> = first
        .iter()
        .enumerate()
        .take_while(|&(i, seg)| !seg.starts_with(['{', ':', '[', '<']) && paths.iter().all(|p| p.get(i) == Some(seg)))
        .map(|(_, seg)| *seg)
        .collect();
    (!common.is_empty()).then(|| format!("/{}", common.join("/")))
}

#[derive(Debug)]
pub struct ResourceGroup {
    pub key: Option<String>,
    pub label: String,
    pub items: Vec<usize>,
}

/// Groups by `resource`; the «other» group goes last, labelled `other_label`. Groups with a problem status first.
pub fn group_by_resource(items: &[Item], other_label: &str) -> Vec<ResourceGroup> {
    let mut map: IndexMap<Option<&str>, Vec<usize>> = IndexMap::new();
    for (i, item) in items.iter().enumerate() {
        map.entry(item.resource.as_deref()).or_default().push(i);
    }
    let mut groups = Vec::new();
    for (key, list) in &map {
        let Some(key) = key else { continue };
        let label = path_prefix(list.iter().map(|&i| &items[i])).unwrap_or_else(|| (*key).to_owned());
        let mut sorted = list.clone();
        sort_by_attention(items, &mut sorted);
        groups.push(ResourceGroup { key: Some((*key).to_owned()), label, items: sorted });
    }
    // the worst status of each group; none (`NaN`) when one of them is unknown
    let worst: Vec<Option<u8>> = groups
        .iter()
        .map(|g| g.items.iter().try_fold(u8::MAX, |worst, &i| Some(worst.min(attention_rank(&items[i].status)?))))
        .collect();
    let mut order: Vec<usize> = (0..groups.len()).collect();
    js::v8_sort(&mut order, &|a: usize, b: usize| match (worst[a], worst[b]) {
        (Some(x), Some(y)) => x.cmp(&y),
        _ => std::cmp::Ordering::Equal,
    });
    let mut slots: Vec<Option<ResourceGroup>> = groups.into_iter().map(Some).collect();
    let mut groups: Vec<ResourceGroup> = order.into_iter().filter_map(|i| slots[i].take()).collect();
    if let Some(other) = map.get(&None) {
        let mut sorted = other.clone();
        sort_by_attention(items, &mut sorted);
        groups.push(ResourceGroup { key: None, label: other_label.to_owned(), items: sorted });
    }
    groups
}

/// Counts per owner status over the non-link items.
pub fn count_by_owner_status(items: &[Item]) -> IndexMap<&'static str, usize> {
    let mut counts: IndexMap<&str, usize> = OWNER_STATUSES.into_iter().map(|s| (s, 0)).collect();
    for item in items.iter().filter(|i| i.kind != "link") {
        *counts.entry(owner_status(&item.status)).or_default() += 1;
    }
    counts
}

/// Counts per status over the non-link items; an unknown status counts as null (`NaN` in the TypeScript).
pub fn count_by_status(items: &[Item]) -> Map<String, Value> {
    let mut counts: IndexMap<&str, Option<u64>> = STRUCTURE_STATUSES.into_iter().map(|s| (s, Some(0))).collect();
    for item in items.iter().filter(|i| i.kind != "link") {
        if let Some(n) = counts.entry(&item.status).or_insert(None) {
            *n += 1;
        }
    }
    counts.into_iter().map(|(k, n)| (k.to_owned(), n.map_or(Value::Null, Value::from))).collect()
}

// ---- the saved choices ----

fn read_bool(raw: Option<&Value>, key: &str) -> bool {
    raw.and_then(|v| v.get(key)).and_then(Value::as_bool).unwrap_or(true)
}

/// Stage 1 saved five booleans; an owner status stays on while any of the statuses behind it was on.
fn read_owner_statuses(data: &Value) -> Vec<String> {
    if let Some(saved) = data.get("ownerStatuses").and_then(Value::as_array) {
        return OWNER_STATUSES.into_iter().filter(|s| saved.iter().any(|v| v.as_str() == Some(s))).map(String::from).collect();
    }
    let old = data.get("statuses");
    let on: HashMap<&str, bool> = STRUCTURE_STATUSES.into_iter().map(|s| (s, read_bool(old, s))).collect();
    let any = |list: &[&str]| list.iter().any(|s| on.get(s) == Some(&true));
    let behind: [(&str, &[&str]); 3] = [("ok", &["live"]), ("planned", &["draft", "in_work"]), ("attention", &["diverged", "found"])];
    behind.into_iter().filter(|(_, list)| any(list)).map(|(s, _)| s.to_owned()).collect()
}

/// The filter state from the text saved under `gora:structure:filters:<project>`, or the default one.
pub fn parse_filter_state(raw: Option<&str>) -> FilterState {
    let data = match raw.filter(|r| !r.is_empty()).map(serde_json::from_str::<Value>) {
        Some(Ok(data)) if !data.is_null() => data,
        _ => return FilterState::default(),
    };
    let kinds = data.get("kinds");
    FilterState {
        owner_statuses: read_owner_statuses(&data),
        kinds: Kinds {
            endpoint: read_bool(kinds, "endpoint"),
            table: read_bool(kinds, "table"),
            service: read_bool(kinds, "service"),
            queue: read_bool(kinds, "queue"),
        },
        search: data.get("search").and_then(Value::as_str).map_or_else(String::new, |s| {
            js::slice(&s.encode_utf16().collect::<Vec<_>>(), 0, 100)
        }),
        group_by_resource: data.get("groupByResource").and_then(Value::as_bool).unwrap_or(true),
        units: data
            .get("units")
            .and_then(Value::as_array)
            .map_or_else(Vec::new, |list| list.iter().filter_map(Value::as_str).take(50).map(String::from).collect()),
    }
}

/// The view picked last from the saved texts (`view2` key, then the older `view` key), or none.
pub fn parse_view_mode(current: Option<&str>, legacy: Option<&str>) -> Option<&'static str> {
    let find = |list: &[&'static str], v: &str| list.iter().copied().find(|m| *m == v);
    match current {
        Some(raw) => find(&TAB_MODES, raw),
        None => find(&LEGACY_MODES, legacy.unwrap_or_default()),
    }
}

/// The view a project opens on. `phone`: there is no room for the graph.
pub fn home_mode(items: &[Item], phone: bool) -> &'static str {
    if phone {
        return "list";
    }
    let has = |kind: &str| items.iter().any(|i| i.kind == kind);
    if !has("endpoint") && has("table") { "data" } else { "map" }
}
