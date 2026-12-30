//! `extract/flow.ts`: for every endpoint, the ordered steps its handler takes, found by walking the handler in source
//! order and inlining project functions (depth and size bounded). Static only.
//!
//! Two phases. A function is first turned into a cached template (its own steps, calls to other project functions left
//! as `callref`s). Then a template is instantiated per call site: callrefs are expanded with the depth, cycle and size
//! limits, steps get stable ids that include the call-site path, and leaf noise is dropped.
use super::drizzle::TableInfo;
use super::flow_calls::resolve_callee;
use super::flow_db::{DbClassifier, DbDescr, DbMatch};
use super::flow_exits::{exit_of_thrown, respond_of};
use super::flow_external::{self, ExternalCall};
use super::flow_queue::{self, QueueRef};
use super::types::{Ctx, NodeRef};
use crate::ast::{F, K, SourceFile};
use crate::js::{self, Obj, str_of};
use crate::keys::{LOGIC_CALL_DEPTH, LOGIC_COND, LOGIC_FN_BUDGET, LOGIC_LABEL, LOGIC_STEPS_PER_FLOW, id_of_key};
use crate::{jsre, obj};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

/// How deep templates and syntax may nest before the walk gives up, as a stack overflow does in the original.
const MAX_WALK_DEPTH: u32 = 3000;
const OVERFLOW: &str = "Maximum call stack size exceeded";

/// A template step: a flow step without its id and with its children unresolved, or a call to expand.
struct Tpl {
    serial: u32,
    kind: &'static str,
    /// The JSON fields in the order the TypeScript object has them; `then`/`else`/`steps` are placeholders.
    obj: Obj,
    then: Vec<Rc<Tpl>>,
    els: Option<Vec<Rc<Tpl>>>,
    steps: Vec<Rc<Tpl>>,
    /// The function a `callref` expands to.
    func: Option<NodeRef>,
    /// The display name and file of a `callref`.
    callee_file: u32,
    /// Further statuses of a ternary status.
    extra: Vec<Value>,
}

impl Tpl {
    fn inexact(&self) -> bool {
        str_of(&self.obj, "confidence") == "inexact"
    }
}

#[derive(Clone, Copy, PartialEq)]
enum TermKind {
    Exit,
    Respond,
    Plain,
}

#[derive(Clone)]
struct Term {
    kind: TermKind,
    exit: Option<Obj>,
    extra: Vec<Value>,
    /// `return <value>` (a plain return without a value is not worth a branch).
    valued: bool,
    /// The terminal step that was pushed (respond / throw); a branch takes it over as its exit.
    step: Option<Rc<Tpl>>,
}

impl Term {
    fn new(kind: TermKind, step: Option<Rc<Tpl>>) -> Term {
        Term { kind, exit: None, extra: Vec::new(), valued: false, step }
    }
}

struct St {
    file: u32,
    ctx_names: HashSet<String>,
    pending: Option<f64>,
    in_loop: bool,
    visited: HashSet<u32>,
    depth: u32,
}

struct Walked {
    steps: Vec<Rc<Tpl>>,
    term: Option<Term>,
}

#[derive(Clone)]
pub struct ConsumerFlowInfo {
    pub queue: String,
    pub queue_kind: &'static str,
    pub name: String,
    /// Repo-relative file and line of the consumer registration.
    pub file: String,
    pub line: u32,
    /// Repo-relative file of the consumer function, when it is a project function.
    pub fn_file: Option<String>,
}

#[derive(Default)]
pub struct FlowExtraction {
    pub flows: Vec<Obj>,
    /// endpoint key -> repo-relative file of its handler
    pub handler_files: HashMap<String, String>,
    pub consumers: Vec<ConsumerFlowInfo>,
    pub truncated: bool,
    /// A flow kept an unexpanded call (an `else` branch whose calls have no effect). The TypeScript result then holds a
    /// syntax node and cannot be written as JSON: there the logic snapshot is never saved.
    pub unserialisable: bool,
}

#[derive(Clone)]
struct MwInfo {
    role: &'static str,
    exits: Vec<Obj>,
    args: Option<Vec<String>>,
    line: u32,
    file: Option<u32>,
    resolved: bool,
}

/// Per flow instantiation.
#[derive(Default)]
struct Ic {
    /// input place -> schema name and field count
    inputs: HashMap<String, (Option<String>, Option<usize>)>,
    /// status -> schema name
    outputs: Vec<(f64, String)>,
    count: usize,
    truncated: bool,
    inexact: bool,
    extra: HashMap<String, Vec<Value>>,
    /// Steps written so far, in all branches: instantiation is bounded even when it drops what it builds.
    work: u64,
}

/// Per call level.
struct Lc {
    scope: String,
    fn_sym: String,
    ord: HashMap<String, usize>,
    depth: u32,
    stack: Vec<NodeRef>,
}

struct Extractor<'a, 'c> {
    ctx: &'a Ctx<'c>,
    db: DbClassifier<'a>,
    expired: &'a dyn Fn() -> bool,
    summaries: HashMap<NodeRef, Rc<Vec<Rc<Tpl>>>>,
    effect_memo: HashMap<NodeRef, bool>,
    mw_cache: HashMap<String, MwInfo>,
    fn_count: u32,
    fn_exhausted: bool,
    serial: u32,
    building: u32,
    unserialisable: bool,
}

fn cut(s: &str, max: usize) -> String {
    js::take(s, max)
}

fn place_of_name(name: &str) -> Option<&'static str> {
    if jsre!("json|body", "i").is_match(name) {
        Some("body")
    } else if jsre!("query", "i").is_match(name) {
        Some("query")
    } else {
        jsre!("param", "i").is_match(name).then_some("params")
    }
}

fn req_place_re() -> &'static regex::Regex {
    jsre!(r"\.req\.(param|query|json|parseBody|header|queries|valid)\(")
}

/// The place named by the first of these arguments that reads the request.
fn req_place(sf: &SourceFile, args: &[u32]) -> Option<&'static str> {
    let t = args.iter().find_map(|&a| req_place_re().captures(sf.get_text(a)).map(|m| m[1].to_owned()))?;
    Some(match t.as_str() {
        "param" => "params",
        "query" => "query",
        "header" => "header",
        _ => "body",
    })
}

fn exit_status(exit: &Obj) -> Option<f64> {
    exit.get("status").and_then(Value::as_f64)
}

/// `exit.status === null && exit.errorKind === "custom" ? "inexact" : "exact"`
fn exit_confidence(exit: &Obj) -> &'static str {
    if exit_status(exit).is_none() && str_of(exit, "errorKind") == "custom" { "inexact" } else { "exact" }
}

fn status_text(v: f64) -> String {
    js::number_to_string(v)
}

