//! `extract/dispatcher.ts`: hand-written dispatchers, apps that route inside one catch-all handler. The function is
//! walked with a small symbolic state: every `if`, early-return guard and `switch` narrows what the path and the method
//! are, a call that passes them on is followed, and where a branch ends in a handler it becomes an endpoint.
use super::dispatch_state::{Apply, Excl, MAX_SEGMENTS, MAX_VARIANTS, Part, Space, State, Template, expand_template, lit_part, template_of_regex};
use super::types::{Ctx, HandlerRef, NodeRef};
use crate::ast::{F, K, SourceFile};
use crate::{js, jsre};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

const HTTP: [&str; 7] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const MAX_ROUTES: usize = 600;
const MAX_STEPS: u32 = 60_000;
const MAX_DEPTH: u32 = 5;
const UNDEFINED_KIND: &str = "Cannot read properties of undefined (reading 'kind')";

#[derive(Clone)]
enum Binding {
    Method(Option<String>),
    Segs(Space),
    Path { space: Space, drop: Rc<Vec<String>> },
    Seg { space: Space, index: i64 },
    Len(Space),
    Match { space: Space, drop: Rc<Vec<String>>, template: Rc<Template> },
    /// Something computed from the path in a way that is not read.
    Alias,
    /// A variable that holds something else, whatever its name says.
    Other,
    /// The `params` of a Next route: its `slug` is the rest of the path.
    Params,
}

type Env = HashMap<String, Binding>;
type Alt = Vec<Apply>;

#[derive(Clone)]
enum Cond {
    /// `negate`: what holds when it is false, if that can be said.
    Atom { apply: Apply, negate: Option<Apply> },
    And(Vec<Cond>),
    Or(Vec<Cond>),
    Not(Box<Cond>),
    Unk,
}

pub struct DispatchRoute {
    pub method: String,
    /// Full path, `{name}` for parameters.
    pub path: String,
    pub node: NodeRef,
    pub symbol: Option<String>,
    pub handler: Option<HandlerRef>,
    /// Read from a prefix with no length check: the path may be only the start of the real one.
    pub inexact: bool,
}

pub struct DispatchEntry {
    pub func: NodeRef,
    /// The one method this entry answers (`export function GET`), or `None` when it answers several.
    pub methods: Option<Vec<String>>,
    /// The methods the route allows at all.
    pub allowed: Option<Vec<String>>,
}

pub struct DispatchResult {
    pub routes: Vec<DispatchRoute>,
    /// Routes whose branch never looks at the method (recorded as GET).
    pub any_method: usize,
}

#[derive(Clone)]
struct Frame {
    stack: Vec<NodeRef>,
    entry_methods: Option<Vec<String>>,
    depth: u32,
}

struct TableRow {
    method: String,
    tpl: Template,
    handler: Option<u32>,
    node: u32,
}

struct Walker<'a, 'c> {
    ctx: &'a Ctx<'c>,
    base: &'a str,
    routes: Vec<DispatchRoute>,
    seen: HashSet<String>,
    steps: u32,
    /// Work outside the statement walk (route tables), which the TypeScript code does not bound.
    visits: u64,
    any_method: usize,
}

fn segments_of(text: &str) -> Vec<String> {
    text.split('/').filter(|s| !s.is_empty()).map(str::to_owned).collect()
}

fn is_fn_like(k: K) -> bool {
    matches!(k, K::FnDecl | K::Arrow | K::FnExpr | K::Method)
}

fn guess_ident(name: &str) -> Option<Binding> {
    if jsre!("^(method|httpMethod|verb|reqMethod|requestMethod)$").is_match(name) {
        Some(Binding::Method(None))
    } else if jsre!("^(pathname|pathName|urlPath|requestPath|reqPath)$").is_match(name) {
        Some(Binding::Path { space: Space::Abs, drop: Rc::default() })
    } else if jsre!("^(segments|segs|pathSegments|pathParts|urlParts)$").is_match(name) {
        Some(Binding::Segs(Space::Abs))
    } else {
        (name == "params").then_some(Binding::Params)
    }
}

fn request_name(s: &str) -> bool {
    jsre!("^(req|request|ctx|context|event|c|r)$").is_match(s)
}

fn number(sf: &SourceFile, n: u32) -> Option<i64> {
    let v = js::js_number_str(sf.text_of(n));
    (v.fract() == 0.0 && v >= 0.0 && v <= MAX_SEGMENTS as f64).then_some(v as i64)
}

fn pos(c: &Cond, neg_on: bool) -> Vec<Alt> {
    match c {
        Cond::Atom { apply, .. } => vec![vec![apply.clone()]],
        Cond::Unk => vec![Vec::new()],
        Cond::Not(x) => neg(x, neg_on),
        Cond::And(items) => product(items.iter().map(|i| pos(i, neg_on))),
        Cond::Or(items) => items.iter().flat_map(|i| pos(i, neg_on)).take(8).collect(),
    }
}

/// What holds when the condition is false.
fn neg(c: &Cond, neg_on: bool) -> Vec<Alt> {
    match c {
        Cond::Atom { negate, .. } => vec![negate.iter().filter(|_| neg_on).cloned().collect()],
        Cond::Unk => vec![Vec::new()],
        Cond::Not(x) => pos(x, neg_on),
        Cond::And(items) => items.iter().flat_map(|i| neg(i, neg_on)).take(8).collect(),
        Cond::Or(items) => product(items.iter().map(|i| neg(i, neg_on))),
    }
}

fn product(lists: impl Iterator<Item = Vec<Alt>>) -> Vec<Alt> {
    let mut acc: Vec<Alt> = vec![Vec::new()];
    for alts in lists {
        acc = acc.iter().flat_map(|a| alts.iter().map(move |b| a.iter().chain(b).cloned().collect())).take(8).collect();
    }
    acc
}

/// Every alternative says something: only then a guard narrows what follows.
fn constrains(alts: &[Alt]) -> bool {
    !alts.is_empty() && alts.iter().all(|a| !a.is_empty())
}

fn apply_all(s: &mut State, alt: &[Apply]) {
    alt.iter().for_each(|a| s.apply(a));
}

fn path_atom(space: Space, drop: &Rc<Vec<String>>, tpl: Template) -> Cond {
    let parts = drop.iter().map(|d| Some(d.clone())).chain(tpl.iter().map(|p| p.lit.clone())).collect();
    Cond::Atom {
        apply: Apply::Path { space, drop: drop.clone(), tpl: Rc::new(tpl), closed: true },
        negate: Some(Apply::Exclude(Excl { space, parts, open: false, more: false })),
    }
}

