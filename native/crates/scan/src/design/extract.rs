//! `extract.ts`: turns what the scan found into DRAFT design entities. `plan_extract` is pure; `apply_adoption` writes the
//! drafts, never over an existing file. Owner-facing text inside design files is Russian.
use super::colors::{parse_color, to_hex};
use super::js;
use super::keys::{component_slug, route_screen_key};
use super::matching::match_routes_to_screens;
use super::model::{self, DESIGN_DIR, DesignModel, KeyParts, Screen, is_dotted, is_slug, limits, parse_design_key};
use super::serialize::{DraftKind, brand_without_tokens, canonical_json, issue_text, serialize_design_file, write_design_atomic};
use super::types::{ScanBinding, ScanComponent, ScanRoute, ScanToken};
use crate::jsre;
use crate::keys::slug;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, Clone, Copy, PartialEq, Default, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Approved,
    Proposed,
    #[default]
    None,
}

#[derive(Deserialize, Default, Clone, Copy)]
pub struct Stages {
    pub brand: Stage,
    pub ux: Stage,
}

#[derive(Deserialize, Default, Clone)]
pub struct ExtractOptions {
    /// Any of "screens", "tokens", "components"; all when absent.
    #[serde(default)]
    pub only: Option<Vec<String>>,
    #[serde(default)]
    pub prefix: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Serialize, Default, Clone, Debug)]
pub struct FoundList {
    pub items: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub more: Option<usize>,
}

#[derive(Serialize, Default, Clone, Debug)]
pub struct Found {
    pub screens: FoundList,
    pub tokens: FoundList,
    pub components: FoundList,
}

