//! `pipeline/impact.ts`: what a change to a request, table, column, token, component, screen, action, journey or process
//! touches. The design links and the server's own links are walked backwards from the changed node.
use crate::js;
use gora_scan::jsre;
use crate::keys::{KeyParts, action_key, canonical_endpoint_ref, kind_of, parse_design_key};
use crate::model::{Model, derive_links, items, opt_text, text};
use crate::profile::pipeline_limits;
use gora_scan::keys::{scope_key, table_key};
use gora_scan::structure::view::resolve_endpoint_ref;
use indexmap::IndexMap;
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

#[derive(Serialize, Clone, Debug)]
pub struct Hit {
    pub key: String,
    /// Steps from the changed node.
    pub depth: usize,
    pub via: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ImpactTask {
    pub task_id: String,
    pub title: String,
    pub status: String,
    pub key: String,
}

/// Tasks by what they build: a screen key, a request key, or `base`.
pub struct TaskBuilds {
    pub key: String,
    pub task_id: String,
    pub title: String,
    pub status: String,
}

#[derive(Serialize, Default)]
pub struct Groups {
    pub screens: Vec<Hit>,
    pub components: Vec<Hit>,
    pub journeys: Vec<Hit>,
    pub actions: Vec<Hit>,
    pub tokens: Vec<Hit>,
    pub requests: Vec<Hit>,
    pub tables: Vec<Hit>,
    pub others: Vec<Hit>,
}

impl Groups {
    fn all(&mut self) -> [&mut Vec<Hit>; 8] {
        [
            &mut self.screens,
            &mut self.components,
            &mut self.journeys,
            &mut self.actions,
            &mut self.tokens,
            &mut self.requests,
            &mut self.tables,
            &mut self.others,
        ]
    }
}

#[derive(Serialize)]
pub struct Counts {
    pub screens: usize,
    pub components: usize,
    pub journeys: usize,
    pub actions: usize,
    pub tokens: usize,
    pub requests: usize,
    pub tables: usize,
    pub others: usize,
}

#[derive(Serialize)]
pub struct Impact {
    pub ok: bool,
    pub key: String,
    pub kind: &'static str,
    pub groups: Groups,
    pub counts: Counts,
    pub total: usize,
    pub dependents: Vec<String>,
    pub truncated: bool,
    pub tasks: Vec<ImpactTask>,
    pub notes: Vec<String>,
}

/// How a key an agent or the owner typed is understood.
pub struct Target {
    pub key: String,
    pub kind: &'static str,
    pub table: Option<String>,
    pub column: Option<String>,
}

fn target(key: String, kind: &'static str) -> Option<Target> {
    Some(Target { key, kind, table: None, column: None })
}

/// `GET /x` or `endpoint:GET /x`, `table:orders`, `table:orders.status` (or `column:`), design keys, `service:`, `queue:`.
pub fn parse_impact_target(raw: &str) -> Option<Target> {
    let text = js::squash_spaces(js::trim(raw));
    if text.is_empty() {
        return None;
    }
    let bare = jsre!(r"^(?:[a-z0-9][a-z0-9-]*/)?(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \S+$");
    let as_endpoint = if text.starts_with("endpoint:") {
        canonical_endpoint_ref(&text)
    } else if bare.is_match(&text) {
        canonical_endpoint_ref(&format!("endpoint:{text}"))
    } else {
        None
    };
    if let Some(key) = as_endpoint {
        return target(key, "request");
    }
    if let Some(m) = jsre!(r"^(?:column|table):([a-z0-9][a-z0-9-]*\/)?([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$").captures(&text) {
        let unit = m.get(1).map(|u| u.as_str().trim_end_matches('/'));
        let table = scope_key(&table_key(&m[2]), unit);
        let column = m[3].to_lowercase();
        return Some(Target { key: format!("column:{}.{column}", m[2].to_lowercase()), kind: "column", table: Some(table), column: Some(column) });
    }
    if let Some(m) = jsre!(r"^table:(?:([a-z0-9][a-z0-9-]*)\/)?([A-Za-z0-9_-]+)$").captures(&text) {
        return target(scope_key(&table_key(&m[2]), m.get(1).map(|u| u.as_str())), "table");
    }
    if let Some(m) = jsre!(r"^(service|queue):([a-z0-9][a-z0-9-]*)$").captures(&text) {
        let kind = if &m[1] == "service" { "service" } else { "queue" };
        return target(text.clone(), kind);
    }
    let key = crate::keys::canonical_key(&text)?;
    let kind = kind_of(&text)?;
    target(key, if kind == "endpoint" { "request" } else { kind })
}

fn group_of<'g>(key: &str, server: &IndexMap<&str, &str>, groups: &'g mut Groups) -> &'g mut Vec<Hit> {
    match server.get(key) {
        Some(&"endpoint") => return &mut groups.requests,
        Some(&"table") => return &mut groups.tables,
        Some(_) => return &mut groups.others,
        None => {}
    }
    match kind_of(key) {
        Some("screen") => &mut groups.screens,
        Some("action") => &mut groups.actions,
        Some("component") => &mut groups.components,
        Some("token") => &mut groups.tokens,
        Some("journey") => &mut groups.journeys,
        Some("endpoint") => &mut groups.requests,
        _ if key.starts_with("table:") => &mut groups.tables,
        _ => &mut groups.others,
    }
}

