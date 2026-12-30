//! The pure helpers of `shared/structure.ts` that the view side needs: references, labels, statuses.
use crate::js;
use crate::jsre;
use crate::keys::{base_key, endpoint_key, parse_key, table_key};
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};

pub const STATUSES: [&str; 5] = ["draft", "live", "in_work", "diverged", "found"];

pub fn owner_status(status: &str) -> &'static str {
    match status {
        "live" => "ok",
        "draft" | "in_work" => "planned",
        _ => "attention",
    }
}

fn last_segment(key: &str) -> &str {
    key.rsplit('/').next().unwrap_or(key)
}

/// Visible labels of resource keys: the last segment, or `api / admin` when two keys end alike.
pub fn resource_labels<'a>(keys: impl IntoIterator<Item = &'a str>) -> HashMap<&'a str, String> {
    let list = js::unique(keys);
    let mut seen: HashMap<&str, usize> = HashMap::new();
    for k in &list {
        *seen.entry(last_segment(k)).or_default() += 1;
    }
    list.into_iter()
        .map(|k| {
            let label = if k.contains('/') && seen.get(last_segment(k)).copied().unwrap_or(0) > 1 { k.split('/').collect::<Vec<_>>().join(" / ") } else { last_segment(k).to_owned() };
            (k, label)
        })
        .collect()
}

/// A GET endpoint that serves a file.
pub fn is_static_file_route(method: Option<&str>, path: Option<&str>) -> bool {
    let Some(path) = path.filter(|p| !p.is_empty()) else { return false };
    if method.unwrap_or("GET").to_uppercase() != "GET" {
        return false;
    }
    let segs: Vec<&str> = path.split('?').next().unwrap_or("").split('/').filter(|s| !s.is_empty()).collect();
    let (Some(first), Some(last)) = (segs.first(), segs.last()) else { return false };
    jsre!(r"\.(?:ico|png|jpe?g|svg|webp|gif|txt|xml|json|webmanifest|js|css|map|woff2?|glb|gltf)$", "i").is_match(last) || jsre!(r"^(?:static|assets|img|images|fonts|favicon.*)$", "i").is_match(first)
}

#[derive(Clone, Copy)]
pub struct NodeRef<'a> {
    pub key: &'a str,
    pub kind: &'a str,
    pub name: &'a str,
}

/// An agent-written reference to a node key; `None` when unknown or ambiguous. "<unit>/<ref>" narrows the nodes to one
/// unit (the TypeScript recurses; a loop cannot overflow on a long hostile reference).
pub fn resolve_ref(reference: &str, nodes: &[NodeRef], known_units: Option<&[&str]>) -> Option<String> {
    let mut r = js::trim(reference);
    let mut nodes = std::borrow::Cow::Borrowed(nodes);
    let mut units = known_units;
    loop {
        if nodes.iter().any(|n| n.key == r) {
            return Some(r.to_owned());
        }
        if let Some(m) = jsre!(r"^unit:([a-z0-9][a-z0-9-]*)$").captures(r) {
            return units.filter(|u| u.contains(&&m[1])).map(|_| r.to_owned());
        }
        let Some((unit, rest)) = jsre!(r"^([a-z0-9][a-z0-9-]*)\/(.+)$").captures(r).and_then(|m| Some((m.get(1)?, m.get(2)?))) else { break };
        let in_unit: Vec<NodeRef> = nodes.iter().filter(|n| parse_key(n.key).unit == Some(unit.as_str())).copied().collect();
        if in_unit.is_empty() {
            break;
        }
        r = js::trim(&r[rest.start()..]);
        nodes = in_unit.into();
        units = None;
    }
    resolve_plain(r, &nodes)
}

