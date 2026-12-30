//! `DesignModel` and the relations derived from it (`shared/design.ts`: links are never stored).
use crate::js;
use crate::keys::{self, KeyParts, action_key, parse_design_key};
use crate::schema::limits;
use crate::store::LoadedDesign;
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};

/// The entities of a model: parsed values as the schemas give them.
#[derive(Clone, Copy, Default)]
pub struct Model<'a> {
    pub manifest: Option<&'a Value>,
    pub brand: Option<&'a Value>,
    pub components: &'a [Value],
    pub screens: &'a [Value],
    pub journeys: &'a [Value],
}

impl LoadedDesign {
    pub fn model(&self) -> Model<'_> {
        Model { manifest: self.manifest.as_ref(), brand: self.brand.as_ref(), components: &self.components, screens: &self.screens, journeys: &self.journeys }
    }
}

/// A string field, empty when absent.
pub fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}
pub fn opt_text<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}
pub fn items<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v.get(k).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}
pub fn flag(v: &Value, k: &str) -> bool {
    v.get(k).and_then(Value::as_bool).unwrap_or(false)
}

impl<'a> Model<'a> {
    pub fn brand_tokens(&self) -> &'a [Value] {
        self.brand.map_or(&[], |b| items(b, "tokens"))
    }
    pub fn overrides(&self) -> &'a [Value] {
        self.brand.map_or(&[], |b| items(b, "overrides"))
    }
    /// The brand's tokens and every app override, in order.
    pub fn all_tokens(&self) -> impl Iterator<Item = &'a Value> {
        self.brand_tokens().iter().chain(self.overrides().iter().flat_map(|o| items(o, "tokens")))
    }

    pub fn to_scan(&self) -> gora_scan::design::model::DesignModel {
        use gora_scan::design::model::{Component, DesignModel, Manifest, Screen};
        use serde::Deserialize;
        DesignModel {
            manifest: self.manifest.and_then(|m| Manifest::deserialize(m).ok()),
            brand: self.brand.and_then(Value::as_object).cloned(),
            components: self.components.iter().filter_map(|c| Component::deserialize(c).ok()).collect(),
            screens: self.screens.iter().filter_map(|s| Screen::deserialize(s).ok()).collect(),
        }
    }
}

/// Entities of a whole model over the project limits.
pub fn design_limit_issues(model: &Model) -> Vec<String> {
    let tokens = model.all_tokens().count();
    let mut out = Vec::new();
    for (n, limit, what) in [
        (model.screens.len(), limits::SCREENS, "screens"),
        (model.components.len(), limits::COMPONENTS, "components"),
        (tokens, limits::TOKENS, "tokens"),
        (model.journeys.len(), limits::JOURNEYS, "journeys"),
    ] {
        if n > limit {
            out.push(format!("{n} {what} (limit {limit})"));
        }
    }
    out
}

#[derive(Clone, Debug, PartialEq)]
pub struct Link {
    pub from: String,
    pub relation: &'static str,
    pub to: String,
    pub via: Option<String>,
    pub planned: bool,
}

impl Link {
    pub fn key(&self) -> String {
        match &self.via {
            Some(via) if !via.is_empty() => format!("link:{}>{}>{}#{via}", self.from, self.relation, self.to),
            _ => format!("link:{}>{}>{}", self.from, self.relation, self.to),
        }
    }
}

#[derive(Default)]
struct Links(HashMap<String, Link>);

impl Links {
    fn add(&mut self, from: &str, relation: &'static str, to: String, via: Option<String>, planned: bool) {
        let link = Link { from: from.to_owned(), relation, to, via, planned };
        self.0.entry(link.key()).or_insert(link);
    }
}

/// An endpoint reference in canonical form, anything else trimmed.
fn target(reference: &str) -> String {
    match parse_design_key(reference) {
        Some(KeyParts::Endpoint { key, .. }) => key,
        _ => js::trim(reference).to_owned(),
    }
}

