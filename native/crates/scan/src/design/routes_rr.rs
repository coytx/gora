//! `routes-rr.ts`: react-router screens from object route arrays, JSX trees and the v7 framework config. A route is a
//! screen when it is a leaf or an index route; layouts are not emitted.
use super::context::ScanContext;
use super::detect::AppRoot;
use super::facts::Routes;
use super::files::FileKind;
use super::js;
use super::routes_next::capitalize;
use super::syntax;
use super::types::{Ignored, ScanRoute, limits, scan_id};
use crate::ast::{F, K, SourceFile};
use crate::jsre;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

const PREFILTER: &str = r"createBrowserRouter|createHashRouter|createMemoryRouter|createStaticRouter|createRoutesFromElements|useRoutes|RouterProvider|<Route|<Routes|@react-router\/dev\/routes";
const ROUTER_FNS: [&str; 5] = ["createBrowserRouter", "createHashRouter", "createMemoryRouter", "createStaticRouter", "useRoutes"];
const MAX_DEPTH: u32 = 16;
/// Route nodes built from one file; a guard against pathological or generated route tables.
const MAX_NODES: u32 = 4000;
/// Following names and re-exports: the TypeScript bounds depth, this bounds the total work of hostile cycles.
const MAX_STEPS: usize = 20_000;

#[derive(Clone, Default)]
struct RNode {
    path: Option<String>,
    index: bool,
    children: Vec<RNode>,
    /// The resolved component file.
    comp: Option<String>,
    /// The component came from a barrel whose re-export chain could not be followed: the file is a guess.
    weak: bool,
    /// The file the route is declared in (the router file when the component is unresolved).
    decl_file: String,
    redirect: bool,
    /// A framework route module (v7 config): a module without a default export is a resource route.
    module: bool,
}

#[derive(Clone)]
struct Binding {
    spec: String,
    namespace: bool,
    imported: String,
}

enum Export {
    Expr(u32),
    Reexport(String, String),
    Local(String),
}

struct Resolved {
    file: String,
    node: u32,
}

struct CompRef {
    file: String,
    weak: bool,
}

struct Entry {
    file: String,
    roots: Vec<RNode>,
    v7: Vec<RNode>,
    nested: Vec<RNode>,
}

fn norm_path(p: &str) -> String {
    let s = jsre!(r"\/+").replace_all(&format!("/{p}"), "/").trim_end_matches('/').to_owned();
    if s.is_empty() { "/".to_owned() } else { s }
}
fn join_route(parent: &str, child: &str) -> String {
    if child.starts_with('/') { norm_path(child) } else { norm_path(&format!("{parent}/{child}")) }
}
fn join_rel(a: &str, b: &str) -> String {
    let joined = [a, b].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("/");
    jsre!(r"\/+").replace_all(&joined, "/").into_owned()
}

fn title_case(s: &str) -> String {
    let spaced = jsre!(r"([a-z0-9])([A-Z])").replace_all(s, "${1} ${2}");
    jsre!(r"[\s_-]+").split(&spaced).filter(|w| !w.is_empty()).map(capitalize).collect::<Vec<_>>().join(" ")
}

/// A readable name from the last static segment: `/` -> Home, `/products/:id` -> Products.
pub fn route_name(route: &str) -> String {
    let segs: Vec<&str> = route.split('/').filter(|s| !s.is_empty()).collect();
    let Some(&final_seg) = segs.last() else { return "Home".to_owned() };
    let last = match segs.iter().rfind(|s| !s.starts_with(':') && !s.starts_with('*')) {
        Some(s) => *s,
        None => final_seg.trim_start_matches([':', '*']).trim_end_matches(['?', '+', '*']),
    };
    let title = title_case(last);
    js::take(if title.is_empty() { "Page" } else { &title }, limits::NAME)
}

type Seen = HashSet<String>;

struct Reader<'a> {
    ctx: &'a ScanContext,
    file_set: HashSet<&'a str>,
    bindings: HashMap<String, Rc<HashMap<String, Binding>>>,
    decls: HashMap<String, Rc<HashMap<String, u32>>>,
    exports: HashMap<String, Rc<Vec<(String, Export)>>>,
    stars: HashMap<String, Rc<Vec<String>>>,
    node_budget: u32,
    steps: usize,
    active: HashSet<(String, u32)>,
    flat_warned: bool,
    redirects: u32,
    resources: u32,
}

