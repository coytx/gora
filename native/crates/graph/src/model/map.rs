//! `structure-map-model.ts`: the server's code graph merged with the plan, grouped into collapsible groups and services,
//! edges merged per pair of displayed nodes.
use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};

use super::units::{Unit, unit_link_kind, unit_of_path};
use super::{Item, MAP_RELATIONS, is_page_route, is_static_file_route, plain_title, said, shown_status};
use crate::graph::{self, Bundle, GraphEdge, GraphNode, MAX_CARD_LINES, Placing};
use crate::grid::GridNode;
use crate::{Collation, Error};

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct WireNode {
    pub key: String,
    pub kind: String,
    pub label: String,
    pub group: Option<String>,
    pub file: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct WireEdge {
    pub from: String,
    pub to: String,
    pub relation: String,
    pub count: f64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct WireApp {
    pub key: String,
    pub name: String,
}

/// What the server sends (`structure.map`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct MapWire {
    pub nodes: Vec<WireNode>,
    pub edges: Vec<WireEdge>,
    pub apps: Vec<WireApp>,
}

#[derive(Clone, Copy, Default)]
pub struct MapOptions<'a> {
    pub via_modules: bool,
    /// The project's own services to draw as containers; none: no such level.
    pub units: &'a [Unit],
}

/// With this many leaves or fewer, the map opens with every group expanded.
pub const AUTO_EXPAND_MAX: usize = 15;
/// More leaves than this and tables, outside services and queues fold into one group each.
pub const LARGE_MAP: usize = 60;
/// Above this many displayed nodes the map keeps groups collapsed.
pub const MAX_DISPLAYED: usize = 400;
/// A big structure keeps its service containers open while this many nodes or fewer are displayed.
pub const UNITS_OPEN_MAX: usize = 40;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MapLeaf {
    pub key: String,
    pub kind: String,
    pub title: String,
    /// Technical label; None when it would repeat the title.
    pub tech: Option<String>,
    pub status: String,
    /// False for nodes with no item behind them: drawn neutral.
    pub known: bool,
    pub group: Option<String>,
    /// Key of the project's own service the leaf sits in.
    pub unit: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MapGroup {
    pub id: String,
    pub kind: String,
    /// Empty for the groups the view names from the language pack.
    pub label: String,
    pub members: Vec<String>,
    pub status: String,
    pub unit: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MapUnit {
    pub id: String,
    pub key: String,
    pub name: String,
    pub members: Vec<String>,
    pub status: String,
    /// Known from the plan only: drawn as a draft.
    pub planned: bool,
    pub recognised: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct DisplayNode {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leaf: Option<MapLeaf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<MapGroup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<MapUnit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collapsed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MapGraph {
    pub nodes: Vec<DisplayNode>,
    pub edges: Vec<GraphEdge>,
    pub groups: Vec<MapGroup>,
    pub units: Vec<MapUnit>,
    /// Every leaf, displayed or not, in the order of the TypeScript `Map`.
    pub leaves: Vec<MapLeaf>,
    /// Displayed node count above the limit: groups were forced shut.
    #[serde(rename = "tooMany")]
    pub too_many: bool,
    pub large: bool,
}

pub fn worst_status<'a>(list: impl IntoIterator<Item = &'a str>) -> &'a str {
    let rank = |s: &str| match s {
        "attention" => Some(0),
        "planned" => Some(1),
        "ok" => Some(2),
        _ => None,
    };
    list.into_iter().fold("ok", |worst, s| match (rank(s), rank(worst)) {
        (Some(a), Some(b)) if a < b => s,
        _ => worst,
    })
}

pub const RELATION_ORDER: [&str; 7] = ["requests", "calls", "reads", "writes", "publishes", "consumes", "references"];

fn sort_relations(list: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = list.into_iter().collect::<IndexSet<_>>().into_iter().collect();
    out.sort_by_cached_key(|r| RELATION_ORDER.iter().position(|o| o == r).map_or(-1, |i| i as i64));
    out
}

pub fn unit_node_id(key: &str) -> String {
    format!("unit:{key}")
}

fn tech_label(item: &Item) -> String {
    match said(&item.method) {
        Some(method) if item.kind == "endpoint" => {
            crate::js::trim(&format!("{method} {}", item.path.as_deref().unwrap_or_default())).to_owned()
        }
        _ => item.name.clone(),
    }
}

fn leaf_of(node: Option<&WireNode>, item: Option<&Item>, kind: &str, key: &str) -> MapLeaf {
    let (title, tech, status, known) = match item {
        Some(item) => {
            let tech = tech_label(item);
            let title = plain_title(item, &tech).to_owned();
            let tech = (title != tech).then_some(tech);
            (title, tech, shown_status(&item.status), true)
        }
        None => (node.map_or_else(|| key.to_owned(), |n| n.label.clone()), None, "ok", false),
    };
    MapLeaf { key: key.to_owned(), kind: kind.to_owned(), title, tech, status: status.to_owned(), known, group: None, unit: None }
}

fn last_segments(dir: &str) -> String {
    let parts: Vec<&str> = dir.split('/').filter(|s| !s.is_empty()).collect();
    let joined = parts[parts.len().saturating_sub(2)..].join("/");
    if joined.is_empty() { dir.to_owned() } else { joined }
}

/// Labels of resource keys: a nested key shows its last segment, or the whole path when two share it.
fn resource_labels<'a>(keys: impl IntoIterator<Item = &'a str>) -> HashMap<&'a str, String> {
    let list: IndexSet<&str> = keys.into_iter().collect();
    let last = |k: &'a str| k.rsplit('/').next().unwrap_or(k);
    let mut seen: HashMap<&str, usize> = HashMap::new();
    for &k in &list {
        *seen.entry(last(k)).or_default() += 1;
    }
    list.iter()
        .map(|&k| {
            let shared = k.contains('/') && seen.get(last(k)).is_some_and(|&n| n > 1);
            (k, if shared { k.split('/').collect::<Vec<_>>().join(" / ") } else { last(k).to_owned() })
        })
        .collect()
}