impl<'a> Extractor<'a, '_> {
    // ---------------- templates ----------------
    fn mk(&mut self, kind: &'static str, label: &str, node: NodeRef, st: &St, extra: Obj, confidence: &str) -> Tpl {
        let mut o = obj! {
            "kind": kind, "label": cut(label, LOGIC_LABEL),
            "evidence": json!([{ "file": self.ctx.rel(st.file), "line": self.ctx.sf(node).line_of(node.n) }]),
            "confidence": confidence,
        };
        if st.in_loop {
            o.insert("inLoop".into(), true.into());
        }
        o.extend(extra);
        self.serial += 1;
        Tpl { serial: self.serial, kind, obj: o, then: Vec::new(), els: None, steps: Vec::new(), func: None, callee_file: 0, extra: Vec::new() }
    }

    fn summary_of(&mut self, func: NodeRef) -> Result<Rc<Vec<Rc<Tpl>>>, String> {
        if let Some(hit) = self.summaries.get(&func) {
            return Ok(hit.clone());
        }
        if self.fn_count >= LOGIC_FN_BUDGET || (self.expired)() {
            self.fn_exhausted = true;
            return Ok(Rc::default());
        }
        self.fn_count += 1;
        self.summaries.insert(func, Rc::default());
        // a chain of functions that summarise each other through `hasEffect` is bounded like the call stack was
        if self.building > 200 {
            return Err(OVERFLOW.into());
        }
        self.building += 1;
        let tpl = self.build_fn(func);
        self.building -= 1;
        let tpl = Rc::new(tpl?);
        self.summaries.insert(func, tpl.clone());
        Ok(tpl)
    }

    fn fn_symbol(&self, func: NodeRef) -> String {
        let sf = self.ctx.sf(func);
        let n = func.n;
        if sf.kind(n) == K::FnDecl
            && let Some(name) = sf.name(n)
        {
            return sf.text_of(name).to_owned();
        }
        if sf.kind(n) == K::Method
            && let Some(name) = sf.name_ident(n)
        {
            return name.to_owned();
        }
        if let Some(p) = sf.parent(n) {
            if sf.kind(p) == K::VarDecl
                && let Some(name) = sf.name_ident(p)
            {
                return name.to_owned();
            }
            if sf.kind(p) == K::PropAssign {
                return sf.name(p).and_then(|x| sf.prop_key(x)).unwrap_or("anonymous").to_owned();
            }
        }
        "anonymous".into()
    }

    fn first_param_name(&self, func: NodeRef) -> HashSet<String> {
        let sf = self.ctx.sf(func);
        sf.params(func.n).first().and_then(|&p| sf.name_ident(p)).map(str::to_owned).into_iter().collect()
    }

    fn build_fn(&mut self, func: NodeRef) -> Result<Vec<Rc<Tpl>>, String> {
        let sf = self.ctx.sf(func);
        let Some(body) = sf.body(func.n) else { return Ok(Vec::new()) };
        let mut st = St { file: func.f, ctx_names: self.first_param_name(func), pending: None, in_loop: false, visited: HashSet::new(), depth: 0 };
        if sf.kind(body) != K::Block {
            let mut out = Vec::new();
            self.handle_return(Some(body), body, &mut st, &mut out)?;
            return Ok(out);
        }
        let stmts: Vec<u32> = sf.statements(body).collect();
        Ok(self.walk_statements(&stmts, &mut st)?.steps)
    }

    fn check(&mut self, steps: &[Rc<Tpl>], stack: &mut Vec<NodeRef>) -> Result<bool, String> {
        for s in steps {
            let hit = match s.kind {
                "callref" => match s.func {
                    Some(f) => self.has_effect(f, stack)?,
                    None => false,
                },
                "branch" => self.check(&s.then, stack)? || (match &s.els { Some(e) => self.check(e, stack)?, None => false }) || s.obj.contains_key("exit"),
                "tx" => self.check(&s.steps, stack)?,
                _ => true,
            };
            if hit {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Whether a function summary contains anything that would show up (memoised, cycle safe).
    fn has_effect(&mut self, func: NodeRef, stack: &mut Vec<NodeRef>) -> Result<bool, String> {
        if let Some(&memo) = self.effect_memo.get(&func) {
            return Ok(memo);
        }
        if stack.contains(&func) {
            return Ok(false);
        }
        if stack.len() > 400 {
            return Err(OVERFLOW.into());
        }
        // without a memo below the top the search can take exponential time on a tangle of effect-free functions
        if (self.expired)() {
            self.fn_exhausted = true;
            return Ok(false);
        }
        let summary = self.summary_of(func)?;
        stack.push(func);
        let r = self.check(&summary, stack);
        stack.pop();
        let r = r?;
        if stack.is_empty() {
            self.effect_memo.insert(func, r);
        }
        Ok(r)
    }

    // ---------------- input recognition ----------------
    fn input_place(&self, call: NodeRef, st: &St) -> Option<(&'static str, bool)> {
        let sf = self.ctx.sf(call);
        let callee = sf.unwrap_expr(sf.expr(call.n)?);
        let args = sf.args(call.n);
        let a0 = args.first().map(|&a| sf.unwrap_expr(a));
        let a0_is_context = a0.and_then(|a| sf.ident_text(a)).is_some_and(|a| st.ctx_names.contains(a));
        let exact = |p: &'static str| Some((p, false));
        if let Some(name) = sf.ident_text(callee) {
            if let Some(m) = jsre!("^parse(Json|Body|Query|Params)$").captures(name)
                && a0_is_context
                && args.len() > 1
            {
                return exact(match &m[1] {
                    "Query" => "query",
                    "Params" => "params",
                    _ => "body",
                });
            }
            if name == "parseData" && args.len() >= 2 && args[1..].iter().any(|&a| req_place_re().is_match(sf.get_text(a))) {
                return exact(req_place(sf, &args[1..]).unwrap_or("body"));
            }
            if a0_is_context && args.len() >= 2 && !matches!(name, "set" | "get") {
                let place = place_of_name(name);
                let schema = sf.unwrap_expr(args[1]);
                if let Some(p) = place
                    && matches!(sf.kind(schema), K::Ident | K::PropAccess)
                {
                    return exact(p);
                }
            }
            return None;
        }
        if sf.kind(callee) != K::PropAccess {
            return None;
        }
        let name = sf.text_of(sf.name(callee)?);
        let recv = sf.unwrap_expr(sf.expr(callee)?);
        let is_req = sf.kind(recv) == K::PropAccess
            && sf.name(recv).map(|n| sf.text_of(n)) == Some("req")
            && sf.expr(recv).map(|o| sf.unwrap_expr(o)).and_then(|o| sf.ident_text(o)).is_some_and(|o| st.ctx_names.contains(o));
        if is_req {
            if name == "valid" {
                let target = self.ctx.project.const_string(args.first().map(|&a| call.at(a)), 0)?;
                return exact(match target.as_str() {
                    "json" | "form" => "body",
                    "query" => "query",
                    "param" => "params",
                    "header" => "header",
                    _ => return None,
                });
            }
            let place = match name {
                "param" | "params" => "params",
                "query" | "queries" => "query",
                "json" | "parseBody" | "formData" | "text" => "body",
                "header" => "header",
                _ => return None,
            };
            return Some((place, matches!(name, "formData" | "parseBody")));
        }
        if matches!(name, "safeParse" | "parse" | "parseAsync" | "safeParseAsync") && args.iter().any(|&a| req_place_re().is_match(sf.get_text(a))) {
            return exact(req_place(sf, &args).unwrap_or("body"));
        }
        None
    }

    // ---------------- expressions ----------------
    fn visit_all(&mut self, nodes: &[u32], st: &mut St, out: &mut Vec<Rc<Tpl>>) -> Result<(), String> {
        for &n in nodes {
            self.visit(Some(n), st, out)?;
        }
        Ok(())
    }

    fn callback_steps(&mut self, func: NodeRef, st: &mut St, in_loop: bool) -> Result<Vec<Rc<Tpl>>, String> {
        // the callback may be declared in another file; its nodes are read from that file
        let sf = self.ctx.sf(func);
        let Some(body) = sf.body(func.n) else { return Ok(Vec::new()) };
        let saved = st.in_loop;
        st.in_loop = st.in_loop || in_loop;
        let mut out = Vec::new();
        let result = if func.f != st.file {
            // evidence keeps the file of the walk, lines come from the callback's own file (as the original does)
            let mut other = St { file: func.f, ctx_names: st.ctx_names.clone(), pending: st.pending, in_loop: st.in_loop, visited: HashSet::new(), depth: st.depth };
            let r = self.walk_foreign(body, &mut other, st.file, &mut out);
            st.pending = other.pending;
            r
        } else if sf.kind(body) == K::Block {
            let stmts: Vec<u32> = sf.statements(body).collect();
            self.walk_statements(&stmts, st).map(|w| out.extend(w.steps))
        } else {
            self.visit(Some(body), st, &mut out)
        };
        st.in_loop = saved;
        result.map(|()| out)
    }

    /// Walks a body that lives in another file, then puts the walk's file back into the evidence.
    fn walk_foreign(&mut self, body: u32, st: &mut St, file: u32, out: &mut Vec<Rc<Tpl>>) -> Result<(), String> {
        let sf = self.ctx.project.sf(st.file);
        if sf.kind(body) == K::Block {
            let stmts: Vec<u32> = sf.statements(body).collect();
            out.extend(self.walk_statements(&stmts, st)?.steps);
        } else {
            self.visit(Some(body), st, out)?;
        }
        let name = self.ctx.rel(file);
        for t in out.iter_mut() {
            refile(t, &name);
        }
        Ok(())
    }

    fn fn_arg(&self, arg: Option<NodeRef>) -> Option<NodeRef> {
        let a = arg?;
        let sf = self.ctx.sf(a);
        if let Some(f) = sf.fn_of_expr(Some(a.n)) {
            return Some(a.at(f));
        }
        let e = sf.unwrap_expr(a.n);
        self.ctx.project.resolve_ident(a.at(e), sf.ident_text(e)?)?.func
    }

    fn visit(&mut self, node: Option<u32>, st: &mut St, out: &mut Vec<Rc<Tpl>>) -> Result<(), String> {
        let Some(node) = node else { return Ok(()) };
        let sf = self.ctx.project.sf(st.file);
        let n = sf.unwrap_expr(node);
        if st.visited.contains(&n) {
            return Ok(());
        }
        match sf.kind(n) {
            K::Call => self.deeper(st, |me, st| me.visit_call(n, st, out)),
            K::Arrow | K::FnExpr | K::FnDecl | K::ClassExpr | K::ClassDecl | K::Type => Ok(()),
            _ => self.deeper(st, |me, st| {
                for c in sf.children(n) {
                    me.visit(Some(c), st, out)?;
                }
                Ok(())
            }),
        }
    }

    fn deeper<T>(&mut self, st: &mut St, f: impl FnOnce(&mut Self, &mut St) -> Result<T, String>) -> Result<T, String> {
        if st.depth >= MAX_WALK_DEPTH {
            return Err(OVERFLOW.into());
        }
        st.depth += 1;
        let r = f(self, st);
        st.depth -= 1;
        r
    }

    fn emit_db(&mut self, d: DbDescr, node: NodeRef, st: &mut St, out: &mut Vec<Rc<Tpl>>) -> Result<(), String> {
        st.visited.extend(d.chain.iter().copied());
        let mut extra = obj! { "op": d.op, "tables": d.tables };
        if let Some(c) = d.columns {
            extra.insert("columns".into(), c.into());
        }
        if !d.wheres.is_empty() {
            extra.insert("where".into(), d.wheres.into());
        }
        if !d.joins.is_empty() {
            extra.insert("joins".into(), d.joins.into());
        }
        if d.raw {
            extra.insert("raw".into(), true.into());
        }
        let t = self.mk("db", &d.label, node, st, extra, if d.inexact { "inexact" } else { "exact" });
        out.push(Rc::new(t));
        self.visit_all(&d.args, st, out)
    }

    fn visit_call(&mut self, n: u32, st: &mut St, out: &mut Vec<Rc<Tpl>>) -> Result<(), String> {
        let call = NodeRef { f: st.file, n };
        let ctx = self.ctx;
        let sf = ctx.sf(call);
        let Some(callee) = sf.expr(n).map(|c| sf.unwrap_expr(c)) else { return Ok(()) };
        let is_prop = sf.kind(callee) == K::PropAccess;
        let prop_name = if is_prop { sf.name(callee).map_or("", |x| sf.text_of(x)) } else { "" };
        let object = if is_prop { sf.expr(callee) } else { None };
        let args = sf.args(n);

        // transactions and batches: `db.transaction(cb)`, `db.batch([...])`
        if prop_name == "transaction"
            && let Some(cb) = self.fn_arg(args.first().map(|&a| call.at(a)))
        {
            self.visit(object, st, out)?;
            let steps = self.callback_steps(cb, st, false)?;
            let mut t = self.mk("tx", "transaction", call, st, obj! { "steps": Value::Null }, "exact");
            t.steps = steps;
            out.push(Rc::new(t));
            return Ok(());
        }
        if prop_name == "batch"
            && let Some(arr) = args.first().map(|&a| sf.unwrap_expr(a)).filter(|&a| sf.kind(a) == K::Array)
        {
            let elements: Vec<u32> = sf.elements(arr).collect();
            let mut inner = Vec::new();
            self.visit_all(&elements, st, &mut inner)?;
            if inner.iter().any(|s| s.kind == "db") {
                let mut t = self.mk("tx", "batch", call, st, obj! { "steps": Value::Null }, "exact");
                t.steps = inner;
                out.push(Rc::new(t));
            } else {
                out.extend(inner);
            }
            return Ok(());
        }

        // db chains
        match self.db.classify(ctx, call) {
            Some(DbMatch::Skip(chain)) => {
                st.visited.extend(chain);
                return Ok(());
            }
            Some(DbMatch::Step(d)) => return self.emit_db(*d, call, st, out),
            None => {}
        }

        // Promise.all([...]) and friends keep their element order
        if is_prop && object.and_then(|o| sf.ident_text(o)) == Some("Promise") && matches!(prop_name, "all" | "allSettled" | "race" | "any") {
            return self.visit_all(&args, st, out);
        }

        // iteration callbacks: the body runs in a loop
        if matches!(prop_name, "map" | "forEach" | "reduce" | "filter" | "flatMap" | "some" | "every" | "find" | "findIndex" | "reduceRight" | "sort")
            && let Some(cb) = args.first().and_then(|&a| sf.fn_of_expr(Some(a)))
        {
            self.visit(object, st, out)?;
            out.extend(self.callback_steps(call.at(cb), st, true)?);
            return self.visit_all(&args[1..], st, out);
        }

        // inputs
        if let Some((place, inexact)) = self.input_place(call, st) {
            let mut extra = obj! { "place": place };
            if inexact {
                extra.insert("inexact".into(), true.into());
            }
            let t = self.mk("input", &format!("input {place}"), call, st, extra, "exact");
            out.push(Rc::new(t));
            return Ok(());
        }

        // outgoing calls
        if let Some(e) = flow_external::detect(ctx, call) {
            self.visit(object, st, out)?;
            self.visit_all(&args, st, out)?;
            let t = self.external_step(e, call, st);
            out.push(Rc::new(t));
            return Ok(());
        }
        if let Some(q) = flow_queue::publish(ctx, call) {
            self.visit_all(&args, st, out)?;
            let t = self.queue_step("publish", &q, call, st);
            out.push(Rc::new(t));
            return Ok(());
        }

        // project function calls
        if let Some(target) = resolve_callee(ctx, call) {
            self.visit_all(&args, st, out)?;
            let line = ctx.sf(target.func).line_of(target.func.n);
            let extra = obj! { "fn": Value::Null, "name": target.name.clone(), "file": ctx.project.path(target.file), "line": line };
            let mut t = self.mk("callref", &format!("{}()", target.name), call, st, extra, "exact");
            t.func = Some(target.func);
            t.callee_file = target.file;
            out.push(Rc::new(t));
            return Ok(());
        }

        if is_prop {
            self.visit(object, st, out)?;
        } else if sf.kind(callee) != K::Ident {
            self.visit(Some(callee), st, out)?;
        }
        self.visit_all(&args, st, out)
    }

    fn external_step(&mut self, e: ExternalCall, node: NodeRef, st: &St) -> Tpl {
        let mut extra = obj! { "service": e.service, "client": e.client };
        if let Some(m) = e.http_method.filter(|m| !m.is_empty()) {
            extra.insert("httpMethod".into(), m.into());
        }
        if let Some(u) = e.url_template.filter(|u| !u.is_empty()) {
            extra.insert("urlTemplate".into(), u.into());
        }
        extra.insert("hostKnown".into(), e.host_known.into());
        self.mk("external", &e.label, node, st, extra, "exact")
    }

    fn queue_step(&mut self, kind: &'static str, q: &QueueRef, node: NodeRef, st: &St) -> Tpl {
        self.mk(kind, &q.label, node, st, obj! { "queue": q.queue.clone() }, "exact")
    }

    // ---------------- statements ----------------
    fn error_body(&self, call: Option<NodeRef>) -> Obj {
        let mut out = Obj::new();
        let Some(call) = call else { return out };
        let sf = self.ctx.sf(call);
        let c = sf.unwrap_expr(call.n);
        if sf.kind(c) != K::Call {
            return out;
        }
        let Some(err) = sf.object_prop(sf.arg(c, 0), "error") else { return out };
        if let Some(s) = self.ctx.project.const_string(Some(call.at(err)), 0) {
            out.insert("code".into(), js::take(&s, 80).into());
            return out;
        }
        for (key, max) in [("code", 80), ("message", 160)] {
            let v = sf.object_prop(Some(err), key).and_then(|p| self.ctx.project.const_string(Some(call.at(p)), 0));
            if let Some(v) = v.filter(|v| !v.is_empty()) {
                out.insert(key.into(), js::take(&v, max).into());
            }
        }
        out
    }

    fn handle_return(&mut self, expr: Option<u32>, node: u32, st: &mut St, out: &mut Vec<Rc<Tpl>>) -> Result<Term, String> {
        let at = |n: u32| NodeRef { f: st.file, n };
        let responded = respond_of(self.ctx, expr.map(at), &st.ctx_names, st.pending);
        if let (Some(r), Some(expr)) = (responded, expr) {
            let sf = self.ctx.project.sf(st.file);
            let call = sf.unwrap_expr(expr);
            st.visited.insert(call);
            let args = sf.args(call);
            self.visit_all(&args, st, out)?;
            let joined: Vec<String> = r.statuses.iter().map(|&s| status_text(s)).collect();
            let joined = joined.join("/");
            let statuses: Vec<Value> = r.statuses.iter().map(|&s| js::num(s)).collect();
            let label = format!("respond {}", if joined.is_empty() { "?" } else { &joined });
            let t = Rc::new(self.mk("respond", &label, NodeRef { f: st.file, n: node }, st, obj! { "statuses": statuses.clone() }, if r.unknown { "inexact" } else { "exact" }));
            out.push(t.clone());
            if let Some(&first) = r.statuses.first().filter(|&&s| s >= 400.0) {
                let mut exit = obj! { "status": js::num(first), "errorKind": "response" };
                exit.extend(self.error_body(Some(NodeRef { f: st.file, n: expr })));
                let mut term = Term::new(TermKind::Exit, Some(t));
                term.exit = Some(exit);
                term.extra = statuses.into_iter().skip(1).collect();
                return Ok(term);
            }
            return Ok(Term::new(TermKind::Respond, Some(t)));
        }
        if expr.is_some() {
            self.visit(expr, st, out)?;
        }
        let mut term = Term::new(TermKind::Plain, None);
        term.valued = expr.is_some();
        Ok(term)
    }

    fn walk_stmt(&mut self, stmt: Option<u32>, st: &mut St) -> Result<Walked, String> {
        let Some(stmt) = stmt else { return Ok(Walked { steps: Vec::new(), term: None }) };
        let sf = self.ctx.project.sf(st.file);
        let stmts: Vec<u32> = if sf.kind(stmt) == K::Block { sf.statements(stmt).collect() } else { vec![stmt] };
        self.walk_statements(&stmts, st)
    }

    fn make_branch(&mut self, cond: &str, node: u32, then: Walked, els: Option<Walked>, st: &St) -> Option<Tpl> {
        let else_steps = els.map(|w| w.steps).filter(|s| !s.is_empty());
        let node = NodeRef { f: st.file, n: node };
        let short = cut(cond, LOGIC_COND);
        let mut extra = obj! { "cond": short, "then": Value::Null };
        if else_steps.is_some() {
            extra.insert("else".into(), Value::Null);
        }
        let mut steps = then.steps;
        if let Some(t) = &then.term {
            if t.kind == TermKind::Exit
                && let Some(exit_step) = &t.step
            {
                steps.retain(|s| s.serial != exit_step.serial);
                let exit = t.exit.clone().unwrap_or_default();
                let confidence = exit_confidence(&exit);
                extra.insert("exit".into(), exit.into());
                extra.insert("_extra".into(), t.extra.clone().into());
                extra.insert("_exitStep".into(), Value::Null);
                let mut b = self.mk("branch", cond, node, st, extra, confidence);
                (b.then, b.els, b.extra) = (steps, else_steps, t.extra.clone());
                return Some(b);
            }
            if t.kind == TermKind::Plain && !t.valued && steps.is_empty() && else_steps.is_none() {
                return None;
            }
        }
        let terminated = then.term.as_ref().is_some_and(|t| matches!(t.kind, TermKind::Respond | TermKind::Plain));
        if !terminated && steps.is_empty() && else_steps.is_none() {
            return None;
        }
        let mut b = self.mk("branch", cond, node, st, extra, "exact");
        (b.then, b.els) = (steps, else_steps);
        Some(b)
    }

    fn walk_statements(&mut self, stmts: &[u32], st: &mut St) -> Result<Walked, String> {
        self.deeper(st, |me, st| me.walk_list(stmts, st))
    }

    fn walk_list(&mut self, stmts: &[u32], st: &mut St) -> Result<Walked, String> {
        let ctx = self.ctx;
        let sf = ctx.project.sf(st.file);
        let file = st.file;
        let mut out: Vec<Rc<Tpl>> = Vec::new();
        let mut term: Option<Term> = None;
        for &s in stmts {
            match sf.kind(s) {
                K::VarStmt => {
                    for d in sf.fields(s, F::Decl) {
                        let Some(init) = sf.init(d) else { continue };
                        match self.db.classify_raw_statement(ctx, NodeRef { f: file, n: init }) {
                            Some((_, raw)) => self.emit_db(raw, NodeRef { f: file, n: init }, st, &mut out)?,
                            None => self.visit(Some(init), st, &mut out)?,
                        }
                    }
                }
                K::ExprStmt => {
                    let Some(e) = sf.expr(s).map(|e| sf.unwrap_expr(e)) else { continue };
                    let at = NodeRef { f: file, n: e };
                    if let Some((_, raw)) = self.db.classify_raw_statement(ctx, at) {
                        self.emit_db(raw, at, st, &mut out)?;
                        continue;
                    }
                    if sf.kind(e) == K::Call
                        && let Some(callee) = sf.expr(e).map(|c| sf.unwrap_expr(c))
                        && sf.kind(callee) == K::PropAccess
                        && sf.name(callee).map(|n| sf.text_of(n)) == Some("status")
                        && sf.expr(callee).map(|o| sf.unwrap_expr(o)).and_then(|o| sf.ident_text(o)).is_some_and(|o| st.ctx_names.contains(o))
                    {
                        st.pending = ctx.project.const_number(sf.arg(e, 0).map(|a| NodeRef { f: file, n: a }), 0);
                        continue;
                    }
                    self.visit(Some(e), st, &mut out)?;
                }
                K::Return => {
                    term = Some(self.handle_return(sf.expr(s), s, st, &mut out)?);
                    break;
                }
                K::Throw => {
                    let Some(e) = sf.expr(s) else { continue };
                    let exit = exit_of_thrown(ctx, NodeRef { f: file, n: e });
                    let text = match (exit.get("code").and_then(Value::as_str), exit_status(&exit), exit.get("message").and_then(Value::as_str)) {
                        (Some(c), ..) => c.to_owned(),
                        (None, Some(n), _) => status_text(n),
                        (None, None, Some(m)) => m.to_owned(),
                        _ => "error".to_owned(),
                    };
                    let confidence = exit_confidence(&exit);
                    let t = Rc::new(self.mk("throw", &format!("throw {text}"), NodeRef { f: file, n: s }, st, obj! { "exit": exit.clone() }, confidence));
                    out.push(t.clone());
                    let mut done = Term::new(TermKind::Exit, Some(t));
                    done.exit = Some(exit);
                    term = Some(done);
                    break;
                }
                K::If => {
                    let (Some(cond), then) = (sf.field(s, F::Cond), sf.field(s, F::Then)) else { continue };
                    self.visit(Some(cond), st, &mut out)?;
                    let th = self.walk_stmt(then, st)?;
                    let el = match sf.field(s, F::Else) {
                        Some(e) => Some(self.walk_stmt(Some(e), st)?),
                        None => None,
                    };
                    let both = th.term.is_some() && el.as_ref().is_some_and(|e| e.term.is_some());
                    let then_term = th.term.clone();
                    let text = sf.one_line(cond, 160);
                    if let Some(b) = self.make_branch(&text, s, th, el, st) {
                        out.push(Rc::new(b));
                    }
                    if both {
                        term = then_term;
                    }
                }
                K::Block => {
                    let inner_stmts: Vec<u32> = sf.statements(s).collect();
                    let inner = self.walk_statements(&inner_stmts, st)?;
                    out.extend(inner.steps);
                    if inner.term.is_some() {
                        term = inner.term;
                        break;
                    }
                }
                K::Try => {
                    let body_stmts: Vec<u32> = sf.body(s).map(|b| sf.statements(b).collect()).unwrap_or_default();
                    let body = self.walk_statements(&body_stmts, st)?;
                    out.extend(body.steps);
                    if let Some(clause) = sf.field(s, F::Catch) {
                        let catch_stmts: Vec<u32> = sf.body(clause).map(|b| sf.statements(b).collect()).unwrap_or_default();
                        let c = self.walk_statements(&catch_stmts, st)?;
                        if has_step_of_kind(&c.steps) || c.term.is_some() {
                            // i18n-ignore: machine condition label, the UI shows a note or its own wording
                            if let Some(b) = self.make_branch("catch", clause, c, None, st) {
                                out.push(Rc::new(b));
                            }
                        }
                    }
                    if body.term.is_some() {
                        term = body.term;
                        break;
                    }
                }
                K::For | K::ForOf | K::ForIn | K::While | K::Do => {
                    match sf.kind(s) {
                        K::For => {
                            self.visit(sf.init(s), st, &mut out)?;
                            self.visit(sf.field(s, F::Cond), st, &mut out)?;
                        }
                        K::While | K::Do => self.visit(sf.field(s, F::Cond).or_else(|| sf.expr(s)), st, &mut out)?,
                        _ => self.visit(sf.expr(s), st, &mut out)?,
                    }
                    let saved = st.in_loop;
                    st.in_loop = true;
                    let walked = self.walk_stmt(sf.body(s), st)?;
                    out.extend(walked.steps);
                    st.in_loop = saved;
                }
                K::Switch => {
                    self.visit(sf.expr(s), st, &mut out)?;
                    let mut non_empty: Vec<Vec<Rc<Tpl>>> = Vec::new();
                    for c in sf.fields(s, F::Clause) {
                        let body: Vec<u32> = sf.statements(c).collect();
                        let steps = self.walk_statements(&body, st)?.steps;
                        if !steps.is_empty() {
                            non_empty.push(steps);
                        }
                    }
                    if !non_empty.is_empty() {
                        let subject = sf.expr(s).map(|e| sf.one_line(e, 100)).unwrap_or_default();
                        let label = format!("switch ({subject})");
                        let mut first = non_empty.remove(0);
                        first.truncate(LOGIC_STEPS_PER_FLOW);
                        let mut rest: Vec<Rc<Tpl>> = non_empty.into_iter().flatten().collect();
                        rest.truncate(LOGIC_STEPS_PER_FLOW);
                        let mut extra = obj! { "cond": cut(&label, LOGIC_COND), "then": Value::Null };
                        if !rest.is_empty() {
                            extra.insert("else".into(), Value::Null);
                        }
                        let mut b = self.mk("branch", &label, NodeRef { f: file, n: s }, st, extra, "exact");
                        b.then = first;
                        b.els = (!rest.is_empty()).then_some(rest);
                        out.push(Rc::new(b));
                    }
                }
                K::Labeled => {
                    let walked = self.walk_stmt(sf.body(s), st)?;
                    out.extend(walked.steps);
                }
                _ => {}
            }
        }
        Ok(Walked { steps: out, term })
    }

    // ---------------- middleware ----------------
    fn looks_like_middleware(&self, func: NodeRef) -> bool {
        let sf = self.ctx.sf(func);
        sf.params(func.n).len() >= 2 && sf.body(func.n).is_some_and(|b| jsre!(r"\bnext\s*\(").is_match(sf.get_text(b)))
    }

    fn inner_middleware(&self, factory: NodeRef) -> Option<NodeRef> {
        let sf = self.ctx.sf(factory);
        let body = sf.body(factory.n)?;
        sf.descendants(body).into_iter().filter(|&n| matches!(sf.kind(n), K::Arrow | K::FnExpr)).map(|n| factory.at(n)).find(|&f| self.looks_like_middleware(f))
    }

    fn collect_exits(&self, func: NodeRef) -> Vec<Obj> {
        let sf = self.ctx.sf(func);
        let Some(body) = sf.body(func.n) else { return Vec::new() };
        let names = self.first_param_name(func);
        let mut found: Vec<Obj> = Vec::new();
        let mut add = |e: Obj| {
            let same = |f: &Obj| ["status", "code", "message"].iter().all(|k| f.get(*k) == e.get(*k));
            if !found.iter().any(same) && found.len() < 10 {
                found.push(e);
            }
        };
        for n in sf.descendants(body) {
            let Some(expr) = sf.expr(n) else { continue };
            if sf.kind(n) == K::Throw {
                add(exit_of_thrown(self.ctx, func.at(expr)));
            } else if sf.kind(n) == K::Return
                && let Some(r) = respond_of(self.ctx, Some(func.at(expr)), &names, None)
                && let Some(&s) = r.statuses.first().filter(|&&s| s >= 400.0)
            {
                let mut e = obj! { "status": js::num(s), "errorKind": "response" };
                e.extend(self.error_body(Some(func.at(expr))));
                add(e);
            }
        }
        found
    }

    fn middleware_info(&mut self, name: &str, anchor: NodeRef, endpoint_file: u32) -> MwInfo {
        let key = format!("{endpoint_file}#{name}");
        if let Some(hit) = self.mw_cache.get(&key) {
            return hit.clone();
        }
        let unresolved = |resolved| MwInfo { role: "other", exits: Vec::new(), args: None, line: 0, file: None, resolved };
        let mut info = unresolved(false);
        if jsre!(r"^[A-Za-z_$][\w$]*$").is_match(name) {
            let project = self.ctx.project;
            let external = project.import_of(anchor.f, name).is_some_and(|i| !project.is_project_spec(anchor.f, &i.0));
            match project.resolve_ident(anchor, name).or_else(|| project.find_global_decl(name)) {
                None => {
                    if external {
                        info = unresolved(true);
                    }
                }
                Some(decl) => {
                    let mut mw = None;
                    let mut args = None;
                    if let Some(f) = decl.func {
                        mw = if self.looks_like_middleware(f) { Some(f) } else { self.inner_middleware(f) };
                    } else if let Some(init) = decl.init {
                        let sf = self.ctx.sf(init);
                        let call = sf.unwrap_expr(init.n);
                        if sf.kind(call) == K::Call
                            && let Some(c) = sf.expr(call).map(|c| sf.unwrap_expr(c))
                        {
                            let factory = sf.ident_text(c).and_then(|id| project.resolve_ident(init.at(c), id)).and_then(|d| d.func);
                            let strs: Vec<String> = sf.args(call).into_iter().filter_map(|a| project.const_string(Some(init.at(a)), 0)).collect();
                            if !strs.is_empty() {
                                args = Some(strs.iter().take(10).map(|s| js::take(s, 80)).collect());
                            }
                            if let Some(f) = factory {
                                mw = if self.looks_like_middleware(f) { Some(f) } else { self.inner_middleware(f) };
                            } else if sf.ident_text(c) == Some("createMiddleware") {
                                mw = sf.fn_of_expr(sf.arg(call, 0)).map(|f| init.at(f));
                            }
                        }
                    }
                    if let Some(mw) = mw {
                        let exits = self.collect_exits(mw);
                        let has = |s: f64| exits.iter().any(|e| exit_status(e) == Some(s));
                        let role = if has(401.0) { "authn" } else if has(403.0) { "authz" } else { "other" };
                        let line = self.ctx.sf(decl.node).line_of(decl.node.n);
                        info = MwInfo { role, exits, args, line, file: Some(decl.node.f), resolved: true };
                    }
                }
            }
        }
        self.mw_cache.insert(key, info.clone());
        info
    }

    // ---------------- instantiation ----------------
    fn target_of(t: &Tpl) -> String {
        let s = |k: &str| str_of(&t.obj, k).to_owned();
        match t.kind {
            "db" => {
                let tables: Vec<&str> = t.obj.get("tables").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
                format!("{}:{}", s("op"), tables.join(","))
            }
            "external" => format!("{}:{}:{}", s("service"), s("httpMethod"), s("urlTemplate")),
            "publish" | "consume" => s("queue"),
            "branch" => s("cond"),
            "respond" => t.obj.get("statuses").and_then(Value::as_array).map(|a| a.iter().map(js::js_string).collect::<Vec<_>>().join(",")).unwrap_or_default(),
            "throw" => {
                let exit = t.obj.get("exit").and_then(Value::as_object);
                let part = |k: &str| exit.and_then(|e| e.get(k)).filter(|v| !v.is_null()).map(js::js_string).unwrap_or_default();
                format!("{}:{}", part("code"), part("status"))
            }
            "input" => s("place"),
            "middleware" => s("name"),
            other => other.to_owned(),
        }
    }

    fn inst_list(&mut self, list: &[Rc<Tpl>], ic: &mut Ic, lc: &mut Lc) -> Result<Vec<Value>, String> {
        let mut out: Vec<Value> = Vec::new();
        for t in list {
            if ic.count >= LOGIC_STEPS_PER_FLOW {
                ic.truncated = true;
                break;
            }
            ic.work += 1;
            // dropped calls do not count towards the step limit: a tangle of them is bounded by the time budget
            if ic.work > 5_000_000 || (ic.work.is_multiple_of(1024) && (self.expired)()) {
                ic.truncated = true;
                break;
            }
            let id_for = |lc: &mut Lc, kind: &str, target: &str| {
                let k = format!("{kind}|{target}");
                let slot = lc.ord.entry(k.clone()).or_insert(0);
                let o = *slot;
                *slot += 1;
                id_of_key(&format!("{}|{}|{k}|{o}", lc.scope, lc.fn_sym))
            };
            if t.kind == "callref" {
                let Some(func) = t.func else { continue };
                let name = str_of(&t.obj, "name").to_owned();
                let mut base = obj! { "label": cut(&format!("{name}()"), LOGIC_LABEL), "evidence": t.obj.get("evidence").cloned(), "confidence": t.obj.get("confidence").cloned() };
                if t.obj.contains_key("inLoop") {
                    base.insert("inLoop".into(), true.into());
                }
                base.insert("kind".into(), "call".into());
                base.insert("fn".into(), name.clone().into());
                base.insert("file".into(), self.ctx.rel(t.callee_file).into());
                base.insert("line".into(), t.obj.get("line").cloned().unwrap_or(Value::Null));
                let stub = |mut base: Obj, id: String, flag: &str| {
                    base.insert("id".into(), id.into());
                    base.insert("steps".into(), Value::Array(Vec::new()));
                    base.insert(flag.into(), true.into());
                    Value::Object(base)
                };
                if lc.stack.contains(&func) {
                    ic.count += 1;
                    let id = id_for(lc, "call", &name);
                    out.push(stub(base, id, "recursive"));
                    continue;
                }
                if lc.depth >= LOGIC_CALL_DEPTH {
                    if self.has_effect(func, &mut Vec::new())? {
                        ic.count += 1;
                        let id = id_for(lc, "call", &name);
                        out.push(stub(base, id, "truncated"));
                    }
                    continue;
                }
                let id = id_for(lc, "call", &name);
                let summary = self.summary_of(func)?;
                let mut stack = lc.stack.clone();
                stack.push(func);
                let mut next = Lc { scope: format!("{}/{id}", lc.scope), fn_sym: name, ord: HashMap::new(), depth: lc.depth + 1, stack };
                let children = self.inst_list(&summary, ic, &mut next)?;
                if children.is_empty() {
                    continue;
                }
                if children.iter().all(|c| c.get("kind").and_then(Value::as_str) == Some("input")) {
                    out.extend(children);
                    continue;
                }
                if ic.count >= LOGIC_STEPS_PER_FLOW {
                    ic.truncated = true;
                    break;
                }
                ic.count += 1;
                base.insert("id".into(), id.into());
                base.insert("steps".into(), children.into());
                out.push(base.into());
                continue;
            }
            let id = id_for(lc, t.kind, &Self::target_of(t));
            let mut step = t.obj.clone();
            step.shift_remove("_extra");
            step.shift_remove("_exitStep");
            ic.count += 1;
            if t.inexact() {
                ic.inexact = true;
            }
            match t.kind {
                "input" => {
                    let place = str_of(&t.obj, "place");
                    let info = ic.inputs.get(place);
                    let schema = info.and_then(|i| i.0.clone()).filter(|s| !s.is_empty());
                    let fields = info.and_then(|i| i.1);
                    let label = match &schema {
                        Some(s) => format!("{place} {s}"),
                        None => place.to_owned(),
                    };
                    step.insert("id".into(), id.into());
                    step.insert("label".into(), cut(&label, LOGIC_LABEL).into());
                    if let Some(s) = schema {
                        step.insert("schemaRef".into(), s.into());
                    }
                    if let Some(n) = fields {
                        step.insert("fieldCount".into(), n.into());
                    }
                }
                "respond" => {
                    let statuses = t.obj.get("statuses").and_then(Value::as_array);
                    let schema = statuses.and_then(|a| a.iter().filter_map(Value::as_f64).find_map(|s| ic.outputs.iter().rev().find(|o| o.0 == s))).map(|o| o.1.clone());
                    step.insert("id".into(), id.into());
                    if let Some(s) = schema {
                        step.insert("schemaRef".into(), s.into());
                    }
                }
                "branch" => {
                    let then = self.inst_list(&t.then, ic, lc)?;
                    let els = match &t.els {
                        Some(e) => Some(self.inst_list(e, ic, lc)?),
                        None => None,
                    };
                    if !t.extra.is_empty() {
                        ic.extra.insert(id.clone(), t.extra.clone());
                    }
                    let had_content = !t.then.is_empty() || t.els.as_ref().is_some_and(|e| !e.is_empty());
                    let els = els.filter(|e| !e.is_empty());
                    if then.is_empty() && els.is_none() && !t.obj.contains_key("exit") && had_content {
                        ic.count -= 1;
                        continue;
                    }
                    step.insert("id".into(), id.into());
                    step.insert("then".into(), then.into());
                    match els {
                        Some(e) => {
                            step.insert("else".into(), e.into());
                        }
                        // the original leaves the unexpanded template in `else`
                        None => {
                            if let Some(raw) = &t.els {
                                step.insert("else".into(), raw.iter().map(|x| self.raw_value(x, 0)).collect::<Vec<_>>().into());
                                self.unserialisable = true;
                            }
                        }
                    }
                }
                "tx" => {
                    let steps = self.inst_list(&t.steps, ic, lc)?;
                    if steps.is_empty() {
                        ic.count -= 1;
                        continue;
                    }
                    step.insert("id".into(), id.into());
                    step.insert("steps".into(), steps.into());
                }
                _ => {
                    step.insert("id".into(), id.into());
                }
            }
            out.push(step.into());
        }
        Ok(out)
    }

    /// A template as it stands, without the parts JSON cannot hold.
    fn raw_value(&self, t: &Tpl, depth: u32) -> Value {
        let mut o = t.obj.clone();
        o.shift_remove("fn");
        o.shift_remove("_exitStep");
        if depth < 12 {
            let list = |l: &[Rc<Tpl>]| Value::Array(l.iter().take(LOGIC_STEPS_PER_FLOW).map(|x| self.raw_value(x, depth + 1)).collect());
            if t.kind == "branch" {
                o.insert("then".into(), list(&t.then));
                if let Some(e) = &t.els {
                    o.insert("else".into(), list(e));
                }
            }
            if t.kind == "tx" {
                o.insert("steps".into(), list(&t.steps));
            }
        }
        o.into()
    }
}

fn has_step_of_kind(steps: &[Rc<Tpl>]) -> bool {
    steps.iter().any(|s| matches!(s.kind, "respond" | "throw") || has_step_of_kind(&s.steps) || has_step_of_kind(&s.then) || s.els.as_deref().is_some_and(has_step_of_kind))
}

fn refile(t: &mut Rc<Tpl>, file: &str) {
    let Some(t) = Rc::get_mut(t) else { return };
    if let Some(Value::Array(ev)) = t.obj.get_mut("evidence")
        && let Some(Value::Object(e)) = ev.first_mut()
    {
        e.insert("file".into(), file.into());
    }
    t.steps.iter_mut().chain(&mut t.then).chain(t.els.iter_mut().flatten()).for_each(|c| refile(c, file));
}

fn children<'v>(s: &'v Obj, key: &str) -> &'v [Value] {
    s.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn walk_final<'v>(steps: &'v [Value], visit: &mut impl FnMut(&'v Obj)) {
    for s in steps.iter().filter_map(Value::as_object) {
        visit(s);
        match str_of(s, "kind") {
            "call" | "tx" => walk_final(children(s, "steps"), visit),
            "branch" => {
                walk_final(children(s, "then"), visit);
                walk_final(children(s, "else"), visit);
            }
            _ => {}
        }
    }
}

/// Input steps once per place (document order); calls that held only duplicates are dropped.
fn dedupe(list: Vec<Value>, seen: &mut HashSet<String>) -> Vec<Value> {
    let mut res = Vec::new();
    for v in list {
        let Value::Object(mut s) = v else { continue };
        let take = |s: &mut Obj, k: &str| match s.get_mut(k).map(Value::take) {
            Some(Value::Array(a)) => a,
            _ => Vec::new(),
        };
        match str_of(&s, "kind") {
            "input" => {
                if !seen.insert(str_of(&s, "place").to_owned()) {
                    continue;
                }
            }
            "call" | "tx" => {
                let kept = s.contains_key("recursive") || s.contains_key("truncated");
                let call = str_of(&s, "kind") == "call";
                let steps = take(&mut s, "steps");
                let inner = dedupe(steps, seen);
                if inner.is_empty() && !(call && kept) {
                    continue;
                }
                s.insert("steps".into(), inner.into());
            }
            "branch" => {
                let then = take(&mut s, "then");
                let then = dedupe(then, seen);
                s.insert("then".into(), then.into());
                if s.contains_key("else") {
                    // an `else` that ends up empty keeps what it had
                    let original = s.get("else").cloned();
                    let els = take(&mut s, "else");
                    let els = dedupe(els, seen);
                    let value = if els.is_empty() { original.unwrap_or(Value::Null) } else { els.into() };
                    s.insert("else".into(), value);
                }
            }
            _ => {}
        }
        res.push(Value::Object(s));
    }
    res
}

fn assemble_flow(key: &str, entry: Obj, steps: Vec<Value>, ic: &Ic) -> Obj {
    let steps = dedupe(steps, &mut HashSet::new());
    let mut outcomes: Vec<Obj> = Vec::new();
    let mut inexact = ic.inexact;
    walk_final(&steps, &mut |s| {
        let id = s.get("id").cloned();
        let mut push = |status: Value, code: Option<&Value>, error: bool| {
            let code = code.filter(|c| c.as_str().is_some_and(|c| !c.is_empty()));
            let same = |p: &Obj| p.get("status") == Some(&status) && p.get("code") == code && p.get("stepId") == id.as_ref();
            if outcomes.len() < 60 && !outcomes.iter().any(same) {
                let mut o = obj! { "status": status.clone() };
                if let Some(c) = code {
                    o.insert("code".into(), c.clone());
                }
                if let Some(id) = &id {
                    o.insert("stepId".into(), id.clone());
                }
                o.insert("error".into(), error.into());
                outcomes.push(o);
            }
        };
        let kind = str_of(s, "kind");
        let exit = s.get("exit").and_then(Value::as_object);
        let status_of = |e: &Obj| e.get("status").cloned().unwrap_or(Value::Null);
        match (kind, exit) {
            ("respond", _) => {
                for status in children(s, "statuses") {
                    push(status.clone(), None, status.as_f64().is_some_and(|x| x >= 400.0));
                }
            }
            ("throw", Some(e)) => push(status_of(e), e.get("code"), true),
            ("branch", Some(e)) => {
                push(status_of(e), e.get("code"), true);
                for extra in id.as_ref().and_then(Value::as_str).and_then(|i| ic.extra.get(i)).map_or(&[] as &[Value], Vec::as_slice) {
                    push(extra.clone(), None, extra.as_f64().is_some_and(|x| x >= 400.0));
                }
            }
            _ => {}
        }
    });
    walk_final(&steps, &mut |s| inexact |= str_of(s, "confidence") == "inexact");
    obj! { "key": key, "entry": entry, "steps": steps, "outcomes": outcomes, "truncated": ic.truncated, "inexact": inexact }
}

fn details_list<'v>(details: Option<&'v Obj>, key: &str) -> &'v [Value] {
    details.and_then(|d| d.get(key)).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

