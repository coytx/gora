//! `extract/flow-external.ts`: calls that leave the process. HTTP clients (`fetch`, axios, got, ky, `$fetch`, undici)
//! and SDKs (`new Stripe(key)`). Shared by the flow and links extractors so both produce the same services.
use super::types::{Ctx, NodeRef};
use crate::ast::K;
use crate::js;
use crate::jsre;
use crate::keys::service_key;

#[derive(Clone)]
pub struct ExternalCall {
    pub service: String,
    /// Display name of the service: the host, the env var, or the package.
    pub name: String,
    pub service_kind: &'static str,
    pub host: Option<String>,
    pub client: &'static str,
    pub http_method: Option<String>,
    pub url_template: Option<String>,
    pub host_known: bool,
    pub label: String,
}

/// The request an HTTP-client call makes. No host rules.
pub struct Request {
    pub client: &'static str,
    pub method: String,
    pub template: Option<String>,
    pub base: Option<String>,
}

fn is_http_client(name: &str) -> bool {
    matches!(name, "axios" | "got" | "ky" | "$fetch" | "ofetch" | "undici" | "request" | "superagent")
}

/// Packages whose `new X()` is infrastructure, not a service of its own.
fn sdk_denied(spec: &str) -> bool {
    jsre!(r"^hono($|\/)|^@hono\/|^zod($|\/)|^drizzle-orm($|\/)|^drizzle-kit|^node:|^typescript$|^@types\/|^(pg|postgres|mysql2?|better-sqlite3|sqlite3|bun:sqlite|@libsql\/.*|@neondatabase\/.*|@vercel\/postgres)($|\/)|^(bullmq|bull|pg-boss|kafkajs|amqplib|events|eventemitter3|mitt)($|\/)|^(fs|path|url|util|stream|crypto|os|child_process|http|https|net|buffer)$")
        .is_match(spec)
}

fn method_of(ctx: &Ctx, opts: Option<NodeRef>, fallback: &str) -> String {
    let value = opts.and_then(|o| {
        let prop = ctx.sf(o).object_prop(Some(o.n), "method")?;
        ctx.project.const_string(Some(o.at(prop)), 0)
    });
    value.unwrap_or_else(|| fallback.to_owned()).to_uppercase()
}

struct Service {
    service: String,
    name: String,
    host: Option<String>,
    host_known: bool,
    url: String,
}

/// The service and url of a url template; `None` when the host is neither literal nor an env value.
fn service_of_url(template: Option<&str>, base: Option<&str>) -> Option<Service> {
    let url = match (template, base) {
        (Some(t), Some(b)) if !t.is_empty() && !b.is_empty() && !jsre!(r"^https?:\/\/", "i").is_match(t) && !t.starts_with('{') => {
            format!("{}/{}", b.trim_end_matches('/'), t.trim_start_matches('/'))
        }
        _ => template?.to_owned(),
    };
    if url.is_empty() {
        return None;
    }
    if let Some(m) = jsre!(r"^https?:\/\/([^/:?#{]+)", "i").captures(js::trim(&url)) {
        let host = m[1].to_lowercase();
        return Some(Service { service: service_key(&host), name: host.clone(), host: Some(host), host_known: true, url });
    }
    let env = jsre!(r"^\{\$([A-Za-z_]\w*)\}").captures(&url)?[1].to_owned();
    Some(Service { service: service_key(&env), name: env, host: None, host_known: false, url })
}

struct Instance {
    client: String,
    base: Option<String>,
}

/// `X.create({baseURL})` / `X.extend(...)` behind an identifier.
fn client_instance(ctx: &Ctx, ident: NodeRef) -> Option<Instance> {
    let init = ctx.project.resolve_ident(ident, ctx.sf(ident).text_of(ident.n))?.init?;
    let sf = ctx.sf(init);
    let call = sf.unwrap_expr(init.n);
    if sf.kind(call) != K::Call {
        return None;
    }
    let callee = sf.unwrap_expr(sf.expr(call)?);
    if sf.kind(callee) != K::PropAccess || !matches!(sf.text_of(sf.name(callee)?), "create" | "extend") {
        return None;
    }
    let root = sf.unwrap_expr(sf.expr(callee)?);
    let client = sf.ident_text(root).filter(|r| is_http_client(r))?.to_owned();
    let base = sf.arg(call, 0).and_then(|cfg| {
        let prop = sf.object_prop(Some(cfg), "baseURL").or_else(|| sf.object_prop(Some(cfg), "prefixUrl")).or_else(|| sf.object_prop(Some(cfg), "baseUrl"))?;
        ctx.project.eval_url(Some(init.at(prop)), 0, None)
    });
    Some(Instance { client, base })
}