#[derive(Clone)]
struct Raw {
    from: String,
    to: String,
    relation: String,
    planned: bool,
    count: f64,
    likely: bool,
}

struct Grouping {
    kind: String,
    label: String,
    members: Vec<String>,
    unit: Option<String>,
}

/// Leaves, edges and containers before anything is opened or folded.
struct Base {
    leaves: IndexMap<String, MapLeaf>,
    raw: Vec<Raw>,
    groups: Vec<MapGroup>,
    units: Vec<MapUnit>,
    large: bool,
}

fn base(wire: Option<&MapWire>, items: &[Item], opts: MapOptions) -> Base {
    let mut item_by_key: IndexMap<&str, &Item> = IndexMap::new();
    for item in items.iter().filter(|i| i.kind != "link") {
        item_by_key.insert(&item.key, item);
    }

    let empty = MapWire::default();
    let wire = wire.unwrap_or(&empty);
    let apps: Vec<WireNode> = wire
        .apps
        .iter()
        .map(|a| WireNode { key: a.key.clone(), kind: "app".into(), label: a.name.clone(), group: None, file: None })
        .collect();
    let mut wire_nodes: IndexMap<&str, &WireNode> = IndexMap::new();
    for node in &wire.nodes {
        wire_nodes.insert(&node.key, node);
    }
    for app in &apps {
        wire_nodes.entry(&app.key).or_insert(app);
    }

    let mut leaves: IndexMap<String, MapLeaf> = IndexMap::new();
    for node in wire_nodes.values() {
        let item = item_by_key.get(node.key.as_str()).copied();
        if matches!(node.kind.as_str(), "endpoint" | "table" | "service" | "queue") && item.is_none() {
            continue;
        }
        leaves.insert(node.key.clone(), leaf_of(Some(node), item, &node.kind, &node.key));
    }
    for item in item_by_key.values() {
        if !leaves.contains_key(&item.key) {
            leaves.insert(item.key.clone(), leaf_of(wire_nodes.get(item.key.as_str()).copied(), Some(item), &item.kind, &item.key));
        }
    }

    // edges: code edges first, then plan link items that code does not already show
    let mut raw: Vec<Raw> = Vec::new();
    let mut seen: HashSet<(&str, &str, &str)> = HashSet::new();
    for e in &wire.edges {
        if !leaves.contains_key(&e.from) || !leaves.contains_key(&e.to) || e.from == e.to {
            continue;
        }
        seen.insert((&e.from, &e.to, &e.relation));
        raw.push(Raw { from: e.from.clone(), to: e.to.clone(), relation: e.relation.clone(), planned: false, count: e.count, likely: false });
    }
    for item in items.iter().filter(|i| i.kind == "link") {
        let relation = item.details.relation.as_deref();
        // foreign keys between tables belong to the data view
        if relation == Some("references") {
            continue;
        }
        let (Some(from), Some(to), Some(relation)) = (said(&item.details.from), said(&item.details.to), said(&item.details.relation))
        else {
            continue;
        };
        if from == to || !leaves.contains_key(from) || !leaves.contains_key(to) || !seen.insert((from, to, relation)) {
            continue;
        }
        raw.push(Raw {
            from: from.to_owned(),
            to: to.to_owned(),
            relation: relation.to_owned(),
            planned: shown_status(&item.status) == "planned",
            count: 1.0,
            likely: item.likely,
        });
    }

    if opts.via_modules {
        raw = without_modules(&mut leaves, raw);
    }

    // modules and apps only matter through their edges
    let touched: HashSet<&str> = raw.iter().flat_map(|e| [e.from.as_str(), e.to.as_str()]).collect();
    leaves.retain(|key, leaf| !matches!(leaf.kind.as_str(), "module" | "app") || touched.contains(key.as_str()));

    // the project's own services: a leaf sits in the unit of its item; a code file in the unit whose folder holds it
    let unit_list = opts.units;
    let unit_keys: HashSet<&str> = unit_list.iter().map(|u| u.key.as_str()).collect();
    if !unit_list.is_empty() {
        for (key, leaf) in &mut leaves {
            if matches!(leaf.kind.as_str(), "service" | "app") {
                continue;
            }
            let mut unit = item_by_key.get(key.as_str()).and_then(|i| said(&i.unit));
            if unit.is_none() && leaf.kind == "module" {
                let node = wire_nodes.get(key.as_str());
                let path = node.and_then(|n| n.file.as_deref().or(n.group.as_deref())).unwrap_or_default();
                unit = unit_of_path(path, unit_list);
            }
            if let Some(unit) = unit.filter(|u| !u.is_empty() && unit_keys.contains(u)) {
                leaf.unit = Some(unit.to_owned());
            }
        }
    }

    // groups: endpoints by resource, modules by directory, each inside its own service
    let large = leaves.len() > LARGE_MAP;
    // `??`: an empty resource of the item hides the wire's group
    let resource_of = |key: &str| -> Option<&str> {
        item_by_key.get(key).and_then(|i| i.resource.as_deref()).or_else(|| wire_nodes.get(key).and_then(|n| n.group.as_deref()))
    };
    let endpoint_labels = resource_labels(
        leaves.iter().filter(|(_, l)| l.kind == "endpoint").filter_map(|(k, _)| resource_of(k).filter(|r| !r.is_empty())),
    );
    let mut grouping: IndexMap<String, Grouping> = IndexMap::new();
    for (key, leaf) in &leaves {
        let scope = leaf.unit.as_ref().map_or_else(String::new, |u| format!("{u}/"));
        let mut label = String::new();
        let gid = match leaf.kind.as_str() {
            "endpoint" => match resource_of(key).filter(|r| !r.is_empty()) {
                Some(resource) => {
                    label = endpoint_labels.get(resource).cloned().unwrap_or_else(|| resource.to_owned());
                    Some(format!("group:endpoint:{scope}{resource}"))
                }
                // a large map keeps no loose endpoints: files the site serves fold into one group, the rest into another
                None if large => {
                    let files = item_by_key.get(key.as_str()).is_some_and(|i| is_static_file_route(i));
                    Some(format!("group:endpoint:{scope}{}", if files { "~files" } else { "~misc" }))
                }
                None => None,
            },
            "module" => wire_nodes.get(key.as_str()).and_then(|n| said(&n.group)).map(|dir| {
                label = last_segments(dir);
                format!("group:module:{scope}{dir}")
            }),
            "table" if large => Some(format!("group:table:{scope}data")),
            kind @ ("service" | "queue") if large => Some(format!("group:{kind}:{scope}all")),
            _ => None,
        };
        let Some(gid) = gid else { continue };
        grouping
            .entry(gid)
            .or_insert_with(|| Grouping { kind: leaf.kind.clone(), label, members: Vec::new(), unit: leaf.unit.clone() })
            .members
            .push(key.clone());
    }
    // a large map keeps no group of one action either
    if large {
        let named = |id: &str| ["~files", "~pages", "~misc"].iter().any(|s| id.ends_with(s));
        let lone = |id: &str, g: &Grouping| g.kind == "endpoint" && g.members.len() == 1 && !named(id);
        let moved: Vec<(String, Option<String>)> = grouping
            .iter()
            .filter(|(id, g)| lone(id, g))
            .map(|(_, g)| (g.members[0].clone(), g.unit.clone()))
            .collect();
        grouping.retain(|id, g| !lone(id, g));
        for (key, unit) in moved {
            let item = item_by_key.get(key.as_str());
            let scope = unit.as_ref().map_or_else(String::new, |u| format!("{u}/"));
            let tail = if item.is_some_and(|i| is_static_file_route(i)) {
                "~files"
            } else if item.is_some_and(|i| is_page_route(i)) {
                "~pages"
            } else {
                "~misc"
            };
            grouping
                .entry(format!("group:endpoint:{scope}{tail}"))
                .or_insert_with(|| Grouping { kind: "endpoint".into(), label: String::new(), members: Vec::new(), unit })
                .members
                .push(key);
        }
    }
    let mut groups = Vec::new();
    for (id, g) in grouping {
        if g.members.len() < 2 {
            continue;
        }
        for m in &g.members {
            if let Some(leaf) = leaves.get_mut(m) {
                leaf.group = Some(id.clone());
            }
        }
        let status = worst_status(g.members.iter().filter_map(|m| leaves.get(m)).map(|l| l.status.as_str())).to_owned();
        groups.push(MapGroup { id, kind: g.kind, label: g.label, members: g.members, status, unit: g.unit });
    }

    // a unit whose pieces were all filtered away is left out; one that has nothing at all stays as a box
    let mut units: Vec<MapUnit> = Vec::new();
    if !unit_list.is_empty() {
        let mut members: HashMap<&str, Vec<String>> = HashMap::new();
        for (key, leaf) in &leaves {
            if let Some(unit) = &leaf.unit {
                members.entry(unit).or_default().push(key.clone());
            }
        }
        for u in unit_list {
            let list = members.get(u.key.as_str()).cloned().unwrap_or_default();
            if list.is_empty() && u.counts.endpoints + u.counts.tables + u.counts.queues > 0.0 {
                continue;
            }
            let status = worst_status(list.iter().filter_map(|m| leaves.get(m)).map(|l| l.status.as_str())).to_owned();
            units.push(MapUnit {
                id: unit_node_id(&u.key),
                key: u.key.clone(),
                name: u.name.clone(),
                members: list,
                status,
                planned: u.source == "plan",
                recognised: u.recognised,
            });
        }
    }

    // links between services that no drawn edge already tells
    if !units.is_empty() {
        let unit_ids: HashSet<&str> = units.iter().map(|u| u.id.as_str()).collect();
        let mut told: HashSet<(String, String, Option<&str>)> = HashSet::new();
        for e in &raw {
            let a = leaves.get(&e.from).and_then(|l| l.unit.as_ref());
            let b = leaves.get(&e.to).and_then(|l| l.unit.as_ref());
            if let (Some(a), Some(b)) = (a, b)
                && a != b
                && e.relation != "requests"
            {
                told.insert((a.clone(), b.clone(), unit_link_kind(&e.relation)));
            }
        }
        let mut extra = Vec::new();
        for u in unit_list {
            for l in &u.links {
                let (from, to) = (unit_node_id(&u.key), unit_node_id(&l.to));
                if l.to == u.key || !unit_ids.contains(from.as_str()) || !unit_ids.contains(to.as_str()) {
                    continue;
                }
                if told.contains(&(u.key.clone(), l.to.clone(), unit_link_kind(&l.relation))) {
                    continue;
                }
                extra.push(Raw { from, to, relation: l.relation.clone(), planned: false, count: l.count, likely: l.likely });
            }
        }
        raw.extend(extra);
    }
    Base { leaves, raw, groups, units, large }
}

