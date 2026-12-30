//! `merge.ts`: which code item a plan card means, the primary unit, and what differs between the two.
use super::refs::EndpointKey;
use super::{flag, list, number, objects, text};
use crate::js;
use crate::jsre;
use crate::keys::{base_key, parse_key};
use crate::obj;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

pub struct PlanRef<'a> {
    pub key: &'a str,
    pub kind: &'a str,
    pub bound_to: Option<&'a str>,
}

impl<'a> PlanRef<'a> {
    pub fn from_node(node: &'a Map<String, Value>) -> PlanRef<'a> {
        PlanRef { key: text(node, "key").unwrap_or(""), kind: text(node, "kind").unwrap_or(""), bound_to: text(node, "boundTo") }
    }
}

/// The code side, prepared once: overlays and the main snapshot are each matched against it.
pub struct CodeKeys<'a> {
    set: HashSet<&'a str>,
    /// plain key -> keys in code order
    plain: HashMap<String, Vec<(&'a str, Option<&'a str>)>>,
    endpoints: HashMap<&'a str, Vec<(&'a str, EndpointKey<'a>)>>,
}

impl<'a> CodeKeys<'a> {
    /// `keys` of the items that are not links, in order.
    pub fn new(keys: impl IntoIterator<Item = &'a str>) -> CodeKeys<'a> {
        let mut out = CodeKeys { set: HashSet::new(), plain: HashMap::new(), endpoints: HashMap::new() };
        for key in keys {
            if !out.set.insert(key) {
                continue;
            }
            out.plain.entry(base_key(key)).or_default().push((key, parse_key(key).unit));
            if let Some(e) = EndpointKey::parse(key) {
                out.endpoints.entry(e.method).or_default().push((key, e));
            }
        }
        out
    }
}

/// plan key -> code key: boundTo, equal key, the same plain key in a compatible unit, unique endpoint suffix.
pub fn match_plan_to_code<'a>(plan: &[PlanRef<'a>], code: &CodeKeys<'a>, primary: Option<&str>) -> HashMap<&'a str, &'a str> {
    let primary = primary.filter(|p| !p.is_empty());
    let mut result: HashMap<&str, &str> = HashMap::new();
    let mut used: HashSet<&str> = HashSet::new();
    fn take<'a>(result: &mut HashMap<&'a str, &'a str>, used: &mut HashSet<&'a str>, plan: &'a str, code: &'a str) {
        result.insert(plan, code);
        used.insert(code);
    }
    for node in plan {
        if let Some(bound) = node.bound_to.filter(|b| !b.is_empty() && code.set.contains(b) && !used.contains(b)) {
            take(&mut result, &mut used, node.key, bound);
        }
    }
    for node in plan {
        if !result.contains_key(node.key) && code.set.contains(node.key) && !used.contains(node.key) {
            // the code key is the same text as the plan key
            take(&mut result, &mut used, node.key, node.key);
        }
    }
    for node in plan {
        if result.contains_key(node.key) {
            continue;
        }
        let unit = parse_key(node.key).unit;
        let same: Vec<(&str, Option<&str>)> = code
            .plain
            .get(&base_key(node.key))
            .map(|c| c.iter().filter(|(k, u)| !used.contains(k) && (unit.is_none() || u.is_none() || unit == *u)).copied().collect())
            .unwrap_or_default();
        match same.as_slice() {
            [one] => take(&mut result, &mut used, node.key, one.0),
            [_, _, ..] if unit.is_none() => {
                // a card that names no unit meets the same thing in several units: it means the primary one
                let mut in_primary = same.iter().filter(|(_, u)| primary.is_some() && *u == primary);
                if let (Some(one), None) = (in_primary.next(), in_primary.next()) {
                    take(&mut result, &mut used, node.key, one.0);
                }
            }
            _ => {}
        }
    }
    for node in plan {
        if result.contains_key(node.key) || node.kind != "endpoint" {
            continue;
        }
        let Some(wanted) = EndpointKey::parse(node.key) else { continue };
        let candidates: Vec<(&str, Option<&str>)> = code.endpoints.get(wanted.method).map(|c| c.iter().filter(|(k, e)| !used.contains(k) && wanted.matches(e)).map(|(k, e)| (*k, e.unit)).collect()).unwrap_or_default();
        match candidates.as_slice() {
            [one] => take(&mut result, &mut used, node.key, one.0),
            [_, _, ..] if parse_key(node.key).unit.is_none() && primary.is_some() => {
                let mut in_primary = candidates.iter().filter(|(_, u)| *u == primary);
                if let (Some(one), None) = (in_primary.next(), in_primary.next()) {
                    take(&mut result, &mut used, node.key, one.0);
                }
            }
            _ => {}
        }
    }
    result
}

/// `item.unit ?? unitOfKey(item.key)`
pub fn unit_of_item(item: &Map<String, Value>) -> Option<&str> {
    match item.get("unit").filter(|v| !v.is_null()) {
        Some(v) => v.as_str(),
        None => parse_key(text(item, "key").unwrap_or("")).unit,
    }
}

