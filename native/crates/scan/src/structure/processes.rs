//! Processes: the automatic ones per resource (`extract/processes-auto.ts`), the swimlane views of stored and automatic
//! ones (`merge-logic.ts`) and the edits of the stored state (`kv-store.ts`).
use super::collate::locale_compare;
use super::flow_view::{Lookup, build_flow_view};
use super::i18n::Translate;
use super::refs::{is_static_file_route, owner_status, resource_labels};
use super::sequence::{Actor, SeqState, seq_steps, short};
use super::tim_sort::js_sort;
use super::{flag, list, number, objects, text};
use crate::js::{self, cmp_utf16};
use crate::jsre;
use crate::keys::id_of_key;
use crate::obj;
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

type Obj = Map<String, Value>;

pub const LIMIT_PROCESSES: usize = 60;
pub const LIMIT_PROCESS_ENDPOINTS: usize = 40;

#[derive(Clone, Debug, PartialEq)]
pub struct EndpointRef {
    pub reference: String,
    pub label: Option<String>,
}

#[derive(Debug)]
pub struct AutoProcess {
    pub id: String,
    pub name: String,
    /// (key, label)
    pub endpoints: Vec<(String, String)>,
}

fn title_case(s: &str) -> String {
    let dashed = jsre!(r"[-_]+").replace_all(s, " ");
    let spaced = jsre!(r" ?\/ ?").replace_all(&dashed, " / ");
    let mut chars = spaced.chars();
    match chars.next() {
        // `^.` without the u flag is one UTF-16 unit, and half a pair has no upper case
        Some(c) if c.len_utf16() == 1 && !matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') => c.to_uppercase().chain(chars).collect(),
        _ => spaced.into_owned(),
    }
}