/// Code files folded away: an endpoint is linked straight to the data and services its code reaches through any chain
/// of files (a write beats a read).
fn without_modules(leaves: &mut IndexMap<String, MapLeaf>, raw: Vec<Raw>) -> Vec<Raw> {
    let is_module = |k: &str| leaves.get(k).is_some_and(|l| l.kind == "module");
    let mut out: HashMap<&str, Vec<&Raw>> = HashMap::new();
    for e in &raw {
        out.entry(&e.from).or_default().push(e);
    }
    let mut derived: Vec<Raw> = Vec::new();
    for (key, leaf) in leaves.iter() {
        if leaf.kind != "endpoint" {
            continue;
        }
        let mut found: IndexMap<&str, Raw> = IndexMap::new();
        let mut seen_modules: HashSet<&str> = HashSet::new();
        let mut queue: Vec<&str> = vec![key];
        let mut i = 0;
        while let Some(&at) = queue.get(i) {
            i += 1;
            for &e in out.get(at).into_iter().flatten() {
                if is_module(&e.to) {
                    if seen_modules.insert(&e.to) {
                        queue.push(&e.to);
                    }
                    continue;
                }
                if is_module(&e.from) || e.from == *key {
                    let better = found.get(e.to.as_str()).is_none_or(|prev| e.relation == "writes" && prev.relation != "writes");
                    if better {
                        let edge = Raw {
                            from: key.clone(),
                            to: e.to.clone(),
                            relation: e.relation.clone(),
                            planned: e.planned,
                            count: 1.0,
                            likely: false,
                        };
                        found.insert(&e.to, edge);
                    }
                }
            }
        }
        derived.extend(found.into_values());
    }
    let endpoint = |k: &str| leaves.get(k).is_some_and(|l| l.kind == "endpoint");
    let kept: Vec<Raw> =
        raw.iter().filter(|e| !is_module(&e.from) && !is_module(&e.to) && !endpoint(&e.from)).cloned().collect();
    let drawn: HashSet<(&str, &str)> = kept.iter().map(|k| (k.from.as_str(), k.to.as_str())).collect();
    derived.retain(|d| !drawn.contains(&(d.from.as_str(), d.to.as_str())));
    let mut result = kept;
    result.append(&mut derived);
    leaves.retain(|_, l| l.kind != "module");
    result
}

