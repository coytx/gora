//! `keys.ts`: the names the scan gives things.
use super::js;
use super::model::{is_dotted, is_slug};
use crate::jsre;
use crate::keys::slug;

/// `/orders/:id/edit` and `/orders/:orderId/edit` are one route.
pub fn route_shape(route: &str) -> String {
    let path = route.split(['?', '#']).next().unwrap_or("");
    let segs: Vec<String> = path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| {
            if jsre!(r"^:[^/]*[+*]\??$").is_match(s) || s.starts_with('*') {
                "*".to_owned()
            } else if s.starts_with(':') || jsre!(r"^\[.+\]$").is_match(s) || jsre!(r"^\{.+\}$").is_match(s) {
                ":".to_owned()
            } else {
                s.to_lowercase()
            }
        })
        .collect();
    format!("/{}", segs.join("/"))
}

/// `/` -> `home`, `/orders/:id/edit` -> `orders.id.edit`.
pub fn route_slug(route: &str) -> String {
    let path = route.split(['?', '#']).next().unwrap_or("");
    let parts: Vec<String> = path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| {
            let cleaned = s.trim_start_matches([':', '*']).trim_end_matches(['+', '*', '?']);
            let made = slug(cleaned);
            if made.is_empty() { "x".to_owned() } else { made }
        })
        .collect();
    let joined = if parts.is_empty() { "home".to_owned() } else { parts.iter().map(|p| js::take(p, 40)).collect::<Vec<_>>().join(".") };
    let joined = js::take(&joined, 96);
    let joined = joined.trim_end_matches(['.', '-']);
    if is_dotted(joined) { joined.to_owned() } else { "page".to_owned() }
}

pub fn route_screen_key(app: &str, route: &str) -> String {
    let app_slug = if is_slug(app) { app.to_owned() } else { slug(app) };
    let app_slug = if app_slug.is_empty() { "web".to_owned() } else { app_slug };
    format!("screen:{app_slug}/{}", route_slug(route))
}

/// `Button` -> `button`, `OrderTable` -> `order-table`.
pub fn component_slug(name: &str) -> Option<String> {
    let s = jsre!(r"([a-z0-9])([A-Z])").replace_all(name, "${1}-${2}");
    let s = jsre!(r"([A-Z]+)([A-Z][a-z])").replace_all(&s, "${1}-${2}");
    let out = js::take(&slug(&s), 48);
    let out = out.trim_end_matches('-');
    (!out.is_empty() && is_slug(out)).then(|| out.to_owned())
}