/// One process per resource group, built from the merged items; never stored.
pub fn auto_processes(items: &[&Obj], translate: &dyn Translate) -> Vec<AutoProcess> {
    // route order: the order of the routes in the code (file, then line), not alphabetical
    let places: Vec<Option<(Vec<u16>, f64)>> = items
        .iter()
        .map(|i| list(i, "evidence").first().and_then(Value::as_object).map(|e| (text(e, "file").unwrap_or("").encode_utf16().collect(), number(e, "line").unwrap_or(0.0))))
        .collect();
    let order = super::tim_sort::js_order(items.len(), |a, b| match (&places[a], &places[b]) {
        (Some(x), Some(y)) => {
            if x.0 == y.0 {
                x.1 < y.1
            } else {
                x.0 < y.0
            }
        }
        _ => false,
    });
    let ordered: Vec<&Obj> = order.into_iter().map(|i| items[i]).collect();
    let unit = |i: &Obj| text(i, "unit").unwrap_or("").to_owned();
    let resource = |i: &Obj| text(i, "resource").filter(|r| !r.is_empty()).map(str::to_owned);
    let is_file = |i: &Obj| is_static_file_route(text(i, "method"), text(i, "path"));
    // labels are per unit: two services may both have an «admin»
    let mut in_unit: HashMap<String, Vec<&str>> = HashMap::new();
    for i in &ordered {
        if text(i, "kind") == Some("endpoint")
            && !is_file(i)
            && let Some(r) = text(i, "resource").filter(|r| !r.is_empty())
        {
            in_unit.entry(unit(i)).or_default().push(r);
        }
    }
    let labels: HashMap<String, HashMap<&str, String>> = in_unit.into_iter().map(|(u, keys)| (u, resource_labels(keys))).collect();

    let mut out: Vec<AutoProcess> = Vec::new();
    let mut by_group: HashMap<String, usize> = HashMap::new();
    let mut ai_names: HashMap<String, String> = HashMap::new();
    for item in ordered.iter().copied() {
        if text(item, "kind") != Some("endpoint") {
            continue;
        }
        let key = text(item, "key").unwrap_or("").to_owned();
        let route = js::take(js::trim(&format!("{} {}", text(item, "method").unwrap_or(""), text(item, "path").unwrap_or(""))), 80);
        let unit = unit(item);
        let prefix = if unit.is_empty() { String::new() } else { format!("{unit}-") };
        let suffix = if unit.is_empty() { String::new() } else { format!(" ({unit})") };
        if is_file(item) {
            let group = if unit.is_empty() { "\0files".to_owned() } else { format!("{unit}/\0files") };
            let at = *by_group.entry(group).or_insert_with(|| {
                let name = format!("{}{suffix}", translate.t("structure.logic.siteFiles", &[]));
                out.push(AutoProcess { id: js::take(&format!("auto-{prefix}site-files"), 60), name, endpoints: Vec::new() });
                out.len() - 1
            });
            out[at].endpoints.push((key, route));
            continue;
        }
        let Some(resource) = resource(item) else { continue };
        // in a multi-unit project every unit has its own processes
        let group = if unit.is_empty() { resource.clone() } else { format!("{unit}/{resource}") };
        let label = labels.get(&unit).and_then(|l| l.get(resource.as_str())).map_or(resource.as_str(), String::as_str);
        let group_ai = flag(item, "groupAi");
        let at = *by_group.entry(group).or_insert_with(|| {
            // an agent's group is named as written; a path segment is made readable
            let shown = if group_ai { label.to_owned() } else { title_case(label) };
            let slug_part = if jsre!(r"^[a-z0-9/_-]+$", "i").is_match(&resource) { resource.replace('/', "-") } else { id_of_key(&resource) };
            out.push(AutoProcess { id: js::take(&format!("auto-{prefix}{slug_part}"), 60), name: js::take(&format!("{shown}{suffix}"), 80), endpoints: Vec::new() });
            out.len() - 1
        });
        if group_ai {
            ai_names.insert(out[at].id.clone(), out[at].name.clone());
        }
        out[at].endpoints.push((key, route));
    }
    // an agent's groups read in name order, path-made ones in id order
    let sort_key = |p: &AutoProcess| ai_names.get(&p.id).unwrap_or(&p.id).clone();
    js_sort(out, |a, b| {
        if ai_names.contains_key(&a.id) || ai_names.contains_key(&b.id) {
            locale_compare(&sort_key(a), &sort_key(b)) == Ordering::Less
        } else {
            cmp_utf16(&a.id, &b.id) == Ordering::Less
        }
    })
}

struct Def<'a> {
    id: &'a str,
    name: &'a str,
    summary: &'a str,
    source: &'a str,
    hidden: bool,
    endpoints: Vec<EndpointRef>,
}

fn endpoint_refs(p: &Obj) -> Vec<EndpointRef> {
    objects(p, "endpoints").map(|e| EndpointRef { reference: text(e, "ref").unwrap_or("").to_owned(), label: text(e, "label").map(str::to_owned) }).collect()
}

fn stored_def(p: &Obj) -> Def<'_> {
    Def {
        id: text(p, "id").unwrap_or(""),
        name: text(p, "ownerName").filter(|n| !n.is_empty()).or_else(|| text(p, "name")).unwrap_or(""),
        summary: text(p, "summary").unwrap_or(""),
        source: text(p, "source").unwrap_or(""),
        hidden: flag(p, "hidden"),
        endpoints: endpoint_refs(p),
    }
}

fn auto_def<'a>(id: &'a str, name: &'a str, endpoints: &[(String, String)]) -> Def<'a> {
    Def { id, name, summary: "", source: "auto", hidden: false, endpoints: endpoints.iter().map(|(k, l)| EndpointRef { reference: k.clone(), label: Some(l.clone()) }).collect() }
}

const COUNTS: [&str; 3] = ["ok", "planned", "attention"];

fn count_messages(items: &[Value], counts: &mut [u64; 3]) -> u64 {
    let mut n = 0;
    for it in items.iter().filter_map(Value::as_object) {
        if text(it, "t") == Some("msg") {
            if text(it, "kind") != Some("return")
                && let Some(i) = COUNTS.iter().position(|s| Some(*s) == text(it, "status"))
            {
                n += 1;
                counts[i] += 1;
            }
        } else {
            n += count_messages(list(it, "items"), counts) + count_messages(list(it, "else"), counts);
        }
    }
    n
}