pub fn request_of(ctx: &Ctx, call: NodeRef) -> Option<Request> {
    let sf = ctx.sf(call);
    let callee = sf.unwrap_expr(sf.expr(call.n)?);
    let client: &'static str;
    let method: String;
    let mut url_arg = sf.arg(call.n, 0).map(|a| call.at(a));
    let opts = sf.arg(call.n, 1).map(|a| call.at(a));
    let mut base: Option<String> = None;
    // the url and method of `x({ url, method })`
    let object_first = |sf: &crate::ast::SourceFile| sf.arg(call.n, 0).map(|a| sf.unwrap_expr(a)).filter(|&f| sf.kind(f) == K::Object);
    let has_fn = |n: u32| ctx.project.resolve_ident(call.at(n), sf.text_of(n)).is_some_and(|d| d.func.is_some());
    if let Some(name) = sf.ident_text(callee) {
        if matches!(name, "fetch" | "$fetch" | "ofetch") {
            client = if name == "fetch" { "fetch" } else { "other" };
            method = method_of(ctx, opts, "GET");
        } else if is_http_client(name) && !has_fn(callee) {
            client = if name == "axios" { "axios" } else { "other" };
            if let Some(first) = object_first(sf) {
                url_arg = sf.object_prop(Some(first), "url").map(|a| call.at(a));
                method = method_of(ctx, Some(call.at(first)), "GET");
                let b = sf.object_prop(Some(first), "baseURL").and_then(|p| ctx.project.eval_url(Some(call.at(p)), 0, None));
                base = b.filter(|b| !b.is_empty());
            } else {
                method = method_of(ctx, opts, "GET");
            }
        } else {
            let inst = client_instance(ctx, call.at(callee))?;
            client = if inst.client == "axios" { "axios" } else { "other" };
            base = inst.base;
            method = method_of(ctx, opts, "GET");
        }
    } else if sf.kind(callee) == K::PropAccess {
        let root = sf.unwrap_expr(sf.expr(callee)?);
        let name = sf.text_of(sf.name(callee)?);
        if sf.kind(root) == K::PropAccess
            && sf.name(root).map(|n| sf.text_of(n)) == Some("fetch")
            && sf.expr(root).is_some_and(|o| matches!(sf.get_text(o), "globalThis" | "window" | "self"))
        {
            return None;
        }
        match sf.ident_text(root) {
            Some("globalThis") if name == "fetch" => {
                method = method_of(ctx, opts, "GET");
                client = "fetch";
            }
            Some(object) if matches!(name, "get" | "post" | "put" | "patch" | "delete" | "head" | "request" | "options") => {
                let inst = if is_http_client(object) && !has_fn(root) { Instance { client: object.to_owned(), base: None } } else { client_instance(ctx, call.at(root))? };
                client = if inst.client == "axios" { "axios" } else { "other" };
                base = inst.base;
                if name == "request" {
                    if let Some(first) = object_first(sf) {
                        url_arg = sf.object_prop(Some(first), "url").map(|a| call.at(a));
                        method = method_of(ctx, Some(call.at(first)), "GET");
                    } else {
                        method = method_of(ctx, opts, "GET");
                    }
                } else {
                    method = name.to_uppercase();
                }
            }
            _ => return None,
        }
    } else {
        return None;
    }
    let url_arg = url_arg?;
    Some(Request { client, method, template: ctx.project.eval_url(Some(url_arg), 0, None), base })
}

pub fn http_call(ctx: &Ctx, call: NodeRef) -> Option<ExternalCall> {
    let req = request_of(ctx, call)?;
    let Some(svc) = service_of_url(req.template.as_deref(), req.base.as_deref()) else {
        let parts: Vec<&str> = ctx.project.path(call.f).split('/').collect();
        let tail = parts[parts.len().saturating_sub(3)..].join("/");
        ctx.warn(&format!("{tail}:{}: outgoing HTTP call with an unknown host, the step is not shown", ctx.sf(call).line_of(call.n)));
        return None;
    };
    Some(ExternalCall {
        label: js::take(&format!("{} {}", req.method, svc.name), 160),
        service: svc.service,
        name: svc.name,
        service_kind: "http",
        host: svc.host,
        client: req.client,
        http_method: Some(req.method),
        url_template: Some(js::take(&svc.url, 300)),
        host_known: svc.host_known,
    })
}

