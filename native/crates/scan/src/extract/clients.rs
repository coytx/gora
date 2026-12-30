//! `extract/clients.ts`: the packages that call the API with fetch, axios, ky, `$fetch` or the Hono RPC client, matched
//! to the endpoints by path shape. A call that cannot be matched to exactly one endpoint is counted, never guessed.
use super::flow_external::request_of;
use super::ordered::Ordered;
use super::types::{Ctx, NodeRef, PackageJson};
use crate::ast::K;
use crate::js::{self, Obj, str_of};
use crate::keys::{LOGIC_APPS, LOGIC_CLIENT_CALLS, endpoint_suffix_match, normalize_path, path_shape, slug};
use crate::{jsre, obj};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub struct Clients {
    pub apps: Vec<Obj>,
    pub client_calls: Vec<Obj>,
}

struct Endpoint {
    key: String,
    shape: String,
}

fn matched(shapes: &HashMap<&str, Vec<Endpoint>>, method: &str, shape: &str, absolute: bool) -> Option<String> {
    let list = shapes.get(method).map_or(&[] as &[Endpoint], Vec::as_slice);
    let exact: Vec<&Endpoint> = list.iter().filter(|e| e.shape == shape).collect();
    if exact.len() == 1 {
        return Some(exact[0].key.clone());
    }
    if exact.len() > 1 || absolute {
        return None;
    }
    let client_key = format!("endpoint:{method} {shape}");
    let mut loose = list.iter().filter(|e| endpoint_suffix_match(&client_key, &e.key) || endpoint_suffix_match(&e.key, &client_key));
    match (loose.next(), loose.next()) {
        (Some(one), None) => Some(one.key.clone()),
        _ => None,
    }
}

/// A url template to its path: origin, query and a leading dynamic base removed. The flag says the url is outside.
fn path_of(template: &str, base: Option<&str>) -> Option<(String, bool)> {
    let mut url = js::trim(template).to_owned();
    if let Some(b) = base.filter(|b| !b.is_empty())
        && !jsre!(r"^(https?:)?\/\/", "i").is_match(&url)
        && !url.starts_with('{')
    {
        url = format!("{}/{}", b.trim_end_matches('/'), url.trim_start_matches('/'));
    }
    let mut absolute = false;
    if let Some(origin) = jsre!(r"^https?:\/\/[^/]*", "i").find(&url).map(|m| m.as_str().to_owned()) {
        url = url[origin.len()..].to_owned();
        if url.is_empty() {
            url.push('/');
        }
        absolute = !jsre!(r"^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])", "i").is_match(&origin);
    }
    if url.starts_with('{')
        && let Some(close) = url.find('}')
        && matches!(url[close + 1..].chars().next(), None | Some('/'))
    {
        url = url[close + 1..].to_owned();
    }
    let mut url = url.split(['?', '#']).next().unwrap_or("").to_owned();
    if !url.starts_with('/') {
        url.insert(0, '/');
    }
    if url == "/" && !js::trim(template).ends_with('/') {
        return None;
    }
    Some((url, absolute))
}

/// The Hono RPC call `client.api.v1.orders[':id'].$get(...)`.
fn rpc_call(ctx: &Ctx, call: NodeRef) -> Option<(&'static str, String)> {
    let sf = ctx.sf(call);
    let callee = sf.unwrap_expr(sf.expr(call.n)?);
    if sf.kind(callee) != K::PropAccess {
        return None;
    }
    let method = match sf.text_of(sf.name(callee)?) {
        "$get" => "GET",
        "$post" => "POST",
        "$put" => "PUT",
        "$patch" => "PATCH",
        "$delete" => "DELETE",
        "$head" => "HEAD",
        "$options" => "OPTIONS",
        _ => return None,
    };
    let mut segs: Vec<String> = Vec::new();
    let mut n = sf.unwrap_expr(sf.expr(callee)?);
    for _ in 0..12 {
        match sf.kind(n) {
            K::PropAccess => {
                segs.push(sf.text_of(sf.name(n)?).to_owned());
                n = sf.unwrap_expr(sf.expr(n)?);
            }
            K::ElemAccess => {
                let k = ctx.project.const_string(sf.field(n, crate::ast::F::Arg).map(|a| call.at(a)), 0);
                segs.push(k.unwrap_or_else(|| "{param}".into()));
                n = sf.unwrap_expr(sf.expr(n)?);
            }
            _ => break,
        }
    }
    segs.reverse();
    if segs.is_empty() {
        return None;
    }
    let init = ctx.project.resolve_ident(call.at(n), sf.ident_text(n)?)?.init?;
    let isf = ctx.sf(init);
    let made = isf.unwrap_expr(init.n);
    if isf.kind(made) != K::Call || isf.expr(made).map(|c| isf.unwrap_expr(c)).and_then(|c| isf.ident_text(c)) != Some("hc") {
        return None;
    }
    let parts: Vec<String> = segs.iter().map(|s| normalize_path(s)[1..].to_owned()).collect();
    Some((method, format!("/{}", parts.join("/"))))
}

