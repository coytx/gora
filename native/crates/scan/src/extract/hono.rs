//! `extract/hono.ts`: Hono endpoints, statically. Routers are variables initialised with `new Hono()` (or a factory
//! that returns one); mounting is `.route(prefix, child)`. Middleware names are data.
use super::types::{Ctx, HandlerRef, NodeRef};
use super::zod::read_zod_fields;
use crate::ast::{ChainCall, F, K};
use crate::js::{self, Obj};
use crate::keys::{self, endpoint_key, normalize_path};
use crate::{jsre, obj};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

const HTTP: [&str; 7] = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];

#[derive(Clone)]
struct RouteOp {
    method: String,
    path: String,
    inline: Vec<String>,
    inline_args: Vec<NodeRef>,
    handler: Option<NodeRef>,
    /// createRoute() description (openapi)
    openapi: Option<NodeRef>,
    name_node: NodeRef,
    file: u32,
    symbol: String,
}

#[derive(Clone)]
enum Op {
    Route(Rc<RouteOp>),
    Use { pattern: Option<String>, names: Vec<String> },
    Mount { prefix: String, child: usize },
}

struct Router {
    ops: Vec<Op>,
    file: u32,
    symbol: String,
    mounted: bool,
    is_fn: bool,
}

#[derive(Clone)]
struct Handle {
    router: usize,
    prefix: String,
}

type Env = HashMap<String, Handle>;

#[derive(Clone)]
struct Analyzed {
    ret: Option<Handle>,
    env: Rc<Env>,
}

#[derive(Clone)]
struct ScopedUse {
    pattern: Option<String>,
    names: Vec<String>,
    base: String,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Place {
    Params,
    Query,
    Body,
    Header,
}

impl Place {
    fn name(self) -> &'static str {
        match self {
            Place::Params => "params",
            Place::Query => "query",
            Place::Body => "body",
            Place::Header => "header",
        }
    }
}

struct InputSpec {
    place: Place,
    schema: Option<NodeRef>,
    inexact: bool,
}

#[derive(Default)]
struct Scan {
    inputs: Vec<InputSpec>,
    statuses: Vec<f64>,
}

fn add_status(out: &mut Vec<f64>, s: f64) {
    if !out.iter().any(|&x| x == s || (x.is_nan() && s.is_nan())) {
        out.push(s);
    }
}

pub fn join_path(a: &str, b: &str) -> String {
    if a.is_empty() {
        b.to_owned()
    } else if b.is_empty() || b == "/" {
        a.to_owned()
    } else {
        format!("{}/{}", a.trim_end_matches('/'), b.trim_start_matches('/'))
    }
}

fn is_hono_name(n: &str) -> bool {
    n == "Hono" || n == "OpenAPIHono"
}

struct Hono<'a, 'c> {
    ctx: &'a Ctx<'c>,
    routers: Vec<Router>,
    fns: HashMap<NodeRef, Option<Analyzed>>,
    scopes: HashMap<u32, Option<Analyzed>>,
    fn_depth: u32,
    /// Recursion of routers into routers; the TypeScript code overflows where this stops.
    nesting: u32,
    keys: HashSet<String>,
    items: Vec<Obj>,
}

impl Hono<'_, '_> {
    fn new_router(&mut self, file: u32, symbol: &str, is_fn: bool) -> usize {
        self.routers.push(Router { ops: Vec::new(), file, symbol: symbol.to_owned(), mounted: false, is_fn: is_fn || self.fn_depth > 0 });
        self.routers.len() - 1
    }

    fn middleware_names(&self, args: &[NodeRef]) -> Vec<String> {
        let mut out = Vec::new();
        for &a in args {
            let sf = self.ctx.sf(a);
            let n = sf.unwrap_expr(a.n);
            if let Some(id) = sf.ident_text(n) {
                out.push(id.to_owned());
            } else if sf.kind(n) == K::Call
                && let Some(callee) = sf.expr(n).map(|c| sf.unwrap_expr(c))
                && matches!(sf.kind(callee), K::Ident | K::PropAccess)
            {
                out.push(sf.get_text(callee).to_owned());
            }
        }
        out
    }

    fn const_string(&self, n: Option<NodeRef>) -> Option<String> {
        self.ctx.project.const_string(n, 0)
    }

    fn route_op(&self, h: &Handle, method: &str, path: &str, args: &[NodeRef], name_node: NodeRef) -> Op {
        let rest = args.get(1..).unwrap_or(&[]);
        let handler = rest.last().copied();
        let inline_args = rest[..rest.len().saturating_sub(1)].to_vec();
        Op::Route(Rc::new(RouteOp {
            method: method.to_owned(),
            path: join_path(&h.prefix, path),
            inline: self.middleware_names(&inline_args),
            inline_args,
            handler,
            openapi: None,
            name_node,
            file: name_node.f,
            symbol: self.routers[h.router].symbol.clone(),
        }))
    }