#[derive(Serialize, Clone, Debug)]
pub struct Draft {
    /// "brand", "component" or "screen".
    pub kind: &'static str,
    pub key: String,
    pub value: Value,
    pub summary: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct Skipped {
    pub key: String,
    pub reason: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct Unmapped {
    pub name: String,
    pub reason: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct StopAndAsk {
    pub reason: String,
    pub question: String,
}

#[derive(Serialize, Default, Clone, Debug)]
pub struct ExtractPlan {
    pub found: Found,
    pub drafts: Vec<Draft>,
    pub skipped: Vec<Skipped>,
    /// Tokens with no design mapping (not an error).
    pub unmapped: Vec<Unmapped>,
    #[serde(rename = "stopAndAsk", skip_serializing_if = "Option::is_none")]
    pub stop_and_ask: Option<StopAndAsk>,
}

impl ExtractPlan {
    fn skip(&mut self, key: &str, reason: impl Into<String>) {
        self.skipped.push(Skipped { key: key.to_owned(), reason: reason.into() });
    }
}

const FOUND_CAP: usize = 200;
const REASON_UX_APPROVED: &str = "screens are approved: unapprove them in the tab before adopting";
const REASON_BRAND_APPROVED: &str = "brand is approved: unapprove it in the tab before adopting";
const REASON_COMPONENTS_APPROVED: &str = "brand is approved (components are part of the brand stage)";
const NOTE_NO_DARK: &str = "в коде нет тёмной темы: то же значение";

fn cap(mut items: Vec<Value>) -> FoundList {
    let more = (items.len() > FOUND_CAP).then(|| items.len() - FOUND_CAP);
    items.truncate(FOUND_CAP);
    FoundList { items, more }
}

fn found_item(key: &str, file: &str, line: Option<u32>, summary: &str, exists: bool) -> Value {
    let mut source = Map::new();
    source.insert("file".into(), file.into());
    if let Some(l) = line {
        source.insert("line".into(), l.into());
    }
    json!({ "key": key, "status": "found", "source": source, "summary": summary, "exists": exists })
}

/// A long path must not push the purpose text over its limit.
fn short_file(file: &str) -> String {
    let len = js::len(file);
    if len > 120 { format!("…{}", crate::js::slice_from(file, len - 119)) } else { file.to_owned() }
}

fn trim_slug(s: &str, n: usize) -> String {
    js::take(s, n).trim_end_matches('-').to_owned()
}

// ---- screens ----
fn matches_route_prefix(route: &str, prefix: &str) -> bool {
    let mut p = js::trim(prefix).to_owned();
    if !p.starts_with('/') {
        p.insert(0, '/');
    }
    let p = p.trim_end_matches('/');
    if p.is_empty() {
        return true;
    }
    let r = route.split(['?', '#']).next().unwrap_or("").trim_end_matches('/');
    r == p || r.strip_prefix(p).is_some_and(|x| x.starts_with('/'))
}

fn is_param_segment(s: &str) -> bool {
    s.starts_with(':') || jsre!(r"^\{.*\}$").is_match(s) || jsre!(r"^\[.*\]$").is_match(s)
}

/// The last path segment that names something: not a parameter, not `api`, not a version.
fn last_meaningful(path: &str) -> String {
    let last = path.split('/').rfind(|s| !s.is_empty() && !is_param_segment(s) && s.to_lowercase() != "api" && !jsre!(r"^v\d+$", "i").is_match(s));
    trim_slug(&slug(last.unwrap_or("")), 40)
}

fn unique_id(base: &str, used: &mut HashSet<String>) -> String {
    let mut id = base.to_owned();
    let mut n = 2usize;
    while used.contains(&id) {
        id = format!("{}-{n}", trim_slug(base, limits::SLUG.saturating_sub(n.to_string().len() + 1)));
        n += 1;
    }
    used.insert(id.clone());
    id
}

/// Data reads and actions of a screen, only from calls matched to exactly one request of the server structure.
fn binding_parts(bindings: &[&ScanBinding]) -> (Vec<Value>, Vec<Value>) {
    let (mut data, mut actions) = (Vec::new(), Vec::new());
    let (mut data_ids, mut action_ids, mut seen) = (HashSet::new(), HashSet::new(), HashSet::new());
    for b in bindings {
        if b.matched != 1 {
            continue;
        }
        let Some(KeyParts::Endpoint { method, path, .. }) = parse_design_key(&b.endpoint) else { continue };
        if !seen.insert(&b.endpoint) {
            continue;
        }
        let last = last_meaningful(&path);
        if method == "GET" {
            if data.len() < limits::DATA {
                let id = unique_id(if last.is_empty() { "read" } else { &last }, &mut data_ids);
                data.push(json!({ "id": id, "reads": b.endpoint }));
            }
        } else if actions.len() < limits::ACTIONS {
            let method = method.to_lowercase();
            let base = if last.is_empty() { method } else { format!("{method}-{last}") };
            let id = unique_id(&trim_slug(&base, limits::SLUG), &mut action_ids);
            actions.push(json!({ "id": id, "kind": "mutate", "calls": b.endpoint }));
        }
    }
    (data, actions)
}

/// The screen key without room for a suffix of `extra` characters in its slug part.
fn trim_slug_key(key: &str, extra: usize) -> String {
    let at = key.find('/').map_or(0, |i| i + 1);
    let rest = js::take(&key[at..], limits::DOTTED.saturating_sub(extra).max(1));
    format!("{}{}", &key[..at], rest.trim_end_matches(['.', '-']))
}

pub struct ExtractInput<'a> {
    pub routes: &'a [ScanRoute],
    pub tokens: &'a [ScanToken],
    pub components: &'a [ScanComponent],
    pub bindings: &'a [ScanBinding],
    pub model: &'a DesignModel,
    pub stages: Stages,
    pub options: &'a ExtractOptions,
}

fn room(options: &ExtractOptions, max: usize, have: usize) -> usize {
    max.saturating_sub(have).min(options.limit.unwrap_or(usize::MAX))
}

fn plan_screens(input: &ExtractInput, plan: &mut ExtractPlan) {
    let ExtractInput { routes, bindings, model, stages, options, .. } = input;
    let existing: HashSet<&str> = model.screens.iter().map(|s| s.key.as_str()).collect();
    let source_files: HashSet<&str> = model.screens.iter().filter_map(|s| s.source_file()).collect();
    let mut by_screen: HashMap<&str, Vec<&ScanBinding>> = HashMap::new();
    for b in *bindings {
        by_screen.entry(&b.screen).or_default().push(b);
    }
    let mut found = Vec::new();
    let room = room(options, limits::SCREENS, model.screens.len());
    let mut drafted = 0;
    let mut taken: HashSet<String> = existing.iter().map(|s| (*s).to_owned()).collect();
    for route in *routes {
        if route.confidence == "low" || options.prefix.as_deref().is_some_and(|p| !matches_route_prefix(&route.route, p)) {
            continue;
        }
        let base = route.screen_key.clone().unwrap_or_else(|| route_screen_key(&route.app, &route.route));
        let matched = route.screen_key.is_some();
        let same_file = source_files.contains(route.file.as_str());
        let named = route.name.as_deref().filter(|n| !n.is_empty());
        let summary = format!("{} route {}{}", route.kind, route.route, named.map(|n| format!(" ({n})")).unwrap_or_default());
        found.push(found_item(&base, &route.file, None, &summary, matched || same_file));
        if matched {
            continue;
        }
        if same_file {
            plan.skip(&base, "exists");
            continue;
        }
        if stages.ux == Stage::Approved {
            plan.skip(&base, REASON_UX_APPROVED);
            continue;
        }
        if drafted >= room {
            plan.skip(&base, "limit reached");
            continue;
        }
        let mut key = base.clone();
        let mut n = 2usize;
        while taken.contains(&key) {
            key = format!("{}-{n}", trim_slug_key(&base, n.to_string().len() + 1));
            n += 1;
        }
        let (data, actions) = binding_parts(by_screen.get(base.as_str()).map_or(&[][..], Vec::as_slice));
        let summary = format!("Экран из кода: {} ({}); данных: {}, действий: {}", route.route, short_file(&route.file), data.len(), actions.len());
        let mut value = Map::new();
        value.insert("key".into(), key.clone().into());
        if let Some(name) = named {
            value.insert("name".into(), js::take(name, 80).into());
        }
        value.insert("route".into(), route.route.clone().into());
        value.insert("purpose".into(), format!("Найден в коде: {}. Черновик: опишите назначение экрана.", short_file(&route.file)).into());
        value.insert("regions".into(), json!([]));
        value.insert("states".into(), json!([]));
        value.insert("data".into(), data.into());
        value.insert("actions".into(), actions.into());
        value.insert("source".into(), json!({ "file": route.file }));
        let value = Value::Object(value);
        if let Err(issues) = serialize_design_file(DraftKind::Screen, &value) {
            plan.skip(&key, issue_text(&issues));
            continue;
        }
        taken.insert(key.clone());
        drafted += 1;
        plan.drafts.push(Draft { kind: "screen", key, value, summary });
    }
    plan.found.screens = cap(found);
}

// ---- tokens ----
struct Mapped {
    kind: &'static str,
    group: &'static str,
    name: String,
}

/// The design token a scanned name stands for, or the reason it has none.
fn map_token(token: &ScanToken) -> Result<Mapped, String> {
    let name = js::trim(&token.name);
    if let Some(m) = jsre!(r"^theme(?:\.extend)?\.([A-Za-z]+)\.(.+)$").captures(name) {
        let group = &m[1];
        let (kind, out) = match group {
            "colors" => ("color", "color"),
            "spacing" => ("spacing", "space"),
            "borderRadius" => ("radius", "radius"),
            "fontFamily" => ("font", "font"),
            "fontSize" => ("size", "size"),
            "boxShadow" => ("shadow", "shadow"),
            _ => return Err(format!("tailwind group \"{group}\" has no design mapping")),
        };
        let mut parts: Vec<&str> = m.get(2).map_or("", |g| g.as_str()).split('.').collect();
        if parts.len() > 1 && parts.last() == Some(&"DEFAULT") {
            parts.pop();
        } else if parts.len() == 1 && parts[0] == "DEFAULT" {
            parts = if matches!(kind, "radius" | "spacing") { vec!["base"] } else { vec![] };
        }
        if parts.is_empty() {
            return Err("a DEFAULT value of this group has no design mapping".to_owned());
        }
        return Ok(Mapped { kind, group: out, name: slug(&parts.join("-")) });
    }
    let Some(css) = name.strip_prefix("--") else { return Err("not a CSS custom property or a tailwind theme value".to_owned()) };
    let sized = |prefix: &str, kind: &'static str, group: &'static str| {
        css.strip_prefix(prefix).map(|r| if r.contains("--") { Err("sub-property of a token".to_owned()) } else { Ok(Mapped { kind, group, name: slug(r) }) })
    };
    let fixed = |kind, group, name: &str| Ok(Mapped { kind, group, name: name.to_owned() });
    if let Some(m) = sized("color-", "color", "color").or_else(|| sized("font-size-", "size", "size")).or_else(|| sized("font-", "font", "font")) {
        return m;
    }
    if css == "radius" {
        return fixed("radius", "radius", "base");
    }
    if let Some(m) = sized("radius-", "radius", "radius") {
        return m;
    }
    if css == "spacing" {
        return fixed("spacing", "space", "base");
    }
    if css == "gutter" {
        return fixed("spacing", "space", "gutter");
    }
    if let Some(m) = sized("spacing-", "spacing", "space")
        .or_else(|| sized("space-", "spacing", "space"))
        .or_else(|| sized("text-", "size", "size"))
        .or_else(|| sized("shadow-", "shadow", "shadow"))
    {
        return m;
    }
    let v = &token.values;
    let literal = v.light.as_ref().or(v.default.as_ref()).or(v.dark.as_ref());
    if literal.is_some_and(|l| parse_color(l, true).is_some()) {
        return Ok(Mapped { kind: "color", group: "color", name: slug(css) });
    }
    Err("no design mapping for this name".to_owned())
}

fn role_by_name(name: &str) -> Option<&'static str> {
    Some(match name {
        "background" | "bg" => "background",
        "foreground" | "fg" | "text" => "text",
        "muted-foreground" => "text-muted",
        "primary" | "accent" | "brand" => "accent",
        "border" => "border",
        "destructive" | "danger" | "error" => "danger",
        "success" => "success",
        "warning" => "warning",
        "surface" | "card" => "surface",
        _ => return None,
    })
}

fn value_in(t: &ScanToken, dark: bool) -> Option<&String> {
    let v = &t.values;
    if dark { v.dark.as_ref().or(v.light.as_ref()).or(v.default.as_ref()) } else { v.light.as_ref().or(v.default.as_ref()) }
}

struct Resolved {
    hex: String,
    saw_dark: bool,
}

/// A literal colour, following `var(--other)` through the scanned tokens (at most 5 hops).
fn resolve_color(raw: Option<&String>, dark: bool, by_css: &HashMap<&str, &ScanToken>) -> Option<Resolved> {
    let mut v = raw?.clone();
    let mut saw_dark = false;
    for hop in 0..=5 {
        if let Some(c) = parse_color(&v, true) {
            return Some(Resolved { hex: to_hex(&c), saw_dark });
        }
        if hop == 5 || !v.contains("var(") {
            return None;
        }
        let mut failed = false;
        let mut grown = 0usize;
        v = jsre!(r"var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)")
            .replace_all(&v, |m: &regex::Captures| {
                let reference = by_css.get(&m[1]);
                let value = reference.and_then(|r| value_in(r, dark));
                if dark && reference.is_some_and(|r| r.values.dark.is_some()) {
                    saw_dark = true;
                }
                // tokens that multiply each other are cut before they grow without bound
                grown += value.map_or(0, |v| v.len());
                if let Some(value) = value.filter(|_| grown <= 100_000) {
                    return value.clone();
                }
                if let Some(fallback) = m.get(2).map(|f| js::trim(f.as_str())).filter(|f| !f.is_empty()) {
                    return fallback.to_owned();
                }
                failed = true;
                m[0].to_owned()
            })
            .into_owned();
        if failed {
            return None;
        }
    }
    None
}

fn plan_tokens(input: &ExtractInput, plan: &mut ExtractPlan) {
    let ExtractInput { tokens, model, stages, options, .. } = input;
    let prefix = options.prefix.as_deref();
    // a route prefix (/orders) narrows screens only: tokens are out of the run
    if prefix.is_some_and(|p| js::trim(p).starts_with('/')) {
        return;
    }
    let brand = model.brand.as_ref();
    let brand_tokens = model.brand_tokens();
    let existing: HashSet<&str> = brand_tokens.iter().map(|t| t.key.as_str()).collect();
    let mut taken_roles: HashSet<&str> = brand_tokens.iter().filter_map(|t| t.role.as_deref()).filter(|r| !r.is_empty()).collect();
    let overrides = brand.and_then(|b| b.get("overrides")).and_then(Value::as_array);
    let existing_count = brand_tokens.len() + overrides.map_or(0, |o| o.iter().map(|o| o.get("tokens").and_then(Value::as_array).map_or(0, Vec::len)).sum());
    let room = room(options, limits::TOKENS, existing_count);
    let mut sorted: Vec<&ScanToken> = tokens.iter().collect();
    sorted.sort_by(|a, b| {
        js::cmp_utf16(&a.source.file, &b.source.file)
            .then_with(|| js::cmp_utf16(&a.name, &b.name))
            .then_with(|| a.source.line.unwrap_or(0).cmp(&b.source.line.unwrap_or(0)))
    });
    let mut by_css: HashMap<&str, &ScanToken> = HashMap::new();
    for t in &sorted {
        if t.name.starts_with("--") {
            by_css.entry(&t.name).or_insert(t);
        }
    }

    let mut found = Vec::new();
    let mut seen = HashSet::new();
    // (token, key, role candidate name)
    let mut fresh: Vec<(Map<String, Value>, String, String)> = Vec::new();
    let light_of = |t: &ScanToken| t.values.light.clone().or_else(|| t.values.default.clone());
    let colors_in_code = sorted.iter().any(|t| map_token(t).is_ok_and(|m| m.kind == "color") && resolve_color(light_of(t).as_ref(), false, &by_css).is_some());
    for t in &sorted {
        let m = match map_token(t) {
            Ok(m) => m,
            Err(reason) => {
                if prefix.is_none() {
                    plan.unmapped.push(Unmapped { name: t.name.clone(), reason });
                }
                continue;
            }
        };
        let key = format!("token:{}.{}", m.group, m.name);
        if m.name.is_empty() || parse_design_key(&key).is_none() {
            if prefix.is_none() {
                plan.unmapped.push(Unmapped { name: t.name.clone(), reason: "the name cannot be made a valid token key".to_owned() });
            }
            continue;
        }
        if let Some(p) = prefix {
            let p = js::trim(p);
            if !key["token:".len()..].starts_with(p.strip_prefix("token:").unwrap_or(p)) {
                continue;
            }
        }
        if !seen.insert(key.clone()) {
            plan.skip(&key, "duplicate");
            continue;
        }
        let light_raw = light_of(t);
        let v = &t.values;
        let summary = if m.kind == "color" {
            let values: Vec<&str> = [light_raw.as_deref(), v.dark.as_deref()].into_iter().flatten().filter(|x| !x.is_empty()).collect();
            let joined = if values.is_empty() { "(no value)".to_owned() } else { values.join(" / ") };
            format!("color {}: {joined}", t.name)
        } else {
            let value = v.default.as_deref().or(v.light.as_deref()).or(v.dark.as_deref()).unwrap_or("(no value)");
            format!("{} {}: {value}", m.kind, t.name)
        };
        found.push(found_item(&key, &t.source.file, t.source.line, &js::take(&summary, 200), existing.contains(key.as_str())));

        if stages.brand == Stage::Approved {
            plan.skip(&key, REASON_BRAND_APPROVED);
            continue;
        }
        if existing.contains(key.as_str()) {
            plan.skip(&key, "exists");
            continue;
        }

        let mut token = Map::new();
        token.insert("key".into(), key.clone().into());
        if m.kind == "color" {
            let Some(light) = resolve_color(light_raw.as_ref(), false, &by_css) else {
                plan.skip(&key, format!("value is not a literal colour: {}", light_raw.as_deref().unwrap_or("(none)")));
                continue;
            };
            let mut note = false;
            let dark = if let Some(raw) = &v.dark {
                let Some(dark) = resolve_color(Some(raw), true, &by_css) else {
                    plan.skip(&key, format!("value is not a literal colour: {raw}"));
                    continue;
                };
                dark.hex
            } else {
                match resolve_color(light_raw.as_ref(), true, &by_css) {
                    Some(dark) => {
                        note = !dark.saw_dark;
                        dark.hex
                    }
                    None => {
                        note = true;
                        light.hex.clone()
                    }
                }
            };
            token.insert("type".into(), "color".into());
            token.insert("themes".into(), json!({ "light": light.hex, "dark": dark }));
            if note {
                token.insert("note".into(), NOTE_NO_DARK.into());
            }
        } else {
            let value = js::trim(v.default.as_deref().or(v.light.as_deref()).or(v.dark.as_deref()).unwrap_or(""));
            if value.is_empty() {
                plan.skip(&key, "no value in the code");
                continue;
            }
            token.insert("type".into(), m.kind.into());
            token.insert("value".into(), js::take(value, 200).into());
        }
        fresh.push((token, key, m.name));
    }
    plan.found.tokens = cap(found);

    // roles: only exact conventional names, one token per role, first by key order
    let mut order: Vec<usize> = (0..fresh.len()).collect();
    order.sort_by(|&a, &b| js::cmp_utf16(&fresh[a].1, &fresh[b].1));
    for i in order {
        let (token, _, name) = &mut fresh[i];
        if token.get("type").and_then(Value::as_str) != Some("color") {
            continue;
        }
        if let Some(role) = role_by_name(name)
            && taken_roles.insert(role)
        {
            token.insert("role".into(), role.into());
        }
    }

    if !colors_in_code && !brand_tokens.iter().any(|t| t.kind == "color") {
        plan.stop_and_ask = Some(StopAndAsk {
            reason: "no brand colours can be extracted from the code".to_owned(),
            question: "No colour could be read from the project's code (no CSS custom properties or tailwind theme colours with literal values). Ask the owner where the brand colours live: a URL, a design file, a screenshot, or the colour values themselves, and stop. Do not invent tokens or pick colours.".to_owned(),
        });
    }

    for f in fresh.iter().skip(room) {
        plan.skip(&f.1, "limit reached");
    }
    fresh.truncate(room);
    if fresh.is_empty() {
        return;
    }
    let count = fresh.len();
    let tokens: Vec<Value> = fresh.into_iter().map(|f| Value::Object(f.0)).collect();
    let value = match brand {
        Some(b) => {
            let mut b = b.clone();
            let mut all = b.get("tokens").and_then(Value::as_array).cloned().unwrap_or_default();
            all.extend(tokens);
            b.insert("tokens".into(), all.into());
            Value::Object(b)
        }
        None => json!({ "key": "brand", "essence": "", "tone": "", "prohibitions": [], "tokens": tokens, "typeScale": [], "radii": [], "rules": [] }),
    };
    if let Err(issues) = serialize_design_file(DraftKind::Brand, &value) {
        plan.skip("brand", issue_text(&issues));
        return;
    }
    let summary = if brand.is_some() {
        format!("Бренд: добавлено токенов из кода: {count}")
    } else {
        format!("Бренд из кода: {count} токенов; суть и тон не описаны")
    };
    plan.drafts.push(Draft { kind: "brand", key: "brand".to_owned(), value, summary });
}

// ---- components ----
fn plan_components(input: &ExtractInput, plan: &mut ExtractPlan) {
    let ExtractInput { components, model, stages, options, .. } = input;
    let existing: HashSet<&str> = model.components.iter().map(|c| c.key.as_str()).collect();
    let room = room(options, limits::COMPONENTS, model.components.len());
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let mut drafted = 0;
    let mut list: Vec<&ScanComponent> = components.iter().collect();
    list.sort_by(|a, b| js::cmp_utf16(&a.file, &b.file).then_with(|| js::cmp_utf16(&a.name, &b.name)));
    for c in list {
        let Some(s) = component_slug(&c.name) else {
            plan.skip(&c.name, "the name cannot be made a component key");
            continue;
        };
        let key = format!("component:{s}");
        if let Some(p) = options.prefix.as_deref() {
            let p = js::trim(p);
            let p = p.strip_prefix("./").unwrap_or(p);
            if !(c.file.starts_with(p) || key.starts_with(p) || key.starts_with(&format!("component:{p}"))) {
                continue;
            }
        }
        if !seen.insert(key.clone()) {
            plan.skip(&key, "duplicate name");
            continue;
        }
        let summary = format!("component {}, used by {}", c.name, c.used_by);
        found.push(found_item(&key, &c.file, c.line.filter(|&l| l != 0), &summary, existing.contains(key.as_str())));
        if stages.brand == Stage::Approved {
            plan.skip(&key, REASON_COMPONENTS_APPROVED);
            continue;
        }
        if existing.contains(key.as_str()) {
            plan.skip(&key, "exists");
            continue;
        }
        if drafted >= room {
            plan.skip(&key, "limit reached");
            continue;
        }
        let variants = crate::js::unique(
            c.variants.iter().flatten().map(|v| slug(v.find(':').map_or(v.as_str(), |i| &v[i + 1..]))).filter(|v| !v.is_empty() && v.len() <= limits::SLUG),
        );
        let variants: Vec<String> = variants.into_iter().take(limits::VARIANTS).collect();
        let count = variants.len();
        let mut value = Map::new();
        value.insert("key".into(), key.clone().into());
        value.insert("name".into(), js::take(&c.name, 80).into());
        value.insert("purpose".into(), format!("Найден в коде: {}. Черновик: опишите назначение компонента.", short_file(&c.file)).into());
        if count > 0 {
            value.insert("variants".into(), variants.into());
        }
        value.insert("states".into(), json!([]));
        value.insert("source".into(), json!({ "file": c.file }));
        let value = Value::Object(value);
        if let Err(issues) = serialize_design_file(DraftKind::Component, &value) {
            plan.skip(&key, issue_text(&issues));
            continue;
        }
        drafted += 1;
        let tail = if count > 0 { format!("; вариантов: {count}") } else { String::new() };
        let summary = format!("Компонент из кода: {} ({}){tail}", c.name, short_file(&c.file));
        plan.drafts.push(Draft { kind: "component", key, value, summary });
    }
    plan.found.components = cap(found);
}

/// The routes of a stored scan matched against the design as it is now (the stored screen keys are as of scan time).
pub fn rematch_routes(routes: &[ScanRoute], screens: &[Screen]) -> Vec<ScanRoute> {
    let matched = match_routes_to_screens(routes, screens);
    routes.iter().map(|r| ScanRoute { screen_key: matched.get(&r.id).cloned(), ..r.clone() }).collect()
}

pub fn plan_extract(input: &ExtractInput) -> ExtractPlan {
    let mut plan = ExtractPlan::default();
    let wants = |k: &str| input.options.only.as_ref().is_none_or(|o| o.iter().any(|x| x == k));
    if wants("tokens") {
        plan_tokens(input, &mut plan);
    }
    if wants("components") {
        plan_components(input, &mut plan);
    }
    if wants("screens") {
        plan_screens(input, &mut plan);
    }
    // brand first, then components, then screens: the order the stages are approved in
    plan.drafts.sort_by_key(|d| match d.kind {
        "brand" => 0,
        "component" => 1,
        _ => 2,
    });
    plan
}

// ---- adoption ----
/// What is on disk now: the loaded design's files and parsed brand.
#[derive(Default, Clone)]
pub struct LoadedFiles {
    /// `(path under the design folder, content)`
    pub files: Vec<(String, String)>,
    pub brand: Option<Map<String, Value>>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Written {
    pub key: String,
    pub path: String,
}

#[derive(Serialize, Default, Clone, Debug)]
pub struct WriteResult {
    pub written: Vec<Written>,
    pub skipped: Vec<Skipped>,
}

fn on_disk(root: &str, rel: &str) -> bool {
    match std::fs::symlink_metadata(std::path::Path::new(root).join(DESIGN_DIR).join(rel)) {
        Ok(_) => true,
        // unreadable: treat as present, never write over it
        Err(e) => !matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory),
    }
}

/// The brand draft may only add tokens to the brand now on disk.
fn brand_verdict(current: Option<&Map<String, Value>>, draft: &Value) -> Result<(), &'static str> {
    let Some(current) = current else { return Ok(()) };
    let same = |a: &Value, b: &Value| canonical_json(a) == canonical_json(b);
    let empty = Map::new();
    let draft = draft.as_object().unwrap_or(&empty);
    let list = |m: &Map<String, Value>| m.get("tokens").and_then(Value::as_array).cloned().unwrap_or_default();
    let (cur, new) = (list(current), list(draft));
    let is_prefix = cur.len() <= new.len() && cur.iter().zip(&new).all(|(a, b)| same(a, b));
    if is_prefix && same(&brand_without_tokens(current).into(), &brand_without_tokens(draft).into()) {
        return if cur.len() == new.len() { Err("exists") } else { Ok(()) };
    }
    let key = |t: &Value| t.get("key").and_then(Value::as_str).unwrap_or("").to_owned();
    let have: HashSet<String> = cur.iter().map(key).collect();
    Err(if new.iter().all(|t| have.contains(&key(t))) { "exists" } else { "brand changed since the plan" })
}

