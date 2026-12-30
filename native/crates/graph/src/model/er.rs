//! `structure-er-model.ts`: tables from the items, foreign-key edges from columns and relations (child to parent), and
//! the frames and folded lines of a big schema.
use std::collections::{HashMap, HashSet};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use super::{Field, Item, said, shown_status, table_key};
use crate::{Collation, js};

/// More tables than this and the data view is "large".
pub const LARGE_DATA: usize = 24;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErColumn {
    #[serde(default)]
    pub name: String,
    #[serde(rename = "type", default)]
    pub kind: String,
    pub primary_key: bool,
    pub foreign_key: bool,
    pub nullable: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ErTable {
    pub key: String,
    /// Plain title first: the summary, else the table name.
    pub title: String,
    /// The table name, only when it differs from the title.
    pub tech: Option<String>,
    pub status: String,
    pub columns: Vec<ErColumn>,
    /// Referenced by a column but not part of the schema.
    pub missing: bool,
    /// The search does not match: draw dimmed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dim: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErEdge {
    pub id: String,
    /// Child (holds the foreign key).
    pub from: String,
    /// Parent.
    pub to: String,
    pub column: Option<String>,
    pub from_card: String,
    pub to_card: String,
    /// Set on a line that stands for several references.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ErModel {
    pub tables: Vec<ErTable>,
    pub edges: Vec<ErEdge>,
}

/// (table, column) of "table.column".
fn split_ref(reference: &str) -> (&str, Option<&str>) {
    let trimmed = js::trim(reference);
    match trimmed.rsplit_once('.') {
        Some((table, column)) => (table, Some(column)),
        None => (trimmed, None),
    }
}

fn column_of(field: &Field) -> ErColumn {
    ErColumn {
        name: field.name.clone(),
        kind: field.kind.clone(),
        primary_key: field.primary_key == Some(true),
        foreign_key: said(&field.reference).is_some(),
        nullable: field.nullable == Some(true) || field.optional == Some(true),
    }
}

/// Case-insensitive search over the table name, summary and column names; `needle` is lower case already.
pub fn matches_table(table: &ErTable, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    let mut hay: Vec<&str> = vec![&table.title];
    hay.extend(table.tech.as_deref());
    hay.extend(table.columns.iter().map(|c| c.name.as_str()));
    hay.retain(|s| !s.is_empty());
    hay.join("\n").to_lowercase().contains(needle)
}

#[derive(Default)]
struct Edges {
    list: Vec<ErEdge>,
    seen: HashSet<String>,
    pairs: HashSet<String>,
}

impl Edges {
    fn add(&mut self, from: &str, to: &str, column: Option<&str>, from_card: &str, to_card: &str) {
        let id = format!("{from}>{to}>{}", column.unwrap_or_default());
        if !self.seen.insert(id.clone()) {
            return;
        }
        self.pairs.insert(format!("{from}>{to}"));
        self.list.push(ErEdge {
            id,
            from: from.to_owned(),
            to: to.to_owned(),
            column: column.map(str::to_owned),
            from_card: from_card.to_owned(),
            to_card: to_card.to_owned(),
            count: None,
        });
    }
}

pub fn build_er_model(items: &[Item], search: &str) -> ErModel {
    let needle = js::trim(search).to_lowercase();
    let rows: Vec<&Item> = items.iter().filter(|i| i.kind == "table").collect();
    let by_key: HashSet<&str> = rows.iter().map(|i| i.key.as_str()).collect();
    let mut tables: IndexMap<String, ErTable> = IndexMap::new();
    for item in &rows {
        let summary = js::trim(&item.summary);
        let title = if summary.is_empty() { item.name.as_str() } else { summary };
        let table = ErTable {
            key: item.key.clone(),
            title: title.to_owned(),
            tech: (title != item.name).then(|| item.name.clone()),
            status: shown_status(&item.status).to_owned(),
            columns: item.details.columns.iter().flatten().map(column_of).collect(),
            missing: false,
            dim: None,
        };
        tables.insert(item.key.clone(), table);
    }

    let mut edges = Edges::default();
    let parent = |tables: &mut IndexMap<String, ErTable>, name: &str| -> String {
        let key = table_key(name);
        if !tables.contains_key(&key) && !by_key.contains(key.as_str()) {
            let title = name.rsplit('.').next().unwrap_or(name).to_owned();
            let table =
                ErTable { key: key.clone(), title, tech: None, status: "ok".into(), columns: Vec::new(), missing: true, dim: None };
            tables.insert(key.clone(), table);
        }
        key
    };

    // column references first: the foreign key itself decides the cardinality
    for item in &rows {
        for col in item.details.columns.iter().flatten() {
            let Some(reference) = said(&col.reference) else { continue };
            let (table, _) = split_ref(reference);
            if table.is_empty() {
                continue;
            }
            let to = parent(&mut tables, table);
            let one = col.unique == Some(true) || col.primary_key == Some(true);
            let optional = col.nullable == Some(true) || col.optional == Some(true);
            edges.add(&item.key, &to, Some(&col.name), if one { "1" } else { "N" }, if optional { "0..1" } else { "1" });
        }
    }
    // relations: an fk with `via` that a column already drew is the same edge; one/many add what columns did not say
    for item in &rows {
        for rel in item.details.relations.iter().flatten() {
            let to = parent(&mut tables, &rel.to);
            if to == item.key {
                continue;
            }
            let pair = format!("{}>{to}", item.key);
            if rel.kind == "fk" {
                let via = said(&rel.via).map(|via| split_ref(via).1.unwrap_or(via));
                if via.is_some_and(|column| edges.seen.contains(&format!("{pair}>{column}"))) {
                    continue;
                }
                if edges.pairs.contains(&pair) {
                    continue;
                }
                edges.add(&item.key, &to, via, "N", "1");
            } else {
                if edges.pairs.contains(&pair) || edges.pairs.contains(&format!("{to}>{}", item.key)) {
                    continue;
                }
                let card = if rel.kind == "one" { "1" } else { "N" };
                edges.add(&item.key, &to, rel.via.as_deref(), card, card);
            }
        }
    }

    // references the code scan reports as links of their own (a foreign key read from a migration)
    for item in items {
        if item.kind != "link" || item.details.relation.as_deref() != Some("references") {
            continue;
        }
        let (Some(from), Some(to)) = (said(&item.details.from), said(&item.details.to)) else { continue };
        if from == to || !tables.contains_key(from) || !tables.contains_key(to) {
            continue;
        }
        if edges.pairs.contains(&format!("{from}>{to}")) {
            continue;
        }
        edges.add(from, to, None, "N", "1");
    }

    let mut tables: Vec<ErTable> = tables.into_values().collect();
    if !needle.is_empty() {
        for t in &mut tables {
            t.dim = Some(!matches_table(t, &needle));
        }
    }
    ErModel { tables, edges: edges.list }
}

#[derive(Debug, Serialize)]
pub struct Related {
    pub parents: Vec<String>,
    pub children: Vec<String>,
}

/// FK edges of one table (in and out), for the details line.
pub fn related_tables(model: &ErModel, key: &str) -> Related {
    Related {
        parents: model.edges.iter().filter(|e| e.from == key).map(|e| e.to.clone()).collect(),
        children: model.edges.iter().filter(|e| e.to == key).map(|e| e.from.clone()).collect(),
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct ErGroup {
    pub id: String,
    /// The part's name, or the shared name prefix; empty for the leftovers.
    pub label: String,
    pub rest: bool,
    /// Table keys, in the model's order.
    pub tables: Vec<String>,
}

/// Frames of a big schema: a table goes to its part when the part holds at least two tables; else to the tables that
/// share its name prefix when there are at least two; else to the leftovers. Parts first, then prefixes, by name.
pub fn group_tables(model: &ErModel, items: &[Item], labels: &HashMap<String, String>, collation: &Collation) -> Vec<ErGroup> {
    let item_of: HashMap<&str, &Item> = items.iter().filter(|i| i.kind == "table").map(|i| (i.key.as_str(), i)).collect();
    let prefix_of = |key: &str| -> Option<String> {
        let name = item_of.get(key)?.name.as_str();
        let cut = name.find('_').filter(|&cut| cut > 0)?;
        Some(name[..cut].to_lowercase())
    };
    let resource_of = |table: &ErTable| {
        if table.missing { None } else { item_of.get(table.key.as_str()).and_then(|i| said(&i.resource)) }
    };
    let mut parts: IndexMap<String, ErGroup> = IndexMap::new();
    let mut loose: Vec<&str> = Vec::new();
    // a part of one table is no part
    let mut part_size: HashMap<&str, usize> = HashMap::new();
    for table in &model.tables {
        if let Some(r) = resource_of(table) {
            *part_size.entry(r).or_default() += 1;
        }
    }
    for table in &model.tables {
        match resource_of(table).filter(|r| part_size.get(r).is_some_and(|&n| n >= 2)) {
            None => loose.push(&table.key),
            Some(resource) => {
                let id = format!("part:{resource}");
                parts
                    .entry(id.clone())
                    .or_insert_with(|| ErGroup {
                        id,
                        label: labels.get(resource).cloned().unwrap_or_else(|| resource.to_owned()),
                        rest: false,
                        tables: Vec::new(),
                    })
                    .tables
                    .push(table.key.clone());
            }
        }
    }
    let mut prefix_count: HashMap<String, usize> = HashMap::new();
    for key in &loose {
        if let Some(p) = prefix_of(key).filter(|p| !p.is_empty()) {
            *prefix_count.entry(p).or_default() += 1;
        }
    }
    let mut prefixes: IndexMap<String, ErGroup> = IndexMap::new();
    let mut rest = ErGroup { id: "rest".into(), label: String::new(), rest: true, tables: Vec::new() };
    for key in loose {
        match prefix_of(key).filter(|p| prefix_count.get(p).is_some_and(|&n| n >= 2)) {
            None => rest.tables.push(key.to_owned()),
            Some(p) => {
                let id = format!("prefix:{p}");
                prefixes
                    .entry(id.clone())
                    .or_insert_with(|| ErGroup { id, label: p, rest: false, tables: Vec::new() })
                    .tables
                    .push(key.to_owned());
            }
        }
    }
    let sorted = |groups: IndexMap<String, ErGroup>| {
        let mut list: Vec<ErGroup> = groups.into_values().collect();
        list.sort_by(|a, b| collation.compare(&a.label, &b.label));
        list
    };
    let mut out = sorted(parts);
    out.extend(sorted(prefixes));
    if !rest.tables.is_empty() {
        out.push(rest);
    }
    out
}

/// The lines to draw when some frames are folded: references ending in a folded frame are drawn to the frame, all
/// between the same two ends as one line with their count; references inside one folded frame are not drawn.
pub fn shown_edges(model: &ErModel, group_of: &HashMap<String, String>, open: &HashSet<String>) -> Vec<ErEdge> {
    let end = |key: &str| -> String {
        match group_of.get(key) {
            Some(group) if !group.is_empty() && !open.contains(group) => group.clone(),
            _ => key.to_owned(),
        }
    };
    let mut out = Vec::new();
    let mut merged: IndexMap<String, ErEdge> = IndexMap::new();
    for edge in &model.edges {
        let from = end(&edge.from);
        let to = end(&edge.to);
        if from == edge.from && to == edge.to {
            out.push(edge.clone());
            continue;
        }
        if from == to {
            continue;
        }
        let id = format!("{from}>>{to}");
        match merged.get_mut(&id) {
            Some(known) => known.count = Some(known.count.unwrap_or(1.0) + 1.0),
            None => {
                let edge = ErEdge {
                    id: id.clone(),
                    from,
                    to,
                    column: None,
                    from_card: "N".into(),
                    to_card: "1".into(),
                    count: Some(1.0),
                };
                merged.insert(id, edge);
            }
        }
    }
    out.extend(merged.into_values());
    out
}
