//! `merge.ts` `assignResources`: which group («resource») each card belongs to, from the URL paths and table names.
use super::collate::locale_compare;
use crate::jsre;
use crate::keys::table_key;
use crate::js;
use std::collections::{HashMap, HashSet};

pub struct ResourceItem {
    pub key: String,
    pub kind: String,
    pub name: String,
    pub path: Option<String>,
    /// Not used here: an agent's group patterns may name it.
    pub method: Option<String>,
    pub resource: Option<String>,
    pub from: Option<String>,
}

const SPLIT_MIN_COUNT: usize = 30;
const SPLIT_MIN_SHARE: f64 = 0.4;
const SPLIT_MAX_DEPTH: usize = 3;
const SPLIT_MIN_GROUP: usize = 3;

fn leading_static(path: &str) -> Vec<String> {
    path.split('/').filter(|s| !s.is_empty()).take_while(|seg| !seg.starts_with(['{', ':', '<', '['])).map(str::to_lowercase).collect()
}

/// Buckets in the order their segment first appears.
fn buckets<'a>(rows: impl Iterator<Item = (usize, Option<&'a String>)>) -> Vec<(&'a str, Vec<usize>)> {
    let mut order: Vec<(&str, Vec<usize>)> = Vec::new();
    let mut at: HashMap<&str, usize> = HashMap::new();
    for (i, seg) in rows {
        let Some(seg) = seg else { continue };
        let slot = *at.entry(seg.as_str()).or_insert_with(|| {
            order.push((seg.as_str(), Vec::new()));
            order.len() - 1
        });
        order[slot].1.push(i);
    }
    order
}

fn counts(keys: &[String]) -> HashMap<&str, usize> {
    let mut out = HashMap::new();
    for k in keys {
        *out.entry(k.as_str()).or_default() += 1;
    }
    out
}

/// The group key of each row (index-aligned).
fn place(rows: &[&Vec<String>], base: &mut Vec<String>, depth: usize, total: usize) -> Vec<String> {
    let base_key = base.join("/");
    let mut keys = vec![base_key; rows.len()];
    for (seg, idxs) in buckets(rows.iter().enumerate().map(|(i, segs)| (i, segs.get(base.len())))) {
        let next_len = base.len() + 1;
        let dominant = depth < SPLIT_MAX_DEPTH && idxs.len() > SPLIT_MIN_COUNT && idxs.len() as f64 > SPLIT_MIN_SHARE * total as f64;
        let step = !base.is_empty() && jsre!(r"^(?:v\d+|api)$").is_match(seg) && next_len < SPLIT_MAX_DEPTH + 2 && idxs.iter().any(|&i| rows[i].len() > next_len);
        base.push(seg.to_owned());
        let next_key = base.join("/");
        if !dominant && !step {
            for &i in &idxs {
                keys[i] = next_key.clone();
            }
            base.pop();
            continue;
        }
        let under: Vec<&Vec<String>> = idxs.iter().map(|&i| rows[i]).collect();
        let sub = place(&under, base, if step && !dominant { depth } else { depth + 1 }, total);
        base.pop();
        let sizes = counts(&sub);
        for (j, &row) in idxs.iter().enumerate() {
            keys[row] = if sub[j] != next_key && sizes.get(sub[j].as_str()).copied().unwrap_or(0) < SPLIT_MIN_GROUP { next_key.clone() } else { sub[j].clone() };
        }
    }
    keys
}

/// Splits a group that swallows the backend; returns the group key of every static path that was split.
fn split_dominant(paths: &[Vec<String>]) -> HashMap<String, String> {
    let total = paths.len();
    let mut out = HashMap::new();
    for (seg, idxs) in buckets(paths.iter().enumerate().map(|(i, segs)| (i, segs.first()))) {
        if !(idxs.len() > SPLIT_MIN_COUNT && idxs.len() as f64 > SPLIT_MIN_SHARE * total as f64) {
            continue;
        }
        let rows: Vec<&Vec<String>> = idxs.iter().map(|&i| &paths[i]).collect();
        let keys = place(&rows, &mut vec![seg.to_owned()], 1, total);
        let sizes = counts(&keys);
        for (j, segs) in rows.iter().enumerate() {
            let key = if keys[j] != seg && sizes.get(keys[j].as_str()).copied().unwrap_or(0) < SPLIT_MIN_GROUP { seg.to_owned() } else { keys[j].clone() };
            out.insert(segs.join("/"), key);
        }
    }
    out
}