impl<'a> Reader<'a> {
    fn sf(&self, file: &str) -> Option<&'a SourceFile> {
        self.ctx.source(file)
    }

    fn bindings_of(&mut self, file: &str) -> Rc<HashMap<String, Binding>> {
        if let Some(m) = self.bindings.get(file) {
            return m.clone();
        }
        let mut m = HashMap::new();
        if let Some(sf) = self.sf(file) {
            for st in sf.statements(0) {
                if sf.kind(st) != K::ImportDecl || sf.node(st).flags & crate::ast::MODIFIERS == 0 {
                    continue;
                }
                let Some(spec) = syntax::module_of(sf, st) else { continue };
                let binding = |namespace, imported: &str| Binding { spec: spec.to_owned(), namespace, imported: imported.to_owned() };
                if let Some(name) = sf.name_ident(st) {
                    m.insert(name.to_owned(), binding(false, "default"));
                }
                if let Some(clause) = sf.field(st, F::Clause) {
                    if sf.kind(clause) == K::NamespaceImport {
                        if let Some(name) = sf.name_ident(clause) {
                            m.insert(name.to_owned(), binding(true, "*"));
                        }
                    } else {
                        for (imported, name) in syntax::specifiers(sf, clause) {
                            m.insert(name.to_owned(), binding(false, imported));
                        }
                    }
                }
            }
        }
        let m = Rc::new(m);
        self.bindings.insert(file.to_owned(), m.clone());
        m
    }

    /// Every `const x = <init>` in the file (any scope, first wins).
    fn decls_of(&mut self, file: &str) -> Rc<HashMap<String, u32>> {
        if let Some(m) = self.decls.get(file) {
            return m.clone();
        }
        let mut m: HashMap<String, u32> = HashMap::new();
        if let Some(sf) = self.sf(file) {
            sf.walk(0, &mut |n| {
                if sf.kind(n) == K::VarDecl
                    && let (Some(name), Some(init)) = (sf.name_ident(n), sf.init(n))
                    && !m.contains_key(name)
                {
                    m.insert(name.to_owned(), init);
                }
            });
        }
        let m = Rc::new(m);
        self.decls.insert(file.to_owned(), m.clone());
        m
    }

    /// In statement order; a later export of the same name wins.
    fn exports_of(&mut self, file: &str) -> Rc<Vec<(String, Export)>> {
        if let Some(m) = self.exports.get(file) {
            return m.clone();
        }
        let mut m = Vec::new();
        if let Some(sf) = self.sf(file) {
            for st in sf.statements(0) {
                match sf.kind(st) {
                    K::ExportAssign => {
                        if let Some(e) = sf.expr(st) {
                            m.push(("default".to_owned(), Export::Expr(e)));
                        }
                    }
                    K::ExportDecl => {
                        let Some(clause) = sf.field(st, F::Clause).filter(|&c| sf.kind(c) == K::NamedExports) else { continue };
                        let spec = syntax::module_of(sf, st);
                        for (orig, name) in syntax::specifiers(sf, clause) {
                            let entry = match spec {
                                Some(s) if !s.is_empty() => Export::Reexport(s.to_owned(), orig.to_owned()),
                                _ => Export::Local(orig.to_owned()),
                            };
                            m.push((name.to_owned(), entry));
                        }
                    }
                    _ => {}
                }
            }
        }
        let m = Rc::new(m);
        self.exports.insert(file.to_owned(), m.clone());
        m
    }

    /// Specifiers of `export * from "x"`.
    fn stars_of(&mut self, file: &str) -> Rc<Vec<String>> {
        if let Some(l) = self.stars.get(file) {
            return l.clone();
        }
        let mut l = Vec::new();
        if let Some(sf) = self.sf(file) {
            for st in sf.statements(0) {
                if sf.kind(st) == K::ExportDecl
                    && sf.field(st, F::Clause).is_none()
                    && let Some(spec) = syntax::module_of(sf, st)
                {
                    l.push(spec.to_owned());
                }
            }
        }
        let l = Rc::new(l);
        self.stars.insert(file.to_owned(), l.clone());
        l
    }

    fn has_reexports(&mut self, file: &str) -> bool {
        if !self.stars_of(file).is_empty() {
            return true;
        }
        let exports = self.exports_of(file);
        // only the entry that wins for its name counts
        let mut winners: HashMap<&str, &Export> = HashMap::new();
        for (name, e) in exports.iter() {
            winners.insert(name, e);
        }
        winners.values().any(|e| matches!(e, Export::Reexport(..)))
    }

    /// `export function X` / `export const X` / `export default function` declared in the file itself.
    fn defines_export(&self, file: &str, name: &str) -> bool {
        let Some(sf) = self.sf(file) else { return false };
        for st in sf.statements(0) {
            if !syntax::exported(sf, st) {
                continue;
            }
            if syntax::is_default(sf, st) {
                if name == "default" {
                    return true;
                }
                continue;
            }
            match sf.kind(st) {
                K::FnDecl | K::ClassDecl if sf.name_ident(st) == Some(name) => return true,
                K::VarStmt if syntax::declarations(sf, st).any(|d| sf.name_ident(d) == Some(name)) => return true,
                _ => {}
            }
        }
        false
    }

    /// The file that really defines export `name`, following re-exports through barrels.
    fn trace_export(&mut self, file: &str, name: &str, depth: u32, seen: &mut Seen) -> Option<String> {
        self.steps += 1;
        if depth > 8 || self.steps > MAX_STEPS || !seen.insert(format!("{file}\0{name}")) {
            return None;
        }
        let exports = self.exports_of(file);
        let e = exports.iter().rfind(|(n, _)| n == name).map(|(_, e)| e);
        if let Some(Export::Reexport(spec, orig)) = e {
            let target = self.ctx.resolve_import(file, spec)?;
            return self.trace_export(&target, orig, depth + 1, seen);
        }
        if e.is_some() || self.defines_export(file, name) {
            return Some(file.to_owned());
        }
        if name == "default" {
            return None;
        }
        for spec in self.stars_of(file).iter() {
            if let Some(target) = self.ctx.resolve_import(file, spec)
                && let Some(found) = self.trace_export(&target, name, depth + 1, seen)
            {
                return Some(found);
            }
        }
        None
    }

    // ---- identifier resolution across files (cycle safe: a seen set per chain and a depth bound) ----
    fn resolve_expr(&mut self, file: &str, expr: u32, depth: u32, seen: &mut Seen) -> Option<Resolved> {
        let sf = self.sf(file)?;
        let u = sf.unwrap_expr(expr);
        if sf.kind(u) == K::Ident {
            return self.resolve_ident(file, sf.text_of(u), depth + 1, seen);
        }
        Some(Resolved { file: file.to_owned(), node: u })
    }

    fn resolve(&mut self, file: &str, expr: u32) -> Option<Resolved> {
        self.steps = 0;
        self.resolve_expr(file, expr, 0, &mut Seen::new())
    }

    fn resolve_ident(&mut self, file: &str, name: &str, depth: u32, seen: &mut Seen) -> Option<Resolved> {
        if depth > MAX_DEPTH || !seen.insert(format!("{file}\0{name}")) {
            return None;
        }
        if let Some(&decl) = self.decls_of(file).get(name) {
            return self.resolve_expr(file, decl, depth, seen);
        }
        let b = self.bindings_of(file).get(name).filter(|b| !b.namespace).cloned()?;
        let target = self.ctx.resolve_import(file, &b.spec)?;
        self.resolve_export(&target, &b.imported, depth + 1, seen)
    }

    fn resolve_export(&mut self, file: &str, name: &str, depth: u32, seen: &mut Seen) -> Option<Resolved> {
        if depth > MAX_DEPTH || !seen.insert(format!("export\0{file}\0{name}")) {
            return None;
        }
        let exports = self.exports_of(file);
        match exports.iter().rfind(|(n, _)| n == name).map(|(_, e)| e) {
            Some(Export::Expr(expr)) => self.resolve_expr(file, *expr, depth, seen),
            Some(Export::Reexport(spec, orig)) => {
                let target = self.ctx.resolve_import(file, spec)?;
                self.resolve_export(&target, orig, depth + 1, seen)
            }
            Some(Export::Local(local)) => self.resolve_ident(file, local, depth + 1, seen),
            None if name == "default" => None,
            None => self.resolve_ident(file, name, depth + 1, seen),
        }
    }

    // ---- component resolution ----
    /// The first `import("x")` with a literal specifier inside a node, resolved to a file.
    fn dynamic_import_file(&self, file: &str, node: u32) -> Option<String> {
        let sf = self.sf(file)?;
        let mut spec: Option<&str> = None;
        sf.walk(node, &mut |n| {
            if spec.is_none() && sf.kind(n) == K::Call && sf.expr(n).is_some_and(|e| sf.kind(e) == K::ImportKw) {
                spec = sf.string_of(sf.arg(n, 0));
            }
        });
        self.ctx.resolve_import(file, spec?)
    }

    /// `X` or `Pages.Home`: an imported component, or a local `const X = lazy(() => import(...))`.
    fn component_ref(&mut self, file: &str, name: u32) -> Option<CompRef> {
        let sf = self.sf(file)?;
        let mut root = sf.unwrap_expr(name);
        let mut member = None;
        while sf.kind(root) == K::PropAccess {
            member = sf.name(root).map(|n| sf.text_of(n));
            root = sf.unwrap_expr(sf.expr(root)?);
        }
        let ident = sf.ident_text(root)?;
        if let Some(b) = self.bindings_of(file).get(ident).cloned() {
            let target = self.ctx.resolve_import(file, &b.spec)?;
            // a barrel: follow its re-exports to the file that defines the component
            let imported = if b.namespace { member.map(str::to_owned) } else { Some(b.imported) };
            if let Some(imported) = imported.filter(|i| !i.is_empty())
                && self.has_reexports(&target)
            {
                self.steps = 0;
                return Some(match self.trace_export(&target, &imported, 0, &mut Seen::new()) {
                    Some(real) => CompRef { file: real, weak: false },
                    None => CompRef { file: target, weak: true },
                });
            }
            return Some(CompRef { file: target, weak: false });
        }
        let init = sf.unwrap_expr(*self.decls_of(file).get(ident)?);
        if sf.kind(init) == K::Call && syntax::callee_name(sf, init) == "lazy" {
            return self.dynamic_import_file(file, init).map(|file| CompRef { file, weak: false });
        }
        None
    }

    /// `<X />`: the file of X. A wrapper (`<RequireAuth><Profile /></RequireAuth>`) is looked through: the first child
    /// element that resolves to a project file wins, the tag itself is the fallback.
    fn element_ref(&mut self, file: &str, node: u32, depth: u32) -> Option<CompRef> {
        let sf = self.sf(file)?;
        let n = sf.unwrap_expr(node);
        let element = syntax::is_jsx_element(sf, n);
        if !element && !syntax::is_jsx_fragment(sf, n) {
            return None;
        }
        if depth < 6 {
            for c in syntax::jsx_children(sf, n).collect::<Vec<_>>() {
                if let Some(r) = self.element_ref(file, c, depth + 1) {
                    return Some(r);
                }
            }
        }
        if !element {
            return None;
        }
        self.component_ref(file, syntax::tag_of(sf, n)?)
    }

    /// `element: <Navigate to="/" />`: the route redirects, it shows no screen of its own.
    fn is_redirect(&self, file: &str, node: Option<u32>) -> bool {
        let (Some(sf), Some(node)) = (self.sf(file), node) else { return false };
        let n = sf.unwrap_expr(node);
        syntax::is_jsx_element(sf, n) && syntax::tag_of(sf, n).and_then(|t| sf.ident_text(t)).is_some_and(|t| t == "Navigate" || t == "Redirect")
    }

    /// A route module has a screen when it exports a default or a `Component`; unparsed files count as having one.
    fn has_screen_export(&self, file: &str) -> bool {
        let Some(sf) = self.sf(file) else { return true };
        for st in sf.statements(0) {
            if sf.kind(st) == K::ExportAssign {
                return true;
            }
            let exported = syntax::exported(sf, st);
            if exported && syntax::is_default(sf, st) {
                return true;
            }
            match sf.kind(st) {
                K::FnDecl if exported && sf.name_ident(st) == Some("Component") => return true,
                K::VarStmt if exported && syntax::declarations(sf, st).any(|d| sf.name_ident(d) == Some("Component")) => return true,
                K::ExportDecl => {
                    if let Some(clause) = sf.field(st, F::Clause).filter(|&c| sf.kind(c) == K::NamedExports)
                        && syntax::specifiers(sf, clause).any(|(_, name)| name == "default" || name == "Component")
                    {
                        return true;
                    }
                }
                _ => {}
            }
        }
        false
    }

    fn comp_of(&mut self, node: &mut RNode, file: &str, element: Option<u32>, component: Option<u32>, lazy: Option<u32>) {
        let mut r = element.and_then(|e| self.element_ref(file, e, 0));
        if r.is_none() {
            r = component.and_then(|c| self.component_ref(file, c));
        }
        if r.is_none() {
            r = lazy.and_then(|l| self.dynamic_import_file(file, l)).map(|file| CompRef { file, weak: false });
        }
        if let Some(r) = r {
            node.comp = Some(r.file);
            node.weak = r.weak;
        }
    }

    // ---- object routes ----
    fn parse_obj_routes(&mut self, file: &str, expr: u32, depth: u32) -> Vec<RNode> {
        if depth > MAX_DEPTH || self.node_budget > MAX_NODES {
            return Vec::new();
        }
        let Some(r) = self.resolve(file, expr) else { return Vec::new() };
        let Some(sf) = self.sf(&r.file) else { return Vec::new() };
        let key = (r.file.clone(), r.node);
        if sf.kind(r.node) != K::Array || !self.active.insert(key.clone()) {
            return Vec::new();
        }
        let mut out = Vec::new();
        for el in sf.elements(r.node).collect::<Vec<_>>() {
            if sf.kind(el) == K::Spread {
                if let Some(e) = sf.expr(el) {
                    out.extend(self.parse_obj_routes(&r.file, e, depth + 1));
                }
                continue;
            }
            if let Some(o) = self.resolve(&r.file, el)
                && self.sf(&o.file).is_some_and(|s| s.kind(o.node) == K::Object)
                && let Some(n) = self.object_node(&o.file, o.node, depth)
            {
                out.push(n);
            }
        }
        self.active.remove(&key);
        out
    }

    fn object_node(&mut self, file: &str, obj: u32, depth: u32) -> Option<RNode> {
        self.node_budget += 1;
        if self.node_budget > MAX_NODES {
            return None;
        }
        let sf = self.sf(file)?;
        let prop = |k: &str| sf.object_prop(Some(obj), k);
        let mut node = RNode {
            path: sf.string_of(prop("path")).map(str::to_owned),
            index: prop("index").is_some_and(|e| sf.kind(sf.unwrap_expr(e)) == K::True),
            decl_file: file.to_owned(),
            ..RNode::default()
        };
        if let Some(children) = prop("children") {
            node.children = self.parse_obj_routes(file, children, depth + 1);
        }
        self.comp_of(&mut node, file, prop("element"), prop("Component"), prop("lazy"));
        node.redirect = self.is_redirect(file, prop("element"));
        Some(node)
    }

    // ---- JSX routes ----
    fn is_route_tag(sf: &SourceFile, n: u32) -> bool {
        let Some(tag) = syntax::tag_of(sf, n) else { return false };
        match sf.kind(tag) {
            K::Ident => sf.text_of(tag) == "Route",
            K::PropAccess => sf.name(tag).is_some_and(|name| sf.text_of(name) == "Route"),
            _ => false,
        }
    }

    fn jsx_node(&mut self, file: &str, n: u32, depth: u32) -> Option<RNode> {
        self.node_budget += 1;
        if self.node_budget > MAX_NODES || depth > MAX_DEPTH {
            return None;
        }
        let sf = self.sf(file)?;
        let idx = syntax::attribute(sf, n, "index");
        let mut children = Vec::new();
        self.collect_routes(file, n, depth, &mut children);
        let attr = |name: &str| syntax::attribute(sf, n, name).flatten();
        let mut node = RNode {
            path: sf.string_of(attr("path")).map(str::to_owned),
            index: idx.is_some_and(|expr| expr.is_none_or(|e| sf.kind(sf.unwrap_expr(e)) == K::True)),
            children,
            decl_file: file.to_owned(),
            ..RNode::default()
        };
        self.comp_of(&mut node, file, attr("element"), attr("Component"), attr("lazy"));
        node.redirect = self.is_redirect(file, attr("element"));
        Some(node)
    }

    fn collect_routes(&mut self, file: &str, parent: u32, depth: u32, out: &mut Vec<RNode>) {
        let Some(sf) = self.sf(file) else { return };
        for c in syntax::jsx_children(sf, parent).collect::<Vec<_>>() {
            if syntax::is_jsx_element(sf, c) {
                if Self::is_route_tag(sf, c)
                    && let Some(n) = self.jsx_node(file, c, depth + 1)
                {
                    out.push(n);
                }
            } else {
                self.collect_routes(file, c, depth, out);
            }
        }
    }

    // ---- v7 framework config ----
    fn v7_list(&mut self, file: &str, expr: u32, dir: &str, depth: u32, app: &AppRoot) -> Vec<RNode> {
        if depth > MAX_DEPTH || self.node_budget > MAX_NODES {
            return Vec::new();
        }
        let Some(r) = self.resolve(file, expr) else { return Vec::new() };
        let Some(sf) = self.sf(&r.file) else { return Vec::new() };
        let n = r.node;
        if sf.kind(n) == K::Array {
            let key = (r.file.clone(), n);
            if !self.active.insert(key.clone()) {
                return Vec::new();
            }
            let mut out = Vec::new();
            for el in sf.elements(n).collect::<Vec<_>>() {
                let el = if sf.kind(el) == K::Spread { sf.expr(el).unwrap_or(el) } else { el };
                out.extend(self.v7_list(&r.file, el, dir, depth + 1, app));
            }
            self.active.remove(&key);
            return out;
        }
        if sf.kind(n) != K::Call {
            return Vec::new();
        }
        let args = sf.args(n);
        let file_set = &self.file_set;
        let file_of = |i: usize| -> Option<String> {
            let s = sf.string_of(args.get(i).copied())?;
            let rel = crate::js::normalize(&crate::js::join(&[dir, s]));
            file_set.contains(rel.as_str()).then_some(rel)
        };
        let name = syntax::callee_name(sf, n);
        let (first, second) = (file_of(0), file_of(1));
        let kids = |reader: &mut Self, from: usize| {
            let mut out = Vec::new();
            for &a in args.iter().skip(from) {
                out.extend(reader.v7_list(&r.file, a, dir, depth + 1, app));
            }
            out
        };
        let make = |reader: &mut Self, path: Option<String>, index: bool, comp: Option<String>, children: Vec<RNode>| {
            reader.node_budget += 1;
            vec![RNode { path, index, children, comp, decl_file: file.to_owned(), module: true, ..RNode::default() }]
        };
        match name {
            "index" => make(self, None, true, first, Vec::new()),
            "route" => {
                let children = kids(self, 2);
                make(self, sf.string_of(args.first().copied()).map(str::to_owned), false, second, children)
            }
            "layout" => {
                let children = kids(self, 1);
                make(self, None, false, first, children)
            }
            "prefix" => {
                let p = sf.string_of(args.first().copied());
                let mut list = kids(self, 1);
                if let Some(p) = p {
                    // as react-router: an index route becomes a plain route at the prefix, others get it in front
                    for c in &mut list {
                        if c.index {
                            c.index = false;
                            c.path = Some(p.to_owned());
                        } else {
                            c.path = Some(match c.path.as_deref().filter(|s| !s.is_empty()) {
                                Some(path) => join_rel(p, path),
                                None => p.to_owned(),
                            });
                        }
                    }
                }
                list
            }
            "flatRoutes" => {
                self.warn_flat(&app.id);
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn warn_flat(&mut self, app: &str) {
        if !self.flat_warned {
            self.flat_warned = true;
            self.ctx.warn(&format!("App {app}: routes from flatRoutes() (@react-router/fs-routes) are not read"));
        }
    }

    // ---- tree -> screens ----
    fn emit(&mut self, nodes: &[RNode], parent: &str, app: &AppRoot, out: &mut Vec<ScanRoute>) {
        for n in nodes {
            let full = match &n.path {
                Some(p) => join_route(parent, p),
                None => parent.to_owned(),
            };
            if !n.index && !n.children.is_empty() {
                self.emit(&n.children, &full, app, out);
                continue;
            }
            if n.redirect {
                self.redirects += 1;
                continue;
            }
            if n.module && n.comp.as_deref().is_some_and(|c| !self.has_screen_export(c)) {
                self.resources += 1;
                continue;
            }
            let file = n.comp.clone().unwrap_or_else(|| n.decl_file.clone());
            let confidence = match &n.comp {
                Some(_) if n.weak => "medium",
                Some(_) => "high",
                None => "low",
            };
            out.push(ScanRoute {
                id: scan_id("route", &[&app.id, &full, &file]),
                app: app.id.clone(),
                route: js::take(&full, limits::ROUTE),
                file,
                kind: "react-router".to_owned(),
                confidence: confidence.to_owned(),
                screen_key: None,
                name: Some(route_name(&full)),
                files: None,
            });
        }
    }

    fn read_entry(&mut self, file: &str, text: &str, sf: &'a SourceFile, app: &AppRoot) -> Entry {
        self.node_budget = 0;
        let mut roots = Vec::new();
        let mut jsx_roots = Vec::new();
        let mut stack = vec![0u32];
        while let Some(n) = stack.pop() {
            if sf.kind(n) == K::Call {
                if ROUTER_FNS.contains(&syntax::callee_name(sf, n))
                    && let Some(a) = sf.arg(n, 0)
                {
                    roots.extend(self.parse_obj_routes(file, a, 0));
                }
            } else if syntax::is_jsx_element(sf, n) && Self::is_route_tag(sf, n) {
                // a <Route> outside another <Route> is a root; its children are read by jsx_node
                if let Some(r) = self.jsx_node(file, n, 0) {
                    jsx_roots.push(r.clone());
                    roots.push(r);
                }
                continue;
            }
            let at = stack.len();
            stack.extend(sf.children(n));
            stack[at..].reverse();
        }
        let mut v7 = Vec::new();
        if text.contains("@react-router/dev/routes")
            && let Some(st) = sf.statements(0).find(|&s| sf.kind(s) == K::ExportAssign)
            && let Some(e) = sf.expr(st)
        {
            let dir = crate::js::dirname(file).to_owned();
            v7 = self.v7_list(file, e, &dir, 0, app);
        }
        let router_calls = jsre!(r"createBrowserRouter|createHashRouter|createMemoryRouter|createStaticRouter|createRoutesFromElements|useRoutes|RouterProvider");
        let nested_host = !router_calls.is_match(text) && roots.len() == jsx_roots.len();
        Entry { file: file.to_owned(), roots, v7, nested: if nested_host { jsx_roots } else { Vec::new() } }
    }
}

struct Graft<'e> {
    by_file: HashMap<&'e str, usize>,
    nested: Vec<&'e [RNode]>,
    hosts: HashSet<usize>,
    targets: HashSet<usize>,
}

impl Graft<'_> {
    fn walk(&mut self, host: usize, nodes: Vec<RNode>) -> Vec<RNode> {
        nodes
            .into_iter()
            .map(|mut n| {
                if !n.children.is_empty() {
                    n.children = self.walk(host, std::mem::take(&mut n.children));
                    return n;
                }
                let splat = n.path.as_deref().filter(|p| jsre!(r"(^|\/)\*$").is_match(p));
                let (Some(path), Some(comp)) = (splat, n.comp.as_deref()) else { return n };
                if n.index || n.module {
                    return n;
                }
                let Some(&t) = self.by_file.get(comp) else { return n };
                if t == host || self.hosts.contains(&t) || self.targets.contains(&host) {
                    return n;
                }
                let stripped = jsre!(r"\/?\*$").replace(path, "").into_owned();
                let prefix = join_route("/", &stripped);
                self.targets.insert(t);
                self.hosts.insert(host);
                let under = format!("{prefix}/");
                let kids = self.nested[t]
                    .iter()
                    .map(|c| {
                        let mut c = c.clone();
                        // an absolute path that already starts with the parent prefix is kept, any other is put under it
                        if let Some(p) = c.path.as_deref()
                            && p.starts_with('/')
                            && !(prefix == "/" || p == prefix || p.starts_with(&under))
                        {
                            c.path = Some(join_rel(&prefix, p));
                        }
                        c
                    })
                    .collect();
                n.path = Some(stripped);
                n.children = kids;
                n
            })
            .collect()
    }
}