impl Extractor<'_, '_> {
    fn endpoint_flow(&mut self, endpoint: &Obj, handler: NodeRef, out: &mut FlowExtraction) -> Result<Obj, String> {
        let key = str_of(endpoint, "key");
        let details = endpoint.get("details").and_then(Value::as_object);
        let mut ic = Ic::default();
        for i in details_list(details, "inputs").iter().filter_map(Value::as_object) {
            let schema = i.get("schemaRef").and_then(Value::as_str).map(str::to_owned);
            let fields = i.get("fields").and_then(Value::as_array).map(Vec::len);
            ic.inputs.insert(str_of(i, "in").to_owned(), (schema, fields));
        }
        for o in details_list(details, "outputs").iter().filter_map(Value::as_object) {
            if let (Some(status), Some(schema)) = (o.get("status").and_then(Value::as_f64), o.get("schemaRef").and_then(Value::as_str).filter(|s| !s.is_empty())) {
                ic.outputs.push((status, schema.to_owned()));
            }
        }
        out.handler_files.insert(key.to_owned(), self.ctx.rel(handler.f));
        let mut lc = Lc { scope: key.to_owned(), fn_sym: self.fn_symbol(handler), ord: HashMap::new(), depth: 0, stack: vec![handler] };
        let evidence: Vec<Value> = details_first_evidence(endpoint);

        let mut mw_steps: Vec<Value> = Vec::new();
        let mut ord: HashMap<String, usize> = HashMap::new();
        for name in details_list(details, "middleware").iter().filter_map(Value::as_str) {
            if matches!(name, "zValidator" | "validator" | "sValidator" | "vValidator" | "tbValidator" | "arktypeValidator") {
                continue;
            }
            if ic.count >= LOGIC_STEPS_PER_FLOW {
                ic.truncated = true;
                break;
            }
            let info = self.middleware_info(name, handler, handler.f);
            let slot = ord.entry(name.to_owned()).or_insert(0);
            let o = *slot;
            *slot += 1;
            ic.count += 1;
            let ev: Vec<Value> = match info.file {
                Some(f) => vec![json!({ "file": self.ctx.rel(f), "line": info.line })],
                None => evidence.clone(),
            };
            let mut step = obj! { "id": id_of_key(&format!("{key}|middleware|{name}|{o}")), "kind": "middleware", "label": cut(name, LOGIC_LABEL), "evidence": ev, "name": js::take(name, 120) };
            if let Some(a) = info.args {
                step.insert("args".into(), a.into());
            }
            step.insert("role".into(), info.role.into());
            if !info.exits.is_empty() {
                step.insert("exits".into(), info.exits.into());
            }
            step.insert("confidence".into(), if info.resolved { "exact" } else { "inexact" }.into());
            mw_steps.push(step.into());
        }

        let summary = self.summary_of(handler)?;
        let body = self.inst_list(&summary, &mut ic, &mut lc)?;
        // validated inputs the handler never reads by name come first, as the validator ran first
        let mut present: HashSet<String> = HashSet::new();
        walk_final(&mw_steps, &mut |s| {
            if str_of(s, "kind") == "input" {
                present.insert(str_of(s, "place").to_owned());
            }
        });
        walk_final(&body, &mut |s| {
            if str_of(s, "kind") == "input" {
                present.insert(str_of(s, "place").to_owned());
            }
        });
        let mut prefix: Vec<Value> = Vec::new();
        for i in details_list(details, "inputs").iter().filter_map(Value::as_object) {
            let place = str_of(i, "in");
            let schema = i.get("schemaRef").and_then(Value::as_str).filter(|s| !s.is_empty());
            let inexact = i.get("inexact").and_then(Value::as_bool) == Some(true);
            if present.contains(place) || !(schema.is_some() || inexact) {
                continue;
            }
            if ic.count >= LOGIC_STEPS_PER_FLOW {
                ic.truncated = true;
                break;
            }
            ic.count += 1;
            let label = match schema {
                Some(s) => format!("{place} {s}"),
                None => place.to_owned(),
            };
            let mut step = obj! { "id": id_of_key(&format!("{key}|input|{place}|0")), "kind": "input", "label": cut(&label, LOGIC_LABEL), "place": place };
            if let Some(s) = schema {
                step.insert("schemaRef".into(), s.into());
            }
            if let Some(f) = i.get("fields").and_then(Value::as_array) {
                step.insert("fieldCount".into(), f.len().into());
            }
            step.insert("evidence".into(), evidence.clone().into());
            step.insert("confidence".into(), if inexact { "inexact" } else { "exact" }.into());
            prefix.push(step.into());
        }
        let mut steps = mw_steps;
        steps.extend(prefix);
        steps.extend(body);
        Ok(assemble_flow(key, obj! { "kind": "endpoint", "endpoint": key }, steps, &ic))
    }
}