    fn at_line(&self, n: NodeRef) -> String {
        format!("{}:{}", self.ctx.rel(n.f), self.ctx.sf(n).line_of(n.n))
    }

    fn apply_call(&mut self, h: Handle, call: &ChainCall, file: u32, env: Option<&Env>) -> Handle {
        let ctx = self.ctx;
        let sf = ctx.project.sf(file);
        let at = |n: u32| NodeRef { f: file, n };
        let args: Vec<NodeRef> = sf.args(call.node).into_iter().map(at).collect();
        let first = args.first().copied();
        match call.name.as_str() {
            "get" | "post" | "put" | "patch" | "delete" | "options" | "head" => {
                if let Some(path) = self.const_string(first) {
                    let op = self.route_op(&h, &call.name.to_uppercase(), &path, &args, at(call.name_node));
                    self.routers[h.router].ops.push(op);
                }
            }
            "all" => {
                if let Some(path) = self.const_string(first) {
                    ctx.warn(&format!("{}: app.all(\"{path}\") recorded as GET only", self.at_line(at(call.node))));
                    let op = self.route_op(&h, "GET", &path, &args, at(call.name_node));
                    self.routers[h.router].ops.push(op);
                }
            }
            "on" => {
                let strings = |this: &Self, arg: Option<NodeRef>| -> Vec<Option<String>> {
                    if let Some(a) = arg {
                        let u = sf.unwrap_expr(a.n);
                        if sf.kind(u) == K::Array {
                            return sf.elements(u).map(|e| this.const_string(Some(at(e)))).collect();
                        }
                    }
                    vec![this.const_string(arg)]
                };
                let methods = strings(self, first);
                let paths = strings(self, args.get(1).copied());
                let mut ops = 0;
                for m in &methods {
                    for p in &paths {
                        ops += 1;
                        if ops > 2000 {
                            break;
                        }
                        let Some(up) = m.as_deref().map(str::to_uppercase).filter(|u| !u.is_empty()) else { continue };
                        let Some(p) = p else { continue };
                        let method = if up == "ALL" { "GET" } else { up.as_str() };
                        if !HTTP.contains(&method) {
                            continue;
                        }
                        if up == "ALL" {
                            ctx.warn(&format!("{}: app.on(\"ALL\", \"{p}\") recorded as GET only", self.at_line(at(call.node))));
                        }
                        let op = self.route_op(&h, method, p, args.get(1..).unwrap_or(&[]), at(call.name_node));
                        self.routers[h.router].ops.push(op);
                    }
                }
            }
            "use" => {
                let pattern = self.const_string(first);
                let names = self.middleware_names(if pattern.is_some() { &args[1.min(args.len())..] } else { &args });
                let full = match pattern {
                    None => (!h.prefix.is_empty()).then(|| format!("{}/*", h.prefix)),
                    Some(p) => Some(join_path(&h.prefix, &p)),
                };
                self.routers[h.router].ops.push(Op::Use { pattern: full, names });
            }
            "route" => {
                let prefix = self.const_string(first);
                let child = args.get(1).copied();
                // a prefix read from configuration at run time: the paths below it are shown without it
                if prefix.is_none()
                    && child.is_some()
                    && let Some(a) = first
                {
                    ctx.warn(&format!("{}: router mounted at a prefix known only at run time ({}), its paths are shown without it", self.at_line(at(call.node)), js::js_take(sf.get_text(a.n), 60)));
                }
                if let (Some(prefix), Some(child)) = (prefix, child) {
                    let symbol = self.routers[h.router].symbol.clone();
                    if let Some(child) = self.handle_of_expr(child, env, file, &symbol) {
                        self.routers[child.router].mounted = true;
                        let prefix = join_path(&h.prefix, &prefix);
                        self.routers[h.router].ops.push(Op::Mount { prefix, child: child.router });
                    }
                }
            }
            "basePath" => {
                if let Some(p) = self.const_string(first) {
                    return Handle { router: h.router, prefix: join_path(&h.prefix, &p) };
                }
            }
            "openapi" => {
                let d = first.filter(|a| sf.chain_of(a.n).calls.is_empty()).and_then(|a| ctx.project.resolve_expr(a));
                let Some(route_expr) = d.and_then(|d| d.init).or(first) else { return h };
                let rsf = ctx.sf(route_expr);
                let created = rsf.chain_of(route_expr.n);
                let Some(cfg) = created.calls.iter().find(|c| c.name == "createRoute").and_then(|c| rsf.arg(c.node, 0)) else { return h };
                let cfg = route_expr.at(cfg);
                let method = self.const_string(rsf.object_prop(Some(cfg.n), "method").map(|n| cfg.at(n))).map(|m| m.to_uppercase());
                let path = self.const_string(rsf.object_prop(Some(cfg.n), "path").map(|n| cfg.at(n)));
                if let (Some(method), Some(path)) = (method, path)
                    && HTTP.contains(&method.as_str())
                {
                    let op = RouteOp {
                        method,
                        path: join_path(&h.prefix, &path),
                        inline: Vec::new(),
                        inline_args: Vec::new(),
                        handler: args.get(1).copied(),
                        openapi: Some(cfg),
                        name_node: at(call.name_node),
                        file,
                        symbol: self.routers[h.router].symbol.clone(),
                    };
                    self.routers[h.router].ops.push(Op::Route(Rc::new(op)));
                }
            }
            _ => {}
        }
        h
    }

