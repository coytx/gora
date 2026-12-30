//! `groups.ts`: the AI groups of a project's endpoints and tables. Loading and saving stay with the database owner; this
//! is the state check, the choice of a set and the matching.
use crate::js;
use crate::{jsre, obj};
use serde_json::{Map, Value};
use std::collections::HashMap;

pub fn groups_key(project_id: &str) -> String {
    format!("structure.groups.v1:{project_id}")
}

#[derive(Clone, Debug)]
pub struct StoredGroup {
    pub name: String,
    pub summary: String,
    pub members: Vec<String>,
    pub patterns: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct GroupSet {
    pub rev: i64,
    pub set_at: f64,
    pub groups: Vec<StoredGroup>,
}

/// One set per unit, in the stored order; the key "" is the set of a project without units.
#[derive(Clone, Debug, Default)]
pub struct GroupsState {
    pub sets: Vec<(String, GroupSet)>,
}

impl StoredGroup {
    pub fn to_json(&self) -> Value {
        obj! { "name": self.name.as_str(), "summary": self.summary.as_str(), "members": self.members.clone(), "patterns": self.patterns.clone() }.into()
    }
}

impl GroupSet {
    pub fn to_json(&self) -> Value {
        obj! { "rev": self.rev, "setAt": js::num(self.set_at), "groups": self.groups.iter().map(StoredGroup::to_json).collect::<Vec<_>>() }.into()
    }
}

impl GroupsState {
    pub fn get(&self, unit: &str) -> Option<&GroupSet> {
        self.sets.iter().find(|(k, _)| k == unit).map(|(_, s)| s)
    }

    pub fn to_json(&self) -> Value {
        let sets: Map<String, Value> = self.sets.iter().map(|(k, s)| (k.clone(), s.to_json())).collect();
        obj! { "v": 1, "sets": sets }.into()
    }

    /// Replaces the set of one unit (`None` = a project without units); the revision of that set goes up by one.
    pub fn save_set(&mut self, unit: Option<&str>, groups: Vec<StoredGroup>, now: f64) -> GroupSet {
        let unit = unit.unwrap_or("");
        let set = GroupSet { rev: self.get(unit).map_or(0, |s| s.rev) + 1, set_at: now, groups };
        match self.sets.iter_mut().find(|(k, _)| k == unit) {
            Some(slot) => slot.1 = set.clone(),
            None => self.sets.push((unit.to_owned(), set.clone())),
        }
        set
    }
}

/// The object, when it has no key outside `keys` (`.strict()`).
fn strict<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a Map<String, Value>> {
    v.as_object().filter(|o| o.keys().all(|k| keys.contains(&k.as_str())))
}

fn string(v: Option<&Value>, min: usize, max: usize) -> Option<String> {
    let s = js::trim(v?.as_str()?);
    (min..=max).contains(&js::js_len(s)).then(|| s.to_owned())
}

fn strings(v: Option<&Value>, max_items: usize, max_len: usize) -> Option<Vec<String>> {
    let a = v?.as_array().filter(|a| a.len() <= max_items)?;
    a.iter().map(|x| string(Some(x), 1, max_len)).collect()
}

fn group(v: &Value) -> Option<StoredGroup> {
    let o = strict(v, &["name", "summary", "members", "patterns"])?;
    Some(StoredGroup { name: string(o.get("name"), 1, 60)?, summary: string(o.get("summary"), 0, 200)?, members: strings(o.get("members"), 600, 700)?, patterns: strings(o.get("patterns"), 20, 200)? })
}

fn group_set(v: &Value) -> Option<GroupSet> {
    let o = strict(v, &["rev", "setAt", "groups"])?;
    let rev = o.get("rev")?.as_f64().filter(|r| r.fract() == 0.0 && r.abs() <= 9_007_199_254_740_991.0)?;
    let groups = o.get("groups")?.as_array().filter(|a| a.len() <= 40)?;
    Some(GroupSet { rev: rev as i64, set_at: o.get("setAt")?.as_f64()?, groups: groups.iter().map(group).collect::<Option<_>>()? })
}

/// The stored JSON; anything that does not pass the schema reads as empty.
pub fn parse_groups_state(raw: &Value) -> GroupsState {
    let parse = || {
        let o = strict(raw, &["v", "sets"])?;
        o.get("v").filter(|v| v.as_f64() == Some(1.0))?;
        let sets = js::js_entries(o.get("sets")?.as_object()?).into_iter().map(|(k, s)| Some((k.clone(), group_set(s).filter(|_| js::js_len(k) <= 80)?))).collect::<Option<Vec<_>>>()?;
        Some(GroupsState { sets })
    };
    parse().unwrap_or_default()
}

#[derive(Debug, PartialEq)]
pub struct AiGroupsInfo {
    pub groups: usize,
    pub set_at: f64,
    pub rev: i64,
    pub units: Vec<String>,
}

pub fn ai_groups_info(state: Option<&GroupsState>) -> Option<AiGroupsInfo> {
    let entries: Vec<&(String, GroupSet)> = state?.sets.iter().filter(|(_, s)| !s.groups.is_empty()).collect();
    let mut units: Vec<String> = entries.iter().map(|(u, _)| u.clone()).filter(|u| !u.is_empty()).collect();
    js::sort_strings(&mut units);
    Some(AiGroupsInfo {
        groups: entries.iter().map(|(_, s)| s.groups.len()).sum(),
        set_at: entries.iter().map(|(_, s)| s.set_at).reduce(f64::max)?,
        rev: entries.iter().map(|(_, s)| s.rev).max()?,
        units,
    })
}

/// The set that applies to items of `unit`: its own, or (a project with at most one unit) the unit-less one.
pub fn pick_group_set<'a>(state: Option<&'a GroupsState>, unit: Option<&str>, unit_count: usize) -> Option<&'a GroupSet> {
    let state = state?;
    if let Some(own) = state.get(unit.unwrap_or("")).filter(|s| !s.groups.is_empty()) {
        return Some(own);
    }
    unit.filter(|u| !u.is_empty() && unit_count <= 1)?;
    state.get("").filter(|s| !s.groups.is_empty())
}