/// The relations of the model, sorted by link key, duplicates dropped.
pub fn derive_links(model: &Model) -> Vec<Link> {
    let mut out = Links::default();
    for t in model.all_tokens() {
        if let Some(alias) = opt_text(t, "alias").filter(|a| !a.is_empty()) {
            out.add(text(t, "key"), "aliases", alias.to_owned(), None, false);
        }
    }
    for c in model.components {
        for u in items(c, "uses") {
            out.add(text(c, "key"), "uses", u.as_str().unwrap_or("").to_owned(), None, false);
        }
    }
    for s in model.screens {
        let key = text(s, "key");
        for r in items(s, "regions") {
            for u in items(r, "uses") {
                out.add(key, "contains", u.as_str().unwrap_or("").to_owned(), None, false);
            }
        }
        for d in items(s, "data") {
            out.add(key, "reads", target(text(d, "reads")), None, flag(d, "planned"));
        }
        for a in items(s, "actions") {
            let id = action_key(key, text(a, "id"));
            match (text(a, "kind"), text(a, "to"), text(a, "calls")) {
                ("navigate", to, _) if !to.is_empty() => out.add(key, "navigates", to.to_owned(), Some(id), false),
                ("mutate", _, calls) if !calls.is_empty() => out.add(&id, "calls", target(calls), None, flag(a, "planned")),
                _ => {}
            }
        }
    }
    for j in model.journeys {
        for step in items(j, "steps") {
            out.add(text(j, "key"), "steps", text(step, "ref").to_owned(), None, false);
        }
        for p in items(j, "implements") {
            out.add(text(j, "key"), "implements", p.as_str().unwrap_or("").to_owned(), None, false);
        }
    }
    let mut list: Vec<(String, Link)> = out.0.into_iter().collect();
    list.sort_by(|a, b| js::cmp_utf16(&a.0, &b.0));
    list.into_iter().map(|x| x.1).collect()
}

/// Every key of the design layer a link may point at.
pub fn design_node_keys(model: &Model) -> HashSet<String> {
    let mut keys: HashSet<String> = model.all_tokens().map(|t| text(t, "key").to_owned()).collect();
    keys.extend(model.components.iter().map(|c| text(c, "key").to_owned()));
    for s in model.screens {
        let key = text(s, "key");
        keys.insert(key.to_owned());
        keys.extend(items(s, "actions").iter().map(|a| action_key(key, text(a, "id"))));
    }
    keys.extend(model.journeys.iter().map(|j| text(j, "key").to_owned()));
    keys
}

/// Everything that reaches `key` through links, walking them backwards.
pub fn dependents_of(links: &[Link], key: &str) -> Vec<String> {
    let mut back: HashMap<&str, Vec<&str>> = HashMap::new();
    for l in links {
        let list = back.entry(&l.to).or_default();
        list.push(&l.from);
        // a navigation action also hits its screen
        if let Some(via) = l.via.as_deref().filter(|v| !v.is_empty()) {
            list.push(via);
        }
    }
    let mut seen = HashSet::from([key]);
    let mut queue = VecDeque::from([key]);
    while let Some(next) = queue.pop_front() {
        for p in back.get(next).into_iter().flatten() {
            if seen.insert(p) {
                queue.push_back(p);
            }
        }
    }
    seen.remove(key);
    let mut out: Vec<String> = seen.into_iter().map(str::to_owned).collect();
    js::sort_strings(&mut out);
    out
}

/// Screens nothing leads to.
pub fn unreachable_screens(screens: &[Value], journeys: &[Value]) -> Vec<String> {
    let mut reached = HashSet::new();
    for l in derive_links(&Model { screens, journeys, ..Model::default() }) {
        match l.relation {
            "navigates" => {
                reached.insert(l.to);
            }
            "steps" => reached.extend(keys::screen_of_key(&l.to)),
            _ => {}
        }
    }
    screens.iter().map(|s| text(s, "key").to_owned()).filter(|k| !reached.contains(k)).collect()
}