/// `endpoint.evidence.slice(0, 1)`
fn details_first_evidence(endpoint: &Obj) -> Vec<Value> {
    endpoint.get("evidence").and_then(Value::as_array).and_then(|a| a.first()).cloned().into_iter().collect()
}

pub fn extract_flows(ctx: &Ctx, endpoints: &[Obj], tables: &[TableInfo], expired: &dyn Fn() -> bool) -> FlowExtraction {
    let mut x = Extractor {
        ctx,
        db: DbClassifier::new(tables),
        expired,
        summaries: HashMap::new(),
        effect_memo: HashMap::new(),
        mw_cache: HashMap::new(),
        fn_count: 0,
        fn_exhausted: false,
        serial: 0,
        building: 0,
        unserialisable: false,
    };
    let mut out = FlowExtraction::default();
    for endpoint in endpoints {
        if str_of(endpoint, "kind") != "endpoint" {
            continue;
        }
        if expired() {
            out.truncated = true;
            break;
        }
        let handler = ctx.handlers.borrow().get(str_of(endpoint, "key")).and_then(|l| l.last()).copied();
        // a branch of a hand-written dispatcher has no function of its own to summarise
        let Some(handler) = handler.filter(|h| h.body.is_none()) else { continue };
        let before = x.unserialisable;
        x.unserialisable = false;
        let flow = x.endpoint_flow(endpoint, handler.func, &mut out);
        let kept = x.unserialisable;
        x.unserialisable = before;
        match flow {
            Ok(mut flow) => {
                x.unserialisable |= kept;
                if x.fn_exhausted {
                    flow.insert("truncated".into(), true.into());
                }
                out.flows.push(flow);
            }
            Err(message) => {
                let file = endpoint.get("evidence").and_then(|e| e.get(0)).and_then(|e| e.get("file")).and_then(Value::as_str);
                ctx.warn(&format!("{}: flow not extracted ({message})", file.unwrap_or(str_of(endpoint, "key"))));
            }
        }
    }
    if x.fn_exhausted {
        out.truncated = true;
        ctx.warn(&format!("Truncated: more than {LOGIC_FN_BUDGET} functions to summarise, later flows are partial"));
    }

    // ---- consumer flows (queue workers) ----
    let mut done: HashSet<String> = HashSet::new();
    for c in flow_queue::scan_consumers(ctx) {
        out.consumers.push(ConsumerFlowInfo {
            queue: c.q.queue.clone(),
            queue_kind: c.q.queue_kind,
            name: c.q.name.clone(),
            file: ctx.rel(c.node.f),
            line: ctx.sf(c.node).line_of(c.node.n),
            fn_file: c.func.map(|f| ctx.rel(f.f)),
        });
        let key = format!("worker:{}", c.q.queue);
        let Some(func) = c.func else { continue };
        if done.contains(&key) || expired() {
            continue;
        }
        done.insert(key.clone());
        let mut ic = Ic::default();
        let mut lc = Lc { scope: key.clone(), fn_sym: x.fn_symbol(func), ord: HashMap::new(), depth: 0, stack: vec![func] };
        // a consumer flow is a bonus: never fatal
        let Ok(steps) = x.summary_of(func).and_then(|s| x.inst_list(&s, &mut ic, &mut lc)) else { continue };
        let steps = steps.into_iter().filter(|s| !matches!(s.get("kind").and_then(Value::as_str), Some("input" | "respond"))).collect();
        out.flows.push(assemble_flow(&key, obj! { "kind": "consumer", "queue": c.q.queue.clone() }, steps, &ic));
    }
    out.unserialisable = x.unserialisable;
    out
}