    /// Evaluates an expression to a router handle, applying the route/use/route calls of a chain on the way.
    fn handle_of_expr(&mut self, expr: NodeRef, env: Option<&Env>, file: u32, symbol: &str) -> Option<Handle> {
        if self.nesting > 64 {
            return None;
        }
        self.nesting += 1;
        let out = self.handle_of_expr_at(expr, env, file, symbol);
        self.nesting -= 1;
        out
    }

    fn handle_of_expr_at(&mut self, expr: NodeRef, env: Option<&Env>, file: u32, symbol: &str) -> Option<Handle> {
        let ctx = self.ctx;
        let sf = ctx.project.sf(expr.f);
        let chain = sf.chain_of(expr.n);
        let mut h: Option<Handle> = None;
        let mut i = 0;
        match chain.base {
            None => {
                let first = chain.calls.first()?;
                let d = sf.expr(first.node).and_then(|callee| sf.ident_text(callee).and_then(|id| ctx.project.resolve_ident(expr.at(callee), id)));
                if let Some((func, name)) = d.and_then(|d| d.func.map(|f| (f, d.name))) {
                    let res = self.analyze_fn(func, &name);
                    h = res.as_ref().and_then(|r| r.ret.as_ref()).map(|r| Handle { router: r.router, prefix: String::new() });
                    // `registerRoutes(api)`: the router a function takes as a parameter is the one the caller passes,
                    // mounted where the caller mounts it
                    if let Some(res) = res {
                        let call_args = sf.args(first.node);
                        let fsf = ctx.sf(func);
                        for (idx, p) in fsf.params(func.n).into_iter().enumerate() {
                            let own = fsf.name_ident(p).and_then(|n| res.env.get(n));
                            let (Some(own), Some(&arg)) = (own, call_args.get(idx)) else { continue };
                            let own = own.router;
                            let Some(given) = self.handle_of_expr(expr.at(arg), env, file, symbol) else { continue };
                            if given.router == own {
                                continue;
                            }
                            self.routers[own].mounted = true;
                            let ops = &mut self.routers[given.router].ops;
                            if !ops.iter().any(|o| matches!(o, Op::Mount { prefix, child } if *child == own && *prefix == given.prefix)) {
                                ops.push(Op::Mount { prefix: given.prefix, child: own });
                            }
                        }
                    }
                }
                i = 1;
            }
            Some(base) => match sf.kind(base) {
                K::New => {
                    let callee = sf.expr(base).map(|c| sf.unwrap_expr(c));
                    if callee.and_then(|c| sf.ident_text(c)).is_some_and(is_hono_name) {
                        h = Some(Handle { router: self.new_router(file, symbol, false), prefix: String::new() });
                    }
                }
                K::Ident => {
                    let name = sf.text_of(base);
                    if let Some(local) = env.and_then(|e| e.get(name)) {
                        h = Some(local.clone());
                    } else if let Some(d) = ctx.project.resolve_ident(expr.at(base), name)
                        && d.init.is_some()
                    {
                        h = self.file_scope(d.node.f).and_then(|s| s.env.get(&d.name).cloned());
                    }
                }
                K::PropAccess => {
                    if let Some(d) = ctx.project.resolve_expr(expr.at(base))
                        && d.init.is_some()
                    {
                        h = self.file_scope(d.node.f).and_then(|s| s.env.get(&d.name).cloned());
                    }
                }
                _ => {}
            },
        }
        let mut h = h?;
        for c in chain.calls.iter().skip(i) {
            if c.ident {
                break;
            }
            h = self.apply_call(h, c, expr.f, env);
        }
        Some(h)
    }

