//! `extract/logic-graph.ts`: the map. Flows and client calls aggregated into app/endpoint/module/table/service/queue
//! nodes and labelled edges.
use super::flow::ConsumerFlowInfo;
use super::ordered::Ordered;
use crate::js::{self, Obj, str_of};
use crate::keys::{LOGIC_MAP_EDGES, LOGIC_MAP_NODES, id_of_key, queue_key};
use crate::{jsre, obj};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub struct GraphInput<'a> {
    pub flows: &'a [Obj],
    /// endpoint key -> repo-relative file of its handler
    pub handler_files: &'a HashMap<String, String>,
    pub apps: &'a [Obj],
    pub client_calls: &'a [Obj],
    pub consumers: &'a [ConsumerFlowInfo],
}

pub struct Graph {
    pub modules: Vec<Obj>,
    pub edges: Vec<Obj>,
    pub truncated: bool,
}

pub fn module_key(file: &str) -> String {
    format!("module:{}", jsre!(r"\.[^./]+$").replace(file, ""))
}

#[derive(Default)]
struct Builder {
    modules: Ordered<Obj>,
    edges: Ordered<Obj>,
    truncated: bool,
}

impl Builder {
    fn module(&mut self, file: &str) -> String {
        let key = module_key(file);
        if !self.modules.contains(&key) && self.modules.len() < LOGIC_MAP_NODES {
            let slash = file.rfind('/');
            let tail = slash.map_or(file, |s| &file[s + 1..]);
            let base = jsre!(r"\.[^.]+$").replace(tail, "");
            let mut node = obj! { "key": key.clone(), "kind": "module", "label": js::take(&base, 160) };
            if let Some(s) = slash.filter(|&s| s > 0) {
                node.insert("group".into(), js::take(&file[..s], 120).into());
            }
            node.insert("file".into(), js::take(file, 500).into());
            self.modules.insert(&key, node);
        }
        key
    }

    fn edge(&mut self, from: &str, to: &str, relation: &str, evidence: Option<&Value>, confidence: &str) {
        let k = format!("{from}>{relation}>{to}");
        if let Some(hit) = self.edges.get_mut(&k) {
            if let Some(c) = hit.get("count").and_then(Value::as_u64) {
                hit.insert("count".into(), (c + 1).into());
            }
            if let Some(e) = evidence
                && let Some(Value::Array(list)) = hit.get_mut("evidence")
                && list.len() < 3
            {
                list.push(e.clone());
            }
            if confidence == "inexact" {
                hit.insert("confidence".into(), "inexact".into());
            }
            return;
        }
        if self.edges.len() >= LOGIC_MAP_EDGES {
            self.truncated = true;
            return;
        }
        let list: Vec<&Value> = evidence.into_iter().collect();
        let edge = obj! { "id": id_of_key(&k), "from": from, "to": to, "relation": relation, "count": 1, "evidence": json!(list), "confidence": confidence };
        self.edges.insert(&k, edge);
    }

    fn walk(&mut self, steps: &[Value], owner: &str, cur_file: &str) {
        let list = |s: &Obj, k: &str| -> Vec<String> { s.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default() };
        for s in steps.iter().filter_map(Value::as_object) {
            let ev = s.get("evidence").and_then(|e| e.get(0));
            let confidence = str_of(s, "confidence");
            let children = |k: &str| s.get(k).and_then(Value::as_array).map_or(&[] as &[Value], Vec::as_slice);
            match str_of(s, "kind") {
                "call" => {
                    let file = str_of(s, "file");
                    if file != cur_file {
                        let m = self.module(file);
                        self.edge(owner, &m, "calls", ev, confidence);
                        self.walk(children("steps"), &m, file);
                    } else {
                        self.walk(children("steps"), owner, cur_file);
                    }
                }
                "db" => {
                    let op = str_of(s, "op");
                    let rel = if op == "select" || op == "query" { "reads" } else { "writes" };
                    for t in list(s, "tables") {
                        self.edge(owner, &t, rel, ev, confidence);
                    }
                    for j in list(s, "joins") {
                        self.edge(owner, &j, "reads", ev, confidence);
                    }
                }
                "external" => self.edge(owner, str_of(s, "service"), "calls", ev, confidence),
                "publish" => self.edge(owner, str_of(s, "queue"), "publishes", ev, confidence),
                "tx" => self.walk(children("steps"), owner, cur_file),
                "branch" => {
                    self.walk(children("then"), owner, cur_file);
                    self.walk(children("else"), owner, cur_file);
                }
                _ => {}
            }
        }
    }
}

pub fn build_logic_graph(input: &GraphInput) -> Graph {
    let mut b = Builder::default();
    for flow in input.flows {
        let steps = flow.get("steps").and_then(Value::as_array).map_or(&[] as &[Value], Vec::as_slice);
        let Some(entry) = flow.get("entry").and_then(Value::as_object) else { continue };
        if str_of(entry, "kind") == "endpoint" {
            let endpoint = str_of(entry, "endpoint");
            if let Some(file) = input.handler_files.get(endpoint).filter(|f| !f.is_empty()) {
                b.walk(steps, endpoint, file);
            }
        } else {
            let queue = str_of(entry, "queue");
            let c = input.consumers.iter().find(|x| queue_key(&x.name) == queue || x.queue == queue);
            if let Some(file) = c.map(|c| c.fn_file.as_deref().unwrap_or(&c.file)).filter(|f| !f.is_empty()) {
                let m = b.module(file);
                b.walk(steps, &m, file);
            }
        }
    }
    for c in input.consumers {
        let file = c.fn_file.as_deref().unwrap_or(&c.file);
        let m = b.module(file);
        b.edge(&c.queue, &m, "consumes", Some(&json!({ "file": c.file, "line": c.line })), "exact");
    }
    let app_keys: HashSet<&str> = input.apps.iter().map(|a| str_of(a, "key")).collect();
    for call in input.client_calls {
        let (app, endpoint) = (str_of(call, "app"), str_of(call, "endpoint"));
        if !endpoint.is_empty() && app_keys.contains(app) {
            b.edge(app, endpoint, "requests", call.get("evidence").and_then(|e| e.get(0)), "exact");
        }
    }
    let mut modules: Vec<Obj> = input
        .apps
        .iter()
        .map(|a| obj! { "key": str_of(a, "key"), "kind": "app", "label": js::take(str_of(a, "name"), 160), "group": js::take(str_of(a, "dir"), 120) })
        .collect();
    modules.extend(b.modules.into_values());
    modules.truncate(LOGIC_MAP_NODES);
    Graph { modules, edges: b.edges.into_values(), truncated: b.truncated }
}
