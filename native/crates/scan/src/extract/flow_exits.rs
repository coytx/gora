//! `extract/flow-exits.ts`: terminal outcomes of a handler path. `return c.json(x, N)` style responses and thrown
//! errors, with the status of an error class resolved statically.
use super::types::{Ctx, NodeRef};
use crate::ast::{F, K, MODIFIERS, SourceFile};
use crate::js::{self, Obj};
use crate::{jsre, obj};
use serde_json::Value;
use std::collections::HashSet;

pub struct Responded {
    pub statuses: Vec<f64>,
    /// A status argument was present but could not be evaluated.
    pub unknown: bool,
}

/// Every number a status expression can take (a ternary has several).
pub fn statuses_of(ctx: &Ctx, node: Option<NodeRef>, depth: u32) -> Vec<f64> {
    let mut out = Vec::new();
    collect_statuses(ctx, node, depth, &mut out);
    out
}

fn collect_statuses(ctx: &Ctx, node: Option<NodeRef>, depth: u32, out: &mut Vec<f64>) {
    let Some(node) = node.filter(|_| depth <= 4) else { return };
    let sf = ctx.sf(node);
    let n = sf.unwrap_expr(node.n);
    let at = |x: Option<u32>| x.map(|x| node.at(x));
    match sf.kind(n) {
        K::Conditional => {
            collect_statuses(ctx, at(sf.field(n, F::Then)), depth + 1, out);
            collect_statuses(ctx, at(sf.field(n, F::Else)), depth + 1, out);
        }
        K::Object => collect_statuses(ctx, at(sf.object_prop(Some(n), "status")), depth + 1, out),
        _ => out.extend(ctx.project.const_number(Some(node.at(n)), 0)),
    }
}

/// `X.json(...)` / `X.text(...)` / `X.notFound()` ... where X is one of the context names.
pub fn respond_of(ctx: &Ctx, expr: Option<NodeRef>, ctx_names: &HashSet<String>, pending: Option<f64>) -> Option<Responded> {
    let expr = expr?;
    let sf = ctx.sf(expr);
    let e = sf.unwrap_expr(expr.n);
    if sf.kind(e) != K::Call {
        return None;
    }
    let callee = sf.unwrap_expr(sf.expr(e)?);
    if sf.kind(callee) != K::PropAccess {
        return None;
    }
    let name = sf.text_of(sf.name(callee)?);
    if !matches!(name, "json" | "text" | "html" | "body" | "newResponse" | "redirect" | "notFound") {
        return None;
    }
    let recv = sf.unwrap_expr(sf.expr(callee)?);
    if !sf.ident_text(recv).is_some_and(|r| ctx_names.contains(r)) {
        return None;
    }
    if name == "notFound" {
        return Some(Responded { statuses: vec![404.0], unknown: false });
    }
    let arg = sf.arg(e, 1);
    let Some(arg) = arg else {
        let status = if name == "redirect" { 302.0 } else { pending.unwrap_or(200.0) };
        return Some(Responded { statuses: vec![status], unknown: false });
    };
    let statuses = statuses_of(ctx, Some(expr.at(arg)), 0);
    let unknown = statuses.is_empty();
    Some(Responded { statuses, unknown })
}

fn first_string(ctx: &Ctx, args: &[NodeRef], index: usize) -> Option<String> {
    ctx.project.const_string(Some(*args.get(index)?), 0)
}

fn is_status_name(n: &str) -> bool {
    jsre!("^(status|statusCode|httpStatus|httpCode)$").is_match(n)
}

/// A number, unknown, or nullish (the next `??` operand applies).
#[derive(Clone, Copy)]
enum Eval {
    Num(f64),
    Unknown,
    Nullish,
}

fn known(v: Option<f64>) -> Eval {
    v.map_or(Eval::Unknown, Eval::Num)
}

