//! The «Связи» layer: screen → request → table, derived and never typed by hand (`shared/design-links.ts` and `links.ts`).
//! Only what the server computes is here; picking and filtering nodes stays in the renderer.
use crate::checks::is_action_bound;
use crate::js;
use crate::keys::{canonical_endpoint_ref, kind_of};
use crate::model::{items, opt_text, text};
use crate::store::LoadedDesign;
use gora_scan::design::types::DesignScan;
use gora_scan::jsre;
use gora_scan::keys::parse_key;
use gora_scan::structure::view::resolve_endpoint_ref;
use indexmap::IndexMap;
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::HashMap;

const MAX_SCREENS: usize = 400;
const MAX_REQUESTS: usize = 600;
const MAX_TABLES: usize = 400;
const MAX_EDGES: usize = 6000;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LinkAction {
    pub id: String,
    pub key: String,
    pub label: String,
    pub kind: String,
    pub request: Option<String>,
    pub planned: bool,
    /// Nothing for it to call, open or say.
    pub unbound: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_reason: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct LinkRead {
    pub id: String,
    pub request: String,
    pub planned: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct LinkScreen {
    pub key: String,
    pub name: String,
    pub route: String,
    pub app: String,
    pub section: String,
    pub actions: Vec<LinkAction>,
    pub reads: Vec<LinkRead>,
    pub requests: Vec<String>,
    pub tables: Vec<String>,
    pub drift: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LinkRequest {
    pub key: String,
    pub method: String,
    pub path: String,
    pub label: String,
    pub unit: Option<String>,
    pub group: String,
    pub server_key: Option<String>,
    pub known: bool,
    pub in_code: bool,
    pub in_plan: bool,
    pub plan_state: Option<String>,
    pub bound_planned: bool,
    pub screens: Vec<String>,
    pub tables: Vec<String>,
    pub code_calls: Option<u64>,
    pub drift: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LinkTable {
    pub key: String,
    pub name: String,
    pub unit: Option<String>,
    pub server_key: Option<String>,
    pub in_code: bool,
    pub in_plan: bool,
    pub requests: Vec<String>,
    pub screens: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct LinkEdge {
    pub id: String,
    pub from: String,
    pub to: String,
    /// "reads", "calls" or "writes".
    pub relation: &'static str,
    pub planned: bool,
    pub via: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed: Option<bool>,
}

#[derive(Serialize, Clone, Debug)]
pub struct LinkHole {
    pub id: String,
    pub kind: &'static str,
    pub subject: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screen: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screens: Option<Vec<String>>,
}

#[derive(Serialize, Clone, Copy, Debug, Default)]
pub struct HoleCounts {
    #[serde(rename = "action-unbound")]
    pub action_unbound: usize,
    #[serde(rename = "request-unused")]
    pub request_unused: usize,
    #[serde(rename = "request-unknown")]
    pub request_unknown: usize,
    pub total: usize,
}

#[derive(Serialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LinkCounts {
    pub screens: usize,
    pub requests: usize,
    pub tables: usize,
    pub links: usize,
    pub actions: usize,
    pub bound_actions: usize,
    pub holes: HoleCounts,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LinksWire {
    pub screens: Vec<LinkScreen>,
    pub requests: Vec<LinkRequest>,
    pub tables: Vec<LinkTable>,
    pub edges: Vec<LinkEdge>,
    pub holes: Vec<LinkHole>,
    pub scan_present: bool,
    pub server_read: bool,
    pub truncated: bool,
    pub counts: LinkCounts,
}

/// What the layer reads from the structure.
pub struct LinksSources<'a> {
    /// The structure view (cards of code and plan).
    pub view: &'a Map<String, Value>,
    /// The structure's map (the flows' reads and writes).
    pub map: Option<&'a Value>,
    pub scan: Option<&'a DesignScan>,
}

fn flag(v: Option<&Value>) -> bool {
    v.and_then(Value::as_bool).unwrap_or(false)
}

fn static_seg(s: &str) -> bool {
    jsre!(r"^[A-Za-z0-9][A-Za-z0-9._-]*$").is_match(s)
}

fn section_of_route(route: &str) -> String {
    route.split('/').find(|s| !s.is_empty()).filter(|s| static_seg(s)).map(str::to_lowercase).unwrap_or_default()
}

/// "/api/v1/orders/{}/cancel" is "orders": the first segment that is not an api or version prefix.
pub fn resource_of_path(path: &str) -> String {
    path.split('/')
        .find(|s| !s.is_empty() && !jsre!(r"^(api|rest|rpc|trpc|graphql|v\d+)$", "i").is_match(s))
        .filter(|s| static_seg(s))
        .map(str::to_lowercase)
        .unwrap_or_default()
}

fn table_name_of(key: &str) -> String {
    let name = jsre!(r"^table:(?:[a-z0-9][a-z0-9-]*\/)?").find(key).map_or(key, |m| &key[m.end()..]);
    if name.is_empty() { key.to_owned() } else { name.to_owned() }
}

fn new_request(key: String, method: String, path: String, unit: Option<String>, group: String, scan: bool) -> LinkRequest {
    LinkRequest {
        label: js::trim(&format!("{method} {path}")).to_owned(),
        key,
        method,
        path,
        unit,
        group,
        server_key: None,
        known: false,
        in_code: false,
        in_plan: false,
        plan_state: None,
        bound_planned: false,
        screens: Vec::new(),
        tables: Vec::new(),
        code_calls: scan.then_some(0),
        drift: Vec::new(),
    }
}

fn push_new(list: &mut Vec<String>, item: &str) {
    if !list.iter().any(|x| x == item) {
        list.push(item.to_owned());
    }
}

fn structure_request(item: &Value, scan: bool) -> LinkRequest {
    let key = text(item, "key");
    let parts = parse_key(key);
    let space = parts.rest.find(' ').filter(|&i| i > 0);
    let method = opt_text(item, "method").map_or_else(|| space.map_or("", |i| &parts.rest[..i]).to_owned(), str::to_owned);
    let path = opt_text(item, "path").map_or_else(|| space.map_or(parts.rest, |i| &parts.rest[i + 1..]).to_owned(), str::to_owned);
    let unit = opt_text(item, "unit").or(parts.unit).map(str::to_owned);
    let group = opt_text(item, "resource").map_or_else(|| resource_of_path(opt_text(item, "path").unwrap_or("")), str::to_owned);
    let mut request = new_request(key.to_owned(), method.to_uppercase(), path, unit, group, scan);
    request.server_key = Some(key.to_owned());
    request.known = true;
    request.in_code = flag(item.get("inCode"));
    request.in_plan = flag(item.get("planned"));
    request.plan_state = opt_text(item, "planState").map(str::to_owned);
    request
}

struct Edges(IndexMap<String, LinkEdge>);

impl Edges {
    fn add(&mut self, from: &str, to: &str, relation: &'static str, planned: bool, via: Option<String>) {
        let id = format!("{from}>{relation}>{to}");
        match self.0.get_mut(&id) {
            Some(seen) => {
                seen.planned = seen.planned && planned;
                if let Some(via) = via {
                    push_new(&mut seen.via, &via);
                }
            }
            None => {
                let edge = LinkEdge {
                    id: id.clone(),
                    from: from.to_owned(),
                    to: to.to_owned(),
                    relation,
                    planned,
                    via: via.into_iter().collect(),
                    confirmed: None,
                };
                self.0.insert(id, edge);
            }
        }
    }
}

fn read_or_write(relation: &str) -> Option<&'static str> {
    match relation {
        "reads" => Some("reads"),
        "writes" => Some("writes"),
        _ => None,
    }
}

pub fn build_links(loaded: &LoadedDesign, src: &LinksSources) -> LinksWire {
    let view = src.view;
    let enabled = flag(view.get("enabled"));
    let all: &[Value] = view.get("items").and_then(Value::as_array).map_or(&[], Vec::as_slice);
    let nodes: &[Value] = if enabled { all } else { &[] };
    let scan = src.scan.filter(|s| !s.is_empty());
    let mut truncated = false;

    let endpoints: Vec<&Value> = nodes.iter().filter(|i| text(i, "kind") == "endpoint").collect();
    let server_tables: Vec<&Value> = nodes.iter().filter(|i| text(i, "kind") == "table").collect();
    truncated |= endpoints.len() > MAX_REQUESTS || server_tables.len() > MAX_TABLES || loaded.screens.len() > MAX_SCREENS;

    // requests: the structure's, then the ones only a screen names
    let mut requests: IndexMap<String, LinkRequest> = IndexMap::new();
    for item in endpoints.iter().take(MAX_REQUESTS) {
        let request = structure_request(item, scan.is_some());
        requests.insert(request.key.clone(), request);
    }
    // the reference resolves against every card of the structure, also those past the cap
    let known: std::collections::HashSet<&str> = endpoints.iter().map(|i| text(i, "key")).collect();
    let resolver_view: Map<String, Value> = [("items".to_owned(), Value::Array(nodes.to_vec()))].into_iter().collect();
    let mut memo: HashMap<String, Option<String>> = HashMap::new();
    let mut target_of = |reference: &str| -> String {
        let canon = canonical_endpoint_ref(reference).unwrap_or_else(|| reference.to_owned());
        if known.contains(canon.as_str()) {
            return canon;
        }
        let found = memo.entry(canon.clone()).or_insert_with(|| resolve_endpoint_ref(&resolver_view, &canon));
        found.clone().unwrap_or(canon)
    };

    // a request's reads and writes: the link cards first, then what the flows' db steps found
    let mut table_links: IndexMap<String, (String, String, &'static str, bool)> = IndexMap::new();
    let mut link = |request: &str, table: &str, relation: &'static str, planned: bool| {
        if !request.starts_with("endpoint:") || !table.starts_with("table:") {
            return;
        }
        table_links
            .entry(format!("{request}>{relation}>{table}"))
            .and_modify(|l| l.3 = l.3 && planned)
            .or_insert_with(|| (request.to_owned(), table.to_owned(), relation, planned));
    };
    for item in nodes.iter().filter(|i| text(i, "kind") == "link") {
        let details = item.get("details").unwrap_or(&Value::Null);
        if let Some(relation) = read_or_write(text(details, "relation")) {
            link(text(details, "from"), text(details, "to"), relation, flag(item.get("planned")) && !flag(item.get("inCode")));
        }
    }
    for e in src.map.and_then(|m| m.get("edges")).and_then(Value::as_array).into_iter().flatten() {
        if let Some(relation) = read_or_write(text(e, "relation")) {
            link(text(e, "from"), text(e, "to"), relation, false);
        }
    }

    // screens and their edges to requests
    let mut edges = Edges(IndexMap::new());
    let mut screens: Vec<LinkScreen> = Vec::new();
    for s in loaded.screens.iter().take(MAX_SCREENS) {
        let key = text(s, "key");
        let app = jsre!(r"^screen:([^/]+)\/").captures(key);
        let mut reads = Vec::new();
        for d in items(s, "data") {
            let request = target_of(text(d, "reads"));
            let planned = flag(d.get("planned"));
            edges.add(key, &request, "reads", planned, Some(format!("data:{}", text(d, "id"))));
            reads.push(LinkRead { id: text(d, "id").to_owned(), request, planned });
        }
        let mut actions = Vec::new();
        for a in items(s, "actions") {
            let id = text(a, "id");
            let action = format!("{key}@{id}");
            let kind = text(a, "kind");
            let request = opt_text(a, "calls").filter(|c| kind == "mutate" && !js::trim(c).is_empty()).map(&mut target_of);
            let planned = kind == "mutate" && flag(a.get("planned"));
            if let Some(request) = &request {
                edges.add(key, request, "calls", planned, Some(action.clone()));
            }
            let label = opt_text(a, "label").map(js::trim).filter(|l| !l.is_empty()).unwrap_or(id);
            let extra = |field: &str, of: &str| opt_text(a, field).filter(|v| kind == of && !v.is_empty()).map(str::to_owned);
            actions.push(LinkAction {
                id: id.to_owned(),
                key: action,
                label: label.to_owned(),
                kind: kind.to_owned(),
                request,
                planned,
                unbound: !is_action_bound(a),
                to: extra("to", "navigate"),
                local_reason: extra("localReason", "local"),
            });
        }
        let name = opt_text(s, "name").map(js::trim).filter(|n| !n.is_empty()).map_or_else(
            || jsre!(r"^screen:[^/]+\/").find(key).map_or(key, |m| &key[m.end()..]).to_owned(),
            str::to_owned,
        );
        let route = text(s, "route").to_owned();
        screens.push(LinkScreen {
            key: key.to_owned(),
            name,
            app: app.map_or_else(String::new, |m| m[1].to_owned()),
            section: section_of_route(&route),
            route,
            actions,
            reads,
            requests: Vec::new(),
            tables: Vec::new(),
            drift: Vec::new(),
        });
    }
    let screen_index: HashMap<String, usize> = screens.iter().enumerate().map(|(i, s)| (s.key.clone(), i)).collect();
    for e in edges.0.values() {
        let request = requests.entry(e.to.clone()).or_insert_with(|| {
            let parsed = (kind_of(&e.to) == Some("endpoint")).then(|| parse_key(&e.to));
            let (method, path, unit) = match &parsed {
                Some(p) => {
                    let (method, path) = p.rest.split_once(' ').unwrap_or(("", p.rest));
                    (method.to_owned(), path.to_owned(), p.unit.map(str::to_owned))
                }
                None => (String::new(), e.to.strip_prefix("endpoint:").unwrap_or(&e.to).to_owned(), None),
            };
            let group = resource_of_path(&path);
            new_request(e.to.clone(), method, path, unit, group, scan.is_some())
        });
        push_new(&mut request.screens, &e.from);
        request.bound_planned |= e.planned;
    }
    for s in &mut screens {
        let called = s.actions.iter().filter_map(|a| a.request.as_ref());
        for r in s.reads.iter().map(|d| &d.request).chain(called) {
            push_new(&mut s.requests, r);
        }
    }

    // tables, through the requests' reads and writes
    let mut tables: IndexMap<String, LinkTable> = IndexMap::new();
    for t in server_tables.iter().take(MAX_TABLES) {
        let key = text(t, "key").to_owned();
        let table = LinkTable {
            key: key.clone(),
            name: text(t, "name").to_owned(),
            unit: opt_text(t, "unit").or(parse_key(&key).unit).map(str::to_owned),
            server_key: Some(key.clone()),
            in_code: flag(t.get("inCode")),
            in_plan: flag(t.get("planned")),
            requests: Vec::new(),
            screens: Vec::new(),
        };
        tables.insert(key, table);
    }
    for (request, table, relation, planned) in table_links.values() {
        let Some(r) = requests.get_mut(request) else { continue };
        if !tables.contains_key(table) {
            if tables.len() >= MAX_TABLES {
                truncated = true;
                continue;
            }
            tables.insert(
                table.clone(),
                LinkTable {
                    key: table.clone(),
                    name: table_name_of(table),
                    unit: None,
                    server_key: None,
                    in_code: !planned,
                    in_plan: *planned,
                    requests: Vec::new(),
                    screens: Vec::new(),
                },
            );
        }
        edges.add(request, table, relation, *planned, None);
        push_new(&mut r.tables, table);
        if let Some(t) = tables.get_mut(table) {
            push_new(&mut t.requests, request);
        }
    }
    for s in &mut screens {
        for rk in &s.requests {
            for tk in requests.get(rk).map_or(&[][..], |r| &r.tables) {
                push_new(&mut s.tables, tk);
                if let Some(t) = tables.get_mut(tk) {
                    push_new(&mut t.screens, &s.key);
                }
            }
        }
    }

    // what the code scan knows
    if let Some(scan) = scan {
        for b in &scan.bindings {
            let Some(&i) = screen_index.get(&b.screen) else { continue };
            let s = &screens[i];
            let request = target_of(&b.endpoint);
            if s.requests.contains(&request)
                && let Some(r) = requests.get_mut(&request)
            {
                r.code_calls = Some(r.code_calls.unwrap_or(0) + u64::from(b.matched));
            }
            // a call the scan found confirms the binding, one it read no call for is unconfirmed
            for relation in ["reads", "calls"] {
                if let Some(e) = edges.0.get_mut(&format!("{}>{relation}>{request}", s.key)) {
                    e.confirmed = Some(e.confirmed.unwrap_or(false) || b.matched > 0);
                }
            }
        }
        for d in &scan.drift {
            let bare = jsre!(r"@.*$").find(&d.subject).map_or(d.subject.as_str(), |m| &d.subject[..m.start()]);
            let bound = screen_index.get(&d.subject).or_else(|| screen_index.get(bare));
            let list = match bound {
                Some(&i) => Some(&mut screens[i].drift),
                None => requests.get_mut(&target_of(&d.subject)).map(|r| &mut r.drift),
            };
            if let Some(list) = list {
                push_new(list, &d.status);
            }
        }
    }

    // holes
    let mut holes = Vec::new();
    let plan_exists = flag(view.get("plan").and_then(|p| p.get("exists")));
    let snapshot = flag(view.get("code").and_then(|c| c.get("hasSnapshot")));
    let server_read = enabled && (!all.is_empty() || plan_exists || snapshot);
    for s in &screens {
        for a in s.actions.iter().filter(|a| a.unbound) {
            holes.push(LinkHole {
                id: format!("hole:action-unbound:{}", a.key),
                kind: "action-unbound",
                subject: s.key.clone(),
                screen: Some(s.key.clone()),
                action: Some(a.id.clone()),
                screens: None,
            });
        }
    }
    for r in requests.values().filter(|_| server_read) {
        let (kind, bound) = if !r.known && !r.screens.is_empty() {
            ("request-unknown", Some(r.screens.clone()))
        } else if r.known && r.screens.is_empty() && !screens.is_empty() {
            ("request-unused", None)
        } else {
            continue;
        };
        holes.push(LinkHole { id: format!("hole:{kind}:{}", r.key), kind, subject: r.key.clone(), screen: None, action: None, screens: bound });
    }

    truncated |= edges.0.len() > MAX_EDGES;
    let edges: Vec<LinkEdge> = edges.0.into_values().take(MAX_EDGES).collect();
    let by = |a: &str, b: &str| js::cmp_utf16(a, b);
    screens.sort_by(|a, b| by(&a.app, &b.app).then_with(|| by(&a.section, &b.section)).then_with(|| by(&a.route, &b.route)).then_with(|| by(&a.key, &b.key)));
    let mut requests: Vec<LinkRequest> = requests.into_values().collect();
    requests.sort_by(|a, b| by(&a.group, &b.group).then_with(|| by(&a.path, &b.path)).then_with(|| by(&a.method, &b.method)).then_with(|| by(&a.key, &b.key)));
    let mut tables: Vec<LinkTable> = tables.into_values().collect();
    tables.sort_by(|a, b| by(&a.name, &b.name).then_with(|| by(&a.key, &b.key)));
    for s in &mut screens {
        js::sort_strings(&mut s.requests);
        js::sort_strings(&mut s.tables);
    }
    for r in &mut requests {
        js::sort_strings(&mut r.screens);
        js::sort_strings(&mut r.tables);
    }
    for t in &mut tables {
        js::sort_strings(&mut t.requests);
        js::sort_strings(&mut t.screens);
    }
    holes.sort_by(|a, b| by(a.kind, b.kind).then_with(|| by(&a.id, &b.id)));

    let count = |kind: &str| holes.iter().filter(|h| h.kind == kind).count();
    let holes_count = HoleCounts {
        action_unbound: count("action-unbound"),
        request_unused: count("request-unused"),
        request_unknown: count("request-unknown"),
        total: holes.len(),
    };
    let actions = || screens.iter().flat_map(|s| &s.actions);
    let counts = LinkCounts {
        screens: screens.len(),
        requests: requests.len(),
        tables: tables.len(),
        links: edges.iter().filter(|e| e.relation != "writes" && e.from.starts_with("screen:")).count(),
        actions: actions().count(),
        bound_actions: actions().filter(|a| !a.unbound).count(),
        holes: holes_count,
    };
    LinksWire { screens, requests, tables, edges, holes, scan_present: scan.is_some(), server_read, truncated, counts }
}