struct Edge {
    from: String,
}

fn exists_in_model(model: &Model, key: &str) -> bool {
    let holds = |list: &[Value]| list.iter().any(|v| text(v, "key") == key);
    match kind_of(key) {
        Some("component") => holds(model.components),
        Some("journey") => holds(model.journeys),
        Some("token") => model.all_tokens().any(|t| text(t, "key") == key),
        Some("action") => {
            model.screens.iter().any(|s| items(s, "actions").iter().any(|a| action_key(text(s, "key"), text(a, "id")) == key))
        }
        _ => false,
    }
}

fn bare_table(key: &str) -> &str {
    match jsre!(r"^table:(?:[a-z0-9-]+\/)?").find(key) {
        Some(m) => &key[m.end()..],
        None => key,
    }
}

/// The table node for a key like `table:orders` (a unit prefix on either side is tolerated).
fn resolve_table(key: &str, server: &IndexMap<&str, &str>) -> Option<String> {
    if server.get(key) == Some(&"table") {
        return Some(key.to_owned());
    }
    let bare = bare_table(key);
    let mut hits = server.iter().filter(|(k, kind)| **kind == "table" && bare_table(k) == bare);
    match (hits.next(), hits.next()) {
        (Some((k, _)), None) => Some((*k).to_owned()),
        _ => None,
    }
}

/// A field's column reference ("orders.status", "public.orders.status") names this column of this table.
fn refers_to(reference: Option<&str>, table: &str, column: &str) -> bool {
    let Some(reference) = reference.filter(|r| !r.is_empty()) else { return false };
    let lower = reference.to_lowercase();
    let mut parts = lower.rsplit('.');
    let (col, tbl) = (parts.next(), parts.next());
    let plain = |s: &str| s.chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).collect::<String>();
    col == Some(column) && tbl.is_some_and(|t| !t.is_empty() && plain(t) == plain(table))
}

fn detail<'a>(item: &'a Value, key: &str) -> Option<&'a Value> {
    item.get("details")?.get(key)
}

fn details_list<'a>(item: &'a Value, key: &str) -> &'a [Value] {
    detail(item, key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

pub struct ImpactInput<'a> {
    pub model: Model<'a>,
    /// The server structure; `None` when the project has none.
    pub view: Option<&'a Map<String, Value>>,
    pub tasks: &'a [TaskBuilds],
}