/// Of the endpoints of a process: (status, in code).
fn process_status(statuses: &[(&str, bool)]) -> &'static str {
    if statuses.iter().all(|s| !s.1) {
        "draft"
    } else if statuses.iter().any(|s| s.0 == "diverged") {
        "diverged"
    } else if statuses.iter().any(|s| s.0 == "in_work" || !s.1) {
        "in_work"
    } else if statuses.iter().any(|s| s.0 == "found") {
        "found"
    } else {
        "live"
    }
}

fn headline(counts: &[u64; 3], steps: u64, t: &dyn Translate) -> String {
    let [ok, planned, attention] = *counts;
    if steps == 0 {
        t.t("structure.logic.headline.empty", &[])
    } else if attention > 0 {
        t.t("structure.logic.headline.attention", &[("count", attention)])
    } else if planned > 0 && ok == 0 {
        t.t("structure.logic.headline.planned", &[("count", planned)])
    } else if planned > 0 {
        t.t("structure.logic.headline.mixed", &[("count", steps), ("planned", planned)])
    } else {
        t.t("structure.logic.headline.allOk", &[("count", steps)])
    }
}

fn app_lane(app: &Obj) -> Actor {
    let key = text(app, "key").unwrap_or("");
    Actor { id: key.to_owned(), kind: "client", label: short(text(app, "name").unwrap_or(""), 60), reference: Some(key.to_owned()) }
}

fn actor_order(kind: &str) -> u8 {
    match kind {
        "client" => 0,
        "api" => 1,
        "db" => 2,
        "external" => 3,
        "queue" => 4,
        _ => 5,
    }
}

/// Client calls by endpoint key, and the apps.
struct Calls<'a> {
    by_endpoint: HashMap<&'a str, Vec<(usize, &'a str)>>,
    apps: HashMap<&'a str, &'a Obj>,
}

