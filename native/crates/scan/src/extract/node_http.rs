//! `extract/node-http.ts`: Next.js, Fastify, Express and Koa-style routers, NestJS, tRPC and socket.io, read
//! statically. Routers are found by what they do, not by what they are called.
use super::dispatcher::{self, DispatchEntry};
use super::ordered::Ordered;
use super::types::{Ctx, Decl, HandlerRef, NodeRef};
use crate::ast::{DEFAULT, EXPORT, F, K, SourceFile};
use crate::js::{self, Obj};
use crate::keys::{self, endpoint_key, normalize_path, queue_key};
use crate::{jsre, obj};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub struct NodeHttpResult {
    pub endpoints: Vec<Obj>,
    pub events: Vec<Obj>,
    pub stacks: Vec<String>,
}

const METHODS: [&str; 7] = ["get", "post", "put", "patch", "delete", "head", "options"];
const HTTP: [&str; 7] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const LIFECYCLE: [&str; 11] = ["connection", "connect", "disconnect", "disconnecting", "connect_error", "error", "close", "ping", "pong", "newListener", "removeListener"];

fn join_path(a: &str, b: &str) -> String {
    super::hono::join_path(a, b)
}

fn param_fields(path: &str) -> Vec<Value> {
    jsre!(r"\{([^}]+)\}")
        .captures_iter(path)
        .map(|m| {
            let name = m[1].strip_prefix("...").unwrap_or(&m[1]).to_owned();
            Value::Object(obj! {"name" => name, "type" => "string"})
        })
        .collect()
}

fn is_catch_all(path: &str) -> bool {
    path.contains("{...") || path.ends_with('*')
}

fn is_fn_like(k: K) -> bool {
    matches!(k, K::FnDecl | K::Arrow | K::FnExpr | K::Method)
}

/// Routes with a wildcard tail: usually one hand-written dispatcher behind them, read after the framework routes.
struct CatchAll {
    key: String,
    method: String,
    path: String,
    file: u32,
    node: NodeRef,
    stack: &'static str,
    handler: Option<HandlerRef>,
}

struct Add<'s> {
    stack: &'static str,
    method: &'s str,
    raw_path: &'s str,
    node: NodeRef,
    symbol: Option<&'s str>,
    middleware: Vec<String>,
    handler: Option<HandlerRef>,
    inputs: Option<Vec<Value>>,
}

#[derive(Clone)]
enum Op {
    Route { method: String, path: String, node: NodeRef, middleware: Vec<String>, handler: Option<HandlerRef>, stack: &'static str, all: bool },
    Mount { prefix: String, child: String },
}

#[derive(Default)]
struct Scope {
    ops: Vec<Op>,
    symbol: String,
}

enum LocalDecl {
    Param(u32),
    Var(u32),
}

struct Node<'a, 'c> {
    ctx: &'a Ctx<'c>,
    endpoints: Ordered<Obj>,
    events: Ordered<Obj>,
    stacks: Vec<String>,
    catch_alls: Vec<CatchAll>,
    scopes: Ordered<Scope>,
    mounted: HashSet<String>,
    router_done: HashSet<u32>,
    budget: u32,
}

fn fn_like_of(sf: &SourceFile, n: Option<u32>) -> Option<u32> {
    sf.fn_of_expr(n)
}

fn first_fn_arg(sf: &SourceFile, expr: u32) -> Option<u32> {
    let e = sf.unwrap_expr(expr);
    if sf.kind(e) != K::Call {
        return None;
    }
    sf.args(e).into_iter().find_map(|a| sf.fn_of_expr(Some(a)))
}

fn recv_root(sf: &SourceFile, expr: u32) -> &str {
    let mut e = sf.unwrap_expr(expr);
    while matches!(sf.kind(e), K::PropAccess | K::Call) {
        match sf.expr(e) {
            Some(x) => e = sf.unwrap_expr(x),
            None => break,
        }
    }
    match sf.kind(e) {
        K::Ident => sf.text_of(e),
        K::This => "this",
        _ => "?",
    }
}

fn root_ident(sf: &SourceFile, expr: u32) -> Option<u32> {
    let mut e = sf.unwrap_expr(expr);
    while matches!(sf.kind(e), K::PropAccess | K::Call) {
        e = sf.unwrap_expr(sf.expr(e)?);
    }
    sf.is_ident(e).then_some(e)
}

/// Where an identifier is declared, looking outwards from it: a parameter of a function, or a variable.
fn local_decl(sf: &SourceFile, id: u32) -> Option<LocalDecl> {
    let text = sf.text_of(id);
    let mut cur = sf.parent(id);
    while let Some(c) = cur {
        let kind = sf.kind(c);
        if is_fn_like(kind) && sf.fields(c, F::Param).any(|p| sf.name_ident(p) == Some(text)) {
            return Some(LocalDecl::Param(c));
        }
        if matches!(kind, K::Block | K::SourceFile | K::ModuleBlock) {
            for st in sf.statements(c).filter(|&st| sf.kind(st) == K::VarStmt) {
                if let Some(d) = sf.fields(st, F::Decl).find(|&d| sf.name_ident(d) == Some(text)) {
                    return Some(LocalDecl::Var(d));
                }
            }
        }
        cur = sf.parent(c);
    }
    None
}

fn fn_symbol(sf: &SourceFile, func: u32) -> &str {
    if matches!(sf.kind(func), K::FnDecl | K::Method)
        && let Some(n) = sf.name_ident(func)
    {
        return n;
    }
    match sf.parent(func) {
        Some(p) if sf.kind(p) == K::VarDecl => sf.name_ident(p).unwrap_or(""),
        _ => "",
    }
}

impl Node<'_, '_> {
    fn add_endpoint(&mut self, a: Add<'_>) {
        let path = normalize_path(a.raw_path);
        let key = endpoint_key(a.method, &path);
        if self.endpoints.contains(&key) {
            return;
        }
        let mut middleware = a.middleware;
        middleware.truncate(keys::LIMIT_MIDDLEWARE);
        let mut details = obj! {"method" => a.method, "path" => path.clone(), "middleware" => middleware};
        if let Some(inputs) = a.inputs.clone() {
            details.insert("inputs".into(), Value::Array(inputs));
        }
        let params = param_fields(&path);
        if !params.is_empty() {
            let mut inputs = vec![Value::Object(obj! {"in" => "params", "fields" => params})];
            inputs.extend(a.inputs.unwrap_or_default());
            inputs.truncate(keys::LIMIT_INPUTS);
            details.insert("inputs".into(), Value::Array(inputs));
        }
        let mut evidence = obj! {"file" => self.ctx.rel(a.node.f), "line" => self.ctx.sf(a.node).line_of(a.node.n)};
        if let Some(s) = a.symbol.filter(|s| !s.is_empty()) {
            evidence.insert("symbol".into(), Value::from(s));
        }
        self.endpoints.insert(&key, obj! {
            "key" => key.clone(), "kind" => "endpoint", "name" => format!("{} {path}", a.method), "method" => a.method, "path" => path.clone(),
            "evidence" => vec![Value::Object(evidence)], "confidence" => "exact", "origin" => "extractor", "details" => details,
        });
        self.stack(a.stack);
        if is_catch_all(&path) {
            self.catch_alls.push(CatchAll { key, method: a.method.to_owned(), path, file: a.node.f, node: a.node, stack: a.stack, handler: a.handler });
        } else if let Some(h) = a.handler {
            // a catch-all route is a dispatcher: its handler reaches everything, so linking it to tables would be noise
            self.ctx.handlers.borrow_mut().entry(&key).push(h);
        }
    }