/// Opens what `expanded` names and lays the displayed nodes and edges out of the base.
fn show(base: Base, expanded: &HashSet<String>) -> MapGraph {
    let Base { leaves, raw, groups, units, large } = base;
    let mut open: HashSet<&str> = groups
        .iter()
        .map(|g| g.id.as_str())
        .chain(units.iter().map(|u| u.id.as_str()))
        .filter(|id| expanded.contains(*id))
        .collect();
    let count = |open: &HashSet<&str>| {
        let shut = |unit: &Option<String>| unit.as_ref().is_some_and(|u| !open.contains(unit_node_id(u).as_str()));
        let mut n = units.len();
        for g in &groups {
            if !shut(&g.unit) {
                n += if open.contains(g.id.as_str()) { 1 + g.members.len() } else { 1 };
            }
        }
        n + leaves.values().filter(|l| l.group.is_none() && !shut(&l.unit)).count()
    };
    let too_many = count(&open) > MAX_DISPLAYED;
    if too_many {
        open.clear();
    }

    let group_by_id: HashMap<&str, &MapGroup> = groups.iter().map(|g| (g.id.as_str(), g)).collect();
    let mut nodes: Vec<DisplayNode> = Vec::new();
    // services first, in their own order, so that an empty one still shows
    let mut unit_nodes: HashMap<&str, usize> = HashMap::new();
    for unit in &units {
        let is_open = open.contains(unit.id.as_str()) && !unit.members.is_empty();
        unit_nodes.insert(&unit.id, nodes.len());
        nodes.push(DisplayNode {
            id: unit.id.clone(),
            kind: "unit".into(),
            unit: Some(unit.clone()),
            collapsed: Some(!is_open),
            children: is_open.then(Vec::new),
            ..DisplayNode::default()
        });
    }
    let unit_index = |leaf: &MapLeaf| leaf.unit.as_ref().and_then(|u| unit_nodes.get(unit_node_id(u).as_str()).copied());
    let adopt = |nodes: &mut Vec<DisplayNode>, parent: Option<usize>, id: &str| -> Option<String> {
        let parent = nodes.get_mut(parent?)?;
        if let Some(children) = &mut parent.children {
            children.push(id.to_owned());
        }
        Some(parent.id.clone())
    };
    let mut emitted: HashSet<&str> = HashSet::new();
    for (key, leaf) in &leaves {
        let unit_node = unit_index(leaf);
        if unit_node.is_some_and(|i| nodes[i].collapsed == Some(true)) {
            continue;
        }
        let Some(group) = leaf.group.as_deref().and_then(|g| group_by_id.get(g).copied()) else {
            let parent = adopt(&mut nodes, unit_node, key);
            nodes.push(DisplayNode { id: key.clone(), kind: "leaf".into(), leaf: Some(leaf.clone()), parent, ..DisplayNode::default() });
            continue;
        };
        let is_open = open.contains(group.id.as_str());
        if emitted.insert(&group.id) {
            let parent = adopt(&mut nodes, unit_node, &group.id);
            nodes.push(DisplayNode {
                id: group.id.clone(),
                kind: "group".into(),
                group: Some(group.clone()),
                collapsed: Some(!is_open),
                children: is_open.then(|| group.members.clone()),
                parent,
                ..DisplayNode::default()
            });
        }
        if is_open {
            nodes.push(DisplayNode {
                id: key.clone(),
                kind: "leaf".into(),
                leaf: Some(leaf.clone()),
                parent: Some(group.id.clone()),
                ..DisplayNode::default()
            });
        }
    }

    // the node that stands for a leaf: its folded service, else its folded group, else itself
    let shown = |key: &str| -> String {
        let Some(leaf) = leaves.get(key) else { return key.to_owned() };
        if let Some(i) = unit_index(leaf)
            && nodes[i].collapsed == Some(true)
        {
            return nodes[i].id.clone();
        }
        match &leaf.group {
            Some(group) if !open.contains(group.as_str()) => group.clone(),
            _ => key.to_owned(),
        }
    };
    let mut merged: IndexMap<(String, String), GraphEdge> = IndexMap::new();
    for e in &raw {
        let from = shown(&e.from);
        let to = shown(&e.to);
        if from == to {
            continue;
        }
        match merged.get_mut(&(from.clone(), to.clone())) {
            Some(entry) => {
                entry.relations.push(e.relation.clone());
                entry.count += e.count;
                entry.planned = entry.planned && e.planned;
                entry.likely = entry.likely && e.likely;
            }
            None => {
                let edge = GraphEdge {
                    id: format!("{from}>{to}"),
                    from: from.clone(),
                    to: to.clone(),
                    relations: vec![e.relation.clone()],
                    count: e.count,
                    planned: e.planned,
                    likely: e.likely,
                };
                merged.insert((from, to), edge);
            }
        }
    }
    let edges = merged
        .into_values()
        .map(|mut e| {
            e.relations = sort_relations(e.relations);
            e
        })
        .collect();
    drop(open);
    MapGraph { nodes, edges, groups, units, leaves: leaves.into_values().collect(), too_many, large }
}

