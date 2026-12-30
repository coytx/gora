//! `routes-next.ts`: Next.js screens from file paths alone (app router and pages router).
use super::context::ScanContext;
use super::facts::Routes;
use super::js;
use super::types::{Ignored, ScanRoute, limits, scan_id};
use crate::jsre;
use std::collections::HashMap;

/// `[id]` -> `:id`, `[...s]` -> `:s+`, `[[...s]]` -> `:s*`.
fn convert_segment(seg: &str) -> String {
    if let Some(m) = jsre!(r"^\[\[\.\.\.(.+)\]\]$").captures(seg) {
        return format!(":{}*", &m[1]);
    }
    if let Some(m) = jsre!(r"^\[\.\.\.(.+)\]$").captures(seg) {
        return format!(":{}+", &m[1]);
    }
    match jsre!(r"^\[(.+)\]$").captures(seg) {
        Some(m) => format!(":{}", &m[1]),
        None => seg.to_owned(),
    }
}

/// `w[0].toUpperCase() + w.slice(1)`: only the first UTF-16 unit is raised.
pub(super) fn capitalize(word: &str) -> String {
    let mut chars = word.chars();
    match chars.next() {
        Some(c) if c.len_utf16() == 1 => c.to_uppercase().chain(chars).collect(),
        _ => word.to_owned(),
    }
}

fn title(s: &str) -> String {
    jsre!(r"[-_\s]+").split(s).filter(|w| !w.is_empty()).map(capitalize).collect::<Vec<_>>().join(" ")
}

/// The last static segment, followed by the parameters after it; "Home" for the root.
pub fn route_name(route: &str) -> String {
    let segs: Vec<&str> = route.split('/').filter(|s| !s.is_empty()).collect();
    if segs.is_empty() {
        return "Home".to_owned();
    }
    let split = segs.iter().rposition(|s| !s.starts_with(':')).map_or(0, |i| i + 1);
    let head = if split > 0 { title(segs[split - 1]) } else { String::new() };
    let parts: Vec<&str> = std::iter::once(head.as_str()).chain(segs[split..].iter().copied()).filter(|s| !s.is_empty()).collect();
    js::take(&parts.join(" "), limits::NAME)
}

fn join_route(segs: &[String]) -> String {
    if segs.is_empty() { "/".to_owned() } else { format!("/{}", segs.join("/")) }
}

struct Found<'a> {
    app: &'a str,
    route: String,
    file: &'a str,
    kind: &'static str,
}

pub fn extract_next_routes(ctx: &ScanContext) -> Routes {
    let mut ignored = Ignored::default();
    let mut found: Vec<Found> = Vec::new();
    let under = |app: &str, dir: &str| -> Vec<&str> {
        ctx.files
            .iter()
            .map(|f| f.path.as_str())
            .filter(|p| p.strip_prefix(dir).is_some_and(|r| r.starts_with('/')) && ctx.app_of(p).is_some_and(|a| a.id == app))
            .collect()
    };
    let non_route = jsre!(r"\.(stories|story|test|spec)\.[a-z]+$");
    for app in &ctx.apps {
        if ctx.expired() {
            ctx.truncate("The time budget ran out while reading Next routes");
            break;
        }
        if app.stacks.contains(&"next-app") {
            for dir in &app.app_dirs {
                for file in under(&app.id, dir) {
                    let mut parts: Vec<&str> = file[dir.len() + 1..].split('/').collect();
                    let base = parts.pop().unwrap_or("");
                    if parts.iter().any(|s| s.starts_with('_')) || non_route.is_match(base) {
                        continue;
                    }
                    if jsre!(r"^layout\.(tsx|ts|jsx|js)$").is_match(base) {
                        ignored.layouts += 1;
                        continue;
                    }
                    if jsre!(r"^route\.(ts|js|tsx|jsx)$").is_match(base) {
                        ignored.handlers += 1;
                        continue;
                    }
                    if !jsre!(r"^page\.(tsx|ts|jsx|js|mdx|md)$").is_match(base) {
                        continue;
                    }
                    // `(.)x`, `(...)x`: a route that renders over another one, never a screen of its own
                    if parts.iter().any(|s| jsre!(r"^(?:\((?:\.|\.\.|\.\.\.)\))+.").is_match(s)) {
                        ignored.intercepting += 1;
                        continue;
                    }
                    if parts.iter().any(|s| s.starts_with('@')) {
                        ignored.parallel += 1;
                        continue;
                    }
                    let segs: Vec<String> = parts.iter().filter(|s| !jsre!(r"^\([^.)][^)]*\)$").is_match(s)).map(|s| convert_segment(s)).collect();
                    found.push(Found { app: &app.id, route: join_route(&segs), file, kind: "next-app" });
                }
            }
        }
        if app.stacks.contains(&"next-pages") {
            let ext = jsre!(r"\.(tsx|ts|jsx|js|mdx|md)$");
            for dir in &app.pages_dirs {
                for file in under(&app.id, dir) {
                    let rel = &file[dir.len() + 1..];
                    let base = js::base_of(rel);
                    if !ext.is_match(base) || non_route.is_match(base) {
                        continue;
                    }
                    let stem = ext.replace(rel, "");
                    let mut parts: Vec<&str> = stem.split('/').collect();
                    if parts[0] == "api" {
                        ignored.handlers += 1;
                        continue;
                    }
                    if parts.len() == 1 && matches!(parts[0], "_app" | "_document" | "_error" | "404" | "500") {
                        continue;
                    }
                    if parts.last() == Some(&"index") {
                        parts.pop();
                    }
                    let segs: Vec<String> = parts.iter().map(|s| convert_segment(s)).collect();
                    found.push(Found { app: &app.id, route: join_route(&segs), file, kind: "next-pages" });
                }
            }
        }
    }
    let mut per_route: HashMap<(&str, &str), u32> = HashMap::new();
    for r in &found {
        *per_route.entry((r.app, r.route.as_str())).or_default() += 1;
    }
    let mut routes: Vec<ScanRoute> = found
        .iter()
        .map(|r| ScanRoute {
            id: scan_id("route", &[r.app, r.file]),
            app: r.app.to_owned(),
            route: js::take(&r.route, limits::ROUTE),
            file: r.file.to_owned(),
            kind: r.kind.to_owned(),
            confidence: if per_route.get(&(r.app, r.route.as_str())).copied().unwrap_or(1) > 1 { "medium" } else { "high" }.to_owned(),
            screen_key: None,
            name: Some(route_name(&r.route)),
            files: None,
        })
        .collect();
    routes.sort_by(|a, b| js::cmp_utf16(&a.app, &b.app).then_with(|| js::cmp_utf16(&a.route, &b.route)).then_with(|| js::cmp_utf16(&a.file, &b.file)));
    if routes.len() > limits::ROUTES {
        routes.truncate(limits::ROUTES);
        ctx.truncate(&format!("More than {} routes: only the first {} were kept", limits::ROUTES, limits::ROUTES));
    }
    Routes { routes, ignored }
}