/// `Err` carries the message the agent sees.
pub fn compute_impact(raw: &str, input: &ImpactInput) -> Result<Impact, String> {
    let Some(target) = parse_impact_target(raw) else {
        return Err(format!(
            "\"{raw}\" is not something impact can follow: use a design key (token:, component:, screen:, screen:...@action, journey:, process:), a request (\"GET /api/orders\" or endpoint:...), a table (table:orders) or a column (table:orders.status)"
        ));
    };
    let model = &input.model;
    let nodes: &[Value] = input.view.and_then(|v| v.get("items")).and_then(Value::as_array).map_or(&[], Vec::as_slice);
    let mut server: IndexMap<&str, &str> = IndexMap::new();
    for i in nodes {
        if text(i, "kind") != "link" {
            server.insert(text(i, "key"), text(i, "kind"));
        }
    }

    // a request written in the design finds its node in the server structure
    let mut cache: HashMap<String, String> = HashMap::new();
    let mut endpoint_id = |key: &str| -> String {
        cache
            .entry(key.to_owned())
            .or_insert_with(|| input.view.and_then(|v| resolve_endpoint_ref(v, key)).unwrap_or_else(|| key.to_owned()))
            .clone()
    };

    let mut rev: HashMap<String, Vec<Edge>> = HashMap::new();
    let add = |rev: &mut HashMap<String, Vec<Edge>>, to: String, from: &str| {
        rev.entry(to).or_default().push(Edge { from: from.to_owned() });
    };
    // screen -> the screens (through an action) that lead to it
    let mut navigated: HashMap<String, Vec<String>> = HashMap::new();
    let mut design_nodes: HashSet<String> = HashSet::new();
    for l in derive_links(model) {
        design_nodes.insert(l.from.clone());
        if l.relation == "navigates" {
            navigated.entry(l.to).or_default().push(l.from);
            continue;
        }
        let to = if kind_of(&l.to) == Some("endpoint") { endpoint_id(&l.to) } else { l.to };
        add(&mut rev, to, &l.from);
        // an action belongs to its screen: a hit action hits the screen
        if let Some(KeyParts::Action { screen }) = parse_design_key(&l.from) {
            add(&mut rev, l.from, &screen);
        }
    }
    for s in model.screens {
        let key = text(s, "key");
        design_nodes.insert(key.to_owned());
        for a in items(s, "actions") {
            add(&mut rev, action_key(key, text(a, "id")), key);
        }
    }
    // the server's own links: a change in what a request reads, writes, publishes to or calls reaches the request
    for l in nodes.iter().filter(|i| text(i, "kind") == "link") {
        let end = |k: &str| detail(l, k).and_then(Value::as_str).filter(|s| !s.is_empty());
        if let (Some(from), Some(to)) = (end("from"), end("to")) {
            add(&mut rev, to.to_owned(), from);
        }
    }

    let mut notes = Vec::new();
    let mut start = target.key.clone();
    let seeds: Vec<(String, String)>;
    // screens that only lead to the changed screen: listed, but the walk does not go on from them
    let mut terminal: HashSet<String> = HashSet::new();
    let found;
    let into = |rev: &HashMap<String, Vec<Edge>>, at: &str| -> Vec<(String, String)> {
        rev.get(at).map_or(Vec::new(), |list| list.iter().map(|e| (e.from.clone(), at.to_owned())).collect())
    };
    match target.kind {
        "request" => {
            start = endpoint_id(&target.key);
            found = server.contains_key(start.as_str()) || rev.contains_key(&start);
            seeds = into(&rev, &start);
        }
        "column" => {
            let (wanted, column) = (target.table.unwrap_or_default(), target.column.unwrap_or_default());
            let table = resolve_table(&wanted, &server);
            found = table.is_some();
            start = table.clone().unwrap_or(wanted);
            let holder = nodes.iter().find(|i| Some(text(i, "key")) == table.as_deref());
            if let (Some(table), Some(holder)) = (&table, holder) {
                let columns = details_list(holder, "columns");
                if !columns.is_empty() && !columns.iter().any(|c| text(c, "name").to_lowercase() == column) {
                    notes.push(format!("Table {table} has no column \"{column}\" in the structure; the answer is for the whole table."));
                }
            }
            // requests whose fields refer to this very column are the exact hits
            let table_name = table.as_deref().map_or("", bare_table);
            let exact: Vec<(String, String)> = nodes
                .iter()
                .filter(|i| {
                    text(i, "kind") == "endpoint"
                        && details_list(i, "inputs")
                            .iter()
                            .chain(details_list(i, "outputs"))
                            .any(|io| items(io, "fields").iter().any(|f| refers_to(opt_text(f, "ref"), table_name, &column)))
                })
                .map(|i| (text(i, "key").to_owned(), start.clone()))
                .collect();
            if exact.is_empty() {
                let touching = into(&rev, &start);
                if !touching.is_empty() {
                    notes.push(format!(
                        "No request names the column {column} in its fields: every request that reads or writes {start} may be affected."
                    ));
                }
                seeds = touching;
            } else {
                seeds = exact;
            }
        }
        "screen" => {
            found = design_nodes.contains(&start) || model.screens.iter().any(|s| text(s, "key") == start);
            let mut list = into(&rev, &start);
            let direct: HashSet<String> = list.iter().map(|(from, _)| from.clone()).collect();
            for from in navigated.get(&start).into_iter().flatten() {
                list.push((from.clone(), start.clone()));
                if !direct.contains(from) {
                    terminal.insert(from.clone());
                }
            }
            seeds = list;
        }
        kind => {
            let in_design = matches!(kind, "token" | "component" | "action" | "journey" | "process");
            found = if in_design {
                design_nodes.contains(&start) || rev.contains_key(&start) || exists_in_model(model, &start) || server.contains_key(start.as_str())
            } else {
                server.contains_key(start.as_str()) || rev.contains_key(&start)
            };
            seeds = into(&rev, &start);
        }
    }

    if !found {
        let hint = if target.kind == "request" { " (is the request written as METHOD /path?)" } else { "" };
        return Err(format!("Nothing in the design or in the server structure has the key {}{hint}.", target.key));
    }

    // breadth first from the seeds; a node is visited once, so a cycle ends the walk
    let mut depth: IndexMap<String, Hit> = IndexMap::new();
    let visit = |depth: &mut IndexMap<String, Hit>, key: &str, d: usize, via: &str| {
        if key != start && !depth.contains_key(key) {
            depth.insert(key.to_owned(), Hit { key: key.to_owned(), depth: d, via: via.to_owned() });
        }
    };
    for (key, via) in &seeds {
        visit(&mut depth, key, 1, via);
    }
    let mut i = 0;
    while i < depth.len() {
        let Some((at, hit)) = depth.get_index(i) else { break };
        let (at, d) = (at.clone(), hit.depth);
        i += 1;
        if terminal.contains(&at) {
            continue;
        }
        for e in rev.get(&at).into_iter().flatten() {
            visit(&mut depth, &e.from, d + 1, &at);
        }
    }

    let mut groups = Groups::default();
    for hit in depth.values() {
        group_of(&hit.key, &server, &mut groups).push(hit.clone());
    }
    let counts = Counts {
        screens: groups.screens.len(),
        components: groups.components.len(),
        journeys: groups.journeys.len(),
        actions: groups.actions.len(),
        tokens: groups.tokens.len(),
        requests: groups.requests.len(),
        tables: groups.tables.len(),
        others: groups.others.len(),
    };
    let mut truncated = false;
    for group in groups.all() {
        group.sort_by(|a, b| a.depth.cmp(&b.depth).then_with(|| js::cmp_utf16(&a.key, &b.key)));
        if group.len() > pipeline_limits::IMPACT_LISTED {
            group.truncate(pipeline_limits::IMPACT_LISTED);
            truncated = true;
        }
    }

    // the build tasks of what is hit; the base task when tokens or components are involved
    let touched = |k: &str| k == start || depth.contains_key(k);
    let base = matches!(target.kind, "token" | "component") || counts.tokens > 0 || counts.components > 0;
    let tasks = input
        .tasks
        .iter()
        .filter(|t| if t.key == "base" { base } else { touched(&t.key) })
        .map(|t| ImpactTask { task_id: t.task_id.clone(), title: t.title.clone(), status: t.status.clone(), key: t.key.clone() })
        .collect();
    let total = depth.len();
    let mut dependents: Vec<String> = depth.keys().cloned().collect();
    js::sort_strings(&mut dependents);
    let key = if target.kind == "column" { target.key } else { start };
    Ok(Impact { ok: true, key, kind: target.kind, groups, counts, total, dependents, truncated, tasks, notes })
}