/// The constructor name of `new C(...)`.
fn ctor_of_new(ctx: &Ctx, node: NodeRef) -> Option<NodeRef> {
    let sf = ctx.sf(node);
    let e = sf.unwrap_expr(node.n);
    if sf.kind(e) != K::New {
        return None;
    }
    let c = sf.unwrap_expr(sf.expr(e)?);
    sf.is_ident(c).then(|| node.at(c))
}

fn fn_of_callee(ctx: &Ctx, call: NodeRef) -> Option<NodeRef> {
    let sf = ctx.sf(call);
    let callee = sf.unwrap_expr(sf.expr(call.n)?);
    ctx.project.resolve_ident(call.at(callee), sf.ident_text(callee)?)?.func
}

/// `steps` bounds the whole search: factories that return what they build from each other never end otherwise.
fn from_ident(ctx: &Ctx, id: NodeRef, depth: u32, steps: u32) -> Option<NodeRef> {
    if depth > 3 || steps > 50 {
        return None;
    }
    let init = ctx.project.resolve_ident(id, ctx.sf(id).text_of(id.n))?.init?;
    let sf = ctx.sf(init);
    let init = init.at(sf.unwrap_expr(init.n));
    if let Some(direct) = ctor_of_new(ctx, init) {
        return Some(direct);
    }
    match sf.kind(init.n) {
        K::Ident => from_ident(ctx, init, depth + 1, steps + 1),
        K::Call => factory_ctor(ctx, fn_of_callee(ctx, init)?, steps + 1),
        _ => None,
    }
}

fn factory_ctor(ctx: &Ctx, func: NodeRef, steps: u32) -> Option<NodeRef> {
    let sf = ctx.sf(func);
    let body = sf.body(func.n)?;
    if sf.kind(body) != K::Block {
        return ctor_of_new(ctx, func.at(body));
    }
    for st in sf.statements(body) {
        if sf.kind(st) == K::Return
            && let Some(expr) = sf.expr(st)
        {
            let e = func.at(sf.unwrap_expr(expr));
            if let Some(direct) = ctor_of_new(ctx, e) {
                return Some(direct);
            }
            if sf.is_ident(e.n) {
                return from_ident(ctx, e, 1, steps + 1);
            }
        }
    }
    None
}

/// `x.a.b(...)` where `x` is `new Ctor(...)` (or a factory returning one) and Ctor comes from an installed package.
pub fn sdk_call(ctx: &Ctx, call: NodeRef) -> Option<ExternalCall> {
    let sf = ctx.sf(call);
    let callee = sf.unwrap_expr(sf.expr(call.n)?);
    if sf.kind(callee) != K::PropAccess {
        return None;
    }
    let mut root = sf.unwrap_expr(sf.expr(callee)?);
    let mut hops = 0;
    while sf.kind(root) == K::PropAccess && hops < 4 {
        root = sf.unwrap_expr(sf.expr(root)?);
        hops += 1;
    }
    let ctor = match sf.kind(root) {
        K::Ident => from_ident(ctx, call.at(root), 0, 0),
        K::Call => fn_of_callee(ctx, call.at(root)).and_then(|f| factory_ctor(ctx, f, 0)),
        K::New => ctor_of_new(ctx, call.at(root)),
        _ => None,
    }?;
    let (spec, _) = ctx.project.import_of(ctor.f, ctx.sf(ctor).text_of(ctor.n))?;
    if spec.starts_with('.') || ctx.project.is_project_spec(ctor.f, &spec) || sdk_denied(&spec) {
        return None;
    }
    let parts: Vec<&str> = spec.split('/').collect();
    let pkg = if spec.starts_with('@') { parts[..parts.len().min(2)].join("/") } else { parts.first().copied().unwrap_or("").to_owned() };
    let mut names = vec![sf.text_of(sf.name(callee)?)];
    let mut n = sf.unwrap_expr(sf.expr(callee)?);
    while sf.kind(n) == K::PropAccess && names.len() < 100 {
        names.push(sf.text_of(sf.name(n)?));
        n = sf.unwrap_expr(sf.expr(n)?);
    }
    names.reverse();
    Some(ExternalCall {
        service: service_key(&pkg),
        label: js::take(&format!("{pkg} {}", names.join(".")), 160),
        name: pkg,
        service_kind: "sdk",
        host: None,
        client: "sdk",
        http_method: None,
        url_template: None,
        host_known: false,
    })
}

/// The outgoing call of a call expression, if it is one (HTTP client first, then SDK).
pub fn detect(ctx: &Ctx, call: NodeRef) -> Option<ExternalCall> {
    http_call(ctx, call).or_else(|| sdk_call(ctx, call))
}