/// Merges the wire graph and the items into leaves and edges, then groups and folds. `expanded` holds the ids of the
/// open groups and services; `items` is the filtered view, so a code node whose item was filtered out is dropped.
pub fn build_map_graph(wire: Option<&MapWire>, items: &[Item], expanded: &HashSet<String>, opts: MapOptions) -> MapGraph {
    show(base(wire, items, opts), expanded)
}

/// The containers that start open: all of them for a small structure, none otherwise; the services of a big structure
/// stay open over their folded groups while that still reads.
pub fn initial_expanded(wire: Option<&MapWire>, items: &[Item], opts: MapOptions) -> IndexSet<String> {
    let graph = build_map_graph(wire, items, &HashSet::new(), opts);
    if graph.leaves.len() <= AUTO_EXPAND_MAX {
        return graph.groups.iter().map(|g| g.id.clone()).chain(graph.units.iter().map(|u| u.id.clone())).collect();
    }
    if graph.units.is_empty() {
        return IndexSet::new();
    }
    let units_open: IndexSet<String> = graph.units.iter().map(|u| u.id.clone()).collect();
    if graph.units.len() == 1 {
        return units_open;
    }
    let expanded = units_open.iter().cloned().collect();
    if build_map_graph(wire, items, &expanded, opts).nodes.len() <= UNITS_OPEN_MAX { units_open } else { IndexSet::new() }
}