    fn walk_statements(&mut self, stmts: &[u32], env: &mut Env, file: u32, symbol: &str, ret: &mut Option<Handle>, depth: u32) {
        if depth > 200 {
            return;
        }
        let ctx = self.ctx;
        let sf = ctx.project.sf(file);
        let at = |n: u32| NodeRef { f: file, n };
        for &st in stmts {
            match sf.kind(st) {
                K::VarStmt => {
                    for d in sf.fields(st, F::Decl) {
                        let (Some(name), Some(init)) = (sf.name_ident(d), sf.init(d)) else { continue };
                        let scope = if symbol.is_empty() { name } else { symbol };
                        if let Some(h) = self.handle_of_expr(at(init), Some(env), file, scope) {
                            env.insert(name.to_owned(), h);
                        }
                    }
                }
                K::ExprStmt => {
                    if let Some(e) = sf.expr(st) {
                        self.handle_of_expr(at(e), Some(env), file, symbol);
                    }
                }
                K::Return => {
                    if let Some(e) = sf.expr(st)
                        && let Some(h) = self.handle_of_expr(at(e), Some(env), file, symbol)
                    {
                        *ret = Some(h);
                    }
                }
                K::Block => {
                    let inner: Vec<u32> = sf.statements(st).collect();
                    self.walk_statements(&inner, env, file, symbol, ret, depth + 1);
                }
                K::If => {
                    for branch in [sf.field(st, F::Then), sf.field(st, F::Else)].into_iter().flatten() {
                        let inner: Vec<u32> = if sf.kind(branch) == K::Block { sf.statements(branch).collect() } else { vec![branch] };
                        self.walk_statements(&inner, env, file, symbol, ret, depth + 1);
                    }
                }
                _ => {}
            }
        }
    }

    fn analyze_fn(&mut self, func: NodeRef, symbol: &str) -> Option<Analyzed> {
        if let Some(hit) = self.fns.get(&func) {
            return hit.clone();
        }
        self.fns.insert(func, None);
        self.fn_depth += 1;
        let ctx = self.ctx;
        let sf = ctx.sf(func);
        let file = func.f;
        let mut env = Env::new();
        for p in sf.params(func.n) {
            if let Some(name) = sf.name_ident(p)
                && let Some(ty) = sf.field(p, F::Type)
                && sf.get_text(ty).contains("Hono")
            {
                let router = self.new_router(file, symbol, true);
                env.insert(name.to_owned(), Handle { router, prefix: String::new() });
            }
        }
        let mut ret = None;
        if let Some(body) = sf.body(func.n) {
            if sf.kind(body) == K::Block {
                let stmts: Vec<u32> = sf.statements(body).collect();
                self.walk_statements(&stmts, &mut env, file, symbol, &mut ret, 0);
            } else {
                ret = self.handle_of_expr(func.at(body), Some(&env), file, symbol);
            }
        }
        self.fn_depth -= 1;
        let res = Analyzed { ret, env: Rc::new(env) };
        self.fns.insert(func, Some(res.clone()));
        Some(res)
    }

    fn file_scope(&mut self, file: u32) -> Option<Analyzed> {
        if let Some(hit) = self.scopes.get(&file) {
            return hit.clone();
        }
        self.scopes.insert(file, None);
        let ctx = self.ctx;
        let stmts: Vec<u32> = ctx.project.sf(file).statements(0).collect();
        let mut env = Env::new();
        let saved = std::mem::take(&mut self.fn_depth);
        self.walk_statements(&stmts, &mut env, file, "", &mut None, 0);
        self.fn_depth = saved;
        let res = Analyzed { ret: None, env: Rc::new(env) };
        self.scopes.insert(file, Some(res.clone()));
        Some(res)
    }

    fn fn_name(&self, func: NodeRef) -> String {
        let sf = self.ctx.sf(func);
        if matches!(sf.kind(func.n), K::FnDecl | K::Method)
            && let Some(n) = sf.name_ident(func.n)
        {
            return n.to_owned();
        }
        match sf.parent(func.n) {
            Some(p) if sf.kind(p) == K::VarDecl => sf.name_ident(p).unwrap_or("anonymous").to_owned(),
            _ => "anonymous".to_owned(),
        }
    }

    fn matches(u: &ScopedUse, full_path: &str) -> bool {
        let pattern = match u.pattern.as_deref() {
            None | Some("*" | "/*") => return true,
            Some(p) => p,
        };
        let rel = js::slice_from(full_path, js::js_len(&u.base));
        let pat = if pattern.starts_with('/') { pattern.to_owned() } else { format!("/{pattern}") };
        let p_segs: Vec<&str> = pat.split('/').filter(|s| !s.is_empty()).collect();
        let r_segs: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
        for (i, p) in p_segs.iter().enumerate() {
            if *p == "*" {
                return true;
            }
            if let Some(stem) = p.strip_suffix('*')
                && !p.starts_with(':')
            {
                return r_segs.get(i).copied().unwrap_or("").starts_with(stem);
            }
            let Some(r) = r_segs.get(i) else { return false };
            if p.starts_with(':') || jsre!(r"^\{.*\}$").is_match(p) {
                continue;
            }
            if p != r {
                return false;
            }
        }
        p_segs.len() == r_segs.len()
    }