fn last_segment(key: &str) -> &str {
    key.rsplit('/').next().unwrap_or(key)
}

fn singular(s: &str) -> String {
    if let Some(stem) = s.strip_suffix("ies") {
        format!("{stem}y")
    } else {
        s.strip_suffix('s').unwrap_or(s).to_owned()
    }
}

fn path_of(item: &ResourceItem) -> Option<&str> {
    item.path.as_deref().filter(|p| !p.is_empty())
}

/// key -> resource; `None` is «other».
pub fn assign_resources(items: &[ResourceItem]) -> HashMap<String, Option<String>> {
    let endpoint_paths: Vec<Vec<String>> = items.iter().filter(|i| i.kind == "endpoint").filter_map(path_of).map(leading_static).collect();
    // the deployment prefix: leading static segments shared by every endpoint that has at least two of them
    let deep: Vec<&Vec<String>> = endpoint_paths.iter().filter(|s| s.len() >= 2).collect();
    let mut prefix: Vec<String> = Vec::new();
    if let (Some(first), Some(shortest)) = (deep.first(), deep.iter().map(|s| s.len()).min()) {
        prefix = first[..shortest - 1].to_vec();
        for segs in &deep {
            let n = prefix.iter().zip(segs.iter()).take_while(|(a, b)| a == b).count();
            prefix.truncate(n);
        }
    }
    let strip = |mut lead: Vec<String>| {
        if !prefix.is_empty() && lead.starts_with(&prefix) {
            lead.drain(..prefix.len());
        }
        lead
    };
    let groups = split_dominant(&endpoint_paths.iter().map(|s| strip(s.clone())).filter(|s| !s.is_empty()).collect::<Vec<_>>());
    let endpoint_resource = |path: &str| -> Option<String> {
        let segs = strip(leading_static(path));
        let first = segs.first()?;
        Some(groups.get(&segs.join("/")).unwrap_or(first).clone())
    };
    let by_endpoint: Vec<Option<String>> = items.iter().map(|i| if i.kind == "endpoint" { path_of(i).and_then(&endpoint_resource) } else { None }).collect();
    let mut seen = HashSet::new();
    let mut sorted: Vec<&str> = by_endpoint.iter().flatten().map(String::as_str).filter(|r| !r.is_empty() && seen.insert(*r)).collect();
    sorted.sort_by(|a, b| js::js_len(b).cmp(&js::js_len(a)).then_with(|| locale_compare(a, b)));
    // (resource, its last segment reduced to [a-z0-9], the singular of that)
    let names: Vec<(&str, String, String)> = sorted
        .iter()
        .map(|r| {
            let plain: String = last_segment(r).chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).collect();
            let one = singular(&plain);
            (*r, plain, one)
        })
        .collect();
    let table_resource = |name: &str| -> String {
        let key = table_key(name);
        let n = key.strip_prefix("table:").unwrap_or(&key);
        for (r, plain, one) in &names {
            if n == plain || n.strip_suffix('s') == Some(plain) || n.strip_suffix('s') == Some(one) {
                return (*r).to_owned();
            }
        }
        for (r, _, one) in &names {
            if one.len() >= 3 && n.starts_with(one.as_str()) {
                return (*r).to_owned();
            }
        }
        n.to_owned()
    };
    let mut out: HashMap<String, Option<String>> = HashMap::new();
    for (item, resolved) in items.iter().zip(&by_endpoint) {
        if item.kind == "link" {
            continue;
        }
        let resource = match item.resource.as_ref().filter(|r| !r.is_empty()) {
            Some(r) => Some(r.clone()),
            None if item.kind == "endpoint" => resolved.clone(),
            None if item.kind == "table" => Some(table_resource(&item.name)),
            None => None,
        };
        out.insert(item.key.clone(), resource);
    }
    for item in items {
        if item.kind != "link" {
            continue;
        }
        let resource = item.resource.clone().or_else(|| item.from.as_ref().filter(|f| !f.is_empty()).and_then(|f| out.get(f).cloned().flatten()));
        out.insert(item.key.clone(), resource);
    }
    out
}