fn eval_status(ctx: &Ctx, node: Option<NodeRef>, depth: u32, params: &[String], args: &[NodeRef]) -> Eval {
    let Some(node) = node.filter(|_| depth <= 5) else { return Eval::Unknown };
    let sf = ctx.sf(node);
    let n = sf.unwrap_expr(node.n);
    let constant = |x: NodeRef| known(ctx.project.const_number(Some(x), 0));
    match sf.kind(n) {
        K::Num => Eval::Num(js::js_number_str(sf.text_of(n))),
        K::Binary if matches!(sf.node(n).op, "??" | "||") => match eval_status(ctx, sf.field(n, F::Left).map(|x| node.at(x)), depth + 1, params, args) {
            Eval::Nullish => eval_status(ctx, sf.field(n, F::Right).map(|x| node.at(x)), depth + 1, params, args),
            left => left,
        },
        K::Ident => match params.iter().position(|p| p == sf.text_of(n)) {
            Some(i) => args.get(i).map_or(Eval::Nullish, |&a| constant(a)),
            None => constant(node.at(n)),
        },
        K::ElemAccess => {
            let Some(key) = sf.field(n, F::Arg).map(|k| sf.unwrap_expr(k)) else { return Eval::Unknown };
            let registry = sf.expr(n).and_then(|e| ctx.project.resolve_expr(node.at(e))).and_then(|d| d.init);
            let Some(init) = registry else { return Eval::Unknown };
            let osf = ctx.sf(init);
            let obj = osf.unwrap_expr(init.n);
            if osf.kind(obj) != K::Object {
                return Eval::Unknown;
            }
            let code = match sf.ident_text(key).and_then(|k| params.iter().position(|p| p == k)) {
                Some(i) => first_string(ctx, args, i),
                None => ctx.project.const_string(Some(node.at(key)), 0),
            };
            let Some(code) = code else { return Eval::Unknown };
            match osf.object_prop(Some(obj), &code) {
                Some(prop) => constant(init.at(prop)),
                None => Eval::Nullish,
            }
        }
        _ => constant(node.at(n)),
    }
}

/// The status a class gives to a `new C(args)`: constructor parameters mapped to the arguments.
fn class_status(ctx: &Ctx, cls: NodeRef, args: &[NodeRef]) -> Option<f64> {
    let sf = ctx.sf(cls);
    let members: Vec<u32> = sf.fields(cls.n, F::Member).collect();
    let ctor = members.iter().copied().find(|&m| sf.kind(m) == K::Constructor);
    let params: Vec<String> = ctor.map(|c| sf.params(c).into_iter().map(|p| sf.name_ident(p).unwrap_or("").to_owned()).collect()).unwrap_or_default();
    let mut found: Option<f64> = None;
    let mut push = |e: Eval| {
        if found.is_none()
            && let Eval::Num(v) = e
        {
            found = Some(v);
        }
    };
    if let Some(ctor) = ctor {
        for n in sf.descendants(ctor) {
            if sf.kind(n) != K::Binary || sf.node(n).op != "=" {
                continue;
            }
            let Some(left) = sf.field(n, F::Left).map(|l| sf.unwrap_expr(l)) else { continue };
            if sf.kind(left) == K::PropAccess
                && sf.expr(left).is_some_and(|o| sf.kind(o) == K::This)
                && sf.name(left).is_some_and(|x| is_status_name(sf.text_of(x)))
            {
                push(eval_status(ctx, sf.field(n, F::Right).map(|x| cls.at(x)), 0, &params, args));
            }
        }
        // `constructor(public status: number, ...)`
        for (i, p) in sf.params(ctor).into_iter().enumerate() {
            if sf.name_ident(p).is_some_and(is_status_name) && sf.node(p).flags & MODIFIERS != 0 {
                push(args.get(i).map_or(Eval::Nullish, |&a| known(ctx.project.const_number(Some(a), 0))));
            }
        }
    }
    // `status = 404` field initializer
    for m in members {
        if sf.kind(m) == K::PropDecl
            && sf.name_ident(m).is_some_and(is_status_name)
            && let Some(init) = sf.init(m)
        {
            push(eval_status(ctx, Some(cls.at(init)), 0, &params, args));
        }
    }
    found
}

fn exit(status: Option<f64>, kind: &str) -> Obj {
    obj! { "status": status.map_or(Value::Null, js::num), "errorKind": kind }
}