pub fn extract_clients(ctx: &Ctx, endpoints: &[Obj], packages: &[PackageJson], handler_files: &[u32]) -> Clients {
    let mut pkg_dirs: Vec<&str> = packages.iter().map(|p| p.dir.as_str()).collect();
    pkg_dirs.sort_by_key(|d| std::cmp::Reverse(js::js_len(d)));
    let package_of = |file: &str| pkg_dirs.iter().copied().find(|d| file.strip_prefix(d).is_some_and(|r| r.is_empty() || r.starts_with('/')));
    let api_dirs: HashSet<&str> = handler_files.iter().filter_map(|&f| package_of(ctx.project.path(f))).filter(|d| !d.is_empty()).collect();
    let mut shapes: HashMap<&str, Vec<Endpoint>> = HashMap::new();
    for e in endpoints {
        let (method, path) = (str_of(e, "method"), str_of(e, "path"));
        if str_of(e, "kind") == "endpoint" && !method.is_empty() && !path.is_empty() {
            shapes.entry(method).or_default().push(Endpoint { key: str_of(e, "key").to_owned(), shape: path_shape(path) });
        }
    }

    let mut app_info: Ordered<&PackageJson> = Ordered::default();
    let mut out: Vec<Obj> = Vec::new();
    for f in ctx.project.file_ids() {
        if (ctx.expired)() || out.len() >= LOGIC_CLIENT_CALLS {
            break;
        }
        let file = ctx.project.path(f);
        let sf = ctx.project.sf(f);
        let Some(dir) = package_of(file).filter(|d| !d.is_empty()) else { continue };
        if api_dirs.contains(dir) || !jsre!(r"\b(fetch|axios|ky|\$fetch|ofetch|got|hc)\b").is_match(&sf.text) {
            continue;
        }
        let Some(pkg) = packages.iter().find(|p| p.dir == dir) else { continue };
        let mut found: Vec<(String, String, Option<String>, u32)> = Vec::new();
        for n in sf.descendants(0) {
            if sf.kind(n) != K::Call {
                continue;
            }
            let call = NodeRef { f, n };
            if let Some((method, template)) = rpc_call(ctx, call) {
                found.push((method.to_owned(), template, None, n));
                continue;
            }
            if let Some(req) = request_of(ctx, call)
                && let Some(template) = req.template.filter(|t| !t.is_empty())
            {
                found.push((req.method, template, req.base, n));
            }
        }
        for (method, template, base, node) in found {
            if !matches!(method.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS") {
                continue;
            }
            let Some((path, absolute)) = path_of(&template, base.as_deref()) else { continue };
            let shape = path_shape(&path);
            let endpoint = matched(&shapes, &method, &shape, absolute);
            // an absolute external url that matches nothing is not our API: ignored, not counted
            if absolute && endpoint.is_none() {
                continue;
            }
            let slugged = slug(js::basename(dir));
            let app = format!("app:{}", if slugged.is_empty() { "app" } else { &slugged });
            if !app_info.contains(&app) {
                app_info.insert(&app, pkg);
            }
            out.push(obj! {
                "app": app, "method": method, "pathShape": js::take(&shape, 300), "endpoint": endpoint.map_or(Value::Null, Value::from),
                "evidence": json!([{ "file": ctx.rel(f), "line": sf.line_of(node) }]),
            });
            if out.len() >= LOGIC_CLIENT_CALLS {
                break;
            }
        }
    }

    let mut apps: Vec<Obj> = Vec::new();
    for (key, info) in app_info.iter() {
        if apps.len() >= LOGIC_APPS {
            break;
        }
        let has = |name: &str| ["dependencies", "devDependencies"].iter().any(|d| info.json.get(*d).and_then(Value::as_object).is_some_and(|o| o.contains_key(name)));
        let framework = ["react-native", "react", "vue", "svelte", "next", "nuxt", "expo", "solid-js", "angular", "@angular/core", "vite", "electron"].into_iter().find(|f| has(f));
        let name = info.json.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).unwrap_or_else(|| js::basename(&info.dir));
        let dir = js::relative(&ctx.root, &info.dir);
        let mut app = obj! { "key": key, "name": js::take(name, 120), "dir": if dir.is_empty() { ".".to_owned() } else { dir } };
        if let Some(f) = framework {
            app.insert("framework".into(), f.into());
        }
        apps.push(app);
    }
    let keys: HashSet<&str> = apps.iter().map(|a| str_of(a, "key")).collect();
    out.retain(|c| keys.contains(str_of(c, "app")));
    Clients { apps, client_calls: out }
}
