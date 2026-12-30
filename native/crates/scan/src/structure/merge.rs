//! `merge.ts` `mergeStructure`: plan + code -> the view the tab shows. No I/O and no clock (the caller passes `now`).
use super::matching::{CodeKeys, PlanRef, compare_details, is_unavailable_warning, match_plan_to_code, primary_unit_of, unit_of_item};
use super::refs::{STATUSES, resource_labels};
use super::resources::{ResourceItem, assign_resources};
use super::units::{build_unit_views, collect_units};
use super::{flag, list, number, object, objects, text};
use crate::groups::{GroupMatchItem, GroupMatcher, GroupsState, ai_groups_info, pick_group_set};
use crate::js::{self, cmp_utf16};
use crate::keys::{LIMIT_NAME, id_of_key, link_key, parse_key, unit_node_key};
use crate::obj;
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

type Obj = Map<String, Value>;

pub const CLAIM_TTL_MS: f64 = 6.0 * 3_600_000.0;
pub const STALE_MS: f64 = 15.0 * 60_000.0;

/// The stored layers, as the loaders of `shapes` return them.
#[derive(Default)]
pub struct MergeInput<'a> {
    pub plan: Option<&'a Obj>,
    pub main: Option<&'a Obj>,
    pub overlays: Vec<&'a Obj>,
    pub reported: Option<&'a Obj>,
    pub claims: Option<&'a Obj>,
    pub groups: Option<&'a GroupsState>,
    pub now: f64,
}

struct Code<'a> {
    item: &'a Obj,
    likely: bool,
}

struct LinkView {
    view: Obj,
    from: String,
    to: String,
}

fn kind_order(kind: &str) -> u8 {
    match kind {
        "endpoint" => 0,
        "table" => 1,
        "service" => 2,
        "queue" => 3,
        _ => 4,
    }
}

/// Inserts the value only when there is one: `undefined` is left out of the JSON.
fn put(out: &mut Obj, key: &str, value: Option<&Value>) {
    if let Some(v) = value {
        out.insert(key.into(), v.clone());
    }
}

/// `a ?? b` over object fields.
fn either<'a>(a: Option<&'a Obj>, b: &'a Obj, key: &str) -> Option<&'a Value> {
    a.and_then(|a| a.get(key)).filter(|v| !v.is_null()).or_else(|| b.get(key))
}

fn label_of(view: &Obj) -> String {
    if text(view, "kind") == Some("endpoint") {
        js::trim(&format!("{} {}", text(view, "method").unwrap_or(""), text(view, "path").unwrap_or(""))).to_owned()
    } else {
        text(view, "name").unwrap_or("").to_owned()
    }
}

/// The object `{...plan, ...code}`.
fn merge_details(plan: Option<&Obj>, code: Option<&Obj>) -> Obj {
    let mut out = plan.cloned().unwrap_or_default();
    for (k, v) in code.into_iter().flatten() {
        out.insert(k.clone(), v.clone());
    }
    out
}

struct Card<'a> {
    key: &'a str,
    kind: &'a str,
    status: &'a str,
    name: &'a str,
    method: Option<&'a Value>,
    path: Option<&'a Value>,
    summary: &'a str,
    planned: bool,
    in_code: bool,
    likely: bool,
    plan_state: Option<&'a str>,
    evidence: Value,
    diff: Vec<Value>,
    details: Obj,
}

impl Card<'_> {
    fn into_obj(self, unit_first: Option<&str>) -> Obj {
        let mut o = Obj::new();
        if let Some(unit) = unit_first {
            o.insert("unit".into(), unit.into());
        }
        o.insert("id".into(), id_of_key(self.key).into());
        o.insert("key".into(), self.key.into());
        o.insert("kind".into(), self.kind.into());
        o.insert("status".into(), self.status.into());
        o.insert("name".into(), self.name.into());
        put(&mut o, "method", self.method);
        put(&mut o, "path", self.path);
        o.insert("summary".into(), self.summary.into());
        o.insert("resource".into(), Value::Null);
        o.insert("planned".into(), self.planned.into());
        o.insert("inCode".into(), self.in_code.into());
        o.insert("likely".into(), self.likely.into());
        o.insert("planState".into(), self.plan_state.into());
        o.insert("evidence".into(), self.evidence);
        o.insert("diff".into(), Value::Array(self.diff));
        o.insert("details".into(), Value::Object(self.details));
        o.insert("editable".into(), false.into());
        o
    }
}

