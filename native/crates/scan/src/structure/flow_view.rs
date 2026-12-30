//! `merge-logic.ts` `buildFlowView`: a code flow with the agent's notes and extra steps spliced in.
use super::merge::STALE_MS;
use super::refs::{Endpoints, owner_status};
use super::{flag, list, number, object, objects, text};
use crate::js;
use crate::obj;
use serde_json::{Map, Value};
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};

type Obj = Map<String, Value>;

/// Visits every step, calls, transactions and branches included.
pub fn each_step<'a>(steps: &'a [Value], f: &mut impl FnMut(&'a Obj)) {
    for s in steps.iter().filter_map(Value::as_object) {
        f(s);
        match text(s, "kind") {
            Some("call" | "tx") => each_step(list(s, "steps"), f),
            Some("branch") => {
                each_step(list(s, "then"), f);
                each_step(list(s, "else"), f);
            }
            _ => {}
        }
    }
}

/// What the view builders read many times over: items and flows by key, the endpoint index.
pub struct Lookup<'a> {
    pub items: Vec<&'a Obj>,
    /// Only the process views look up cards of every kind.
    by_key: OnceCell<HashMap<&'a str, &'a Obj>>,
    pub endpoints: Endpoints<'a>,
    endpoint_by_key: HashMap<&'a str, &'a Obj>,
    pub logic: Option<&'a Obj>,
    flows: HashMap<&'a str, &'a Obj>,
    pub notes: Option<&'a Obj>,
}

impl<'a> Lookup<'a> {
    /// `items` of the merged view.
    pub fn new(items: &'a [Value], logic: Option<&'a Obj>, notes: Option<&'a Obj>) -> Lookup<'a> {
        let items: Vec<&Obj> = items.iter().filter_map(Value::as_object).collect();
        let mut endpoint_by_key = HashMap::new();
        for i in items.iter().filter(|i| text(i, "kind") == Some("endpoint")) {
            endpoint_by_key.entry(text(i, "key").unwrap_or("")).or_insert(*i);
        }
        let mut flows = HashMap::new();
        for f in logic.into_iter().flat_map(|l| objects(l, "flows")) {
            flows.entry(text(f, "key").unwrap_or("")).or_insert(f);
        }
        Lookup {
            by_key: OnceCell::new(),
            endpoints: Endpoints::new(items.iter().copied()),
            endpoint_by_key,
            logic,
            flows,
            notes,
            items,
        }
    }

    /// Every item by key; a repeated key keeps the last one.
    pub fn by_key(&self) -> &HashMap<&'a str, &'a Obj> {
        self.by_key.get_or_init(|| self.items.iter().map(|i| (text(i, "key").unwrap_or(""), *i)).collect())
    }

    fn flow_notes(&self, key: &str) -> Option<&'a Obj> {
        self.notes.and_then(|n| object(n, "flows")).and_then(|f| object(f, key))
    }
}

fn note_json(note: &Obj) -> Value {
    obj! { "text": text(note, "text").unwrap_or(""), "source": "ai" }.into()
}

struct ToView<'a> {
    notes: Option<&'a Obj>,
    seen: HashSet<&'a str>,
    described: usize,
}

impl<'a> ToView<'a> {
    fn step(&mut self, s: &'a Obj) -> Value {
        let id = text(s, "id").unwrap_or("");
        self.seen.insert(id);
        let kind = text(s, "kind").unwrap_or("");
        let mut v = Obj::with_capacity(s.len() + 1);
        for (k, value) in s {
            let child = matches!((kind, k.as_str()), ("call" | "tx", "steps") | ("branch", "then" | "else"));
            // the children are rebuilt below; the key keeps its place
            let value = if child { Value::Null } else { value.clone() };
            v.insert(k.clone(), value);
        }
        if let Some(note) = self.notes.and_then(|n| object(n, id)) {
            v.insert("note".into(), note_json(note));
            self.described += 1;
        }
        for key in ["steps", "then", "else"] {
            if matches!((kind, key), ("call" | "tx", "steps") | ("branch", "then" | "else"))
                && let Some(Value::Array(children)) = s.get(key)
            {
                let children: Vec<Value> = children.iter().filter_map(Value::as_object).map(|c| self.step(c)).collect();
                v.insert(key.into(), children.into());
            }
        }
        Value::Object(v)
    }
}

/// The fields an extra step of this kind gets so that it reads like a code step.
fn extra_defaults(out: &mut Obj, kind: &str, words: &str) {
    let fields = match kind {
        "input" => obj! { "place": "body" },
        "db" => obj! { "op": "raw", "tables": Vec::<Value>::new() },
        "call" => {
            let short = js::js_take(words, 60);
            obj! { "fn": if short.is_empty() { "call" } else { short }, "file": "", "line": 1, "steps": Vec::<Value>::new() }
        }
        "external" => obj! { "service": "", "client": "other", "hostKnown": false },
        "publish" | "consume" => obj! { "queue": "" },
        "respond" => obj! { "statuses": Vec::<Value>::new() },
        "throw" => obj! { "exit": obj! { "status": Value::Null, "errorKind": "unknown" } },
        "note" => obj! { "text": words },
        _ => Obj::new(),
    };
    out.extend(fields);
}

