//! The few pieces of `shared/design.ts` and `shared/structure.ts` the canvas needs: slugs, limits and canonical request keys.
use crate::js;
use regex::Regex;
use std::sync::LazyLock;

pub mod limits {
    pub const ACTIONS: usize = 60;
    pub const DATA: usize = 30;
    pub const STATES: usize = 16;
    pub const STEPS: usize = 60;
    pub const SLUG: usize = 48;
    pub const DOTTED: usize = 96;
    pub const TEXT: usize = 240;
}

fn word(s: &str) -> bool {
    !s.is_empty() && s.split('-').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

pub fn is_slug(s: &str) -> bool {
    s.len() <= limits::SLUG && word(s)
}

pub fn is_dotted(s: &str) -> bool {
    s.len() <= limits::DOTTED && s.split('.').all(word)
}

static ENDPOINT: LazyLock<Regex> = LazyLock::new(|| {
    let spaces = &js::SPACE_CLASS[1..js::SPACE_CLASS.len() - 1];
    let pattern = format!("^endpoint:(?:([a-z0-9][a-z0-9-]*)/)?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (/[^{spaces}]*)$");
    Regex::new(&pattern).expect("a constant pattern")
});

/// `:id`, `{id}`, `<int:id>` and `[id]` are all the parameter `{id}`.
static PARAMS: LazyLock<[Regex; 4]> = LazyLock::new(|| {
    [r"^:([^/{}]+?)\??(?:\{.*\})?$", r"^\{([^}]+)\}$", r"^<(?:[A-Za-z]+:)?([^>]+)>$", r"^\[([^\]]+)\]$"].map(|p| Regex::new(p).expect("a constant pattern"))
});

pub fn normalize_path(path: &str) -> String {
    let raw = js::trim(path).split(['?', '#']).next().unwrap_or("");
    let mut out = String::new();
    for seg in raw.split('/').filter(|s| !s.is_empty()) {
        out.push('/');
        match PARAMS.iter().find_map(|re| re.captures(seg)).and_then(|c| c.get(1)) {
            Some(name) => {
                out.push('{');
                out.push_str(name.as_str());
                out.push('}');
            }
            None => out.push_str(seg),
        }
    }
    if out.is_empty() {
        out.push('/');
    }
    out
}

/// `normalize_path` with parameter names erased and static segments lowercased.
pub fn path_shape(path: &str) -> String {
    normalize_path(path).split('/').map(|s| if s.len() >= 2 && s.starts_with('{') && s.ends_with('}') { "{}".to_string() } else { s.to_lowercase() }).collect::<Vec<_>>().join("/")
}

/// A request reference as the key the structure layer uses (`endpoint:POST /api/orders/{}/cancel`).
pub fn canonical_endpoint_ref(reference: &str) -> Option<String> {
    let collapsed = js::collapse_spaces(js::trim(reference));
    let m = ENDPOINT.captures(&collapsed)?;
    let unit = m.get(1).map_or_else(String::new, |u| format!("{}/", u.as_str()));
    Some(format!("endpoint:{unit}{} {}", &m[2], path_shape(&m[3])))
}
