//! `merge.ts`: the project's own services, their counts and the links between them.
use super::{flag, number, object, text};
use crate::js::cmp_utf16;
use crate::jsre;
use crate::keys::parse_key;
use crate::obj;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

type Obj = Map<String, Value>;

/// Detected units first, then the ones the plan declared, then stubs for units that items name. Root first, then by dir.
pub fn collect_units(detected: &[Value], planned: &[Value], views: &[Obj]) -> Vec<Obj> {
    let mut out: Vec<Obj> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    let key_of = |u: &Obj| text(u, "key").unwrap_or("").to_owned();
    for u in detected.iter().filter_map(Value::as_object) {
        match at.get(&key_of(u)) {
            Some(&i) => out[i] = u.clone(),
            None => {
                at.insert(key_of(u), out.len());
                out.push(u.clone());
            }
        }
    }
    for u in planned.iter().filter_map(Value::as_object) {
        at.entry(key_of(u)).or_insert_with(|| {
            out.push(u.clone());
            out.len() - 1
        });
    }
    for v in views {
        let Some(unit) = text(v, "unit").filter(|u| jsre!(r"^[a-z0-9][a-z0-9-]*$").is_match(u)) else { continue };
        at.entry(unit.to_owned()).or_insert_with(|| {
            out.push(obj! { "key": unit, "name": unit, "dir": "", "runtime": "other", "stacks": Vec::<Value>::new(), "recognised": false, "source": "plan" });
            out.len() - 1
        });
    }
    let dir = |u: &Obj| text(u, "dir").unwrap_or("").to_owned();
    out.sort_by(|a, b| {
        let root = |u: &Obj| text(u, "source") == Some("root");
        root(b)
            .cmp(&root(a))
            .then_with(|| dir(a).is_empty().cmp(&dir(b).is_empty()))
            .then_with(|| cmp_utf16(&dir(a), &dir(b)))
            .then_with(|| cmp_utf16(text(a, "key").unwrap_or(""), text(b, "key").unwrap_or("")))
    });
    out
}

#[derive(Default)]
struct Counts<'a> {
    endpoints: usize,
    tables: usize,
    queues: HashSet<&'a str>,
    external: HashSet<&'a str>,
}

struct Agg<'a> {
    to: &'a str,
    relation: &'a str,
    count: usize,
    likely: bool,
}

/// Queues in the order first seen, each with its units and whether every link of that unit is only likely.
#[derive(Default)]
struct Ends<'a> {
    order: Vec<(&'a str, Vec<(&'a str, bool)>)>,
    at: HashMap<&'a str, usize>,
}

impl<'a> Ends<'a> {
    fn note(&mut self, queue: &'a str, unit: &'a str, likely: bool) {
        let i = *self.at.entry(queue).or_insert_with(|| {
            self.order.push((queue, Vec::new()));
            self.order.len() - 1
        });
        let units = &mut self.order[i].1;
        match units.iter_mut().find(|(u, _)| *u == unit) {
            Some(slot) => slot.1 = slot.1 && likely,
            None => units.push((unit, likely)),
        }
    }

    fn of(&self, queue: &str) -> &[(&'a str, bool)] {
        self.at.get(queue).map_or(&[], |&i| self.order[i].1.as_slice())
    }
}

/// Counts and the links between units, from the merged items (code and plan alike).
pub fn build_unit_views(units: &[Obj], items: &[Obj]) -> Vec<Value> {
    let by_key: HashMap<&str, &Obj> = items.iter().map(|i| (text(i, "key").unwrap_or(""), i)).collect();
    let unit_of = |key: &'_ str| -> Option<String> {
        parse_key(key).unit.or_else(|| by_key.get(key).and_then(|v| text(v, "unit"))).map(str::to_owned)
    };
    let mut counts: HashMap<&str, Counts> = units.iter().map(|u| (text(u, "key").unwrap_or(""), Counts::default())).collect();
    for v in items {
        let Some(c) = text(v, "unit").filter(|u| !u.is_empty()).and_then(|u| counts.get_mut(u)) else { continue };
        match text(v, "kind") {
            Some("endpoint") => c.endpoints += 1,
            Some("table") => c.tables += 1,
            _ => {}
        }
    }
    // the unit of every link end, owned once so the aggregates can borrow it
    let ends: Vec<(Option<String>, Option<String>)> = items
        .iter()
        .map(|v| {
            let end = |k: &str| {
                if text(v, "kind") != Some("link") {
                    return None;
                }
                object(v, "details").and_then(|d| text(d, k)).filter(|s| !s.is_empty()).and_then(&unit_of).filter(|u| !u.is_empty())
            };
            (end("from"), end("to"))
        })
        .collect();
    let mut agg: HashMap<&str, Vec<Agg>> = HashMap::new();
    let mut publishers = Ends::default();
    let mut consumers = Ends::default();
    for (v, (from_unit, to_unit)) in items.iter().zip(&ends) {
        if text(v, "kind") != Some("link") {
            continue;
        }
        let Some(d) = object(v, "details") else { continue };
        let filled = |k: &str| text(d, k).filter(|s| !s.is_empty());
        let (Some(_), Some(to), Some(relation)) = (filled("from"), filled("to"), filled("relation")) else { continue };
        let Some(fu) = from_unit.as_deref() else { continue };
        let likely = flag(v, "likely") || number(d, "confidence").is_some_and(|c| c < 1.0);
        let target = by_key.get(to).and_then(|t| text(t, "kind"));
        if let Some(c) = counts.get_mut(fu) {
            if (relation == "publishes" || relation == "consumes") && target == Some("queue") {
                c.queues.insert(to);
            }
            if relation == "calls" && target == Some("service") {
                c.external.insert(to);
            }
        }
        if relation == "publishes" && target == Some("queue") {
            publishers.note(to, fu, likely);
        }
        if relation == "consumes" && target == Some("queue") {
            consumers.note(to, fu, likely);
        }
        if let Some(tu) = to_unit.as_deref().filter(|tu| *tu != fu) {
            add(&mut agg, fu, tu, relation, likely);
        }
    }
    for (queue, pubs) in &publishers.order {
        for (p, pl) in pubs {
            for (c, cl) in consumers.of(queue) {
                if p != c {
                    add(&mut agg, p, c, "publishes", *pl || *cl);
                }
            }
        }
    }
    units
        .iter()
        .map(|u| {
            let key = text(u, "key").unwrap_or("");
            let c = &counts[key];
            let mut links: Vec<&Agg> = agg.get(key).map(|l| l.iter().collect()).unwrap_or_default();
            links.sort_by(|a, b| cmp_utf16(a.to, b.to).then_with(|| cmp_utf16(a.relation, b.relation)));
            let links: Vec<Value> = links.into_iter().map(|a| obj! { "to": a.to, "relation": a.relation, "count": a.count, "likely": a.likely }.into()).collect();
            let mut out = u.clone();
            out.insert("counts".into(), obj! { "endpoints": c.endpoints, "tables": c.tables, "queues": c.queues.len(), "external": c.external.len() }.into());
            out.insert("links".into(), links.into());
            Value::Object(out)
        })
        .collect()
}

fn add<'a>(agg: &mut HashMap<&'a str, Vec<Agg<'a>>>, from: &'a str, to: &'a str, relation: &'a str, likely: bool) {
    let list = agg.entry(from).or_default();
    match list.iter_mut().find(|a| a.to == to && a.relation == relation) {
        Some(a) => {
            a.count += 1;
            a.likely = a.likely && likely;
        }
        None => list.push(Agg { to, relation, count: 1, likely }),
    }
}