fn flow_stats(flow: Option<&Obj>, described: usize) -> Value {
    let mut read: HashSet<&str> = HashSet::new();
    let mut written: HashSet<&str> = HashSet::new();
    let (mut steps, mut external) = (0usize, 0usize);
    if let Some(flow) = flow {
        each_step(list(flow, "steps"), &mut |s| {
            steps += 1;
            match text(s, "kind") {
                Some("external") => external += 1,
                Some("db") => {
                    let reading = matches!(text(s, "op"), Some("select" | "query"));
                    let tables = list(s, "tables").iter().filter_map(Value::as_str);
                    if reading { read.extend(tables) } else { written.extend(tables) }
                    read.extend(list(s, "joins").iter().filter_map(Value::as_str));
                }
                _ => {}
            }
        });
    }
    let exits = flow.map_or(0, |f| list(f, "outcomes").len());
    obj! { "steps": steps, "exits": exits, "external": external, "tablesRead": read.len(), "tablesWritten": written.len(), "described": described }.into()
}

/// `buildFlowView(view, logic, notes, key, now)`
pub fn build_flow_view(look: &Lookup, key: &str, now: f64) -> Obj {
    let resolved = look.endpoints.resolve(key).unwrap_or_else(|| key.to_owned());
    let item = look.endpoint_by_key.get(resolved.as_str());
    let status = item.and_then(|i| text(i, "status")).unwrap_or("found").to_owned();
    let flow = look.flows.get(resolved.as_str()).copied();
    let flow_notes = look.flow_notes(&resolved);
    let notes = flow_notes.and_then(|n| object(n, "notes"));
    let mut to_view = ToView { notes, seen: HashSet::new(), described: 0 };
    let mut steps: Vec<Value> = flow.into_iter().flat_map(|f| objects(f, "steps")).map(|s| to_view.step(s)).collect();

    // extra steps: spliced after their top-level step; a missing anchor goes last and counts as orphaned
    let mut orphaned = 0usize;
    let id_of = |v: &Value| v.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
    let mut top_ids: HashSet<String> = steps.iter().map(id_of).collect();
    for e in flow_notes.into_iter().flat_map(|n| objects(n, "extra")) {
        let id = text(e, "id").unwrap_or("");
        let words = text(e, "text").unwrap_or("");
        let kind = text(e, "kind").unwrap_or("");
        let mut extra = obj! {
            "id": id, "kind": kind, "label": js::js_take(words, 160),
            "evidence": e.get("evidence").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| Value::Array(Vec::new())),
            "confidence": "ai",
        };
        if flag(e, "planned") {
            extra.insert("planned".into(), true.into());
        }
        extra.insert("note".into(), obj! { "text": words, "source": "ai" }.into());
        extra_defaults(&mut extra, kind, words);
        to_view.seen.insert(id);
        to_view.described += 1;
        let extra = Value::Object(extra);
        match text(e, "after") {
            None => steps.insert(0, extra),
            Some(after) if top_ids.contains(after) => {
                let at = steps.iter().position(|s| s.get("id").and_then(Value::as_str) == Some(after)).map_or(0, |i| i + 1);
                steps.insert(at, extra);
            }
            Some(_) => {
                steps.push(extra);
                orphaned += 1;
            }
        }
        top_ids.insert(id.to_owned());
    }
    let orphaned_notes = orphaned + notes.map_or(0, |n| n.keys().filter(|id| !to_view.seen.contains(id.as_str())).count());
    let extracted_at = look.logic.and_then(|l| l.get("extractedAt")).filter(|v| !v.is_null()).cloned();
    obj! {
        "key": resolved.as_str(),
        "endpointStatus": status.as_str(),
        "ownerStatus": owner_status(&status),
        "steps": steps,
        "outcomes": flow.and_then(|f| f.get("outcomes")).cloned().unwrap_or_else(|| Value::Array(Vec::new())),
        "stats": flow_stats(flow, to_view.described),
        "hasCode": flow.is_some(),
        "truncated": flow.is_some_and(|f| flag(f, "truncated")),
        "inexact": flow.is_some_and(|f| flag(f, "inexact")),
        "extractedAt": extracted_at,
        "stale": look.logic.is_none_or(|l| now - number(l, "extractedAt").unwrap_or(f64::NAN) > STALE_MS),
        "orphanedNotes": orphaned_notes,
    }
}