fn match_atom(space: Space, drop: &Rc<Vec<String>>, template: &Template) -> Cond {
    let mut atoms: Vec<Cond> = expand_template(template).into_iter().map(|tpl| path_atom(space, drop, tpl)).collect();
    if atoms.len() == 1 { atoms.remove(0) } else { Cond::Or(atoms) }
}

fn parts_of(text: &str) -> Template {
    segments_of(text).iter().map(|x| lit_part(x)).collect()
}

/// `/x/:id`, `/x/{id}`, or (with groups or classes) a regex source.
fn tpl_of_path_text(text: &str) -> Option<Template> {
    if text.contains(['(', ')', '\\', '[']) {
        return template_of_regex(&format!("/{text}/"));
    }
    let tpl: Template = segments_of(text)
        .iter()
        .map(|seg| {
            let m = jsre!(r"^:([A-Za-z_]\w*)\??$")
                .captures(seg)
                .or_else(|| jsre!(r"^\{([^}]+)\}$").captures(seg))
                .or_else(|| jsre!(r"^\[([^\]]+)\]$").captures(seg));
            match m {
                Some(m) => Part { name: Some(m[1].strip_prefix("...").unwrap_or(&m[1]).to_owned()), ..Part::default() },
                None => lit_part(seg),
            }
        })
        .collect();
    (!tpl.is_empty()).then_some(tpl)
}