fn evidence_of(item: Option<&Obj>) -> Value {
    item.and_then(|i| i.get("evidence")).filter(|v| !v.is_null()).cloned().unwrap_or_else(|| Value::Array(Vec::new()))
}

/// The merged view without `enabled` (and without the logic summary).
pub fn merge_structure(input: &MergeInput) -> Obj {
    let MergeInput { plan, main, reported, now, .. } = *input;
    let claim_keys: HashSet<&str> = input.claims.into_iter().flat_map(|c| objects(c, "claims")).filter(|c| now - number(c, "at").unwrap_or(f64::NAN) < CLAIM_TTL_MS).filter_map(|c| text(c, "key")).collect();

    // code layer: extractor items win over reported ones with the same key
    let mut code: Vec<Code> = Vec::new();
    let mut code_at: HashMap<&str, usize> = HashMap::new();
    for item in main.into_iter().flat_map(|m| objects(m, "items")) {
        let entry = Code { item, likely: text(item, "confidence") == Some("likely") };
        match code_at.get(text(item, "key").unwrap_or("")) {
            Some(&i) => code[i] = entry,
            None => {
                code_at.insert(text(item, "key").unwrap_or(""), code.len());
                code.push(entry);
            }
        }
    }
    for item in reported.into_iter().flat_map(|r| objects(r, "items")) {
        code_at.entry(text(item, "key").unwrap_or("")).or_insert_with(|| {
            code.push(Code { item, likely: true });
            code.len() - 1
        });
    }

    let plan_nodes: Vec<&Obj> = plan.into_iter().flat_map(|p| objects(p, "nodes")).collect();
    let node_items: Vec<&Obj> = code.iter().map(|c| c.item).filter(|i| text(i, "kind") != Some("link")).collect();
    let main_units = main.map_or(&[][..], |m| list(m, "units"));
    let primary = primary_unit_of(main_units, node_items.iter().copied());
    let code_keys = CodeKeys::new(node_items.iter().map(|i| text(i, "key").unwrap_or("")));
    let matches = match_plan_to_code(&plan_nodes.iter().map(|n| PlanRef::from_node(n)).collect::<Vec<_>>(), &code_keys, primary.as_deref());
    let matched_code: HashSet<&str> = matches.values().copied().collect();

    // overlays turn plan-only cards into in_work (never live/found)
    let mut overlay_touched: HashSet<&str> = HashSet::new();
    let plan_only: Vec<PlanRef> = plan_nodes.iter().filter(|n| !matches.contains_key(text(n, "key").unwrap_or(""))).map(|n| PlanRef::from_node(n)).collect();
    if !plan_only.is_empty() {
        for overlay in &input.overlays {
            let keys = CodeKeys::new(objects(overlay, "items").filter(|i| text(i, "kind") != Some("link")).map(|i| text(i, "key").unwrap_or("")));
            let primary = primary_unit_of(list(overlay, "units"), objects(overlay, "items"));
            for key in match_plan_to_code(&plan_only, &keys, primary.as_deref()).into_keys() {
                if let Some(node) = plan_only.iter().find(|n| n.key == key) {
                    overlay_touched.insert(node.key);
                }
            }
        }
    }

    let approved_rev = plan.and_then(|p| number(p, "approvedRev"));
    let plan_state = |rev: f64| if approved_rev.is_some_and(|a| rev <= a) { "approved" } else { "proposed" };

    let mut views: Vec<Obj> = Vec::new();
    let mut alias: HashMap<&str, &str> = HashMap::new(); // plan key -> view key
    let mut node_view_keys: HashSet<String> = HashSet::new();
    let mut explicit_resource: HashMap<&str, &str> = HashMap::new();
    let claimed = |keys: &[&str]| keys.iter().any(|k| claim_keys.contains(k));

    for &node in &plan_nodes {
        let node_key = text(node, "key").unwrap_or("");
        let code_key = matches.get(node_key).copied().filter(|k| !k.is_empty());
        let entry = code_key.and_then(|k| code_at.get(k)).map(|&i| &code[i]);
        let key = matches.get(node_key).copied().unwrap_or(node_key);
        alias.insert(node_key, key);
        node_view_keys.insert(key.to_owned());
        if let Some(r) = text(node, "resource").filter(|r| !r.is_empty()) {
            explicit_resource.insert(key, r);
        }
        let unit = either(Some(node), entry.map_or(node, |e| e.item), "unit").and_then(Value::as_str).or_else(|| parse_key(key).unit);
        let kind = text(node, "kind").unwrap_or("");
        let diff = entry.map(|e| compare_details(kind, object(node, "details"), object(e.item, "details"))).unwrap_or_default();
        let status = match entry {
            None if claimed(&[node_key]) || overlay_touched.contains(node_key) => "in_work",
            None => "draft",
            Some(_) if claimed(&[key, node_key]) => "in_work",
            Some(_) if diff.iter().any(|d| d.get("kind").and_then(Value::as_str) != Some("extra_in_code")) => "diverged",
            Some(_) => "live",
        };
        let item = entry.map(|e| e.item);
        let summary = item.and_then(|i| text(i, "summary")).filter(|s| !s.is_empty()).or_else(|| text(node, "summary")).unwrap_or("");
        let mut view = Card {
            key,
            kind,
            status,
            name: item.and_then(|i| text(i, "name")).or_else(|| text(node, "name")).unwrap_or(""),
            method: either(item, node, "method"),
            path: either(item, node, "path"),
            summary,
            planned: true,
            in_code: entry.is_some(),
            likely: entry.is_some_and(|e| e.likely),
            plan_state: Some(plan_state(number(node, "rev").unwrap_or(f64::NAN))),
            evidence: evidence_of(item),
            diff,
            details: merge_details(object(node, "details"), item.and_then(|i| object(i, "details"))),
        }
        .into_obj(None);
        if let Some(u) = unit.filter(|u| !u.is_empty()) {
            view.insert("unit".into(), u.into());
        }
        views.push(view);
    }
    // with no plan at all, what the code holds is simply the working backend; only a project that has a plan marks code
    // outside it as «Найдено в коде»
    let code_only_status = if plan.is_some() && !plan_nodes.is_empty() { "found" } else { "live" };
    for Code { item, likely } in &code {
        let item: &Obj = item;
        let key = text(item, "key").unwrap_or("");
        if text(item, "kind") == Some("link") || matched_code.contains(key) {
            continue;
        }
        node_view_keys.insert(key.to_owned());
        let unit = unit_of_item(item).filter(|u| !u.is_empty());
        let view = Card {
            key,
            kind: text(item, "kind").unwrap_or(""),
            status: if claimed(&[key]) { "in_work" } else { code_only_status },
            name: text(item, "name").unwrap_or(""),
            method: item.get("method"),
            path: item.get("path"),
            summary: text(item, "summary").unwrap_or(""),
            planned: false,
            in_code: true,
            likely: *likely,
            plan_state: None,
            evidence: evidence_of(Some(item)),
            diff: Vec::new(),
            details: object(item, "details").cloned().unwrap_or_default(),
        }
        .into_obj(unit);
        views.push(view);
    }

    // the project's own services: detected ones, declared by the plan, and any unit an item names
    let unit_list = collect_units(main_units, plan.map_or(&[][..], |p| list(p, "units")), &views);
    let unit_names: HashMap<&str, &str> = unit_list.iter().map(|u| (text(u, "key").unwrap_or(""), text(u, "name").unwrap_or(""))).collect();
    for u in &unit_list {
        node_view_keys.insert(unit_node_key(text(u, "key").unwrap_or("")));
    }

    // links
    let by_key: HashMap<&str, &Obj> = views.iter().map(|v| (text(v, "key").unwrap_or(""), v)).collect();
    let link_ends = |from: &str, to: &str, relation: &str| {
        let f = alias.get(from).copied().unwrap_or(from).to_owned();
        let t = alias.get(to).copied().unwrap_or(to).to_owned();
        let key = link_key(&f, relation, &t);
        (f, t, key)
    };
    let name_of = |key: &str| {
        let unit = parse_key(key).unit.filter(|u| !u.is_empty() && key.starts_with("unit:"));
        unit.and_then(|u| unit_names.get(u).copied()).unwrap_or(key).to_owned()
    };
    let link_name = |f: &str, relation: &str, t: &str| {
        let end = |k: &str| by_key.get(k).map_or_else(|| name_of(k), |v| label_of(v));
        js::take(&format!("{} {relation} {}", end(f), end(t)), LIMIT_NAME)
    };
    let link_card = |key: &str, status: &str, name: String, summary: &str, planned: bool, in_code: bool, likely: bool, state: Option<&str>, evidence: Value, details: Obj| {
        let mut o = obj! { "id": id_of_key(key), "key": key, "kind": "link", "status": status, "name": name, "summary": summary };
        o.insert("resource".into(), Value::Null);
        o.insert("planned".into(), planned.into());
        o.insert("inCode".into(), in_code.into());
        o.insert("likely".into(), likely.into());
        o.insert("planState".into(), state.into());
        o.insert("evidence".into(), evidence);
        o.insert("diff".into(), Value::Array(Vec::new()));
        o.insert("details".into(), Value::Object(details));
        o.insert("editable".into(), false.into());
        o
    };
    let mut links: Vec<LinkView> = Vec::new();
    let mut link_at: HashMap<String, usize> = HashMap::new();
    for link in plan.into_iter().flat_map(|p| objects(p, "links")) {
        let (from, to, relation) = (text(link, "from").unwrap_or(""), text(link, "to").unwrap_or(""), text(link, "relation").unwrap_or(""));
        let (f, t, key) = link_ends(from, to, relation);
        let touched = claimed(&[&f, &t, from, to]) || overlay_touched.contains(from) || overlay_touched.contains(to);
        let details = obj! { "from": f.as_str(), "to": t.as_str(), "relation": relation };
        let view = link_card(
            &key,
            if touched { "in_work" } else { "draft" },
            link_name(&f, relation, &t),
            text(link, "summary").unwrap_or(""),
            true,
            false,
            false,
            Some(plan_state(number(link, "rev").unwrap_or(f64::NAN))),
            Value::Array(Vec::new()),
            details,
        );
        let entry = LinkView { view, from: f, to: t };
        match link_at.get(&key) {
            Some(&i) => links[i] = entry,
            None => {
                link_at.insert(key, links.len());
                links.push(entry);
            }
        }
    }
    for Code { item, likely } in &code {
        if text(item, "kind") != Some("link") {
            continue;
        }
        let Some(d) = object(item, "details") else { continue };
        let filled = |k: &str| text(d, k).filter(|s| !s.is_empty());
        let (Some(from), Some(to), Some(relation)) = (filled("from"), filled("to"), filled("relation")) else { continue };
        let (f, t, key) = link_ends(from, to, relation);
        if let Some(&i) = link_at.get(&key) {
            let view = &mut links[i].view;
            view.insert("status".into(), "live".into());
            view.insert("inCode".into(), true.into());
            view.insert("likely".into(), (*likely).into());
            view.insert("evidence".into(), evidence_of(Some(item)));
            if let (Some(c), Some(Value::Object(details))) = (d.get("confidence"), view.get_mut("details")) {
                details.insert("confidence".into(), c.clone());
            }
        } else {
            let mut details = d.clone();
            details.insert("from".into(), f.as_str().into());
            details.insert("to".into(), t.as_str().into());
            let view = link_card(&key, code_only_status, link_name(&f, relation, &t), text(item, "summary").unwrap_or(""), false, true, *likely, None, evidence_of(Some(item)), details);
            link_at.insert(key, links.len());
            links.push(LinkView { view, from: f, to: t });
        }
    }
    let unit_of_node: HashMap<&str, Option<&str>> = by_key.iter().map(|(k, v)| (*k, text(v, "unit"))).collect();
    for l in &mut links {
        if !node_view_keys.contains(&l.from) || !node_view_keys.contains(&l.to) {
            l.view.insert("dangling".into(), true.into());
        }
    }
    // the unit of a link is the unit of its "from" end
    for l in &mut links {
        if let Some(unit) = parse_key(&l.from).unit.or_else(|| unit_of_node.get(l.from.as_str()).copied().flatten()).filter(|u| !u.is_empty()) {
            l.view.insert("unit".into(), unit.into());
        }
    }

    // resources: the deployment prefix is computed per unit (each backend has its own prefix)
    let mut groups: Vec<(Option<String>, Vec<ResourceItem>)> = Vec::new();
    let mut group_add = |unit: Option<&str>, item: ResourceItem| match groups.iter_mut().find(|(u, _)| u.as_deref() == unit) {
        Some((_, list)) => list.push(item),
        None => groups.push((unit.map(str::to_owned), vec![item])),
    };
    let owned = |v: &Obj, k: &str| text(v, k).map(str::to_owned);
    for v in &views {
        let key = text(v, "key").unwrap_or("");
        group_add(
            text(v, "unit"),
            ResourceItem {
                key: key.to_owned(),
                kind: text(v, "kind").unwrap_or("").to_owned(),
                name: text(v, "name").unwrap_or("").to_owned(),
                path: owned(v, "path"),
                method: owned(v, "method"),
                resource: explicit_resource.get(key).map(|r| (*r).to_owned()),
                from: None,
            },
        );
    }
    for l in &links {
        group_add(
            text(&l.view, "unit"),
            ResourceItem { key: text(&l.view, "key").unwrap_or("").to_owned(), kind: "link".to_owned(), name: text(&l.view, "name").unwrap_or("").to_owned(), path: None, method: None, resource: None, from: Some(l.from.clone()) },
        );
    }
    let mut resource_map: HashMap<String, Option<String>> = HashMap::new();
    let mut ai_grouped: HashSet<String> = HashSet::new();
    for (unit, items) in &groups {
        let mut resolved = assign_resources(items);
        // an agent's groups replace the URL grouping of this unit; what no group takes stays without a resource
        if let Some(set) = pick_group_set(input.groups, unit.as_deref(), unit_list.len()) {
            let matcher = GroupMatcher::new(set);
            for it in items.iter().filter(|i| i.kind != "link") {
                let item = GroupMatchItem { key: &it.key, kind: &it.kind, name: &it.name, path: it.path.as_deref(), method: it.method.as_deref() };
                resolved.insert(it.key.clone(), matcher.group_of(&item).map(str::to_owned));
            }
            for it in items.iter().filter(|i| i.kind == "link") {
                let resource = it.from.as_ref().filter(|f| !f.is_empty()).and_then(|f| resolved.get(f).cloned().flatten());
                resolved.insert(it.key.clone(), resource);
            }
            for it in items {
                if resolved.get(&it.key).and_then(Option::as_ref).is_some_and(|r| !r.is_empty()) {
                    ai_grouped.insert(it.key.clone());
                }
            }
        }
        resource_map.extend(resolved);
    }
    let mut all: Vec<Obj> = views;
    all.extend(links.into_iter().map(|l| l.view));
    for v in &mut all {
        let key = text(v, "key").unwrap_or("").to_owned();
        v.insert("resource".into(), resource_map.get(&key).cloned().flatten().into());
        if ai_grouped.contains(&key) {
            v.insert("groupAi".into(), true.into());
        }
    }

    sort_items(&mut all);

    let mut counts = [0usize; 5];
    let mut resource_counts: Vec<(String, usize)> = Vec::new();
    let mut resource_at: HashMap<String, usize> = HashMap::new();
    for v in &all {
        if let Some(i) = STATUSES.iter().position(|s| Some(*s) == text(v, "status")) {
            counts[i] += 1;
        }
        if let Some(r) = text(v, "resource").filter(|r| !r.is_empty()) {
            let i = *resource_at.entry(r.to_owned()).or_insert_with(|| {
                resource_counts.push((r.to_owned(), 0));
                resource_counts.len() - 1
            });
            resource_counts[i].1 += 1;
        }
    }
    let labels = resource_labels(resource_counts.iter().map(|(k, _)| k.as_str()));
    // cards = nodes; the links ride along with the approval
    let pending = plan.map_or(0, |p| {
        let approved = number(p, "approvedRev");
        objects(p, "nodes").filter(|c| approved.is_none_or(|a| number(c, "rev").is_some_and(|r| r > a))).count()
    });
    let plan_field = |key: &str| plan.and_then(|p| p.get(key)).filter(|v| !v.is_null()).cloned();
    let warnings = main.map_or(&[][..], |m| list(m, "warnings"));
    let extracted_at = main.and_then(|m| m.get("extractedAt")).cloned();

    let mut out = Obj::new();
    out.insert(
        "plan".into(),
        obj! { "exists": plan.is_some(), "rev": plan_field("rev").unwrap_or_else(|| 0.into()), "approvedRev": plan_field("approvedRev"), "approvedAt": plan_field("approvedAt"), "pendingCount": pending }.into(),
    );
    out.insert(
        "code".into(),
        obj! {
            "hasSnapshot": main.is_some(),
            "extractedAt": extracted_at,
            "stale": main.is_none_or(|m| now - number(m, "extractedAt").unwrap_or(f64::NAN) > STALE_MS),
            "stacks": main.and_then(|m| m.get("stacks")).cloned().unwrap_or_else(|| Value::Array(Vec::new())),
            "exact": main.is_some() && !warnings.iter().any(|w| w.as_str().is_some_and(is_unavailable_warning)),
            "truncated": main.is_some_and(|m| flag(m, "truncated")),
            "warnings": warnings.to_vec(),
        }
        .into(),
    );
    out.insert("counts".into(), Value::Object(STATUSES.iter().zip(counts).map(|(s, n)| ((*s).to_owned(), n.into())).collect()));
    if let Some(info) = ai_groups_info(input.groups) {
        out.insert("aiGroups".into(), obj! { "groups": info.groups, "setAt": js::num(info.set_at), "rev": info.rev, "units": info.units }.into());
    }
    let mut sorted_resources: Vec<&(String, usize)> = resource_counts.iter().collect();
    sorted_resources.sort_by(|a, b| cmp_utf16(&a.0, &b.0));
    let resources: Vec<Value> = sorted_resources
        .into_iter()
        .map(|(key, count)| obj! { "key": key.as_str(), "label": labels.get(key.as_str()).map_or(key.as_str(), String::as_str), "count": *count }.into())
        .collect();
    out.insert("resources".into(), resources.into());
    let copies = main.map_or(&[][..], |m| list(m, "copies"));
    let unit_views = (!unit_list.is_empty()).then(|| build_unit_views(&unit_list, &all));
    out.insert("items".into(), Value::Array(all.into_iter().map(Value::Object).collect()));
    if let Some(units) = unit_views {
        out.insert("units".into(), units.into());
    }
    if unit_list.len() > 1 && !copies.is_empty() {
        out.insert("copies".into(), copies.to_vec().into());
    }
    out
}