    fn stack(&mut self, s: &str) {
        if !self.stacks.iter().any(|x| x == s) {
            self.stacks.push(s.to_owned());
        }
    }

    fn middleware_names(&self, file: u32, args: &[u32]) -> Vec<String> {
        let sf = self.ctx.project.sf(file);
        let mut out = Vec::new();
        for &a in args {
            let n = sf.unwrap_expr(a);
            if let Some(id) = sf.ident_text(n) {
                out.push(id.to_owned());
            } else if sf.kind(n) == K::Call
                && let Some(callee) = sf.expr(n).map(|c| sf.unwrap_expr(c))
                && matches!(sf.kind(callee), K::Ident | K::PropAccess)
            {
                out.push(js::take(sf.get_text(callee), 80));
            }
        }
        out
    }

    fn handler_of(&self, file: u32, expr: Option<u32>) -> Option<HandlerRef> {
        let expr = expr?;
        let sf = self.ctx.project.sf(file);
        let at = |n: u32| NodeRef { f: file, n };
        if let Some(f) = fn_like_of(sf, Some(expr)) {
            return Some(HandlerRef { func: at(f), body: None });
        }
        let e = sf.unwrap_expr(expr);
        let func = match sf.kind(e) {
            K::Ident => self.ctx.project.resolve_ident(at(e), sf.text_of(e)).and_then(|d| d.func),
            K::PropAccess => self.ctx.project.member_decl(at(e)).and_then(|m| m.func),
            _ => None,
        };
        func.map(|func| HandlerRef { func, body: None })
    }

    // ---------------- Next.js ----------------
    fn next_segments(segs: &[&str]) -> Option<Vec<String>> {
        let mut out = Vec::new();
        for &raw in segs {
            // route groups and parallel slots are not part of the URL
            if jsre!(r"^\(.*\)$").is_match(raw) || raw.starts_with('@') {
                continue;
            }
            if raw.starts_with('(') {
                return None; // intercepting routes
            }
            out.push(match jsre!(r"^\[\[(\.\.\.[^\]]+)\]\]$").captures(raw) {
                Some(m) => format!("[{}]", &m[1]),
                None => raw.to_owned(),
            });
        }
        Some(out)
    }

