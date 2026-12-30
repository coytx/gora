//! The pure key, path and limit helpers of `shared/structure.ts` that the extractors use.
use crate::{js, jsre};

pub const LIMIT_NODES: usize = 2000;
pub const LIMIT_LINKS: usize = 6000;
pub const LIMIT_ITEMS: usize = 4000;
pub const LIMIT_EVIDENCE: usize = 5;
pub const LIMIT_SUMMARY: usize = 240;
pub const LIMIT_NAME: usize = 160;
pub const LIMIT_PATH: usize = 300;
pub const LIMIT_FIELDS: usize = 120;
pub const LIMIT_COLUMNS: usize = 200;
pub const LIMIT_INPUTS: usize = 8;
pub const LIMIT_OUTPUTS: usize = 12;
pub const LIMIT_MIDDLEWARE: usize = 20;

pub const LOGIC_STEPS_PER_FLOW: usize = 150;
pub const LOGIC_CALL_DEPTH: u32 = 4;
pub const LOGIC_BRANCH_DEPTH: u32 = 4;
pub const LOGIC_FN_BUDGET: u32 = 500;
pub const LOGIC_FLOWS_BYTES: usize = 2_500_000;
pub const LOGIC_APPS: usize = 12;
pub const LOGIC_CLIENT_CALLS: usize = 800;
pub const LOGIC_MAP_EDGES: usize = 4000;
pub const LOGIC_MAP_NODES: usize = 1500;
pub const LOGIC_LABEL: usize = 160;
pub const LOGIC_COND: usize = 160;

/// "/api/v1/orders/:id{[0-9]+}/", "/orders/<int:id>", "/orders/[id]" -> "/api/v1/orders/{id}" (names kept).
pub fn normalize_path(path: &str) -> String {
    let head = js::trim(path).split(['?', '#']).next().unwrap_or("");
    let segs: Vec<String> = head
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|seg| {
            let m = jsre!(r"^:([^/{}]+?)\??(?:\{.*\})?$")
                .captures(seg)
                .or_else(|| jsre!(r"^\{([^}]+)\}$").captures(seg))
                .or_else(|| jsre!(r"^<(?:[a-z]+:)?([^>]+)>$", "i").captures(seg))
                .or_else(|| jsre!(r"^\[([^\]]+)\]$").captures(seg));
            match m {
                Some(m) => format!("{{{}}}", &m[1]),
                None => seg.to_owned(),
            }
        })
        .collect();
    format!("/{}", segs.join("/"))
}

/// `normalize_path` with parameter names erased and static segments lowercased: the matching shape.
pub fn path_shape(path: &str) -> String {
    normalize_path(path).split('/').map(|s| if jsre!(r"^\{.*\}$").is_match(s) { "{}".to_owned() } else { s.to_lowercase() }).collect::<Vec<_>>().join("/")
}

pub fn slug(s: &str) -> String {
    let lower = js::trim(s).to_lowercase();
    let dashed = jsre!(r"[^a-z0-9]+").replace_all(&lower, "-");
    dashed.trim_matches('-').to_owned()
}

pub fn unit_node_key(unit: &str) -> String {
    format!("unit:{unit}")
}

pub struct ParsedKey<'a> {
    pub kind: &'a str,
    pub unit: Option<&'a str>,
    pub rest: &'a str,
}

pub fn parse_key(key: &str) -> ParsedKey<'_> {
    if let Some(m) = jsre!(r"^(endpoint|table):(?:([a-z0-9][a-z0-9-]*)\/)?([\s\S]*)$").captures(key) {
        let get = |i| m.get(i).map(|g| g.as_str());
        return ParsedKey { kind: get(1).unwrap_or(""), unit: get(2), rest: get(3).unwrap_or("") };
    }
    if let Some(m) = jsre!(r"^unit:([a-z0-9][a-z0-9-]*)$").captures(key) {
        return ParsedKey { kind: "unit", unit: m.get(1).map(|g| g.as_str()), rest: "" };
    }
    match key.split_once(':') {
        Some((kind, rest)) => ParsedKey { kind, unit: None, rest },
        None => ParsedKey { kind: key, unit: None, rest: "" },
    }
}

/// Scope an endpoint or table key by a unit (idempotent); other keys are returned as they are.
pub fn scope_key(key: &str, unit: Option<&str>) -> String {
    let Some(unit) = unit.filter(|u| !u.is_empty()) else { return key.to_owned() };
    let p = parse_key(key);
    if matches!(p.kind, "endpoint" | "table") && p.unit.is_none() { format!("{}:{unit}/{}", p.kind, p.rest) } else { key.to_owned() }
}

/// The plain (unscoped) form of a key.
pub fn base_key(key: &str) -> String {
    let p = parse_key(key);
    if matches!(p.kind, "endpoint" | "table") && p.unit.is_some() { format!("{}:{}", p.kind, p.rest) } else { key.to_owned() }
}

pub fn endpoint_key(method: &str, path: &str) -> String {
    format!("endpoint:{} {}", method.to_uppercase(), path_shape(path))
}
pub fn table_key(name: &str) -> String {
    let last = name.rsplit('.').next().unwrap_or(name).to_lowercase();
    format!("table:{}", last.chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).collect::<String>())
}
pub fn service_key(name_or_host: &str) -> String {
    format!("service:{}", slug(name_or_host))
}
pub fn queue_key(name: &str) -> String {
    format!("queue:{}", slug(name))
}
pub fn link_key(from: &str, relation: &str, to: &str) -> String {
    format!("link:{from}>{relation}>{to}")
}

/// 16 hex chars, FNV-1a twice over the UTF-16 units.
pub fn id_of_key(key: &str) -> String {
    let (mut a, mut b) = (0x811c_9dc5_u32, 0x0100_0193_u32 ^ 0x9e37_79b9);
    for u in key.encode_utf16() {
        a = (a ^ u32::from(u)).wrapping_mul(0x0100_0193);
        b = (b ^ u32::from(u)).wrapping_mul(0x85eb_ca6b);
    }
    format!("s{a:08x}{b:08x}")
}

/// The same route up to a prefix (`/api/v1/orders/{}` ends with `/orders/{}`); two different units never match.
pub fn endpoint_suffix_match(plan_key: &str, code_key: &str) -> bool {
    let re = jsre!(r"^endpoint:(?:([a-z0-9][a-z0-9-]*)\/)?([A-Z]+) (\/.*)$");
    let (Some(p), Some(c)) = (re.captures(plan_key), re.captures(code_key)) else { return false };
    if p[2] != c[2] || &p[3] == "/" {
        return false;
    }
    if let (Some(a), Some(b)) = (p.get(1), c.get(1))
        && a.as_str() != b.as_str()
    {
        return false;
    }
    c[3].ends_with(&p[3])
}