struct SortKey {
    resource: Option<Vec<u16>>,
    kind: u8,
    name: Vec<u16>,
    method: Vec<u16>,
    key: Vec<u16>,
}

fn sort_items(all: &mut Vec<Obj>) {
    let units = |s: &str| s.encode_utf16().collect::<Vec<u16>>();
    let mut keyed: Vec<(SortKey, Obj)> = std::mem::take(all)
        .into_iter()
        .map(|v| {
            let key = SortKey {
                resource: text(&v, "resource").map(units),
                kind: kind_order(text(&v, "kind").unwrap_or("")),
                name: units(text(&v, "path").or_else(|| text(&v, "name")).unwrap_or("")),
                method: units(text(&v, "method").unwrap_or("")),
                key: units(text(&v, "key").unwrap_or("")),
            };
            (key, v)
        })
        .collect();
    keyed.sort_by(|(a, _), (b, _)| {
        let resource = match (&a.resource, &b.resource) {
            (None, None) => Ordering::Equal,
            (None, _) => Ordering::Greater,
            (_, None) => Ordering::Less,
            (Some(x), Some(y)) => x.cmp(y),
        };
        resource.then_with(|| a.kind.cmp(&b.kind)).then_with(|| a.name.cmp(&b.name)).then_with(|| a.method.cmp(&b.method)).then_with(|| a.key.cmp(&b.key))
    });
    *all = keyed.into_iter().map(|(_, v)| v).collect();
}
