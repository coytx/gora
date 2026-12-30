//! `match.ts`: routes paired with design screens.
use super::js;
use super::keys::route_shape;
use super::model::Screen;
use super::types::ScanRoute;
use crate::jsre;
use std::collections::{HashMap, HashSet};

/// The app id of a screen key; `""` when the key has no app part.
pub fn app_of_screen_key(key: &str) -> &str {
    jsre!(r"^screen:([^/@]+)\/").captures(key).and_then(|m| m.get(1)).map_or("", |g| g.as_str())
}

fn norm_path(p: &str) -> String {
    let mut s = js::trim(p).replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_owned();
    }
    s.trim_start_matches('/').to_owned()
}

fn same_file(a: &str, b: &str) -> bool {
    let (x, y) = (norm_path(a), norm_path(b));
    if x.is_empty() || y.is_empty() {
        return false;
    }
    let ends = |long: &str, short: &str| long.strip_suffix(short).is_some_and(|head| head.ends_with('/'));
    x == y || ends(&x, &y) || ends(&y, &x)
}

/// Route id -> screen key: by source file within the app, then by app and route shape, then by source file anywhere.
pub fn match_routes_to_screens<'a>(routes: impl IntoIterator<Item = &'a ScanRoute>, screens: &[Screen]) -> HashMap<String, String> {
    let mut out: HashMap<String, String> = HashMap::new();
    let mut rs: Vec<&ScanRoute> = routes.into_iter().collect();
    rs.sort_by(|a, b| js::cmp_utf16(&a.id, &b.id));
    let mut ss: Vec<&Screen> = screens.iter().collect();
    ss.sort_by(|a, b| js::cmp_utf16(&a.key, &b.key));
    let mut used: HashSet<&str> = HashSet::new();
    let file_hit = |s: &Screen, r: &ScanRoute| s.source_file().is_some_and(|f| !r.file.is_empty() && same_file(f, &r.file));
    for r in &rs {
        if let Some(s) = ss.iter().find(|s| !used.contains(s.key.as_str()) && app_of_screen_key(&s.key) == r.app && file_hit(s, r)) {
            out.insert(r.id.clone(), s.key.clone());
            used.insert(&s.key);
        }
    }
    let shapes: Vec<String> = ss.iter().map(|s| route_shape(&s.route)).collect();
    for r in &rs {
        if out.contains_key(&r.id) {
            continue;
        }
        let shape = route_shape(&r.route);
        let hit = ss.iter().zip(&shapes).find(|(s, sh)| !used.contains(s.key.as_str()) && app_of_screen_key(&s.key) == r.app && **sh == shape);
        if let Some((s, _)) = hit {
            out.insert(r.id.clone(), s.key.clone());
            used.insert(&s.key);
        }
    }
    for r in &rs {
        if out.contains_key(&r.id) {
            continue;
        }
        if let Some(s) = ss.iter().find(|s| !used.contains(s.key.as_str()) && file_hit(s, r)) {
            out.insert(r.id.clone(), s.key.clone());
            used.insert(&s.key);
        }
    }
    out
}