impl<'a> Calls<'a> {
    fn new(logic: Option<&'a Obj>) -> Calls<'a> {
        let mut by_endpoint: HashMap<&str, Vec<(usize, &str)>> = HashMap::new();
        for (i, c) in logic.into_iter().flat_map(|l| objects(l, "clientCalls")).enumerate() {
            if let Some(e) = text(c, "endpoint").filter(|e| !e.is_empty()) {
                by_endpoint.entry(e).or_default().push((i, text(c, "app").unwrap_or("")));
            }
        }
        let mut apps = HashMap::new();
        for a in logic.into_iter().flat_map(|l| objects(l, "apps")) {
            apps.entry(text(a, "key").unwrap_or("")).or_insert(a);
        }
        Calls { by_endpoint, apps }
    }
}

/// One process as the swimlane model.
fn view_of_process(def: &Def, look: &Lookup, calls: &Calls, now: f64, t: &dyn Translate) -> Obj {
    let mut state = SeqState { t, process_id: def.id, flow_key: String::new(), status: "ok", actors: Vec::new(), actor_at: HashMap::new(), n: 0, client_id: "client".to_owned(), by_key: look.by_key() };
    let mut resolved_endpoints: Vec<Value> = Vec::new();
    let mut items: Vec<Value> = Vec::new();
    let mut used: Vec<(&str, bool)> = Vec::new();

    // client lanes: one per app that calls any of the endpoints, else a single «Клиент»
    let resolved: Vec<Option<String>> = def.endpoints.iter().map(|e| look.endpoints.resolve(&e.reference)).collect();
    let keys: HashSet<&str> = resolved.iter().flatten().map(String::as_str).collect();
    let mut calling: Vec<(usize, &str)> = keys.iter().filter_map(|k| calls.by_endpoint.get(k)).flatten().copied().collect();
    calling.sort_unstable_by_key(|c| c.0);
    let mut lane_apps: Vec<&Obj> = Vec::new();
    let mut lane_keys: HashSet<&str> = HashSet::new();
    for (_, app) in calling {
        if let Some(node) = calls.apps.get(app)
            && lane_keys.insert(app)
        {
            lane_apps.push(node);
        }
    }
    let first_lane = match lane_apps.first() {
        None => {
            state.set_actor(Actor { id: "client".into(), kind: "client", label: t.t("structure.logic.actor.client", &[]), reference: None });
            "client".to_owned()
        }
        Some(first) => {
            for app in &lane_apps {
                state.set_actor(app_lane(app));
            }
            text(first, "key").unwrap_or("").to_owned()
        }
    };
    state.set_actor(Actor { id: "api".into(), kind: "api", label: t.t("structure.logic.actor.api", &[]), reference: None });

    for (e, key) in def.endpoints.iter().zip(&resolved) {
        let item = key.as_deref().and_then(|k| look.by_key().get(k)).copied();
        let (Some(key), Some(item)) = (key.as_deref(), item) else {
            resolved_endpoints.push(obj! { "key": e.reference.as_str(), "label": e.label.as_deref().unwrap_or(&e.reference), "status": "draft", "resolved": false }.into());
            continue;
        };
        let route = format!("{} {}", text(item, "method").unwrap_or(""), text(item, "path").unwrap_or(""));
        let label = e.label.as_deref().filter(|l| !l.is_empty()).or_else(|| text(item, "summary").filter(|s| !s.is_empty())).unwrap_or_else(|| js::trim(&route));
        let label = js::trim(label);
        let status = text(item, "status").unwrap_or("");
        resolved_endpoints.push(obj! { "key": key, "label": label, "status": status, "resolved": true }.into());
        used.push((status, flag(item, "inCode")));
        let flow = build_flow_view(look, key, now);
        state.flow_key = key.to_owned();
        state.status = owner_status(status);
        state.client_id = calls
            .by_endpoint
            .get(key)
            .and_then(|c| c.iter().find(|(_, app)| lane_keys.contains(app)))
            .map_or_else(|| first_lane.clone(), |(_, app)| (*app).to_owned());
        let id = id_of_key(&format!("{}|{key}|request", def.id));
        let mut request = obj! { "t": "msg", "id": id, "from": state.client_id.as_str(), "to": "api", "kind": "request", "label": short(label, 60), "confidence": "exact", "status": state.status };
        request.insert("ref".into(), obj! { "flowKey": key, "stepId": "" }.into());
        items.push(request.into());
        let steps = list(&flow, "steps");
        seq_steps(steps, &mut state, &mut items, false);
        if !flag(&flow, "hasCode") && !steps.iter().any(|s| s.get("kind").and_then(Value::as_str) == Some("respond")) {
            let id = id_of_key(&format!("{}|{key}|reply", def.id));
            items.push(obj! { "t": "msg", "id": id, "from": "api", "to": state.client_id.as_str(), "kind": "return", "label": "", "confidence": "exact", "status": state.status, "dashed": true }.into());
        }
    }

    let mut counts = [0u64; 3];
    let steps = count_messages(&items, &mut counts);
    let status = process_status(&used);
    let mut actors = state.actors;
    actors.sort_by_key(|a| actor_order(a.kind));
    let actors: Vec<Value> = actors
        .into_iter()
        .map(|a| {
            let mut o = obj! { "id": a.id, "kind": a.kind, "label": a.label };
            if let Some(r) = a.reference {
                o.insert("ref".into(), r.into());
            }
            o.into()
        })
        .collect();
    obj! {
        "id": def.id, "name": def.name, "summary": def.summary, "source": def.source, "described": def.source != "auto",
        "status": status, "ownerStatus": owner_status(status), "hidden": def.hidden, "stepCount": steps,
        "counts": obj! { "ok": counts[0], "planned": counts[1], "attention": counts[2] },
        "headline": headline(&counts, steps, t), "actors": actors, "items": items, "endpoints": resolved_endpoints,
    }
}

/// Stored processes first, then the auto ones: all of them when nothing is stored, otherwise only a «Не вошло в
/// процессы» bucket with the endpoints no stored process holds. Hidden ones are included, flagged.
pub fn build_process_views(look: &Lookup, processes: Option<&Obj>, now: f64, t: &dyn Translate) -> Vec<Value> {
    let calls = Calls::new(look.logic);
    let stored: Vec<&Obj> = processes.into_iter().flat_map(|p| objects(p, "processes")).collect();
    let mut out: Vec<Obj> = stored.iter().map(|p| view_of_process(&stored_def(p), look, &calls, now, t)).collect();
    let autos = auto_processes(&look.items, t);
    if stored.is_empty() {
        for a in &autos {
            out.push(view_of_process(&auto_def(&a.id, &a.name, &a.endpoints), look, &calls, now, t));
        }
    } else {
        let held: HashSet<&str> = out.iter().flat_map(|p| objects(p, "endpoints")).filter(|e| flag(e, "resolved")).filter_map(|e| text(e, "key")).collect();
        let rest: Vec<(String, String)> = autos.iter().flat_map(|a| &a.endpoints).filter(|e| !held.contains(e.0.as_str())).cloned().collect();
        if !rest.is_empty() {
            let name = t.t("structure.logic.rest", &[]);
            out.push(view_of_process(&auto_def("auto-rest", &name, &rest), look, &calls, now, t));
        }
    }
    out.into_iter().map(Value::Object).collect()
}

/// An auto process as the row an owner's rename or hide promotes it to.
pub struct Seed {
    pub name: String,
    pub summary: String,
    pub endpoints: Vec<EndpointRef>,
}

pub fn auto_seed(items: &[Value], id: &str, t: &dyn Translate) -> Option<Seed> {
    let items: Vec<&Obj> = items.iter().filter_map(Value::as_object).collect();
    let a = auto_processes(&items, t).into_iter().find(|p| p.id == id)?;
    Some(Seed { name: a.name, summary: String::new(), endpoints: a.endpoints.into_iter().map(|(k, l)| EndpointRef { reference: k, label: Some(l) }).collect() })
}

// ---- the stored state (`structure.processes.v1`); the caller writes it back ----
fn endpoints_json(endpoints: &[EndpointRef]) -> Value {
    endpoints
        .iter()
        .take(LIMIT_PROCESS_ENDPOINTS)
        .map(|e| {
            let mut o = obj! { "ref": e.reference.as_str() };
            if let Some(l) = &e.label {
                o.insert("label".into(), l.as_str().into());
            }
            Value::Object(o)
        })
        .collect::<Vec<_>>()
        .into()
}

fn rows(state: &mut Obj) -> &mut Vec<Value> {
    let slot = state.entry("processes").or_insert_with(|| Value::Array(Vec::new()));
    if !slot.is_array() {
        *slot = Value::Array(Vec::new());
    }
    match slot {
        Value::Array(a) => a,
        _ => unreachable!("set to an array above"),
    }
}

fn check_limit(state: &Obj) -> Result<(), String> {
    let n = list(state, "processes").len();
    if n > LIMIT_PROCESSES { Err(format!("there would be {n} processes (max {LIMIT_PROCESSES})")) } else { Ok(()) }
}

fn position(state: &Obj, id: &str) -> Option<usize> {
    list(state, "processes").iter().position(|p| p.get("id").and_then(Value::as_str) == Some(id))
}

pub struct Upsert {
    pub id: String,
    pub name: String,
    pub summary: Option<String>,
    /// Already resolved endpoint references.
    pub endpoints: Vec<EndpointRef>,
}

/// The agent's (or owner's) upsert; returns (created, the stored row). `state` is as `shapes::load_processes` gave it.
pub fn upsert_process(state: &mut Obj, input: &Upsert, source: &str, now: f64) -> Result<(bool, Obj), String> {
    let index = position(state, &input.id);
    let old = index.and_then(|i| list(state, "processes")[i].as_object());
    let owned = |k: &str| old.and_then(|o| text(o, k));
    let owner = owned("source") == Some("owner");
    let name = if owner && source == "ai" { owned("name").unwrap_or("") } else { &input.name };
    let mut next = obj! {
        "id": input.id.as_str(), "name": name,
        "summary": js::trim(input.summary.as_deref().or_else(|| owned("summary")).unwrap_or("")),
        "source": if owner { "owner" } else { source },
        "endpoints": endpoints_json(&input.endpoints),
    };
    if let Some(n) = owned("ownerName").filter(|n| !n.is_empty()) {
        next.insert("ownerName".into(), n.into());
    }
    if old.is_some_and(|o| flag(o, "hidden")) {
        next.insert("hidden".into(), true.into());
    }
    next.insert("rev".into(), js::num(old.and_then(|o| number(o, "rev")).unwrap_or(0.0) + 1.0));
    next.insert("updatedAt".into(), js::num(now));
    let created = old.is_none();
    match index {
        Some(i) => rows(state)[i] = Value::Object(next.clone()),
        None => rows(state).push(Value::Object(next.clone())),
    }
    state.insert("updatedAt".into(), js::num(now));
    check_limit(state)?;
    Ok((created, next))
}

#[derive(Debug, PartialEq)]
pub enum Removal {
    Removed,
    Missing,
    /// An owner's process; an agent cannot remove it.
    Owner,
}

pub fn remove_process(state: &mut Obj, id: &str, by_agent: bool, now: f64) -> Result<Removal, String> {
    let Some(old) = position(state, id).and_then(|i| list(state, "processes")[i].as_object()) else { return Ok(Removal::Missing) };
    if by_agent && (text(old, "source") == Some("owner") || text(old, "ownerName").is_some_and(|n| !n.is_empty())) {
        return Ok(Removal::Owner);
    }
    rows(state).retain(|p| p.get("id").and_then(Value::as_str) != Some(id));
    state.insert("updatedAt".into(), js::num(now));
    check_limit(state)?;
    Ok(Removal::Removed)
}

/// The owner renames (`owner_name`) or hides a process; an auto process has no row and is promoted from `seed`.
pub fn owner_edit_process(state: &mut Obj, id: &str, owner_name: Option<&str>, hidden: Option<bool>, seed: Option<&Seed>, now: f64) -> Result<bool, String> {
    let index = match position(state, id) {
        Some(i) => i,
        None => {
            let Some(seed) = seed else { return Ok(false) };
            let row = obj! { "id": id, "name": js::js_take(&seed.name, 80), "summary": js::js_take(&seed.summary, 240), "source": "owner", "endpoints": endpoints_json(&seed.endpoints), "rev": 1, "updatedAt": js::num(now) };
            rows(state).push(row.into());
            list(state, "processes").len() - 1
        }
    };
    if let Some(row) = rows(state).get_mut(index).and_then(Value::as_object_mut) {
        let rev = number(row, "rev").unwrap_or(0.0);
        if let Some(n) = owner_name {
            row.insert("ownerName".into(), js::js_take(js::trim(n), 80).into());
        }
        match hidden {
            Some(true) => {
                row.insert("hidden".into(), true.into());
            }
            // `hidden: false` drops the key
            Some(false) => row.retain(|k, _| k != "hidden"),
            None => {}
        }
        row.insert("rev".into(), js::num(rev + 1.0));
        row.insert("updatedAt".into(), js::num(now));
    }
    state.insert("updatedAt".into(), js::num(now));
    check_limit(state)?;
    Ok(true)
}

/// The counts `attachLogicSummary` shows.
pub fn count_auto(items: &[Value]) -> usize {
    let items: Vec<&Obj> = items.iter().filter_map(Value::as_object).collect();
    auto_processes(&items, &super::i18n::KeyTranslate).len()
}
