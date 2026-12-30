//! `canvas/model.ts` and `canvas/fold.ts`. Nodes, groups and edges are kept as the JSON objects they came as, so that
//! whatever the producer put on them reaches the drawing unchanged.
use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub type Object = Map<String, Value>;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CanvasModel {
    pub nodes: Vec<Object>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub groups: Option<Vec<Object>>,
    pub edges: Vec<Object>,
    /// The ids of everything drawn in the order it is laid out; default: the groups, then the nodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub large: Option<bool>,
}

pub enum Entry<'a> {
    Node(&'a Object),
    Group(&'a Object),
}

fn text<'a>(o: &'a Object, key: &str) -> Option<&'a str> {
    o.get(key).and_then(Value::as_str)
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

impl Entry<'_> {
    pub fn id(&self) -> &str {
        match self {
            Entry::Node(o) | Entry::Group(o) => text(o, "id").unwrap_or_default(),
        }
    }
    /// The id of the container an entry stands in, if any.
    pub fn parent(&self) -> Option<&str> {
        match self {
            Entry::Node(o) => text(o, "group"),
            Entry::Group(o) => text(o, "parent"),
        }
    }
}

/// The nodes and groups of a model in the order they are laid out. Ids that name nothing are skipped; what `order`
/// leaves out follows it.
pub fn entries_of(model: &CanvasModel) -> Vec<Entry<'_>> {
    let by_id = |list: &'_ [Object]| -> IndexMap<String, usize> {
        list.iter().enumerate().map(|(i, o)| (text(o, "id").unwrap_or_default().to_owned(), i)).collect()
    };
    let groups_list = model.groups.as_deref().unwrap_or_default();
    let nodes = by_id(&model.nodes);
    let groups = by_id(groups_list);
    let ids: Vec<&str> = match &model.order {
        Some(order) => order.iter().map(String::as_str).collect(),
        None => groups.keys().chain(nodes.keys()).map(String::as_str).collect(),
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in ids.into_iter().chain(groups.keys().map(String::as_str)).chain(nodes.keys().map(String::as_str)) {
        if !seen.insert(id) {
            continue;
        }
        if let Some(&i) = groups.get(id) {
            out.push(Entry::Group(&groups_list[i]));
        } else if let Some(&i) = nodes.get(id) {
            out.push(Entry::Node(&model.nodes[i]));
        }
    }
    out
}

struct Merged {
    edge: Object,
    labels: IndexSet<String>,
    relations: IndexSet<String>,
    weak: bool,
    count: f64,
}

/// Folds a full model into what is on the drawing: a group that is not in `open` is one card, its members are left
/// out, and every edge of a hidden member runs to the folded group. Edges between the same two ends merge into one.
pub fn fold_canvas(full: &CanvasModel, open: &HashSet<String>) -> CanvasModel {
    let entries = entries_of(full);
    let parents: HashMap<&str, Option<&str>> = entries.iter().map(|e| (e.id(), e.parent())).collect();
    let group_ids: HashSet<&str> = entries.iter().filter(|e| matches!(e, Entry::Group(_))).map(Entry::id).collect();
    let parent = |id: &str| parents.get(id).copied().flatten();
    // the displayed stand-in of an id: itself, or the outermost folded group it is inside
    let stand_in = |id: &str| -> String {
        let mut shown = id;
        let mut p = parent(id);
        let mut depth = 0;
        while let Some(group) = p
            && depth < 16
        {
            if group_ids.contains(group) && !open.contains(group) {
                shown = group;
            }
            p = parent(group);
            depth += 1;
        }
        shown.to_owned()
    };
    let mut nodes = Vec::new();
    let mut groups = Vec::new();
    let mut order = Vec::new();
    for e in &entries {
        let id = e.id();
        if stand_in(id) != id {
            continue;
        }
        order.push(id.to_owned());
        match e {
            Entry::Node(node) => nodes.push((*node).clone()),
            Entry::Group(group) => {
                let mut group = (*group).clone();
                group.insert("collapsed".into(), Value::Bool(!open.contains(id)));
                groups.push(group);
            }
        }
    }
    let mut merged: IndexMap<(String, String), Merged> = IndexMap::new();
    for e in &full.edges {
        let from = stand_in(text(e, "from").unwrap_or_default());
        let to = stand_in(text(e, "to").unwrap_or_default());
        if from == to {
            continue;
        }
        let count = e.get("count").and_then(Value::as_f64).unwrap_or(1.0);
        let label = text(e, "label").filter(|l| !l.is_empty());
        let relations = e
            .get("relations")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned);
        match merged.get_mut(&(from.clone(), to.clone())) {
            Some(seen) => {
                seen.count += count;
                seen.weak = seen.weak && truthy(e.get("weak"));
                seen.labels.extend(label.map(str::to_owned));
                seen.relations.extend(relations);
                if text(e, "tone") == Some("accent") {
                    seen.edge.insert("tone".into(), "accent".into());
                }
            }
            None => {
                let mut edge = e.clone();
                edge.insert("id".into(), format!("{from}>{to}").into());
                edge.insert("from".into(), from.clone().into());
                edge.insert("to".into(), to.clone().into());
                merged.insert(
                    (from, to),
                    Merged {
                        edge,
                        labels: label.map(str::to_owned).into_iter().collect(),
                        relations: relations.collect(),
                        weak: truthy(e.get("weak")),
                        count,
                    },
                );
            }
        }
    }
    let edges = merged
        .into_values()
        .map(|Merged { mut edge, labels, relations, weak, count }| {
            match labels.first() {
                Some(label) if labels.len() == 1 => {
                    edge.insert("label".into(), label.clone().into());
                }
                _ => {
                    edge.shift_remove("label");
                }
            }
            if relations.is_empty() {
                edge.shift_remove("relations");
            } else {
                edge.insert("relations".into(), relations.into_iter().collect::<Vec<_>>().into());
            }
            edge.insert("weak".into(), weak.into());
            edge.insert("count".into(), count.into());
            edge
        })
        .collect();
    CanvasModel { nodes, groups: Some(groups), edges, order: Some(order), large: full.large }
}
