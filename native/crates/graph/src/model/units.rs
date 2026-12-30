//! `structure-units-model.ts`: the project's own backends (units).
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use super::{Item, said};

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Unit {
    pub key: String,
    pub name: String,
    pub dir: String,
    pub recognised: bool,
    pub source: String,
    pub counts: Counts,
    pub links: Vec<UnitOut>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Counts {
    pub endpoints: f64,
    pub tables: f64,
    pub queues: f64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct UnitOut {
    pub to: String,
    pub relation: String,
    pub count: f64,
    pub likely: bool,
}

/// How a link between two services reads to the owner; none for a relation that is not between data or services.
pub fn unit_link_kind(relation: &str) -> Option<&'static str> {
    match relation {
        "calls" => Some("calls"),
        "publishes" | "consumes" => Some("queue"),
        "reads" | "writes" | "references" => Some("data"),
        _ => None,
    }
}

/// The units to show: the whole list for a project of several services, nothing otherwise.
pub fn active_units<T: Clone>(units: &[T]) -> Vec<T> {
    if units.len() >= 2 { units.to_vec() } else { Vec::new() }
}

/// The saved selection narrowed to the units that still exist.
pub fn selected_units(units: &[Unit], selection: &[String]) -> Vec<String> {
    units.iter().filter(|u| selection.contains(&u.key)).map(|u| u.key.clone()).collect()
}

#[derive(Debug, PartialEq)]
pub struct UnitSection {
    /// None: what belongs to no service.
    pub unit: Option<usize>,
    pub items: Vec<usize>,
}

/// Node items split by unit, in unit order; empty units are left out and whatever has no unit goes last.
pub fn group_by_unit(items: &[Item], units: &[Unit]) -> Vec<UnitSection> {
    let mut by_key: HashMap<&str, Vec<usize>> = units.iter().map(|u| (u.key.as_str(), Vec::new())).collect();
    let mut rest = Vec::new();
    for (i, item) in items.iter().enumerate() {
        if item.kind == "link" {
            continue;
        }
        match said(&item.unit).and_then(|u| by_key.get_mut(u)) {
            Some(list) => list.push(i),
            None => rest.push(i),
        }
    }
    let mut sections: Vec<UnitSection> = units
        .iter()
        .enumerate()
        .map(|(u, unit)| UnitSection { unit: Some(u), items: by_key.get(unit.key.as_str()).cloned().unwrap_or_default() })
        .filter(|s| !s.items.is_empty())
        .collect();
    if !rest.is_empty() {
        sections.push(UnitSection { unit: None, items: rest });
    }
    sections
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UnitLink {
    pub from: String,
    pub to: String,
    pub relation: String,
    pub count: f64,
    pub likely: bool,
}

type Links = IndexMap<(String, String, String), UnitLink>;

fn merge(into: &mut Links, link: UnitLink) {
    match into.entry((link.from.clone(), link.to.clone(), link.relation.clone())) {
        indexmap::map::Entry::Occupied(mut e) => {
            let prev = e.get_mut();
            prev.count += link.count;
            prev.likely = prev.likely && link.likely;
        }
        indexmap::map::Entry::Vacant(e) => {
            e.insert(link);
        }
    }
}

/// Links between services: the server's summary first, then link items whose two ends sit in different units and that
/// the summary does not already count.
pub fn cross_unit_links(units: &[Unit], items: &[Item]) -> Vec<UnitLink> {
    let known: HashSet<&str> = units.iter().map(|u| u.key.as_str()).collect();
    let mut summary = Links::new();
    for unit in units {
        for l in &unit.links {
            if l.to != unit.key && known.contains(l.to.as_str()) {
                merge(
                    &mut summary,
                    UnitLink { from: unit.key.clone(), to: l.to.clone(), relation: l.relation.clone(), count: l.count, likely: l.likely },
                );
            }
        }
    }
    let mut unit_of: HashMap<&str, &str> = HashMap::new();
    for item in items {
        if item.kind != "link"
            && let Some(unit) = said(&item.unit)
            && known.contains(unit)
        {
            unit_of.insert(&item.key, unit);
        }
    }
    let mut extra = Links::new();
    for item in items {
        if item.kind != "link" {
            continue;
        }
        let a = said(&item.details.from).and_then(|k| unit_of.get(k).copied());
        let b = said(&item.details.to).and_then(|k| unit_of.get(k).copied());
        let (Some(a), Some(b), Some(relation)) = (a, b, said(&item.details.relation)) else { continue };
        if a == b || summary.contains_key(&(a.to_owned(), b.to_owned(), relation.to_owned())) {
            continue;
        }
        merge(&mut extra, UnitLink { from: a.into(), to: b.into(), relation: relation.into(), count: 1.0, likely: item.likely });
    }
    summary.into_values().chain(extra.into_values()).collect()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnitLinkLine {
    pub to: String,
    pub to_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
    pub count: f64,
    pub likely: bool,
}

/// The outgoing links of one service card, one line per target and kind.
pub fn unit_link_lines(unit: &str, units: &[Unit], links: &[UnitLink]) -> Vec<UnitLinkLine> {
    let names: HashMap<&str, &str> = units.iter().map(|u| (u.key.as_str(), u.name.as_str())).collect();
    let mut lines: IndexMap<(String, Option<&str>), UnitLinkLine> = IndexMap::new();
    for l in links {
        if l.from != unit {
            continue;
        }
        let kind = unit_link_kind(&l.relation);
        match lines.get_mut(&(l.to.clone(), kind)) {
            Some(prev) => {
                prev.count += l.count;
                prev.likely = prev.likely && l.likely;
            }
            None => {
                let to_name = names.get(l.to.as_str()).map_or(l.to.as_str(), |n| n).to_owned();
                lines.insert((l.to.clone(), kind), UnitLinkLine { to: l.to.clone(), to_name, kind, count: l.count, likely: l.likely });
            }
        }
    }
    lines.into_values().collect()
}

fn folder(dir: &str) -> &str {
    // ^\.?\/+ then \/+$
    let rest = dir.strip_prefix('.').unwrap_or(dir);
    let dir = if rest.starts_with('/') { rest.trim_start_matches('/') } else { dir };
    dir.trim_end_matches('/')
}

/// The unit a code file belongs to: the one with the longest folder that holds it (the root unit holds the rest).
pub fn unit_of_path<'a>(path: &str, units: &'a [Unit]) -> Option<&'a str> {
    let rest = path.strip_prefix('.').unwrap_or(path);
    let clean = if rest.starts_with('/') { rest.trim_start_matches('/') } else { path };
    let mut best: Option<(&Unit, usize)> = None;
    for unit in units {
        let dir = folder(&unit.dir);
        if !dir.is_empty() && clean != dir && !clean.strip_prefix(dir).is_some_and(|r| r.starts_with('/')) {
            continue;
        }
        let len = gora_jsval::js_len(dir);
        if best.is_none_or(|(_, longest)| len > longest) {
            best = Some((unit, len));
        }
    }
    best.map(|(u, _)| u.key.as_str())
}

#[derive(Debug)]
pub struct PickerRow {
    pub unit: usize,
    /// The name, with the folder added when another service has the same name.
    pub label: String,
}

/// The rows of the services picker: the biggest services first, the planned or unreadable ones last.
pub fn picker_rows(units: &[Unit]) -> Vec<PickerRow> {
    let weight = |u: &Unit| u.counts.endpoints + u.counts.tables;
    let readable = |u: &Unit| u.source != "plan" && u.recognised;
    let mut order: Vec<usize> = (0..units.len()).collect();
    order.sort_by(|&a, &b| {
        let (a, b) = (&units[a], &units[b]);
        Reverse(readable(a)).cmp(&Reverse(readable(b))).then(crate::js::by_number(weight(b) - weight(a), 0.0))
    });
    let mut seen: HashMap<String, usize> = HashMap::new();
    for &u in &order {
        *seen.entry(units[u].name.to_lowercase()).or_default() += 1;
    }
    order
        .into_iter()
        .map(|i| {
            let u = &units[i];
            let shared = seen.get(&u.name.to_lowercase()).is_some_and(|&n| n > 1);
            let label = if shared && !u.dir.is_empty() { format!("{} · {}", u.name, u.dir) } else { u.name.clone() };
            PickerRow { unit: i, label }
        })
        .collect()
}