fn resolve_plain(r: &str, nodes: &[NodeRef]) -> Option<String> {
    if let Some(m) = jsre!(r"^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)$", "i").captures(r) {
        let k = endpoint_key(&m[1], &m[2]);
        if nodes.iter().any(|n| n.key == k) {
            return Some(k);
        }
        let mut hits = nodes.iter().filter(|n| n.kind == "endpoint" && base_key(n.key) == k);
        return match (hits.next(), hits.next()) {
            (Some(one), None) => Some(one.key.to_owned()),
            _ => None,
        };
    }
    let lower = r.to_lowercase();
    let table = table_key(r);
    let mut named = nodes.iter().filter(|n| n.kind != "endpoint" && n.kind != "link" && (n.name.to_lowercase() == lower || (table_key(n.name) == table && n.kind == "table")));
    match (named.next(), named.next()) {
        (Some(one), None) => Some(one.key.to_owned()),
        _ => None,
    }
}

/// An endpoint key split once, for the many-to-many suffix matching.
#[derive(Clone, Copy)]
pub struct EndpointKey<'a> {
    pub unit: Option<&'a str>,
    pub method: &'a str,
    pub path: &'a str,
}

impl<'a> EndpointKey<'a> {
    pub fn parse(key: &'a str) -> Option<EndpointKey<'a>> {
        let m = jsre!(r"^endpoint:(?:([a-z0-9][a-z0-9-]*)\/)?([A-Z]+) (\/.*)$").captures(key)?;
        Some(EndpointKey { unit: m.get(1).map(|g| g.as_str()), method: m.get(2)?.as_str(), path: m.get(3)?.as_str() })
    }

    /// `endpointSuffixMatch(plan, code)`: the code path ends with the plan path (a deployment prefix differs).
    pub fn matches(&self, code: &EndpointKey) -> bool {
        self.method == code.method && self.path != "/" && !matches!((self.unit, code.unit), (Some(a), Some(b)) if a != b) && code.path.ends_with(self.path)
    }
}

/// The view's endpoints, ready for `resolveEndpointRef`.
pub struct Endpoints<'a> {
    nodes: Vec<NodeRef<'a>>,
    keys: HashSet<&'a str>,
    /// Filled on the first reference that needs suffix matching.
    parsed: OnceCell<Vec<(&'a str, Option<EndpointKey<'a>>)>>,
}

impl<'a> Endpoints<'a> {
    pub fn new(items: impl IntoIterator<Item = &'a serde_json::Map<String, serde_json::Value>>) -> Endpoints<'a> {
        let nodes: Vec<NodeRef> = items
            .into_iter()
            .filter(|i| super::text(i, "kind") == Some("endpoint"))
            .map(|i| NodeRef { key: super::text(i, "key").unwrap_or(""), kind: "endpoint", name: super::text(i, "name").unwrap_or("") })
            .collect();
        Endpoints { keys: nodes.iter().map(|n| n.key).collect(), parsed: OnceCell::new(), nodes }
    }

    pub fn resolve(&self, reference: &str) -> Option<String> {
        let trimmed = js::trim(reference);
        let direct = if self.keys.contains(trimmed) { Some(trimmed.to_owned()) } else { resolve_ref(reference, &self.nodes, None) };
        direct.filter(|s| !s.is_empty()).or_else(|| self.by_suffix(reference))
    }

    fn by_suffix(&self, reference: &str) -> Option<String> {
        let norm = if reference.starts_with("endpoint:") {
            reference.to_owned()
        } else {
            let probe = jsre!(r"^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)$", "i").captures(js::trim(reference))?;
            endpoint_key(&probe[1], &probe[2])
        };
        let wanted = EndpointKey::parse(&norm)?;
        let parsed = self.parsed.get_or_init(|| self.nodes.iter().map(|n| (n.key, EndpointKey::parse(n.key))).collect());
        let mut hits = parsed.iter().filter(|(_, k)| k.is_some_and(|k| wanted.matches(&k) || k.matches(&wanted)));
        match (hits.next(), hits.next()) {
            (Some(one), None) => Some(one.0.to_owned()),
            _ => None,
        }
    }
}