    fn flatten(&mut self, router: usize, mount_prefix: &str, inherited: &[ScopedUse], stack: &mut Vec<usize>, is_entry: bool, budget: &mut u32) {
        if stack.contains(&router) || stack.len() > 12 || *budget == 0 {
            return;
        }
        *budget -= 1;
        let composition = self.routers[router].ops.iter().any(|o| matches!(o, Op::Mount { .. }));
        let mut local: Vec<ScopedUse> = Vec::new();
        for i in 0..self.routers[router].ops.len() {
            match self.routers[router].ops[i].clone() {
                Op::Use { pattern, names } => {
                    let global = matches!(pattern.as_deref(), None | Some("*" | "/*"));
                    // global middleware of a composition root is cross-cutting noise on every card
                    if is_entry && composition && global {
                        continue;
                    }
                    local.push(ScopedUse { pattern, names, base: mount_prefix.to_owned() });
                }
                Op::Mount { prefix, child } => {
                    let uses: Vec<ScopedUse> = inherited.iter().chain(&local).cloned().collect();
                    stack.push(router);
                    self.flatten(child, &join_path(mount_prefix, &prefix), &uses, stack, false, budget);
                    stack.pop();
                }
                Op::Route(op) => {
                    let full = join_path(mount_prefix, &op.path);
                    let names = inherited.iter().chain(&local).filter(|u| Self::matches(u, &full)).flat_map(|u| u.names.iter().cloned()).chain(op.inline.iter().cloned());
                    let middleware = js::unique(names);
                    self.emit(&op, &full, middleware);
                }
            }
        }
    }

    fn emit(&mut self, op: &RouteOp, full_path: &str, mut middleware: Vec<String>) {
        let path = normalize_path(full_path);
        let key = endpoint_key(&op.method, &path);
        if !self.keys.insert(key.clone()) {
            return;
        }
        middleware.truncate(keys::LIMIT_MIDDLEWARE);
        let mut details = obj! {"method" => op.method.clone(), "path" => path.clone(), "middleware" => middleware};
        let handler = self.resolve_handler(op);
        let (inputs, outputs) = self.describe(op, &path, handler);
        if !inputs.is_empty() {
            details.insert("inputs".into(), Value::from(inputs));
        }
        if !outputs.is_empty() {
            details.insert("outputs".into(), Value::from(outputs));
        }
        let mut evidence = obj! {"file" => self.ctx.rel(op.file), "line" => self.ctx.sf(op.name_node).line_of(op.name_node.n)};
        if !op.symbol.is_empty() {
            evidence.insert("symbol".into(), Value::from(op.symbol.clone()));
        }
        self.items.push(obj! {
            "key" => key.clone(), "kind" => "endpoint", "name" => format!("{} {path}", op.method), "method" => op.method.clone(), "path" => path,
            "evidence" => vec![Value::Object(evidence)], "confidence" => "exact", "origin" => "extractor", "details" => details,
        });
        if let Some(func) = handler {
            self.ctx.handlers.borrow_mut().entry(&key).push(HandlerRef { func, body: None });
        }
    }

    fn resolve_handler(&self, op: &RouteOp) -> Option<NodeRef> {
        let handler = op.handler?;
        let sf = self.ctx.sf(handler);
        if let Some(f) = sf.fn_of_expr(Some(handler.n)) {
            return Some(handler.at(f));
        }
        let e = sf.unwrap_expr(handler.n);
        if let Some(id) = sf.ident_text(e)
            && let Some(f) = self.ctx.project.resolve_ident(handler.at(e), id).and_then(|d| d.func)
        {
            return Some(f);
        }
        // a handler factory: `serve('thumb')` where `serve` returns the handler function
        if sf.kind(e) == K::Call {
            let callee = sf.unwrap_expr(sf.expr(e)?);
            let id = sf.ident_text(callee)?;
            let factory = self.ctx.project.resolve_ident(handler.at(callee), id)?.func?;
            return self.returned_fn(factory);
        }
        None
    }