/// What the canvas algorithms read of a displayed node.
pub fn graph_nodes(graph: &MapGraph) -> Vec<GraphNode> {
    graph
        .nodes
        .iter()
        .map(|n| GraphNode { id: n.id.clone(), kind: n.kind.clone(), parent: n.parent.clone(), children: n.children.clone() })
        .collect()
}

pub fn map_bundle_edges(graph: &MapGraph) -> Vec<Bundle> {
    graph::bundle_edges(&graph_nodes(graph), &graph.edges, Some(&RELATION_ORDER))
}

pub fn map_lines_of(graph: &MapGraph, starts: &[String], max: Option<usize>) -> Result<Vec<Bundle>, Error> {
    graph::lines_of(&graph_nodes(graph), &graph.edges, starts, max.unwrap_or(MAX_CARD_LINES), Some(&RELATION_ORDER))
}

/// The grid of a busy map: who asks to the left, what is asked to the right; services first, then the named parts by
/// name, the leftovers last.
pub fn map_grid_spec(graph: &MapGraph, size: (f64, f64), collation: &Collation) -> Result<Vec<GridNode>, Error> {
    let nodes = graph_nodes(graph);
    let refs: Vec<&GraphNode> = nodes.iter().collect();
    let by_id: HashMap<&str, &DisplayNode> = graph.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let placing = |n: &GraphNode| -> Placing {
        let shown = by_id.get(n.id.as_str());
        let group = shown.and_then(|d| d.group.as_ref());
        let kind = match shown {
            Some(d) if d.kind == "leaf" => d.leaf.as_ref().map_or("", |l| l.kind.as_str()),
            Some(d) if d.kind == "group" => d.group.as_ref().map_or("", |g| g.kind.as_str()),
            _ => "unit",
        };
        let band = match kind {
            "app" => 0.0,
            "table" | "service" | "queue" => 2.0,
            _ => 1.0,
        };
        let (rank, label) = match n.kind.as_str() {
            "unit" => (0.0, None),
            "group" => {
                let label = group.map_or("", |g| g.label.as_str());
                (if label.is_empty() { 2.0 } else { 1.0 }, Some(label.to_owned()))
            }
            _ => (3.0, None),
        };
        Placing { band, rank, label, size: None }
    };
    graph::grid_spec_of(&refs, placing, size, collation)
}

/// Displayed nodes that stand for the endpoints of a process.
pub fn process_starts(graph: &MapGraph, endpoint_keys: &[String]) -> IndexSet<String> {
    let leaves: HashMap<&str, &MapLeaf> = graph.leaves.iter().map(|l| (l.key.as_str(), l)).collect();
    let folded = |id: &str| graph.nodes.iter().find(|n| n.id == id && n.collapsed == Some(true)).map(|n| n.id.clone());
    endpoint_keys
        .iter()
        .filter_map(|key| {
            let leaf = leaves.get(key.as_str())?;
            let unit = said(&leaf.unit).and_then(|u| folded(&unit_node_id(u)));
            let node = unit.or_else(|| leaf.group.as_deref().and_then(folded));
            Some(node.unwrap_or_else(|| key.clone()))
        })
        .collect()
}

const _: () = assert!(MAP_RELATIONS.len() + 1 == RELATION_ORDER.len());