    fn next_route(&mut self, file: u32, under_next: bool) {
        let ctx = self.ctx;
        let sf = ctx.project.sf(file);
        let r = ctx.rel(file);
        let app = jsre!(r"(?:^|\/)app\/((?:.*\/)?)route\.(?:[mc]?[jt]sx?)$").captures(&r);
        let pages = jsre!(r"(?:^|\/)pages\/(api\/.*)\.(?:[mc]?[jt]sx?)$").captures(&r);
        if (app.is_none() && pages.is_none()) || !under_next {
            return;
        }
        let at = |n: u32| NodeRef { f: file, n };
        if let Some(app) = app {
            let segs: Vec<&str> = app[1].split('/').filter(|s| !s.is_empty()).collect();
            let Some(segs) = Self::next_segments(&segs) else { return };
            let path = format!("/{}", segs.join("/"));
            let mut exported: Ordered<u32> = Ordered::default();
            for st in sf.statements(0) {
                let is_export = sf.node(st).flags & EXPORT != 0;
                match sf.kind(st) {
                    K::FnDecl if is_export => {
                        if let Some(n) = sf.name(st) {
                            exported.insert(sf.text_of(n), n);
                        }
                    }
                    K::VarStmt if is_export => {
                        for d in sf.fields(st, F::Decl) {
                            let Some(name) = sf.name(d) else { continue };
                            if sf.is_ident(name) {
                                exported.insert(sf.text_of(name), name);
                            } else if sf.kind(name) == K::ObjectPattern {
                                for el in sf.elements(name) {
                                    if let Some(n) = sf.name(el).filter(|&n| sf.is_ident(n)) {
                                        exported.insert(sf.text_of(n), n);
                                    }
                                }
                            }
                        }
                    }
                    K::ExportDecl => {
                        if let Some(clause) = sf.field(st, F::Clause).filter(|&c| sf.kind(c) == K::NamedExports) {
                            for el in sf.elements(clause) {
                                if let Some(n) = sf.name(el) {
                                    exported.insert(sf.text_of(n), n);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            let list: Vec<(String, u32)> = exported.iter().map(|(k, &v)| (k.to_owned(), v)).collect();
            for (name, node) in list {
                if !HTTP.contains(&name.as_str()) {
                    continue;
                }
                let d = ctx.project.exported(file, &name);
                let func = d.as_ref().and_then(|d| {
                    d.func.or_else(|| {
                        let init = d.init?;
                        let isf = ctx.sf(init);
                        let id = isf.unwrap_expr(init.n);
                        ctx.project.resolve_ident(init.at(id), isf.ident_text(id)?)?.func
                    })
                });
                // `export const POST = notAllowed`: a stub that only answers 405 is not an endpoint
                if let Some(f) = func {
                    let text = ctx.sf(f).get_text(f.n);
                    if js::js_len(text) < 500 && jsre!(r"\b405\b").is_match(text) {
                        continue;
                    }
                }
                let handler = func.map(|func| HandlerRef { func, body: None });
                self.add_endpoint(Add { stack: "next", method: &name, raw_path: &path, node: at(node), symbol: Some(&name), middleware: Vec::new(), handler, inputs: None });
            }
            return;
        }
        let Some(pages) = pages else { return };
        let segs: Vec<&str> = pages[1].split('/').filter(|s| !s.is_empty()).collect();
        let Some(mut segs) = Self::next_segments(&segs) else { return };
        if segs.last().is_some_and(|s| s == "index") {
            segs.pop();
        }
        let path = format!("/{}", segs.join("/"));
        let mut handler_name = None;
        let mut func: Option<NodeRef> = None;
        for st in sf.statements(0) {
            if sf.kind(st) == K::FnDecl && sf.node(st).flags & DEFAULT != 0 {
                handler_name = Some(st);
                func = Some(at(st));
            } else if sf.kind(st) == K::ExportAssign {
                handler_name = Some(st);
                let Some(expr) = sf.expr(st) else { continue };
                func = fn_like_of(sf, Some(expr)).map(at);
                if func.is_none() {
                    let id = sf.unwrap_expr(expr);
                    if let Some(name) = sf.ident_text(id) {
                        func = ctx.project.resolve_ident(at(st), name).and_then(|d| d.func);
                    }
                }
            }
        }
        let Some(handler_name) = handler_name else { return };
        let mut methods: Vec<String> = Vec::new();
        for m in jsre!(r#"(?:req(?:uest)?\.method\s*(?:===|==|!==|!=)\s*|case\s+)['"]([A-Z]+)['"]"#).captures_iter(&sf.text) {
            if HTTP.contains(&&m[1]) && !methods.iter().any(|x| *x == m[1]) {
                methods.push(m[1].to_owned());
            }
        }
        if methods.is_empty() {
            methods.push("GET".into());
        }
        for method in methods {
            let handler = func.map(|func| HandlerRef { func, body: None });
            self.add_endpoint(Add { stack: "next", method: &method, raw_path: &path, node: at(handler_name), symbol: None, middleware: Vec::new(), handler, inputs: None });
        }
    }

    // ---------------- Express, Fastify and Koa-style routers ----------------
    fn scope_of(&mut self, id: &str, symbol: &str) -> &mut Scope {
        let s = self.scopes.entry(id, Scope::default);
        if s.symbol.is_empty() && !symbol.is_empty() {
            s.symbol = symbol.to_owned();
        }
        s
    }

    fn fn_id(&self, func: NodeRef) -> String {
        format!("{}@{}", self.ctx.project.path(func.f), func.n)
    }

    fn var_id(&self, decl: NodeRef) -> String {
        format!("{}#v{}", self.ctx.project.path(decl.f), decl.n)
    }

    fn mount(&mut self, scope: &str, prefix: &str, child: &str) {
        if let Some(s) = self.scopes.get_mut(scope) {
            s.ops.push(Op::Mount { prefix: prefix.to_owned(), child: child.to_owned() });
        }
    }

    /// The router scope an expression stands for: its own variable, the plugin function it is a parameter of, or
    /// (imported) the variable of another file.
    fn scope_of_expr(&mut self, expr: u32, file: u32) -> Option<String> {
        let ctx = self.ctx;
        let sf = ctx.project.sf(file);
        let at = |n: u32| NodeRef { f: file, n };
        let id = root_ident(sf, expr)?;
        let name = sf.text_of(id);
        match local_decl(sf, id) {
            Some(LocalDecl::Param(f)) => {
                let key = self.fn_id(at(f));
                self.scope_of(&key, name);
                return Some(key);
            }
            Some(LocalDecl::Var(d)) => {
                let key = self.var_id(at(d));
                self.scope_of(&key, name);
                return Some(key);
            }
            None => {}
        }
        let d = ctx.project.resolve_ident(at(id), name)?;
        let init = d.init?;
        let isf = ctx.sf(init);
        let decl = isf.parent(init.n).filter(|&p| isf.kind(p) == K::VarDecl)?;
        let key = self.var_id(init.at(decl));
        self.scope_of(&key, &d.name);
        Some(key)
    }

    /// The scope a call sits in: the router it is called on; failing that its nearest function, or the receiver.
    fn scope_of_call(&mut self, call: u32, file: u32, recv: &str, receiver: u32) -> String {
        if let Some(own) = self.scope_of_expr(receiver, file) {
            return own;
        }
        let sf = self.ctx.project.sf(file);
        let mut cur = sf.parent(call);
        while let Some(c) = cur {
            if is_fn_like(sf.kind(c)) {
                let id = self.fn_id(NodeRef { f: file, n: c });
                self.scope_of(&id, fn_symbol(sf, c));
                return id;
            }
            cur = sf.parent(c);
        }
        let id = format!("{}#{recv}", self.ctx.project.path(file));
        self.scope_of(&id, recv);
        id
    }

    fn default_fn_of(&self, file: u32) -> Option<NodeRef> {
        let sf = self.ctx.project.sf(file);
        for st in sf.statements(0) {
            if sf.kind(st) == K::FnDecl && sf.node(st).flags & DEFAULT != 0 {
                return Some(NodeRef { f: file, n: st });
            }
            if sf.kind(st) == K::ExportAssign {
                let expr = sf.expr(st)?;
                return fn_like_of(sf, Some(expr)).or_else(|| first_fn_arg(sf, expr)).map(|n| NodeRef { f: file, n });
            }
        }
        None
    }

    /// The scope id of a declaration that is mounted: a plugin function (also one wrapped in a call), a router variable.
    fn scope_of_decl(&self, d: &Decl, is_call: bool) -> Option<String> {
        let wrapped = d.func.or_else(|| d.init.and_then(|i| first_fn_arg(self.ctx.sf(i), i.n).map(|f| i.at(f))));
        if let Some(w) = wrapped {
            return Some(self.fn_id(w));
        }
        if is_call && d.init.is_none() {
            return None;
        }
        let decl = d.init.and_then(|i| {
            let sf = self.ctx.sf(i);
            sf.parent(i.n).filter(|&p| sf.kind(p) == K::VarDecl).map(|p| i.at(p))
        });
        Some(match decl {
            Some(decl) => self.var_id(decl),
            None => format!("{}#{}", self.ctx.project.path(d.node.f), d.name),
        })
    }

    /// `require("./routes")` / `require("./routes").admin`.
    fn scope_of_require(&self, spec: &str, prop: Option<&str>, file: u32) -> Option<String> {
        let target = self.ctx.project.resolve_import(file, spec)?;
        let d = match prop {
            Some(p) => self.ctx.project.exported(target, p),
            None => self.ctx.project.default_export(target),
        }?;
        self.scope_of_decl(&d, false)
    }

    /// The scope id of what is mounted: a plugin function, a router variable or a factory call.
    fn child_scope(&mut self, expr: u32, file: u32) -> Option<String> {
        let ctx = self.ctx;
        let sf = ctx.project.sf(file);
        let at = |n: u32| NodeRef { f: file, n };
        let e = sf.unwrap_expr(expr);
        if let Some(f) = fn_like_of(sf, Some(e)) {
            let id = self.fn_id(at(f));
            self.scope_of(&id, fn_symbol(sf, f));
            return Some(id);
        }
        // import("./routes") for a Fastify plugin
        if sf.kind(e) == K::Call && sf.expr(e).is_some_and(|c| sf.kind(c) == K::ImportKw) {
            let spec = sf.string_of(sf.arg(e, 0)).filter(|s| !s.is_empty())?;
            let target = ctx.project.resolve_import(file, spec)?;
            return self.default_fn_of(target).map(|f| self.fn_id(f));
        }
        if let Some((spec, prop)) = ctx.project.require_of(Some(at(e))) {
            return self.scope_of_require(&spec, prop.as_deref(), file);
        }
        // a router variable or plugin function declared in the same file (also inside a function)
        if let Some(name) = sf.ident_text(e) {
            match local_decl(sf, e) {
                Some(LocalDecl::Param(f)) => {
                    let key = self.fn_id(at(f));
                    self.scope_of(&key, name);
                    return Some(key);
                }
                Some(LocalDecl::Var(d)) => {
                    let init = sf.init(d);
                    if let Some(f) = fn_like_of(sf, init) {
                        let key = self.fn_id(at(f));
                        self.scope_of(&key, fn_symbol(sf, f));
                        return Some(key);
                    }
                    if let Some((spec, prop)) = ctx.project.require_of(init.map(at)) {
                        return self.scope_of_require(&spec, prop.as_deref(), file);
                    }
                    let key = self.var_id(at(d));
                    self.scope_of(&key, name);
                    return Some(key);
                }
                None => {}
            }
        }
        let is_call = sf.kind(e) == K::Call;
        let callee = if is_call { sf.unwrap_expr(sf.expr(e)?) } else { e };
        if !matches!(sf.kind(callee), K::Ident | K::PropAccess) {
            return None;
        }
        let d = ctx.project.resolve_expr(at(callee))?;
        self.scope_of_decl(&d, is_call)
    }

    fn path_arg(&self, file: u32, node: Option<u32>) -> Option<String> {
        self.ctx.project.const_string(node.map(|n| NodeRef { f: file, n }), 0).filter(|v| v.is_empty() || v.starts_with('/') || v == "*")
    }

    fn expand_methods(&self, file: u32, value: Option<u32>) -> Vec<String> {
        let Some(value) = value else { return Vec::new() };
        let sf = self.ctx.project.sf(file);
        let v = sf.unwrap_expr(value);
        let list: Vec<u32> = if sf.kind(v) == K::Array { sf.elements(v).collect() } else { vec![v] };
        list.into_iter().filter_map(|x| self.ctx.project.const_string(Some(NodeRef { f: file, n: x }), 0)).map(|x| x.to_uppercase()).collect()
    }

    /// A Fastify plugin written without importing the framework is read once something registers it.
    fn router_file_once(&mut self, path: &str, depth: u32) {
        let Some(f) = self.ctx.project.file_of(path) else { return };
        if depth > 300 || !self.router_done.insert(f) {
            return;
        }
        self.router_file(f, depth + 1);
    }

    fn router_file(&mut self, file: u32, depth: u32) {
        let ctx = self.ctx;
        let sf = ctx.project.sf(file);
        let at = |n: u32| NodeRef { f: file, n };
        let stack = if jsre!("fastify", "i").is_match(&sf.text) { "fastify" } else { "express" };
        for n in sf.descendants(0) {
            // `return router` of a factory: what the function returns is what it mounts
            if sf.kind(n) == K::Return
                && let Some(expr) = sf.expr(n)
            {
                let id = sf.unwrap_expr(expr);
                let Some(name) = sf.ident_text(id) else { continue };
                let Some(LocalDecl::Var(decl)) = local_decl(sf, id) else { continue };
                let mut cur = sf.parent(n);
                while let Some(c) = cur {
                    if is_fn_like(sf.kind(c)) {
                        let parent = self.fn_id(at(c));
                        let child = self.var_id(at(decl));
                        self.scope_of(&child, name);
                        self.mounted.insert(child.clone());
                        self.scope_of(&parent, fn_symbol(sf, c)).ops.push(Op::Mount { prefix: String::new(), child });
                        break;
                    }
                    cur = sf.parent(c);
                }
                continue;
            }
            if sf.kind(n) != K::Call {
                continue;
            }
            let Some(callee) = sf.expr(n).map(|c| sf.unwrap_expr(c)) else { continue };
            // `registerUsers(router)`: a helper that registers routes on the router it is given
            if let Some(callee_name) = sf.ident_text(callee) {
                for arg in sf.args(n) {
                    let a = sf.unwrap_expr(arg);
                    if !sf.is_ident(a) {
                        continue;
                    }
                    let Some(parent) = self.scope_of_expr(a, file) else { continue };
                    let Some(d) = ctx.project.resolve_ident(at(callee), callee_name) else { continue };
                    let Some(func) = d.func.filter(|f| ctx.sf(*f).field(f.n, F::Param).is_some()) else { continue };
                    let child = self.fn_id(func);
                    if child == parent {
                        break;
                    }
                    self.scope_of(&child, &d.name);
                    self.mounted.insert(child.clone());
                    self.mount(&parent, "", &child);
                    break;
                }
                continue;
            }
            if sf.kind(callee) != K::PropAccess {
                continue;
            }
            let (Some(name_node), Some(recv)) = (sf.name(callee), sf.expr(callee)) else { continue };
            let name = sf.text_of(name_node);
            let args = sf.args(n);
            if METHODS.contains(&name) || name == "all" {
                let mut path = None;
                let mut route_recv = recv;
                // app.route("/x").get(h).post(h): walk down the chain to the route(...) call
                let mut probe = sf.unwrap_expr(recv);
                let mut chained = false;
                while sf.kind(probe) == K::Call {
                    let Some(pc) = sf.expr(probe).map(|c| sf.unwrap_expr(c)).filter(|&c| sf.kind(c) == K::PropAccess) else { break };
                    let (Some(pn), Some(po)) = (sf.name(pc), sf.expr(pc)) else { break };
                    let pn = sf.text_of(pn);
                    if pn == "route" {
                        path = self.path_arg(file, sf.arg(probe, 0));
                        route_recv = po;
                        chained = true;
                        break;
                    }
                    if !METHODS.contains(&pn) && pn != "all" {
                        break;
                    }
                    probe = sf.unwrap_expr(po);
                }
                if !chained {
                    path = self.path_arg(file, args.first().copied());
                }
                let Some(path) = path else { continue };
                let rest: &[u32] = if chained { &args } else { args.get(1..).unwrap_or(&[]) };
                let scope = self.scope_of_call(n, file, recv_root(sf, route_recv), route_recv);
                let handler = self.handler_of(file, rest.last().copied());
                let method = if name == "all" { "GET".to_owned() } else { name.to_uppercase() };
                let middleware = self.middleware_names(file, &rest[..rest.len().saturating_sub(1)]);
                if let Some(s) = self.scopes.get_mut(&scope) {
                    s.ops.push(Op::Route { method, path, node: at(name_node), middleware, handler, stack, all: name == "all" });
                }
                continue;
            }
            if name == "route"
                && let Some(cfg) = args.first().copied().filter(|&a| sf.kind(sf.unwrap_expr(a)) == K::Object)
            {
                // fastify.route({ method, url, handler })
                let prop = |k: &str| sf.object_prop(Some(cfg), k);
                let path = self.path_arg(file, prop("url").or_else(|| prop("path")));
                let methods: Vec<String> = self.expand_methods(file, prop("method")).into_iter().filter(|m| HTTP.contains(&m.as_str())).collect();
                let Some(path) = path else { continue };
                if methods.is_empty() {
                    continue;
                }
                let scope = self.scope_of_call(n, file, recv_root(sf, recv), recv);
                let pre = prop("preHandler").or_else(|| prop("preValidation")).or_else(|| prop("onRequest"));
                let mw = match pre {
                    Some(p) if sf.kind(sf.unwrap_expr(p)) == K::Array => {
                        let list: Vec<u32> = sf.elements(sf.unwrap_expr(p)).collect();
                        self.middleware_names(file, &list)
                    }
                    Some(p) => self.middleware_names(file, &[p]),
                    None => Vec::new(),
                };
                for method in methods.into_iter().take(64) {
                    let handler = self.handler_of(file, prop("handler"));
                    if let Some(s) = self.scopes.get_mut(&scope) {
                        s.ops.push(Op::Route { method, path: path.clone(), node: at(name_node), middleware: mw.clone(), handler, stack, all: false });
                    }
                }
                continue;
            }
            if name == "use" || name == "register" {
                let mut prefix = String::new();
                let mut children: &[u32] = &args;
                if name == "use" {
                    if let Some(p) = self.path_arg(file, args.first().copied()) {
                        prefix = p;
                        children = args.get(1..).unwrap_or(&[]);
                    }
                } else {
                    prefix = sf.object_prop(args.get(1).copied(), "prefix").and_then(|p| ctx.project.const_string(Some(at(p)), 0)).unwrap_or_default();
                    children = &args[..args.len().min(1)];
                }
                let mut scope: Option<String> = None;
                for &c in children {
                    let Some(child) = self.child_scope(c, file) else { continue };
                    if scope.is_none() {
                        scope = Some(self.scope_of_call(n, file, recv_root(sf, recv), recv));
                    }
                    let Some(scope) = scope.as_deref() else { continue };
                    if child == scope {
                        continue;
                    }
                    self.scope_of(&child, "");
                    self.mounted.insert(child.clone());
                    self.mount(scope, &prefix, &child);
                    if name == "register"
                        && let Some(cut) = child.find(['@', '#']).filter(|&i| i > 0)
                    {
                        self.router_file_once(&child[..cut], depth);
                    }
                }
            }
        }
    }

    fn flatten(&mut self, id: &str, prefix: &str, stack: &mut Vec<String>) {
        if stack.iter().any(|s| s == id) || stack.len() > 12 || self.budget == 0 {
            return;
        }
        self.budget -= 1;
        let Some(scope) = self.scopes.get(id) else { return };
        let symbol = scope.symbol.clone();
        for op in scope.ops.clone() {
            match op {
                Op::Mount { prefix: p, child } => {
                    stack.push(id.to_owned());
                    self.flatten(&child, &join_path(prefix, &p), stack);
                    stack.pop();
                }
                Op::Route { method, path, node, middleware, handler, stack: framework, all } => {
                    if all {
                        let sf = self.ctx.sf(node);
                        self.ctx.warn(&format!("{}:{}: .all(\"{path}\") recorded as GET only", self.ctx.rel(node.f), sf.line_of(node.n)));
                    }
                    let symbol = (!symbol.is_empty()).then_some(symbol.as_str());
                    self.add_endpoint(Add { stack: framework, method: &method, raw_path: &join_path(prefix, &path), node, symbol, middleware, handler, inputs: None });
                }
            }
        }
    }

    // ---------------- NestJS ----------------
    fn nest_file(&mut self, file: u32, global_prefix: &str) {
        let ctx = self.ctx;
        let sf = ctx.project.sf(file);
        let at = |n: u32| NodeRef { f: file, n };
        let decorator = |node: u32, names: &[&str]| -> Option<(String, Vec<u32>)> {
            for d in sf.fields(node, F::Decorator) {
                let Some(e) = sf.expr(d) else { continue };
                if sf.kind(e) == K::Call
                    && let Some(name) = sf.expr(e).and_then(|c| sf.ident_text(c))
                    && names.contains(&name)
                {
                    return Some((name.to_owned(), sf.args(e)));
                }
                if let Some(name) = sf.ident_text(e).filter(|n| names.contains(n)) {
                    return Some((name.to_owned(), Vec::new()));
                }
            }
            None
        };
        const VERBS: [&str; 8] = ["Get", "Post", "Put", "Patch", "Delete", "Head", "Options", "All"];
        let string = |n: Option<u32>| ctx.project.const_string(n.map(at), 0);
        let slashed = |s: &str| if s.starts_with('/') || s.is_empty() { s.to_owned() } else { format!("/{s}") };
        for st in sf.statements(0).filter(|&st| sf.kind(st) == K::ClassDecl) {
            let Some((_, ctl_args)) = decorator(st, &["Controller"]) else { continue };
            let first = ctl_args.first().copied();
            let base = string(first).or_else(|| string(sf.object_prop(first, "path"))).unwrap_or_default();
            for member in sf.fields(st, F::Member).filter(|&m| sf.kind(m) == K::Method) {
                let Some((verb, verb_args)) = decorator(member, &VERBS) else { continue };
                let sub = string(verb_args.first().copied()).unwrap_or_default();
                let mut full = join_path(&join_path(global_prefix, &slashed(&base)), &slashed(&sub));
                if full.is_empty() {
                    full = "/".into();
                }
                let mut inputs: Option<Vec<Value>> = None;
                for p in sf.fields(member, F::Param) {
                    if decorator(p, &["Body"]).is_some()
                        && let Some(ty) = sf.field(p, F::Type)
                    {
                        inputs.get_or_insert_default().push(Value::Object(obj! {"in" => "body", "schemaRef" => js::take(sf.get_text(ty), 200)}));
                    }
                }
                let method = if verb == "All" { "GET".to_owned() } else { verb.to_uppercase() };
                let guards = decorator(member, &["UseGuards"]).map(|(_, args)| args.into_iter().map(|a| js::take(sf.get_text(a), 80)).collect()).unwrap_or_default();
                let Some(name) = sf.name(member) else { continue };
                let full = if full.starts_with('/') { full } else { format!("/{full}") };
                let symbol = sf.name_ident(st).map(str::to_owned);
                self.add_endpoint(Add {
                    stack: "nestjs",
                    method: &method,
                    raw_path: &full,
                    node: at(name),
                    symbol: symbol.as_deref(),
                    middleware: guards,
                    handler: Some(HandlerRef { func: at(member), body: None }),
                    inputs,
                });
            }
        }
    }

    // ---------------- tRPC ----------------
    fn trpc_file(&mut self, file: u32) {
        let ctx = self.ctx;
        let sf = ctx.project.sf(file);
        let at = |n: u32| NodeRef { f: file, n };
        // keyed by source position: a chain that starts with a router call counts as that router
        let mut routers: HashMap<u32, usize> = HashMap::new();
        let mut list: Vec<(u32, Vec<(String, u32)>)> = Vec::new();
        for n in sf.descendants(0) {
            if sf.kind(n) != K::Call {
                continue;
            }
            let Some(callee) = sf.expr(n).map(|c| sf.unwrap_expr(c)) else { continue };
            let name = match sf.kind(callee) {
                K::Ident => sf.text_of(callee),
                K::PropAccess => sf.name(callee).map_or("", |c| sf.text_of(c)),
                _ => "",
            };
            if !matches!(name, "router" | "createTRPCRouter" | "createRouter") {
                continue;
            }
            let Some(obj) = sf.arg(n, 0).map(|a| sf.unwrap_expr(a)).filter(|&o| sf.kind(o) == K::Object) else { continue };
            let mut members = Vec::new();
            for p in sf.properties(obj) {
                let Some(pn) = sf.name(p) else { continue };
                match sf.kind(p) {
                    K::PropAssign => {
                        if let (Some(k), Some(v)) = (sf.prop_key(pn).filter(|k| !k.is_empty()), sf.init(p)) {
                            members.push((k.to_owned(), v));
                        }
                    }
                    K::Shorthand => members.push((sf.text_of(pn).to_owned(), pn)),
                    _ => {}
                }
            }
            let start = sf.node(n).start;
            match routers.get(&start) {
                Some(&i) => list[i] = (start, members),
                None => {
                    routers.insert(start, list.len());
                    list.push((start, members));
                }
            }
        }
        if list.is_empty() {
            return;
        }
        let router_of_value = |v: u32| -> Option<usize> {
            let e = sf.unwrap_expr(v);
            if let Some(&i) = routers.get(&sf.node(e).start) {
                return Some(i);
            }
            let name = sf.ident_text(e)?;
            let init = ctx.project.resolve_ident(at(e), name)?.init?;
            if init.f != file {
                return None;
            }
            routers.get(&sf.node(sf.unwrap_expr(init.n)).start).copied()
        };
        let mut child = HashSet::new();
        for (_, members) in &list {
            for (_, v) in members {
                if let Some(c) = router_of_value(*v) {
                    child.insert(c);
                }
            }
        }
        // (router, prefix, depth), depth first in member order
        let mut budget = 20_000_u32;
        for root in (0..list.len()).filter(|i| !child.contains(i)) {
            let mut stack: Vec<(usize, String, u32, usize)> = vec![(root, String::new(), 0, 0)];
            while let Some((r, prefix, depth, i)) = stack.pop() {
                let Some((key, value)) = list[r].1.get(i) else { continue };
                stack.push((r, prefix.clone(), depth, i + 1));
                budget = budget.saturating_sub(1);
                if budget == 0 {
                    return;
                }
                let proc = if prefix.is_empty() { key.clone() } else { format!("{prefix}.{key}") };
                if let Some(c) = router_of_value(*value) {
                    if depth < 6 {
                        stack.push((c, proc, depth + 1, 0));
                    }
                    continue;
                }
                let chain = sf.chain_of(*value);
                let Some(last) = chain.calls.last().filter(|c| matches!(c.name.as_str(), "query" | "mutation" | "subscription")) else { continue };
                let method = if last.name == "query" { "GET" } else { "POST" };
                let mw: Vec<String> = chain.calls.iter().filter(|c| c.name == "use").flat_map(|c| self.middleware_names(file, &sf.args(c.node))).collect();
                let input = chain.calls.iter().find(|c| c.name == "input").and_then(|c| sf.arg(c.node, 0));
                let inputs = input.map(|a| {
                    let schema = js::take(&js::squash_spaces(sf.get_text(a)), 200);
                    vec![Value::Object(obj! {"in" => if method == "GET" { "query" } else { "body" }, "schemaRef" => schema})]
                });
                let handler = self.handler_of(file, sf.args(last.node).last().copied());
                self.add_endpoint(Add { stack: "trpc", method, raw_path: &format!("/trpc/{proc}"), node: at(*value), symbol: Some(&proc), middleware: mw, handler, inputs });
            }
        }
    }

    // ---------------- socket.io ----------------
    fn socket_file(&mut self, file: u32) {
        let ctx = self.ctx;
        let sf = ctx.project.sf(file);
        for n in sf.descendants(0) {
            if sf.kind(n) != K::Call {
                continue;
            }
            let Some(callee) = sf.expr(n).map(|c| sf.unwrap_expr(c)).filter(|&c| sf.kind(c) == K::PropAccess) else { continue };
            if sf.name(callee).map(|c| sf.text_of(c)) != Some("on") {
                continue;
            }
            let Some(event) = sf.string_of(sf.arg(n, 0)).filter(|e| !e.is_empty()) else { continue };
            if LIFECYCLE.contains(&event) || event == "reconnect" {
                continue;
            }
            let Some(object) = sf.expr(callee) else { continue };
            let root = recv_root(sf, object);
            if !jsre!("^(io|sockets?|sock|nsp|namespace|ioServer|socketServer|client)$", "i").is_match(root) && !jsre!("socket", "i").is_match(root) {
                continue;
            }
            let key = queue_key(&format!("socket {event}"));
            if self.events.contains(&key) {
                continue;
            }
            let evidence = obj! {"file" => ctx.rel(file), "line" => sf.line_of(n)};
            self.events.insert(&key, obj! {
                "key" => key.clone(), "kind" => "queue", "name" => js::take(&format!("socket: {event}"), keys::LIMIT_NAME),
                "evidence" => vec![Value::Object(evidence)], "confidence" => "exact", "origin" => "extractor", "details" => obj! {"queueKind" => "event"},
            });
            self.stack("socket.io");
        }
    }

    // ---- catch-all routes: read the dispatcher behind them, or keep the catch-all and say so ----
    fn catch_all_routes(&mut self) {
        let ctx = self.ctx;
        let mut groups: Ordered<Vec<usize>> = Ordered::default();
        for (i, c) in self.catch_alls.iter().enumerate() {
            groups.entry(&format!("{}|{}|{}", c.stack, c.path, ctx.project.path(c.file)), Vec::new).push(i);
        }
        let groups = groups.into_values();
        let mut any_method = 0;
        for list in groups {
            if (ctx.expired)() {
                break;
            }
            let first = &self.catch_alls[list[0]];
            let (stack, first_path, first_node) = (first.stack, first.path.clone(), first.node);
            let base = jsre!(r"\/?(?:\{\.\.\.[^}]*\}|\*)$").replace(&first_path, "").into_owned();
            let mut by_fn: Vec<(NodeRef, Vec<String>)> = Vec::new();
            for &i in &list {
                let c = &self.catch_alls[i];
                let Some(h) = c.handler else { continue };
                match by_fn.iter_mut().find(|x| x.0 == h.func) {
                    Some(x) => x.1.push(c.method.clone()),
                    None => by_fn.push((h.func, vec![c.method.clone()])),
                }
            }
            let allowed: Vec<String> = list.iter().map(|&i| self.catch_alls[i].method.clone()).collect();
            let entries: Vec<DispatchEntry> = by_fn
                .into_iter()
                .map(|(func, methods)| DispatchEntry { func, methods: (methods.len() == 1).then_some(methods), allowed: Some(allowed.clone()) })
                .collect();
            let read = match (!entries.is_empty()).then(|| dispatcher::reconstruct_dispatch(ctx, &entries, &base)) {
                Some(Ok(r)) => Some(r),
                Some(Err(e)) => {
                    ctx.warn(&format!("{}: dispatcher not read ({e})", ctx.rel(first_node.f)));
                    None
                }
                None => None,
            };
            match read.filter(|r| !r.routes.is_empty()) {
                Some(read) => {
                    for &i in &list {
                        self.endpoints.remove(&self.catch_alls[i].key);
                    }
                    for r in read.routes {
                        self.add_endpoint(Add {
                            stack,
                            method: &r.method,
                            raw_path: &r.path,
                            node: r.node,
                            symbol: r.symbol.as_deref(),
                            middleware: Vec::new(),
                            handler: r.handler,
                            inputs: None,
                        });
                        if r.inexact
                            && let Some(made) = self.endpoints.get_mut(&endpoint_key(&r.method, &normalize_path(&r.path)))
                            && made.get("evidence").and_then(|e| e.get(0)).and_then(|e| e.get("file")).and_then(Value::as_str) == Some(ctx.rel(r.node.f).as_str())
                        {
                            made.insert("confidence".into(), Value::from("likely"));
                            if let Some(Value::Object(d)) = made.get_mut("details") {
                                d.insert("confidence".into(), Value::from(0.6));
                            }
                        }
                    }
                    any_method += read.any_method;
                }
                None => ctx.warn(&format!(
                    "{}:{}: {first_path} is one catch-all handler and its routes are built at run time, they could not be read",
                    ctx.rel(first_node.f),
                    ctx.sf(first_node).line_of(first_node.n)
                )),
            }
        }
        if any_method > 0 {
            let s = if any_method == 1 { "" } else { "s" };
            ctx.warn(&format!("{any_method} route{s} read from a catch-all handler never look at the HTTP method and are recorded as GET"));
        }
    }
}

pub fn extract_node_http(ctx: &Ctx) -> NodeHttpResult {
    let project = ctx.project;
    let mut x = Node {
        ctx,
        endpoints: Ordered::default(),
        events: Ordered::default(),
        stacks: Vec::new(),
        catch_alls: Vec::new(),
        scopes: Ordered::default(),
        mounted: HashSet::new(),
        router_done: HashSet::new(),
        budget: 100_000,
    };
    let next_dirs: Vec<&str> = ctx
        .package_jsons
        .iter()
        .filter(|p| ["dependencies", "devDependencies", "peerDependencies"].iter().any(|k| p.json.get(*k).and_then(|d| d.get("next")).is_some()))
        .map(|p| p.dir.as_str())
        .collect();
    let under_next = |file: &str| next_dirs.iter().any(|d| file == *d || file.strip_prefix(d).is_some_and(|r| r.starts_with('/')));

    let mut global_prefix = String::new();
    for f in project.file_ids() {
        if let Some(m) = jsre!(r#"setGlobalPrefix\(\s*['"`]([^'"`]*)['"`]"#).captures(&project.sf(f).text) {
            global_prefix = if m[1].starts_with('/') { m[1].to_owned() } else { format!("/{}", &m[1]) };
            break;
        }
    }
    let has_trpc = project.file_ids().any(|f| {
        let t = &project.sf(f).text;
        t.contains("@trpc/server") || t.contains("initTRPC")
    });
    let framework = jsre!(
        r#"(?:from\s+|require\(\s*|import\(\s*)['"](express|fastify|@fastify\/[\w-]+|koa-router|@koa\/router|restify|polka)['"]|\bFastify(?:Instance|PluginAsync|PluginCallback|Request)\b"#
    );
    for file in project.file_ids() {
        if (ctx.expired)() {
            break;
        }
        let text = &project.sf(file).text;
        let path = project.path(file);
        if jsre!("route|api").is_match(path) {
            x.next_route(file, under_next(path));
        }
        if framework.is_match(text) {
            x.router_done.insert(file);
            x.router_file(file, 0);
        }
        if text.contains("@Controller") {
            x.nest_file(file, &global_prefix);
        }
        if has_trpc && jsre!(r"\b(?:router|createTRPCRouter|createRouter)\s*\(\s*\{").is_match(text) {
            x.trpc_file(file);
        }
        if jsre!(r#"['"]socket\.io['"]"#).is_match(text) || jsre!(r"\bio\.on\(|new\s+Server\(").is_match(text) {
            x.socket_file(file);
        }
    }
    let unmounted: Vec<String> = x.scopes.iter().map(|(id, _)| id.to_owned()).collect();
    for id in unmounted {
        if (ctx.expired)() {
            break;
        }
        if !x.mounted.contains(&id) {
            x.flatten(&id, "", &mut Vec::new());
        }
    }
    x.catch_all_routes();
    NodeHttpResult { endpoints: x.endpoints.into_values(), events: x.events.into_values(), stacks: x.stacks }
}