/// The unit a card without a unit means; `None` for a project of fewer than two units.
pub fn primary_unit_of<'a>(units: &[Value], items: impl IntoIterator<Item = &'a Map<String, Value>>) -> Option<String> {
    if units.len() < 2 {
        return None;
    }
    let units: Vec<&Map<String, Value>> = units.iter().filter_map(Value::as_object).collect();
    if let Some(root) = units.iter().find(|u| text(u, "source") == Some("root")) {
        return text(root, "key").map(str::to_owned);
    }
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for item in items {
        if text(item, "kind") == Some("link") {
            continue;
        }
        if let Some(unit) = unit_of_item(item).filter(|u| !u.is_empty()) {
            *counts.entry(unit).or_default() += 1;
        }
    }
    let count = |u: &Map<String, Value>| counts.get(text(u, "key").unwrap_or("")).copied().unwrap_or(0);
    let mut ranked = units;
    ranked.sort_by(|a, b| count(b).cmp(&count(a)).then_with(|| js::cmp_utf16(text(a, "dir").unwrap_or(""), text(b, "dir").unwrap_or(""))));
    ranked.first().and_then(|u| text(u, "key")).map(str::to_owned)
}

// ---- diff ----
fn norm_name(s: &str) -> String {
    s.to_lowercase().replace(['_', '-'], "")
}

fn family(kind: &str) -> &'static str {
    let t: String = kind.to_lowercase().chars().filter(char::is_ascii_lowercase).collect();
    match t.as_str() {
        "string" | "text" | "varchar" | "char" | "uuid" | "enum" | "citext" => "text",
        "integer" | "int" | "bigint" | "smallint" | "serial" | "bigserial" | "number" | "float" | "real" | "double" | "numeric" | "decimal" => "int",
        "boolean" | "bool" => "bool",
        "timestamp" | "timestamptz" | "date" | "datetime" | "time" => "time",
        "json" | "jsonb" | "object" | "array" => "json",
        _ => "unknown",
    }
}

fn compare_fields(out: &mut Vec<Value>, prefix: &str, plan: &[Value], code: &[Value], inexact: bool) {
    if plan.is_empty() {
        return;
    }
    let name = |f: &Value| norm_name(f.get("name").and_then(Value::as_str).unwrap_or(""));
    let kind = |f: &Value| f.get("type").and_then(Value::as_str).unwrap_or("").to_owned();
    let field = |f: &Value| format!("{prefix}{}", f.get("name").and_then(Value::as_str).unwrap_or(""));
    let code_by_name: HashMap<String, &Value> = code.iter().map(|f| (name(f), f)).collect();
    let plan_names: HashSet<String> = plan.iter().map(name).collect();
    for f in plan {
        let Some(found) = code_by_name.get(&name(f)) else {
            if !inexact {
                out.push(obj! { "field": field(f), "kind": "missing_in_code", "plan": kind(f) }.into());
            }
            continue;
        };
        let (a, b) = (family(&kind(f)), family(&kind(found)));
        if a != "unknown" && b != "unknown" && a != b {
            out.push(obj! { "field": field(f), "kind": "type_mismatch", "plan": kind(f), "code": kind(found) }.into());
        }
    }
    for f in code {
        if !plan_names.contains(&name(f)) {
            out.push(obj! { "field": field(f), "kind": "extra_in_code", "code": kind(f) }.into());
        }
    }
}

/// Compares only what the plan specified. A code field the plan did not list is informational.
pub fn compare_details(kind: &str, plan: Option<&Map<String, Value>>, code: Option<&Map<String, Value>>) -> Vec<Value> {
    let mut out = Vec::new();
    let Some(plan) = plan else { return out };
    let code_list = |key: &str| code.map_or(&[][..], |c| list(c, key));
    if kind == "endpoint" {
        for input in objects(plan, "inputs") {
            let fields = list(input, "fields");
            if fields.is_empty() {
                continue;
            }
            let place = text(input, "in");
            let code_input = code_list("inputs").iter().filter_map(Value::as_object).find(|i| text(i, "in") == place);
            let inexact = flag(input, "inexact") || code_input.is_some_and(|i| flag(i, "inexact"));
            compare_fields(&mut out, &format!("{}.", place.unwrap_or("")), fields, code_input.map_or(&[][..], |i| list(i, "fields")), inexact);
        }
        if !list(plan, "outputs").is_empty()
            && let Some(outputs) = code.and_then(|c| c.get("outputs")).and_then(Value::as_array)
        {
            let status = |o: &Value| o.as_object().and_then(|o| number(o, "status"));
            let have: HashSet<u64> = outputs.iter().filter_map(status).map(f64::to_bits).collect();
            for o in list(plan, "outputs") {
                let Some(s) = status(o) else { continue };
                if !have.contains(&s.to_bits()) {
                    let s = js::number_to_string(s);
                    out.push(obj! { "field": format!("status {s}"), "kind": "missing_in_code", "plan": s.as_str() }.into());
                }
            }
        }
    } else if kind == "table" {
        compare_fields(&mut out, "", list(plan, "columns"), code_list("columns"), false);
    }
    out
}

/// `/extractor unavailable/i`
pub fn is_unavailable_warning(w: &str) -> bool {
    jsre!(r"extractor unavailable", "i").is_match(w)
}