    /// The function a factory returns: an arrow with an expression body, or `return <fn>` in a block.
    fn returned_fn(&self, factory: NodeRef) -> Option<NodeRef> {
        let sf = self.ctx.sf(factory);
        let body = sf.body(factory.n)?;
        if sf.kind(body) != K::Block {
            return sf.fn_of_expr(Some(body)).map(|f| factory.at(f));
        }
        sf.statements(body).filter(|&st| sf.kind(st) == K::Return).filter_map(|st| sf.fn_of_expr(sf.expr(st))).last().map(|f| factory.at(f))
    }

    // ---- inputs and outputs ----
    fn scan_fn(&self, func: NodeRef, depth: u32, acc: &mut Scan, top: bool, budget: &mut u32) {
        let ctx = self.ctx;
        let sf = ctx.sf(func);
        let ctx_name = sf.params(func.n).first().and_then(|&p| sf.name_ident(p)).unwrap_or("c").to_owned();
        let Some(body) = sf.body(func.n) else { return };
        let is_ctx = |n: Option<u32>| n.and_then(|a| sf.ident_text(a)) == Some(ctx_name.as_str());
        let req_place = jsre!(r"\.req\.(param|query|json|parseBody)\(");
        let place_of = |t: Option<&str>| match t {
            Some("param") => Place::Params,
            Some("query") => Place::Query,
            _ => Place::Body,
        };
        for n in sf.descendants(body) {
            if sf.kind(n) != K::Call {
                continue;
            }
            let Some(callee) = sf.expr(n).map(|c| sf.unwrap_expr(c)) else { continue };
            let args = sf.args(n);
            let first_req = |list: &[u32]| list.iter().find_map(|&a| req_place.captures(sf.get_text(a)).map(|m| m.get(1).map_or("", |g| g.as_str())));
            if let Some(name) = sf.ident_text(callee) {
                let parsed = jsre!(r"^parse(Json|Body|Query|Params)$").captures(name);
                let a0 = args.first().map(|&a| sf.unwrap_expr(a));
                if let Some(m) = parsed.as_ref().filter(|_| is_ctx(a0) && args.len() > 1) {
                    let place = match &m[1] {
                        "Query" => Place::Query,
                        "Params" => Place::Params,
                        _ => Place::Body,
                    };
                    acc.inputs.push(InputSpec { place, schema: Some(func.at(args[1])), inexact: false });
                } else if name == "parseData" && args.len() >= 2 && first_req(&args[1..]).is_some() {
                    acc.inputs.push(InputSpec { place: place_of(first_req(&args[1..])), schema: Some(func.at(args[0])), inexact: false });
                } else if is_ctx(a0) && args.len() >= 2 && name != "set" && name != "get" {
                    let place = if jsre!("json|body", "i").is_match(name) {
                        Some(Place::Body)
                    } else if jsre!("query", "i").is_match(name) {
                        Some(Place::Query)
                    } else if jsre!("param", "i").is_match(name) {
                        Some(Place::Params)
                    } else {
                        None
                    };
                    let schema = sf.unwrap_expr(args[1]);
                    if let Some(place) = place.filter(|_| matches!(sf.kind(schema), K::Ident | K::PropAccess)) {
                        acc.inputs.push(InputSpec { place, schema: Some(func.at(args[1])), inexact: false });
                    }
                } else if depth < 1
                    && top
                    && *budget > 0
                    && let Some(d) = ctx.project.resolve_ident(func.at(callee), name).and_then(|d| d.func)
                    && d != func
                {
                    *budget -= 1;
                    let mut inner = Scan { inputs: std::mem::take(&mut acc.inputs), statuses: Vec::new() };
                    self.scan_fn(d, depth + 1, &mut inner, true, budget);
                    acc.inputs = inner.inputs;
                }
            } else if sf.kind(callee) == K::PropAccess {
                let (Some(name), Some(object)) = (sf.name(callee), sf.expr(callee)) else { continue };
                let name = sf.text_of(name);
                // multipart or form bodies are read without a schema: the body exists but its fields are unknown
                if (name == "formData" || name == "parseBody") && sf.get_text(object).ends_with(".req") {
                    acc.inputs.push(InputSpec { place: Place::Body, schema: None, inexact: true });
                }
                if matches!(name, "safeParse" | "parse" | "parseAsync" | "safeParseAsync")
                    && let Some(t) = first_req(&args)
                {
                    acc.inputs.push(InputSpec { place: place_of(Some(t)), schema: Some(func.at(object)), inexact: false });
                }
                if top && is_ctx(Some(sf.unwrap_expr(object))) {
                    self.collect_status(func, name, &args, &mut acc.statuses);
                }
            }
        }
    }