fn add_cut(o: &mut Obj, key: &str, value: Option<String>, max: usize) {
    if let Some(v) = value.filter(|v| !v.is_empty()) {
        o.insert(key.into(), js::take(&v, max).into());
    }
}

fn callee_name(sf: &SourceFile, callee: u32) -> &str {
    match sf.kind(callee) {
        K::Ident => sf.text_of(callee),
        K::PropAccess => sf.name(callee).map_or("", |n| sf.text_of(n)),
        _ => "",
    }
}

/// The exit of `new C(args)`.
fn exit_of_new(ctx: &Ctx, node: NodeRef, args: &[NodeRef]) -> Obj {
    let sf = ctx.sf(node);
    let callee = sf.expr(node.n).map(|c| sf.unwrap_expr(c));
    let name = callee.map_or("", |c| callee_name(sf, c));
    if name == "HTTPException" {
        let status = statuses_of(ctx, args.first().copied(), 0).first().copied();
        let message = args.get(1).and_then(|o| {
            let prop = ctx.sf(*o).object_prop(Some(o.n), "message")?;
            ctx.project.const_string(Some(o.at(prop)), 0)
        });
        let mut out = exit(status, "HTTPException");
        add_cut(&mut out, "message", message, 160);
        return out;
    }
    let decl = callee.and_then(|c| match sf.ident_text(c) {
        Some(id) => ctx.project.resolve_ident(node.at(c), id),
        None => ctx.project.resolve_expr(node.at(c)),
    });
    let Some(cls) = decl.map(|d| d.node).filter(|&n| ctx.sf(n).kind(n.n) == K::ClassDecl) else {
        let mut out = exit(None, "unknown");
        add_cut(&mut out, "message", first_string(ctx, args, 0), 160);
        return out;
    };
    let code = first_string(ctx, args, 0);
    let message = first_string(ctx, args, 1);
    let mut out = exit(class_status(ctx, cls, args), "custom");
    add_cut(&mut out, "code", code, 80);
    add_cut(&mut out, "message", message, 160);
    out
}

/// The `new X(...)` a helper function returns (`conflict()`, `notFound()`).
fn returned_new(ctx: &Ctx, func: NodeRef) -> Option<NodeRef> {
    let sf = ctx.sf(func);
    let body = sf.body(func.n)?;
    let candidates: Vec<u32> = if sf.kind(body) != K::Block { vec![body] } else { sf.statements(body).filter(|&s| sf.kind(s) == K::Return).filter_map(|s| sf.expr(s)).collect() };
    candidates.into_iter().map(|c| sf.unwrap_expr(c)).find(|&e| sf.kind(e) == K::New).map(|e| func.at(e))
}

fn args_of(ctx: &Ctx, call: NodeRef) -> Vec<NodeRef> {
    ctx.sf(call).args(call.n).into_iter().map(|a| call.at(a)).collect()
}

/// The exit of a thrown expression (the operand of `throw`).
pub fn exit_of_thrown(ctx: &Ctx, expr: NodeRef) -> Obj {
    let sf = ctx.sf(expr);
    let e = sf.unwrap_expr(expr.n);
    let at = expr.at(e);
    if sf.kind(e) == K::New {
        return exit_of_new(ctx, at, &args_of(ctx, at));
    }
    if sf.kind(e) == K::Call {
        let callee = sf.expr(e).map(|c| sf.unwrap_expr(c));
        let func = callee.and_then(|c| match sf.kind(c) {
            K::Ident => ctx.project.resolve_ident(expr.at(c), sf.text_of(c)).and_then(|d| d.func),
            K::PropAccess => ctx.project.member_decl(expr.at(c)).and_then(|m| m.func),
            _ => None,
        });
        if let Some(made) = func.and_then(|f| returned_new(ctx, f)) {
            return exit_of_new(ctx, made, &args_of(ctx, made));
        }
        let mut out = exit(None, "custom");
        add_cut(&mut out, "code", first_string(ctx, &args_of(ctx, at), 0), 80);
        return out;
    }
    exit(None, "unknown")
}