/// `<Route path="/dashboard/*" element={<Dashboard/>}/>` where Dashboard renders its own `<Routes>`: the nested routes
/// belong under the splat prefix. One level only; a file is either a host or a target, never both.
fn graft_nested(entries: &mut [Entry]) -> HashSet<usize> {
    let nested: Vec<Vec<RNode>> = entries.iter().map(|e| e.nested.clone()).collect();
    let files: Vec<String> = entries.iter().map(|e| e.file.clone()).collect();
    let mut graft = Graft { by_file: HashMap::new(), nested: nested.iter().map(Vec::as_slice).collect(), hosts: HashSet::new(), targets: HashSet::new() };
    for (i, file) in files.iter().enumerate() {
        if !nested[i].is_empty() {
            graft.by_file.insert(file, i);
        }
    }
    for (i, e) in entries.iter_mut().enumerate() {
        if e.roots.is_empty() || graft.targets.contains(&i) {
            continue;
        }
        e.roots = graft.walk(i, std::mem::take(&mut e.roots));
    }
    graft.targets
}

pub fn extract_react_router_routes(ctx: &ScanContext) -> Routes {
    let apps: Vec<&AppRoot> = ctx.apps.iter().filter(|a| a.stacks.contains(&"react-router")).collect();
    if apps.is_empty() {
        return Routes::default();
    }
    let mut reader = Reader {
        ctx,
        file_set: ctx.files.iter().map(|f| f.path.as_str()).collect(),
        bindings: HashMap::new(),
        decls: HashMap::new(),
        exports: HashMap::new(),
        stars: HashMap::new(),
        node_budget: 0,
        steps: 0,
        active: HashSet::new(),
        flat_warned: false,
        redirects: 0,
        resources: 0,
    };
    let prefilter = jsre!(PREFILTER);
    let mut all = Vec::new();
    for app in apps {
        reader.flat_warned = false;
        let mut entries = Vec::new();
        for f in &ctx.files {
            if f.kind != FileKind::Source || ctx.app_of(&f.path).is_none_or(|a| a.id != app.id) {
                continue;
            }
            if ctx.expired() {
                ctx.truncate("The time budget ran out while reading react-router routes");
                break;
            }
            let (Some(text), Some(sf)) = (ctx.text(&f.path), ctx.source(&f.path)) else { continue };
            if !prefilter.is_match(text) {
                continue;
            }
            let entry = reader.read_entry(&f.path, text, sf, app);
            entries.push(entry);
            if text.contains("@react-router/fs-routes")
                && !reader.flat_warned
                && jsre!(r"\bflatRoutes\b").is_match(text)
                && !text.contains("@react-router/dev/routes")
            {
                reader.warn_flat(&app.id);
            }
        }
        let grafted = graft_nested(&mut entries);
        for (i, e) in entries.iter().enumerate() {
            // a grafted file's routes are emitted under its host, not again from "/"
            if !grafted.contains(&i) {
                reader.emit(&e.roots, "/", app, &mut all);
            }
            reader.emit(&e.v7, "/", app, &mut all);
        }
    }

    let mut seen = HashSet::new();
    let mut routes: Vec<ScanRoute> = all.into_iter().filter(|r| seen.insert(format!("{}\0{}\0{}", r.app, r.route, r.file))).collect();
    routes.sort_by(|a, b| js::cmp_utf16(&a.app, &b.app).then_with(|| js::cmp_utf16(&a.route, &b.route)).then_with(|| js::cmp_utf16(&a.file, &b.file)));
    if routes.len() > limits::ROUTES {
        ctx.truncate(&format!("More than {} react-router routes: only the first {} were kept", limits::ROUTES, limits::ROUTES));
        routes.truncate(limits::ROUTES);
    }
    Routes { routes, ignored: Ignored { handlers: reader.resources, ..Ignored::default() } }
}