impl<'c> Walker<'_, 'c> {
    fn out_of_budget(&self) -> bool {
        self.steps > MAX_STEPS || self.routes.len() >= MAX_ROUTES || self.visits > 20_000_000 || (self.ctx.expired)()
    }

    fn sf_of(&self, f: u32) -> &'c SourceFile {
        self.ctx.project.sf(f)
    }

    fn lit(&self, f: u32, node: Option<u32>) -> Option<String> {
        self.ctx.project.const_string(node.map(|n| NodeRef { f, n }), 0)
    }

    fn fn_symbol(&self, func: NodeRef) -> Option<String> {
        let sf = self.ctx.sf(func);
        if matches!(sf.kind(func.n), K::FnDecl | K::Method)
            && let Some(n) = sf.name_ident(func.n)
        {
            return Some(n.to_owned());
        }
        sf.parent(func.n).filter(|&p| sf.kind(p) == K::VarDecl).and_then(|p| sf.name_ident(p)).map(str::to_owned)
    }

    // ---------------- expressions -> bindings ----------------
    fn regex_template(&self, f: u32, node: Option<u32>, depth: u32) -> Option<Template> {
        let node = node.filter(|_| depth <= 3)?;
        let sf = self.sf_of(f);
        let n = sf.unwrap_expr(node);
        match sf.kind(n) {
            K::Regex => template_of_regex(sf.get_text(n)),
            K::New if sf.expr(n).and_then(|c| sf.ident_text(c)) == Some("RegExp") => template_of_regex(&format!("/{}/", self.lit(f, sf.arg(n, 0))?)),
            K::Ident => {
                let init = self.ctx.project.resolve_ident(NodeRef { f, n }, sf.text_of(n))?.init?;
                self.regex_template(init.f, Some(init.n), depth + 1)
            }
            _ => None,
        }
    }

    fn bind(&self, f: u32, node: Option<u32>, env: &Env, depth: u32) -> Result<Option<Binding>, String> {
        let Some(node) = node.filter(|_| depth <= 6) else { return Ok(None) };
        let sf = self.sf_of(f);
        let n = sf.unwrap_expr(node);
        let next = |x: Option<u32>| self.bind(f, x, env, depth + 1);
        Ok(match sf.kind(n) {
            K::Ident => env.get(sf.text_of(n)).cloned().or_else(|| guess_ident(sf.text_of(n))),
            K::Str | K::NoSubTemplate => HTTP.contains(&sf.text_of(n)).then(|| Binding::Method(Some(sf.text_of(n).to_owned()))),
            K::Binary if matches!(sf.node(n).op, "??" | "||") => next(sf.field(n, F::Left))?,
            K::Conditional => match next(sf.field(n, F::Else))? {
                Some(b) => Some(b),
                None => next(sf.field(n, F::Then))?,
            },
            K::PropAccess => {
                let (Some(name), Some(object)) = (sf.name(n), sf.expr(n)) else { return Ok(None) };
                let name = sf.text_of(name);
                if name == "method" {
                    Some(Binding::Method(None))
                } else if name == "pathname" {
                    Some(Binding::Path { space: Space::Abs, drop: Rc::default() })
                } else if name == "params" && request_name(sf.get_text(object)) {
                    Some(Binding::Params)
                } else if name == "length" {
                    match next(Some(object))? {
                        Some(Binding::Segs(s)) => Some(Binding::Len(s)),
                        _ => None,
                    }
                } else {
                    (matches!(name, "slug" | "slugs" | "path" | "segments") && (matches!(next(Some(object))?, Some(Binding::Params)) || jsre!("params", "i").is_match(sf.get_text(object))))
                        .then_some(Binding::Segs(Space::Rel))
                }
            }
            K::ElemAccess => {
                let b = next(sf.expr(n))?;
                let index = sf.field(n, F::Arg).map(|a| sf.unwrap_expr(a)).filter(|&a| sf.kind(a) == K::Num).and_then(|a| number(sf, a));
                match (b, index) {
                    (Some(Binding::Segs(space)), Some(index)) => Some(Binding::Seg { space, index }),
                    _ => None,
                }
            }
            K::Call => {
                let Some(callee) = sf.expr(n).map(|c| sf.unwrap_expr(c)) else { return Ok(None) };
                if let Some(id) = sf.ident_text(callee) {
                    if matches!(id, "decodeURIComponent" | "decodeURI" | "String") {
                        return next(sf.arg(n, 0));
                    }
                    if jsre!("segment|splitPath|pathParts|parsePath", "i").is_match(id)
                        && let Some(Binding::Path { space, drop }) = next(sf.arg(n, 0))?
                        && drop.is_empty()
                    {
                        return Ok(Some(Binding::Segs(space)));
                    }
                    return Ok(None);
                }
                if sf.kind(callee) != K::PropAccess {
                    return Ok(None);
                }
                let (Some(name), Some(recv)) = (sf.name(callee), sf.expr(callee)) else { return Ok(None) };
                let name = sf.text_of(name);
                if matches!(name, "toUpperCase" | "toLowerCase" | "trim") {
                    return next(Some(recv));
                }
                if matches!(name, "exec" | "test" | "match") {
                    return Ok(None);
                }
                match next(Some(recv))? {
                    Some(Binding::Path { space, drop }) => {
                        if name == "split" && self.lit(f, sf.arg(n, 0)).as_deref() == Some("/") && drop.is_empty() {
                            Some(Binding::Segs(space))
                        } else if matches!(name, "slice" | "substring") {
                            let arg = sf.unwrap_expr(sf.arg(n, 0).ok_or(UNDEFINED_KIND)?);
                            if sf.kind(arg) == K::Num && sf.text_of(arg) == "1" {
                                Some(Binding::Path { space, drop })
                            } else if sf.kind(arg) == K::PropAccess && sf.name(arg).map(|c| sf.text_of(c)) == Some("length") {
                                self.lit(f, sf.expr(arg)).map(|l| {
                                    let drop: Vec<String> = drop.iter().cloned().chain(segments_of(&l)).take(200).collect();
                                    Binding::Path { space, drop: Rc::new(drop) }
                                })
                            } else {
                                None
                            }
                        } else {
                            matches!(name, "replace" | "replaceAll").then_some(Binding::Path { space, drop })
                        }
                    }
                    Some(Binding::Segs(space)) => {
                        if matches!(name, "filter" | "map") {
                            Some(Binding::Segs(space))
                        } else {
                            (name == "join" && self.lit(f, sf.arg(n, 0)).as_deref() == Some("/")).then(|| Binding::Path { space, drop: Rc::default() })
                        }
                    }
                    _ => None,
                }
            }
            _ => None,
        })
    }

    /// `RE.exec(P)`, `P.match(RE)`: a regex matched against a path.
    fn match_of(&self, f: u32, node: u32, env: &Env) -> Result<Option<Binding>, String> {
        let sf = self.sf_of(f);
        let n = sf.unwrap_expr(node);
        if sf.kind(n) != K::Call {
            return Ok(None);
        }
        let Some(callee) = sf.expr(n).map(|c| sf.unwrap_expr(c)).filter(|&c| sf.kind(c) == K::PropAccess) else { return Ok(None) };
        let (re, path) = match sf.name(callee).map(|c| sf.text_of(c)) {
            Some("exec" | "test") => (sf.expr(callee), sf.arg(n, 0)),
            Some("match") => (sf.arg(n, 0), sf.expr(callee)),
            _ => return Ok(None),
        };
        let p = self.bind(f, path, env, 0)?;
        let template = self.regex_template(f, re, 0);
        Ok(match (p, template) {
            (Some(Binding::Path { space, drop }), Some(t)) => Some(Binding::Match { space, drop, template: Rc::new(t) }),
            _ => None,
        })
    }

    // ---------------- conditions ----------------
    fn atom_of(&self, f: u32, a: &Binding, other: u32) -> Option<Cond> {
        match a {
            Binding::Method(_) => {
                let v = self.lit(f, Some(other))?.to_uppercase();
                HTTP.contains(&v.as_str()).then(|| Cond::Atom { apply: Apply::Methods(vec![v]), negate: None })
            }
            Binding::Seg { space, index } => Some(Cond::Atom { apply: Apply::Seg { space: *space, index: *index, value: self.lit(f, Some(other))? }, negate: None }),
            Binding::Path { space, drop } => Some(path_atom(*space, drop, parts_of(&self.lit(f, Some(other))?))),
            Binding::Len(space) => {
                let sf = self.sf_of(f);
                let o = sf.unwrap_expr(other);
                let len = (sf.kind(o) == K::Num).then(|| number(sf, o)).flatten()?;
                Some(Cond::Atom { apply: Apply::Len { space: *space, len }, negate: None })
            }
            _ => None,
        }
    }

    fn parse_cond(&self, f: u32, node: u32, env: &Env, depth: u32) -> Result<Cond, String> {
        if depth > 100 {
            return Ok(Cond::Unk);
        }
        let sf = self.sf_of(f);
        let n = sf.unwrap_expr(node);
        let node_ref = sf.node(n);
        Ok(match node_ref.kind {
            K::PrefixUnary if node_ref.op == "!" => match sf.expr(n) {
                Some(e) => Cond::Not(Box::new(self.parse_cond(f, e, env, depth + 1)?)),
                None => Cond::Unk,
            },
            K::Binary => {
                let (Some(left), Some(right)) = (sf.field(n, F::Left), sf.field(n, F::Right)) else { return Ok(Cond::Unk) };
                let op = node_ref.op;
                if op == "&&" || op == "||" {
                    let and = op == "&&";
                    let mut items = Vec::new();
                    for side in [left, right] {
                        match self.parse_cond(f, side, env, depth + 1)? {
                            Cond::And(more) if and => items.extend(more),
                            Cond::Or(more) if !and => items.extend(more),
                            c => items.push(c),
                        }
                        items.truncate(64);
                    }
                    return Ok(if and { Cond::And(items) } else { Cond::Or(items) });
                }
                let eq = op == "===" || op == "==";
                let ne = op == "!==" || op == "!=";
                if eq || ne {
                    return Ok(match self.eq_cond(f, left, right, env)? {
                        Some(c) if ne => Cond::Not(Box::new(c)),
                        Some(c) => c,
                        None => Cond::Unk,
                    });
                }
                if matches!(op, ">=" | ">" | "<" | "<=") {
                    let l = self.bind(f, Some(left), env, 0)?;
                    let r = sf.unwrap_expr(right);
                    if let Some(Binding::Len(space)) = l
                        && sf.kind(r) == K::Num
                        && let Some(num) = number(sf, r)
                    {
                        let min = if op == ">=" || op == "<" { num } else { num + 1 };
                        let atom = Cond::Atom { apply: Apply::Min { space, min }, negate: None };
                        return Ok(if op == ">=" || op == ">" { atom } else { Cond::Not(Box::new(atom)) });
                    }
                }
                Cond::Unk
            }
            K::Ident => match env.get(sf.text_of(n)) {
                Some(Binding::Match { space, drop, template }) => match_atom(*space, drop, template),
                _ => Cond::Unk,
            },
            K::Call => {
                let Some(callee) = sf.expr(n).map(|c| sf.unwrap_expr(c)) else { return Ok(Cond::Unk) };
                if sf.kind(callee) == K::PropAccess
                    && let (Some(name), Some(object)) = (sf.name(callee), sf.expr(callee))
                {
                    let name = sf.text_of(name);
                    if name == "startsWith" {
                        let p = self.bind(f, Some(object), env, 0)?;
                        let v = self.lit(f, sf.arg(n, 0));
                        if let (Some(Binding::Path { space, drop }), Some(v)) = (p, v) {
                            let parts = drop.iter().cloned().chain(segments_of(&v)).map(Some).collect();
                            return Ok(Cond::Atom {
                                apply: Apply::Path { space, drop, tpl: Rc::new(parts_of(&v)), closed: false },
                                negate: Some(Apply::Exclude(Excl { space, parts, open: true, more: v.ends_with('/') })),
                            });
                        }
                    }
                    if name == "includes" || name == "has" {
                        let arr = sf.unwrap_expr(object);
                        let m = self.bind(f, sf.arg(n, 0), env, 0)?;
                        let literals = || -> Vec<Option<String>> { sf.elements(arr).map(|e| self.lit(f, Some(e))).collect() };
                        if matches!(m, Some(Binding::Method(_))) && sf.kind(arr) == K::Array {
                            let list: Vec<String> = literals().into_iter().flatten().map(|x| x.to_uppercase()).collect();
                            if !list.is_empty() && list.iter().all(|x| HTTP.contains(&x.as_str())) {
                                return Ok(Cond::Atom { apply: Apply::Methods(list), negate: None });
                            }
                        }
                        // `["a/b", "a/b/c"].includes(path)`: the path is one of these
                        if let Some(Binding::Path { space, drop }) = &m
                            && sf.kind(arr) == K::Array
                        {
                            let count = sf.elements(arr).count();
                            if count > 0 && count <= MAX_VARIANTS {
                                let list: Vec<String> = literals().into_iter().flatten().collect();
                                if list.len() == count {
                                    let mut atoms: Vec<Cond> = list.iter().map(|v| path_atom(*space, drop, parts_of(v))).collect();
                                    return Ok(if atoms.len() == 1 { atoms.remove(0) } else { Cond::Or(atoms) });
                                }
                            }
                        }
                    }
                }
                match self.match_of(f, n, env)? {
                    Some(Binding::Match { space, drop, template }) => match_atom(space, &drop, &template),
                    _ => Cond::Unk,
                }
            }
            _ => Cond::Unk,
        })
    }

    fn eq_cond(&self, f: u32, left: u32, right: u32, env: &Env) -> Result<Option<Cond>, String> {
        let sf = self.sf_of(f);
        let l = sf.unwrap_expr(left);
        let r = sf.unwrap_expr(right);
        let is_nil = |x: u32| sf.kind(x) == K::Null || sf.ident_text(x) == Some("undefined");
        for (a, b) in [(l, r), (r, l)] {
            if let Some(Binding::Match { space, drop, template }) = self.bind(f, Some(a), env, 0)?
                && is_nil(b)
            {
                return Ok(Some(Cond::Not(Box::new(match_atom(space, &drop, &template)))));
            }
        }
        // `x === "lit"` in either order
        for (a, b) in [(l, r), (r, l)] {
            if matches!(sf.kind(a), K::Str | K::NoSubTemplate) {
                continue;
            }
            let Some(ba) = self.bind(f, Some(a), env, 0)? else { continue };
            if let Some(c) = self.atom_of(f, &ba, b) {
                return Ok(Some(c));
            }
        }
        Ok(None)
    }

    // ---------------- leaves ----------------
    fn nil_return(&self, sf: &SourceFile, e: Option<u32>) -> bool {
        let Some(e) = e else { return true };
        let u = sf.unwrap_expr(e);
        matches!(sf.kind(u), K::Null | K::True | K::False | K::Void) || sf.ident_text(u) == Some("undefined")
    }

    /// The returned expressions and response writes of a branch's own top level.
    fn top_level(sf: &SourceFile, nodes: &[u32]) -> Vec<u32> {
        let mut out = Vec::new();
        let mut stack: Vec<u32> = nodes.iter().rev().copied().collect();
        while let Some(n) = stack.pop() {
            match sf.kind(n) {
                K::Return | K::ExprStmt => out.push(n),
                K::Block => stack.extend(sf.statements(n).collect::<Vec<_>>().into_iter().rev()),
                K::Try => {
                    if let Some(b) = sf.body(n) {
                        stack.extend(sf.statements(b).collect::<Vec<_>>().into_iter().rev());
                    }
                }
                _ => {}
            }
        }
        out
    }

    fn responds(text: &str) -> bool {
        jsre!(r"^(?:res|reply|response|ctx|c)\.(?:json|send|end|write|writeHead|status|type|redirect)\b|^(?:Response|NextResponse)\b|^new\s+(?:Next)?Response\b").is_match(text)
    }

    /// A branch that answers with something on its own top level; a guard that only returns null or throws is no route.
    fn answers(&self, sf: &SourceFile, nodes: &[u32]) -> bool {
        Self::top_level(sf, nodes).into_iter().any(|n| match (sf.kind(n), sf.expr(n)) {
            (K::Return, e) => !self.nil_return(sf, e),
            (_, Some(e)) => {
                let u = sf.unwrap_expr(e);
                sf.kind(u) == K::Call && Self::responds(js::js_take(sf.get_text(u), 60))
            }
            _ => false,
        })
    }

    fn answer_text(sf: &SourceFile, nodes: &[u32]) -> String {
        let mut out: Vec<&str> = Vec::new();
        for n in Self::top_level(sf, nodes) {
            let Some(e) = sf.expr(n) else { continue };
            if sf.kind(n) == K::Return {
                out.push(sf.get_text(e));
            } else {
                let t = js::js_take(sf.get_text(sf.unwrap_expr(e)), 300);
                if Self::responds(t) {
                    out.push(t);
                }
            }
        }
        out.join("\n")
    }

    /// The calls of these nodes, not looking into nested functions.
    fn calls(sf: &SourceFile, nodes: &[u32]) -> Vec<u32> {
        let mut out = Vec::new();
        let mut stack: Vec<u32> = nodes.iter().rev().copied().collect();
        let mut kids = Vec::new();
        while let Some(n) = stack.pop() {
            if is_fn_like(sf.kind(n)) {
                continue;
            }
            if sf.kind(n) == K::Call {
                out.push(n);
            }
            kids.extend(sf.children(n));
            stack.extend(kids.drain(..).rev());
        }
        out
    }

    fn target_fn(&self, f: u32, call: u32) -> Option<NodeRef> {
        let sf = self.sf_of(f);
        let callee = sf.unwrap_expr(sf.expr(call)?);
        let at = NodeRef { f, n: callee };
        match sf.kind(callee) {
            K::Ident => self.ctx.project.resolve_ident(at, sf.text_of(callee))?.func,
            K::PropAccess => self.ctx.project.member_decl(at)?.func,
            _ => None,
        }
    }

    /// The function a branch hands over to: the first project function it calls (returned ones first), else the branch.
    fn handler_of(&self, f: u32, nodes: &[u32], stack: &[NodeRef]) -> Option<HandlerRef> {
        let sf = self.sf_of(f);
        let list = Self::calls(sf, nodes);
        let in_return = |c: u32| {
            let mut p = sf.parent(c);
            while let Some(n) = p {
                match sf.kind(n) {
                    K::Return => return true,
                    K::Block | K::SourceFile => return false,
                    _ => p = sf.parent(n),
                }
            }
            false
        };
        let not_handler = jsre!(r"^(json|fail|ok|error|respond|response|send|redirect|require\w*|assert\w*|check\w*|ensure\w*|verify\w*|validate\w*|authori[sz]e\w*|authenticate\w*|rateLimit\w*|parse\w*|read\w*|decode\w*|encode\w*|log\w*|notify\w*|emit\w*|get[A-Z]\w*Ip|clientIp|isStaff|has[A-Z]\w*)$");
        for pass in [0, 1] {
            for &c in &list {
                if pass == 0 && !in_return(c) {
                    continue;
                }
                let Some(callee) = sf.expr(c).map(|x| sf.unwrap_expr(x)) else { continue };
                let name = match sf.kind(callee) {
                    K::Ident => sf.text_of(callee),
                    K::PropAccess => sf.name(callee).map_or("", |x| sf.text_of(x)),
                    _ => "",
                };
                if not_handler.is_match(name) {
                    continue;
                }
                if let Some(t) = self.target_fn(f, c).filter(|t| !stack.contains(t)) {
                    return Some(HandlerRef { func: t, body: None });
                }
            }
        }
        let holder = *stack.last()?;
        let first = *nodes.first()?;
        let body = if nodes.len() == 1 { first } else { sf.parent(first).unwrap_or(first) };
        Some(HandlerRef { func: holder, body: Some(NodeRef { f, n: body }) })
    }

    /// The full path a state stands for (parameters as {name}), or `None` when it is not a path of its own.
    fn path_of(&self, s: &State) -> Option<String> {
        let space = s.space?;
        // no length check in the code: the segments it names are the path
        let len = s.len.unwrap_or(if s.min >= 2 { s.min } else { 0 });
        if len <= 0 || len > MAX_SEGMENTS {
            return None;
        }
        let mut parts = Vec::new();
        let mut used = HashSet::new();
        let mut literals = 0;
        for i in 0..len {
            if let Some(l) = s.segs.get(&i) {
                parts.push(l.clone());
                literals += 1;
                continue;
            }
            // a one- or two-letter name says nothing: the parameter is an id
            let name = s.names.get(&i).filter(|n| js::js_len(n) > 2).map_or("id", String::as_str);
            let mut unique = name.to_owned();
            let mut k = 2;
            while used.contains(&unique) {
                unique = format!("{name}{k}");
                k += 1;
            }
            used.insert(unique.clone());
            parts.push(format!("{{{unique}}}"));
        }
        if literals == 0 {
            return None;
        }
        let path = format!("/{}", parts.join("/"));
        Some(match space {
            Space::Rel => format!("{}{path}", self.base.trim_end_matches('/')),
            Space::Abs => path,
        })
    }

    /// A branch that keeps reading the path after the part the state knows: it is a router of its own, not a leaf.
    fn reads_path_further(&self, sf: &SourceFile, nodes: &[u32], env: &Env) -> bool {
        let pathy = |b: Option<&Binding>| matches!(b, Some(Binding::Path { .. } | Binding::Segs(_) | Binding::Seg { .. } | Binding::Len(_) | Binding::Match { .. }));
        nodes.iter().any(|&root| {
            sf.descendants(root).into_iter().any(|n| {
                let Some(name) = sf.ident_text(n) else { return false };
                if !(pathy(env.get(name)) || matches!(guess_ident(name), Some(Binding::Path { .. } | Binding::Segs(_)))) {
                    return false;
                }
                let Some(p) = sf.parent(n) else { return true };
                let field = sf.node(n).field;
                let as_argument = sf.kind(p) == K::Call && field == F::Arg;
                let is_decl = sf.kind(p) == K::VarDecl && field == F::Name;
                !as_argument && !is_decl && !(sf.kind(p) == K::PropAccess && field == F::Name)
            })
        })
    }

    fn emit(&mut self, s: &State, f: u32, nodes: &[u32], at: u32, frame: &Frame, env: &Env) -> usize {
        if s.dead || s.space.is_none() || s.is_excluded() || (s.fuzzy && s.len.is_none()) {
            return 0;
        }
        let Some(path) = self.path_of(s) else { return 0 };
        let sf = self.sf_of(f);
        if !self.answers(sf, nodes) {
            return 0;
        }
        // a prefix with no length check whose branch goes on reading the path: its real routes are below
        if s.len.is_none() && self.reads_path_further(sf, nodes, env) {
            return 0;
        }
        // a stub answers 404/405/not implemented and nothing else
        let text = Self::answer_text(sf, nodes);
        if js::js_len(&text) < 400
            // i18n-ignore: matches the text of error answers in the scanned code, never shown
            && jsre!(r"\b(404|405|410|501)\b|not\s*found|не найден|отключен", "i").is_match(&text)
            && !Self::calls(sf, nodes).into_iter().any(|c| self.target_fn(f, c).is_some())
        {
            return 0;
        }
        let get = vec!["GET".to_owned()];
        let methods: Vec<String> = s.methods.as_ref().unwrap_or(&get).iter().filter(|m| frame.entry_methods.as_ref().is_none_or(|e| e.contains(m))).cloned().collect();
        if s.methods.is_none() {
            self.any_method += 1;
        }
        let handler = self.handler_of(f, nodes, &frame.stack);
        let symbol = self.fn_symbol(frame.stack.last().copied().unwrap_or(NodeRef { f, n: at }));
        let mut count = 0;
        for method in methods {
            let key = format!("{method} {path}");
            if self.seen.contains(&key) || self.routes.len() >= MAX_ROUTES {
                continue;
            }
            self.seen.insert(key);
            self.routes.push(DispatchRoute { method, path: path.clone(), node: NodeRef { f, n: at }, inexact: s.len.is_none(), symbol: symbol.clone(), handler });
            count += 1;
        }
        count
    }

    // ---------------- route tables ----------------
    /// A string with the parts that are not constant replaced by "any segment".
    fn loose(&self, f: u32, node: u32) -> Option<String> {
        let sf = self.sf_of(f);
        let n = sf.unwrap_expr(node);
        if sf.kind(n) == K::Template {
            let mut out = sf.text_of(n).to_owned();
            for span in sf.elements(n) {
                out += &self.lit(f, sf.expr(span)).unwrap_or_else(|| "[^/]+".into());
                out += sf.text_of(span);
                if out.len() > 4000 {
                    return None;
                }
            }
            return Some(out);
        }
        self.lit(f, Some(n))
    }

    fn tpl_of_path_node(&self, f: u32, node: Option<u32>, depth: u32) -> Option<Template> {
        let node = node.filter(|_| depth <= 3)?;
        let sf = self.sf_of(f);
        let n = sf.unwrap_expr(node);
        match sf.kind(n) {
            K::Regex => template_of_regex(sf.get_text(n)),
            K::Call | K::New => {
                let callee = sf.unwrap_expr(sf.expr(n)?);
                // `exact("/runs")`, `new RegExp("^/x$")`, `pathToRegexp("/x/:id")`: the first argument is the path
                if sf.kind(n) == K::New && sf.ident_text(callee) == Some("RegExp") {
                    return template_of_regex(&format!("/{}/", self.lit(f, sf.arg(n, 0))?));
                }
                self.tpl_of_path_node(f, sf.arg(n, 0), depth + 1)
            }
            _ => tpl_of_path_text(&self.loose(f, n).filter(|t| t.starts_with('/'))?),
        }
    }

    /// An array of `{ method, path | pattern | url }` objects, or an object keyed by `"GET /x"`: the routes it lists.
    fn table_rows(&mut self, init: NodeRef) -> Vec<TableRow> {
        let f = init.f;
        let sf = self.sf_of(f);
        let mut n = sf.unwrap_expr(init.n);
        if sf.kind(n) == K::Call
            && let Some(callee) = sf.expr(n)
            && sf.kind(callee) == K::PropAccess
            && sf.name(callee).map(|c| sf.text_of(c)) == Some("freeze")
            && let Some(first) = sf.arg(n, 0)
        {
            n = sf.unwrap_expr(first);
        }
        let mut rows: Vec<TableRow> = Vec::new();
        if sf.kind(n) == K::Array {
            for el in sf.elements(n) {
                self.visits += 50;
                let o = sf.unwrap_expr(el);
                if sf.kind(o) != K::Object || rows.len() > 5000 {
                    continue;
                }
                let prop = |k: &str| sf.object_prop(Some(o), k);
                let method = self.lit(f, prop("method")).map(|m| m.to_uppercase()).filter(|m| HTTP.contains(&m.as_str()));
                let tpl = self.tpl_of_path_node(f, prop("path").or_else(|| prop("pattern")).or_else(|| prop("url")).or_else(|| prop("route")).or_else(|| prop("regex")), 0);
                if let (Some(method), Some(tpl)) = (method, tpl) {
                    let handler = prop("handler").or_else(|| prop("fn")).or_else(|| prop("controller"));
                    rows.extend(expand_template(&tpl).into_iter().map(|t| TableRow { method: method.clone(), tpl: t, handler, node: o }));
                }
            }
        } else if sf.kind(n) == K::Object {
            for p in sf.properties(n) {
                self.visits += 50;
                if !matches!(sf.kind(p), K::PropAssign | K::Shorthand | K::Method) || rows.len() > 5000 {
                    continue;
                }
                let Some(name) = sf.name(p) else { continue };
                let key = if sf.kind(p) == K::Shorthand { Some(sf.text_of(name)) } else { sf.prop_key(name) };
                let Some(m) = key.and_then(|k| jsre!(r"^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/\S*)$", "i").captures(k)) else { continue };
                if let Some(tpl) = tpl_of_path_text(&m[2]) {
                    let handler = if sf.kind(p) == K::PropAssign { sf.init(p) } else { None };
                    rows.extend(expand_template(&tpl).into_iter().map(|t| TableRow { method: m[1].to_uppercase(), tpl: t, handler, node: p }));
                }
            }
        }
        if rows.len() >= 2 { rows } else { Vec::new() }
    }

    /// The route tables a function reads while it holds the path: every row is a route under the path it was given.
    fn walk_tables(&mut self, func: NodeRef, s: &State, space: Space, drop: &[String]) -> usize {
        let ctx = self.ctx;
        let sf = ctx.sf(func);
        let Some(body) = sf.body(func.n) else { return 0 };
        let mut done: HashSet<NodeRef> = HashSet::new();
        let mut count = 0;
        let mut stack = vec![body];
        let mut kids = Vec::new();
        while let Some(node) = stack.pop() {
            self.visits += 1;
            if self.out_of_budget() {
                break;
            }
            if let Some(name) = sf.ident_text(node)
                && !sf.parent(node).is_some_and(|p| matches!(sf.kind(p), K::VarDecl | K::PropAccess))
                && let Some(d) = ctx.project.resolve_ident(func.at(node), name)
                && let Some(init) = d.init
                && done.insert(d.node)
            {
                for row in self.table_rows(init) {
                    let mut s2 = s.clone();
                    s2.apply_template(space, drop, &row.tpl, true);
                    s2.narrow_methods(std::slice::from_ref(&row.method));
                    if s2.dead {
                        continue;
                    }
                    let Some(full) = self.path_of(&s2) else { continue };
                    let key = format!("{} {full}", row.method);
                    if self.seen.contains(&key) || self.routes.len() >= MAX_ROUTES {
                        continue;
                    }
                    self.seen.insert(key);
                    let rsf = ctx.sf(init);
                    let handler = row.handler.and_then(|h| {
                        let h = rsf.unwrap_expr(h);
                        match rsf.kind(h) {
                            K::Arrow | K::FnExpr => Some(init.at(h)),
                            K::Ident => ctx.project.resolve_ident(init.at(h), rsf.text_of(h)).and_then(|d| d.func),
                            _ => None,
                        }
                    });
                    self.routes.push(DispatchRoute {
                        method: row.method,
                        path: full,
                        node: init.at(row.node),
                        symbol: self.fn_symbol(func),
                        handler: handler.map(|func| HandlerRef { func, body: None }),
                        inexact: false,
                    });
                    count += 1;
                }
            }
            if is_fn_like(sf.kind(node)) && node != func.n {
                continue;
            }
            kids.extend(sf.children(node));
            stack.extend(kids.drain(..).rev());
        }
        count
    }

    // ---------------- the walk ----------------
    /// The expression uses a value that stands for the path (or a part of it).
    fn mentions_path(sf: &SourceFile, node: u32, env: &Env) -> bool {
        sf.descendants(node).into_iter().any(|n| {
            sf.ident_text(n).is_some_and(|name| {
                let b = env.get(name).cloned().or_else(|| guess_ident(name));
                matches!(b, Some(Binding::Path { .. } | Binding::Segs(_) | Binding::Seg { .. } | Binding::Match { .. } | Binding::Alias))
            })
        })
    }

    fn bind_decl(&self, f: u32, d: u32, env: &mut Env, s: &mut State) -> Result<(), String> {
        let sf = self.sf_of(f);
        let (Some(init), Some(name)) = (sf.init(d), sf.name(d)) else { return Ok(()) };
        match sf.kind(name) {
            K::Ident => {
                let mut b = self.match_of(f, init, env)?;
                if b.is_none() {
                    b = self.bind(f, Some(init), env, 0)?;
                }
                let b = b.unwrap_or_else(|| if Self::mentions_path(sf, init, env) { Binding::Alias } else { Binding::Other });
                if let Binding::Seg { index, .. } = b {
                    s.names.entry(index).or_insert_with(|| sf.text_of(name).to_owned());
                }
                env.insert(sf.text_of(name).to_owned(), b);
            }
            K::ObjectPattern => {
                let init_text = sf.get_text(sf.unwrap_expr(init));
                for el in sf.elements(name) {
                    let Some(local) = sf.name(el).and_then(|n| sf.ident_text(n)) else { continue };
                    let key = sf.field(el, F::PropertyName).and_then(|p| sf.ident_text(p)).unwrap_or(local);
                    let b = if key == "pathname" {
                        Binding::Path { space: Space::Abs, drop: Rc::default() }
                    } else if key == "method" {
                        Binding::Method(None)
                    } else if matches!(key, "slug" | "slugs" | "path" | "segments") && jsre!("params", "i").is_match(init_text) {
                        Binding::Segs(Space::Rel)
                    } else {
                        continue;
                    };
                    env.insert(local.to_owned(), b);
                }
            }
            K::ArrayPattern => {
                let Some(Binding::Segs(space)) = self.bind(f, Some(init), env, 0)? else { return Ok(()) };
                for (i, el) in sf.elements(name).enumerate().take(MAX_SEGMENTS as usize) {
                    if sf.kind(el) == K::Omitted {
                        continue;
                    }
                    let Some(local) = sf.name(el).and_then(|n| sf.ident_text(n)) else { continue };
                    env.insert(local.to_owned(), Binding::Seg { space, index: i as i64 });
                    s.names.entry(i as i64).or_insert_with(|| local.to_owned());
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// A call that hands the path, the method or the request over to a project function: it is walked with the state.
    fn delegations(&mut self, f: u32, node: u32, s: &State, env: &Env, frame: &Frame) -> Result<usize, String> {
        let sf = self.sf_of(f);
        let mut n = 0;
        for call in Self::calls(sf, &[node]) {
            if self.out_of_budget() || s.dead {
                break;
            }
            let Some(t) = self.target_fn(f, call) else { continue };
            if frame.stack.contains(&t) || frame.depth >= MAX_DEPTH {
                continue;
            }
            let list = sf.args(call);
            let mut args = Vec::with_capacity(list.len());
            for &a in &list {
                args.push(self.bind(f, Some(a), env, 0)?);
            }
            let request_arg = list.iter().any(|&a| sf.ident_text(sf.unwrap_expr(a)).is_some_and(request_name));
            if !request_arg && !args.iter().any(|a| matches!(a, Some(Binding::Path { .. } | Binding::Segs(_) | Binding::Method(_) | Binding::Params))) {
                continue;
            }
            // a path that is already narrowed is only followed into a callee that is handed the path
            if s.space.is_some() && !args.iter().any(|a| matches!(a, Some(Binding::Path { .. } | Binding::Segs(_)))) {
                continue;
            }
            let mut s2 = s.clone();
            for a in &args {
                if let Some(Binding::Method(Some(v))) = a {
                    s2.narrow_methods(std::slice::from_ref(v));
                }
            }
            if s2.dead {
                continue;
            }
            let mut next = frame.clone();
            next.stack.push(t);
            next.depth += 1;
            n += self.walk_fn(t, &mut s2, &args, &next)?;
        }
        Ok(n)
    }

    fn walk_fn(&mut self, func: NodeRef, s: &mut State, args: &[Option<Binding>], frame: &Frame) -> Result<usize, String> {
        let sf = self.sf_of(func.f);
        let mut env = Env::new();
        for (i, p) in sf.params(func.n).into_iter().enumerate() {
            let Some(name) = sf.name(p) else { continue };
            let arg = args.get(i).and_then(Option::as_ref);
            if sf.is_ident(name) && arg.is_some() {
                if let Some(a) = arg {
                    env.insert(sf.text_of(name).to_owned(), a.clone());
                }
            } else if sf.kind(name) == K::ObjectPattern && matches!(arg, Some(Binding::Params)) {
                // `{ slug }` taken from the `params` a Next route hands over
                for el in sf.elements(name) {
                    let Some(local) = sf.name(el).and_then(|n| sf.ident_text(n)) else { continue };
                    let key = sf.field(el, F::PropertyName).and_then(|p| sf.ident_text(p)).unwrap_or(local);
                    if matches!(key, "slug" | "slugs" | "path" | "segments") {
                        env.insert(local.to_owned(), Binding::Segs(Space::Rel));
                    }
                }
            }
        }
        let Some(body) = sf.body(func.n) else { return Ok(0) };
        let path_arg = args.iter().find_map(|a| match a {
            Some(Binding::Path { space, drop }) => Some((*space, drop.clone())),
            _ => None,
        });
        let from_tables = match path_arg {
            Some((space, drop)) => self.walk_tables(func, s, space, &drop),
            None => 0,
        };
        if sf.kind(body) != K::Block {
            return Ok(from_tables + self.delegations(func.f, body, s, &env, frame)?);
        }
        let stmts: Rc<Vec<u32>> = Rc::new(sf.statements(body).collect());
        let base = s.count;
        Ok(from_tables + self.block(func.f, &stmts, s, &mut env, frame, base, 0, None, 0)?)
    }

    #[allow(clippy::too_many_arguments)]
    fn block(&mut self, f: u32, stmts: &[u32], s: &mut State, env: &mut Env, frame: &Frame, base: u32, from: usize, at: Option<u32>, depth: u32) -> Result<usize, String> {
        // forks and nesting recurse; the step budget bounds the width, this the depth
        if depth > 2000 {
            return Ok(0);
        }
        let mut n = 0;
        for (i, &st) in stmts.iter().enumerate().skip(from) {
            if s.dead || self.out_of_budget() {
                break;
            }
            self.steps += 1;
            let (count, fork) = self.statement(f, st, s, env, frame, depth + 1)?;
            n += count;
            match fork {
                // a guard that holds in more than one way: what follows is walked once per way
                Some(alts) if alts.len() > 1 => {
                    for alt in alts {
                        let mut s2 = s.clone();
                        apply_all(&mut s2, &alt);
                        if !s2.dead {
                            n += self.block(f, stmts, &mut s2, &mut env.clone(), frame, base, i + 1, at, depth + 1)?;
                        }
                    }
                    return Ok(n);
                }
                Some(alts) => {
                    if let Some(alt) = alts.first() {
                        apply_all(s, alt);
                    }
                }
                None => {}
            }
        }
        if n == 0
            && s.count > base
            && !s.dead
            && let Some(&first) = stmts.first()
        {
            n += self.emit(s, f, stmts, at.unwrap_or(first), frame, env);
        }
        Ok(n)
    }

    #[allow(clippy::too_many_arguments)]
    fn branch(&mut self, f: u32, st: u32, s: &mut State, env: &Env, frame: &Frame, base: u32, at: Option<u32>, depth: u32) -> Result<usize, String> {
        let sf = self.sf_of(f);
        let stmts: Vec<u32> = if sf.kind(st) == K::Block { sf.statements(st).collect() } else { vec![st] };
        self.block(f, &stmts, s, &mut env.clone(), frame, base, 0, at, depth)
    }

    #[allow(clippy::too_many_arguments)]
    fn statement(&mut self, f: u32, st: u32, s: &mut State, env: &mut Env, frame: &Frame, depth: u32) -> Result<(usize, Option<Vec<Alt>>), String> {
        let sf = self.sf_of(f);
        Ok(match sf.kind(st) {
            K::VarStmt => {
                let mut n = 0;
                for d in sf.fields(st, F::Decl) {
                    self.bind_decl(f, d, env, s)?;
                    if let Some(init) = sf.init(d) {
                        n += self.delegations(f, init, s, env, frame)?;
                    }
                }
                (n, None)
            }
            K::If => self.if_statement(f, st, s, env, frame, depth)?,
            K::Switch => (self.switch_statement(f, st, s, env, frame, depth)?, None),
            K::Block => {
                let stmts: Vec<u32> = sf.statements(st).collect();
                let base = s.count;
                (self.block(f, &stmts, &mut s.clone(), &mut env.clone(), frame, base, 0, None, depth)?, None)
            }
            K::Try => {
                let stmts: Vec<u32> = sf.body(st).map(|b| sf.statements(b).collect()).unwrap_or_default();
                let base = s.count;
                (self.block(f, &stmts, s, env, frame, base, 0, None, depth)?, None)
            }
            K::Return | K::ExprStmt => (self.delegations(f, st, s, env, frame)?, None),
            _ => (0, None),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn if_statement(&mut self, f: u32, st: u32, s: &mut State, env: &mut Env, frame: &Frame, depth: u32) -> Result<(usize, Option<Vec<Alt>>), String> {
        let sf = self.sf_of(f);
        let (Some(expr), Some(then)) = (sf.field(st, F::Cond), sf.field(st, F::Then)) else { return Ok((0, None)) };
        let other = sf.field(st, F::Else);
        let cond = self.parse_cond(f, expr, env, 0)?;
        let yes = pos(&cond, false);
        let no = neg(&cond, false);
        let mut n = 0;
        let mut fork = None;
        if matches!(cond, Cond::Unk) {
            n += self.delegations(f, expr, s, env, frame)?;
        }
        let base = s.count;
        let alias = env.values().any(|b| matches!(b, Binding::Alias)) && sf.descendants(expr).into_iter().any(|x| sf.ident_text(x).is_some_and(|t| matches!(env.get(t), Some(Binding::Alias))));
        let last = if sf.kind(then) == K::Block { sf.statements(then).last() } else { Some(then) };
        let terminates = last.is_some_and(|l| matches!(sf.kind(l), K::Return | K::Throw));
        if yes.iter().any(|a| !a.is_empty()) {
            for alt in &yes {
                let mut s2 = s.clone();
                apply_all(&mut s2, alt);
                if alias {
                    s2.fuzzy = true;
                }
                if !s2.dead {
                    n += self.branch(f, then, &mut s2, env, frame, base, Some(st), depth)?;
                }
            }
            // the branch answers and leaves: what follows is for the paths it did not take
            if other.is_none() && terminates {
                let after = neg(&cond, true);
                if constrains(&after) {
                    fork = Some(after);
                }
            }
        } else if constrains(&no) && terminates {
            // an early-return guard: what is left runs under its negation. In a section guard the exact path of the
            // section is not a route of its own, only what is under it
            let open: Vec<Alt> = no
                .iter()
                .filter(|alt| {
                    let mut p = s.clone();
                    apply_all(&mut p, alt);
                    p.len.is_none()
                })
                .cloned()
                .collect();
            fork = Some(if !open.is_empty() && open.len() < no.len() { open } else { no.clone() });
        } else {
            let count = s.count;
            n += self.branch(f, then, &mut s.clone(), env, frame, count, None, depth)?;
        }
        if let Some(other) = other {
            let mut s2 = s.clone();
            if constrains(&no)
                && no.len() == 1
                && let Some(alt) = no.first()
            {
                apply_all(&mut s2, alt);
            }
            if !s2.dead {
                let count = s2.count;
                n += self.branch(f, other, &mut s2, env, frame, count, Some(other), depth)?;
            }
        }
        Ok((n, fork))
    }

    fn switch_statement(&mut self, f: u32, st: u32, s: &State, env: &Env, frame: &Frame, depth: u32) -> Result<usize, String> {
        let sf = self.sf_of(f);
        let d = self.bind(f, sf.expr(st), env, 0)?;
        let mut n = 0;
        let mut pending: Vec<Cond> = Vec::new();
        for clause in sf.fields(st, F::Clause) {
            let case = sf.kind(clause) == K::CaseClause;
            if case
                && let (Some(d), Some(e)) = (&d, sf.expr(clause))
                && let Some(c) = self.atom_of(f, d, e)
                && pending.len() < 200
            {
                pending.push(c);
            }
            let all: Vec<u32> = sf.statements(clause).collect();
            if all.is_empty() {
                continue;
            }
            let stmts: Vec<u32> = all.into_iter().filter(|&x| sf.kind(x) != K::Break).collect();
            let base = s.count;
            if !case || pending.is_empty() {
                n += self.block(f, &stmts, &mut s.clone(), &mut env.clone(), frame, base, 0, None, depth)?;
            } else {
                for c in &pending {
                    let mut s2 = s.clone();
                    for alt in pos(c, false) {
                        apply_all(&mut s2, &alt);
                    }
                    if !s2.dead {
                        n += self.block(f, &stmts, &mut s2, &mut env.clone(), frame, base, 0, Some(clause), depth)?;
                    }
                }
            }
            pending.clear();
        }
        Ok(n)
    }
}

pub fn reconstruct_dispatch(ctx: &Ctx, entries: &[DispatchEntry], base: &str) -> Result<DispatchResult, String> {
    let mut w = Walker { ctx, base, routes: Vec::new(), seen: HashSet::new(), steps: 0, visits: 0, any_method: 0 };
    for entry in entries {
        if w.out_of_budget() {
            break;
        }
        let mut s = State { methods: entry.methods.clone(), ..State::default() };
        let frame = Frame { stack: vec![entry.func], entry_methods: entry.allowed.clone().or_else(|| entry.methods.clone()), depth: 0 };
        w.walk_fn(entry.func, &mut s, &[], &frame)?;
    }
    Ok(DispatchResult { routes: w.routes, any_method: w.any_method })
}