fn design_file_path(key: &str) -> Option<String> {
    if key == "brand" {
        return Some("brand.json".to_owned());
    }
    let (head, rest) = js::trim(key).split_once(':')?;
    match head {
        "component" if is_slug(rest) => Some(format!("components/{rest}.json")),
        "screen" => {
            let (app, name) = rest.split_once('/')?;
            (is_slug(app) && is_dotted(name)).then(|| format!("screens/{app}/{name}.json"))
        }
        _ => None,
    }
}

fn kind_of_path(path: &str) -> Option<DraftKind> {
    if path == "brand.json" {
        return Some(DraftKind::Brand);
    }
    if let Some(name) = path.strip_prefix("components/").and_then(|p| p.strip_suffix(".json")) {
        return is_slug(name).then_some(DraftKind::Component);
    }
    let (app, name) = path.strip_prefix("screens/")?.strip_suffix(".json")?.split_once('/')?;
    (is_slug(app) && is_dotted(name)).then_some(DraftKind::Screen)
}

pub fn apply_adoption(root: &str, plan: &ExtractPlan, loaded: &LoadedFiles) -> WriteResult {
    let mut out = WriteResult::default();
    let mut live = loaded.clone();
    let mut done: HashSet<&str> = HashSet::new();
    for d in &plan.drafts {
        let mut skip = |reason: String| out.skipped.push(Skipped { key: d.key.clone(), reason });
        let parsed = model::parse_design_key(&d.key);
        let kind = match d.kind {
            "brand" if d.key == "brand" => Some(DraftKind::Brand),
            "component" if parsed == Some(KeyParts::Component) => Some(DraftKind::Component),
            "screen" if parsed == Some(KeyParts::Screen) => Some(DraftKind::Screen),
            _ => None,
        };
        let Some((kind, rel)) = kind.zip(design_file_path(&d.key)) else {
            skip("not a draft this plan may write".into());
            continue;
        };
        if done.contains(d.key.as_str()) {
            skip("exists".into());
            continue;
        }
        let present = |live: &LoadedFiles| live.files.iter().any(|f| f.0 == rel) || on_disk(root, &rel);
        if kind == DraftKind::Brand {
            if let Err(reason) = brand_verdict(live.brand.as_ref(), &d.value) {
                skip(reason.into());
                continue;
            }
            if live.brand.is_none() && present(&live) {
                skip("exists".into());
                continue;
            }
        } else if present(&live) {
            skip("exists".into());
            continue;
        }
        let (text, value) = match serialize_design_file(kind, &d.value) {
            Ok(x) => x,
            Err(issues) => {
                skip(issue_text(&issues));
                continue;
            }
        };
        // the collection limit of a new file, as `writeDesignFile` counts it
        let limit = match kind {
            DraftKind::Screen => Some(limits::SCREENS),
            DraftKind::Component => Some(limits::COMPONENTS),
            DraftKind::Brand => None,
        };
        if let Some(limit) = limit
            && !live.files.iter().any(|f| f.0 == rel)
            && live.files.iter().filter(|f| kind_of_path(&f.0) == Some(kind)).count() >= limit
        {
            skip(format!("The limit of {limit} files of this kind is reached"));
            continue;
        }
        if let Err(e) = write_design_atomic(root, &rel, text.as_bytes(), limits::FILE_BYTES) {
            skip(e);
            continue;
        }
        done.insert(&d.key);
        out.written.push(Written { key: d.key.clone(), path: format!("{DESIGN_DIR}/{rel}") });
        live.files.retain(|f| f.0 != rel);
        live.files.push((rel, text));
        if kind == DraftKind::Brand
            && let Value::Object(o) = value
        {
            live.brand = Some(o);
        }
    }
    out
}
