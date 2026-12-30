//! `merge-logic.ts`: the map and the logic summary on the main view.
use super::flow_view::each_step;
use super::processes::count_auto;
use super::sequence::short;
use super::{flag, list, object, objects, text};
use crate::js;
use crate::keys::parse_key;
use crate::obj;
use serde_json::{Map, Value};
use std::collections::HashMap;

type Obj = Map<String, Value>;

/// `key.replace(/^[a-z]+:/, "")`
fn without_prefix(key: &str) -> &str {
    let n = key.bytes().take_while(u8::is_ascii_lowercase).count();
    if n > 0 && key.as_bytes().get(n) == Some(&b':') { &key[n + 1..] } else { key }
}

pub fn empty_map() -> Obj {
    obj! { "nodes": Vec::<Value>::new(), "edges": Vec::<Value>::new(), "apps": Vec::<Value>::new(), "unmatchedClientCalls": 0, "truncated": false }
}

/// `buildMapModel(view, logic)`: `view` is the merged view.
pub fn build_map_model(view: &Obj, logic: Option<&Obj>) -> Obj {
    let Some(logic) = logic else { return empty_map() };
    let by_key: HashMap<&str, &Obj> = objects(view, "items").map(|i| (text(i, "key").unwrap_or(""), i)).collect();
    let mut units: HashMap<&str, &Obj> = HashMap::new();
    for u in objects(view, "units") {
        units.entry(text(u, "key").unwrap_or("")).or_insert(u);
    }
    let mut nodes: Vec<Value> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for m in list(logic, "modules") {
        let key = m.get("key").and_then(Value::as_str).unwrap_or("");
        match at.get(key) {
            Some(&i) => nodes[i] = m.clone(),
            None => {
                at.insert(key.to_owned(), nodes.len());
                nodes.push(m.clone());
            }
        }
    }
    let mut touch = |key: &str| {
        if at.contains_key(key) {
            return;
        }
        let it = by_key.get(key);
        let node = if let Some(unit_key) = key.strip_prefix("unit:") {
            // a whole own service (unit) is shown as a service node named after it
            let name = units.get(unit_key).and_then(|u| text(u, "name")).unwrap_or(unit_key);
            obj! { "key": key, "kind": "service", "label": short(name, 160) }
        } else {
            let rest = parse_key(key).rest;
            let Some(kind) = ["endpoint", "table", "service", "queue"].into_iter().find(|k| key.strip_prefix(k).is_some_and(|r| r.starts_with(':'))) else { return };
            let label = if kind == "endpoint" {
                let (method, path) = rest.split_once(' ').unwrap_or((rest, ""));
                format!("{} {}", it.and_then(|i| text(i, "method")).unwrap_or(method), it.and_then(|i| text(i, "path")).unwrap_or(path))
            } else {
                it.and_then(|i| text(i, "name")).unwrap_or_else(|| without_prefix(key)).to_owned()
            };
            let mut node = obj! { "key": key, "kind": kind, "label": short(&label, 160) };
            if let Some(group) = it.and_then(|i| text(i, "resource")).filter(|r| !r.is_empty()) {
                node.insert("group".into(), js::js_take(group, 120).into());
            }
            node
        };
        at.insert(key.to_owned(), nodes.len());
        nodes.push(node.into());
    };
    for e in objects(logic, "edges") {
        touch(text(e, "from").unwrap_or(""));
        touch(text(e, "to").unwrap_or(""));
    }
    let unmatched = objects(logic, "clientCalls").filter(|c| c.get("endpoint") == Some(&Value::Null)).count();
    obj! { "nodes": nodes, "edges": list(logic, "edges").to_vec(), "apps": list(logic, "apps").to_vec(), "unmatchedClientCalls": unmatched, "truncated": flag(logic, "truncated") }
}

/// `attachLogicSummary`: a `flow` summary on every endpoint that has one and the `logic` block at the end.
pub fn attach_logic_summary(view: &mut Obj, logic: Option<&Obj>, notes: Option<&Obj>, processes: Option<&Obj>) {
    let mut flows: HashMap<&str, &Obj> = HashMap::new();
    for f in logic.into_iter().flat_map(|l| objects(l, "flows")) {
        flows.insert(text(f, "key").unwrap_or(""), f);
    }
    let notes = notes.and_then(|n| object(n, "flows"));
    if let Some(Value::Array(items)) = view.get_mut("items") {
        for item in items.iter_mut().filter_map(Value::as_object_mut) {
            if text(item, "kind") != Some("endpoint") {
                continue;
            }
            let Some(flow) = flows.get(text(item, "key").unwrap_or("")) else { continue };
            let flow_notes = notes.and_then(|n| object(n, text(item, "key").unwrap_or("")));
            let written = flow_notes.and_then(|n| object(n, "notes"));
            let (mut steps, mut described) = (0usize, 0usize);
            each_step(list(flow, "steps"), &mut |s| {
                steps += 1;
                if written.is_some_and(|w| w.contains_key(text(s, "id").unwrap_or(""))) {
                    described += 1;
                }
            });
            described += flow_notes.map_or(0, |n| list(n, "extra").len());
            let summary = obj! { "steps": steps, "exits": list(flow, "outcomes").len(), "described": described };
            item.insert("flow".into(), summary.into());
        }
    }
    let stored = processes.map_or(0, |p| list(p, "processes").len());
    let autos = if stored == 0 { count_auto(list(view, "items")) } else { 0 };
    let summary = obj! {
        "hasLogic": logic.is_some(), "flows": logic.map_or(0, |l| list(l, "flows").len()), "apps": logic.map_or(0, |l| list(l, "apps").len()),
        "processes": stored + autos, "autoProcesses": stored == 0 && autos > 0,
    };
    view.insert("logic".into(), summary.into());
}