/// `*` matches anything; a trailing `/*` also matches the bare prefix; case does not matter.
pub fn glob_to_regex(glob: &str) -> Option<regex::Regex> {
    let mut g = js::trim(glob);
    let bare = g.ends_with("/*");
    if bare {
        g = &g[..g.len() - 2];
    }
    let body: Vec<String> = g.split('*').map(regex::escape).collect();
    crate::jsre::build(&format!("^{}{}$", body.join(".*"), if bare { "(?:/.*)?" } else { "" }), "i").ok()
}

pub struct GroupMatchItem<'a> {
    pub key: &'a str,
    pub kind: &'a str,
    pub name: &'a str,
    pub path: Option<&'a str>,
    pub method: Option<&'a str>,
}

struct Pattern {
    group: String,
    method: Option<String>,
    path: bool,
    re: regex::Regex,
}

pub struct GroupMatcher {
    by_key: HashMap<String, String>,
    patterns: Vec<Pattern>,
}

impl GroupMatcher {
    pub fn new(set: &GroupSet) -> GroupMatcher {
        let mut by_key = HashMap::new();
        let mut patterns = Vec::new();
        for g in &set.groups {
            for m in &g.members {
                by_key.entry(m.clone()).or_insert_with(|| g.name.clone());
            }
            for p in &g.patterns {
                let prefixed = jsre!(r"^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(.+)$", "i").captures(js::trim(p));
                let body = js::trim(prefixed.as_ref().and_then(|m| m.get(2)).map_or(p.as_str(), |x| x.as_str()));
                let Some(re) = glob_to_regex(body) else { continue };
                patterns.push(Pattern { group: g.name.clone(), method: prefixed.as_ref().map(|m| m[1].to_uppercase()), path: body.starts_with('/') || prefixed.is_some(), re });
            }
        }
        GroupMatcher { by_key, patterns }
    }

    /// The group name of an item: by key first, then by the patterns in group order; `None` = no group.
    pub fn group_of(&self, item: &GroupMatchItem) -> Option<&str> {
        if let Some(hit) = self.by_key.get(item.key).filter(|h| !h.is_empty()) {
            return Some(hit);
        }
        if item.kind == "link" {
            return None;
        }
        let path = item.path.map(|p| p.split('?').next().unwrap_or("")).filter(|p| !p.is_empty());
        self.patterns
            .iter()
            .find(|p| {
                if item.kind == "endpoint" {
                    p.path && path.is_some_and(|path| p.method.as_deref().is_none_or(|m| item.method.unwrap_or("").to_uppercase() == m) && p.re.is_match(path))
                } else {
                    !p.path && p.method.is_none() && p.re.is_match(item.name)
                }
            })
            .map(|p| p.group.as_str())
    }
}