    fn numbers_of(&self, node: Option<NodeRef>, out: &mut Vec<f64>) {
        let Some(node) = node else { return };
        let sf = self.ctx.sf(node);
        let mut stack = vec![node.n];
        while let Some(n) = stack.pop() {
            let n = sf.unwrap_expr(n);
            match sf.kind(n) {
                K::Num => out.push(js::js_number_str(sf.text_of(n))),
                K::Conditional => stack.extend([sf.field(n, F::Else), sf.field(n, F::Then)].into_iter().flatten()),
                _ => {}
            }
        }
    }

    fn collect_status(&self, func: NodeRef, name: &str, args: &[u32], out: &mut Vec<f64>) {
        let mut given = Vec::new();
        match name {
            "json" | "text" | "html" | "body" => {
                if args.len() < 2 {
                    add_status(out, 200.0);
                    return;
                }
                self.numbers_of(Some(func.at(args[1])), &mut given);
                given.into_iter().for_each(|s| add_status(out, s));
            }
            "redirect" => {
                self.numbers_of(args.get(1).map(|&a| func.at(a)), &mut given);
                if given.is_empty() {
                    add_status(out, 302.0);
                }
                given.into_iter().for_each(|s| add_status(out, s));
            }
            "notFound" => add_status(out, 404.0),
            _ => {}
        }
    }

    fn prop(&self, obj: Option<NodeRef>, key: &str) -> Option<NodeRef> {
        let o = obj?;
        self.ctx.sf(o).object_prop(Some(o.n), key).map(|n| o.at(n))
    }

    /// `{ content: { 'application/json': { schema } } }` -> schema
    fn content_schema(&self, v: NodeRef) -> Option<NodeRef> {
        let content = self.prop(Some(v), "content")?;
        let sf = self.ctx.sf(content);
        let c = sf.unwrap_expr(content.n);
        if sf.kind(c) != K::Object {
            return None;
        }
        sf.properties(c).filter(|&p| sf.kind(p) == K::PropAssign).find_map(|p| self.prop(sf.init(p).map(|i| content.at(i)), "schema"))
    }

    fn describe(&self, op: &RouteOp, path: &str, handler: Option<NodeRef>) -> (Vec<Value>, Vec<Value>) {
        let mut acc = Scan::default();
        let mut outputs: Vec<(f64, Value)> = Vec::new();
        if let Some(openapi) = op.openapi {
            let request = self.prop(Some(openapi), "request");
            for (key, place) in [("body", Place::Body), ("query", Place::Query), ("params", Place::Params), ("headers", Place::Header)] {
                let Some(v) = self.prop(request, key) else { continue };
                if key == "body" {
                    if let Some(schema) = self.content_schema(v) {
                        acc.inputs.push(InputSpec { place, schema: Some(schema), inexact: false });
                    }
                } else {
                    acc.inputs.push(InputSpec { place, schema: Some(v), inexact: false });
                }
            }
            if let Some(responses) = self.prop(Some(openapi), "responses") {
                let sf = self.ctx.sf(responses);
                let r = sf.unwrap_expr(responses.n);
                if sf.kind(r) == K::Object {
                    for p in sf.properties(r) {
                        if sf.kind(p) != K::PropAssign {
                            continue;
                        }
                        let code = sf.name(p).and_then(|n| sf.prop_key(n)).map_or(0.0, js::js_number_str);
                        if code.fract() != 0.0 || !(100.0..=599.0).contains(&code) {
                            continue;
                        }
                        let mut entry = obj! {"status" => code as i64};
                        if let Some(schema) = sf.init(p).and_then(|i| self.content_schema(responses.at(i))) {
                            let read = read_zod_fields(self.ctx, schema, op.file);
                            if let Some(r) = read.schema_ref.filter(|r| !r.is_empty()) {
                                entry.insert("schemaRef".into(), Value::from(r));
                            }
                            if let Some(f) = read.fields.filter(|f| !f.is_empty()) {
                                entry.insert("fields".into(), Value::from(f));
                            }
                        }
                        outputs.push((code, Value::Object(entry)));
                    }
                }
            }
        }
        for &arg in &op.inline_args {
            let sf = self.ctx.sf(arg);
            let chain = sf.chain_of(arg.n);
            let Some(first) = chain.calls.first().filter(|c| c.ident && chain.calls.len() == 1) else { continue };
            let target = self.const_string(sf.arg(first.node, 0).map(|a| arg.at(a)));
            let place = match target.as_deref() {
                Some("json" | "form") => Place::Body,
                Some("query") => Place::Query,
                Some("param") => Place::Params,
                Some("header") => Place::Header,
                _ => continue,
            };
            if first.name == "zValidator"
                && let Some(schema) = sf.arg(first.node, 1)
            {
                acc.inputs.push(InputSpec { place, schema: Some(arg.at(schema)), inexact: false });
            } else if first.name == "validator" {
                acc.inputs.push(InputSpec { place, schema: None, inexact: true });
            }
        }
        if let Some(func) = handler {
            self.scan_fn(func, 0, &mut acc, true, &mut 200);
        }
        if outputs.is_empty() && !acc.statuses.is_empty() {
            outputs = acc.statuses.iter().map(|&s| (s, Value::Object(obj! {"status" => js::num(s)}))).collect();
        }

        // path params from the template, then the schemas
        let params: Vec<Value> = jsre!(r"\{([^}]+)\}").captures_iter(path).map(|m| Value::Object(obj! {"name" => m[1].to_owned(), "type" => "string"})).collect();
        let mut by_place: HashMap<Place, Obj> = HashMap::new();
        if !params.is_empty() {
            by_place.insert(Place::Params, obj! {"in" => "params", "fields" => params});
        }
        for spec in acc.inputs.into_iter().take(64) {
            let existing = by_place.get(&spec.place).cloned();
            let mut entry = existing.unwrap_or_else(|| obj! {"in" => spec.place.name()});
            if spec.inexact {
                entry.insert("inexact".into(), Value::Bool(true));
                by_place.insert(spec.place, entry);
                continue;
            }
            let Some(schema) = spec.schema else { continue };
            let read = read_zod_fields(self.ctx, schema, op.file);
            if let Some(r) = read.schema_ref.filter(|r| !r.is_empty())
                && entry.get("schemaRef").is_none()
            {
                entry.insert("schemaRef".into(), Value::from(r));
            }
            if let Some(fields) = read.fields {
                entry.insert("fields".into(), Value::from(fields));
            } else if let Some(scalar) = read.scalar.filter(|s| !s.is_empty())
                && spec.place == Place::Params
                && let Some(Value::Array(fields)) = entry.get_mut("fields")
                && fields.len() == 1
                && let Some(Value::Object(f)) = fields.first_mut()
            {
                f.insert("type".into(), Value::from(scalar));
            }
            if read.inexact {
                entry.insert("inexact".into(), Value::Bool(true));
            }
            by_place.insert(spec.place, entry);
        }
        let inputs = [Place::Params, Place::Query, Place::Body, Place::Header].into_iter().filter_map(|p| by_place.remove(&p)).map(Value::Object).take(keys::LIMIT_INPUTS).collect();
        outputs.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        (inputs, outputs.into_iter().map(|o| o.1).take(keys::LIMIT_OUTPUTS).collect())
    }
}

pub fn extract_hono_endpoints(ctx: &Ctx) -> Vec<Obj> {
    let mut x = Hono { ctx, routers: Vec::new(), fns: HashMap::new(), scopes: HashMap::new(), fn_depth: 0, nesting: 0, keys: HashSet::new(), items: Vec::new() };
    // ---- find the scopes that create routers ----
    for file in ctx.project.file_ids() {
        if (ctx.expired)() {
            break;
        }
        let sf = ctx.project.sf(file);
        if !jsre!(r"Hono\s*[<(]").is_match(&sf.text) {
            continue;
        }
        let mut scopes: Vec<u32> = Vec::new();
        let mut seen = HashSet::new();
        for n in sf.descendants(0) {
            if sf.kind(n) != K::New {
                continue;
            }
            let callee = sf.expr(n).map(|c| sf.unwrap_expr(c));
            if !callee.and_then(|c| sf.ident_text(c)).is_some_and(is_hono_name) {
                continue;
            }
            let mut cur = sf.parent(n);
            while let Some(c) = cur {
                if matches!(sf.kind(c), K::SourceFile | K::FnDecl | K::Arrow | K::FnExpr | K::Method) {
                    if seen.insert(c) {
                        scopes.push(c);
                    }
                    break;
                }
                cur = sf.parent(c);
            }
        }
        for scope in scopes {
            if sf.kind(scope) == K::SourceFile {
                x.file_scope(file);
            } else {
                let func = NodeRef { f: file, n: scope };
                let name = x.fn_name(func);
                x.analyze_fn(func, &name);
            }
        }
    }
    // ---- flatten the mount trees from the entry routers ----
    let mut budget = 100_000;
    for router in 0..x.routers.len() {
        if (ctx.expired)() {
            break;
        }
        let r = &x.routers[router];
        if r.mounted {
            continue;
        }
        let composition = r.ops.iter().any(|o| matches!(o, Op::Mount { .. }));
        if r.is_fn && !composition && r.ops.iter().any(|o| matches!(o, Op::Route(_))) {
            ctx.warn(&format!("{}: unmounted router \"{}\" (reported with its own paths)", ctx.rel(r.file), r.symbol));
        }
        x.flatten(router, "", &[], &mut Vec::new(), true, &mut budget);
    }
    x.items
}
