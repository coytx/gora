//! `extract/flow-queue.ts`: queues and events (BullMQ, pg-boss, kafkajs, amqplib, EventEmitter-like). The name must be
//! a constant string, otherwise nothing is reported (a warning is kept).
use super::types::{Ctx, NodeRef};
use crate::ast::{K, SourceFile};
use crate::js;
use crate::jsre;
use crate::keys::queue_key;

#[derive(Clone)]
pub struct QueueRef {
    pub queue: String,
    pub name: String,
    pub queue_kind: &'static str,
    pub label: String,
}

pub struct ConsumerRef {
    pub q: QueueRef,
    pub node: NodeRef,
    pub func: Option<NodeRef>,
}

/// What an identifier was initialised with: a constructor and its arguments, or a method call.
#[derive(Default)]
struct Origin {
    ctor: Option<String>,
    args: Vec<NodeRef>,
    call_name: Option<String>,
}

fn origin_of(ctx: &Ctx, expr: NodeRef, depth: u32) -> Option<Origin> {
    if depth > 3 {
        return None;
    }
    let sf = ctx.sf(expr);
    let e = sf.unwrap_expr(expr.n);
    match sf.kind(e) {
        K::New => {
            let c = sf.unwrap_expr(sf.expr(e)?);
            let name = member_or_ident(sf, c);
            (!name.is_empty()).then(|| Origin { ctor: Some(name.to_owned()), args: sf.args(e).into_iter().map(|a| expr.at(a)).collect(), call_name: None })
        }
        K::Ident => origin_of(ctx, ctx.project.resolve_ident(expr.at(e), sf.text_of(e))?.init?, depth + 1),
        K::Call => {
            let callee = sf.unwrap_expr(sf.expr(e)?);
            match sf.kind(callee) {
                K::PropAccess => Some(Origin { call_name: sf.name(callee).map(|n| sf.text_of(n).to_owned()), ..Origin::default() }),
                K::Ident => {
                    if sf.text_of(callee) == "mitt" {
                        return Some(Origin { ctor: Some("mitt".into()), ..Origin::default() });
                    }
                    let func = ctx.project.resolve_ident(expr.at(callee), sf.text_of(callee))?.func?;
                    let fsf = ctx.sf(func);
                    let body = fsf.body(func.n)?;
                    let ret = if fsf.kind(body) == K::Block { fsf.statements(body).filter(|&s| fsf.kind(s) == K::Return).find_map(|s| fsf.expr(s))? } else { body };
                    origin_of(ctx, func.at(ret), depth + 1)
                }
                _ => None,
            }
        }
        _ => None,
    }
}

fn member_or_ident(sf: &SourceFile, n: u32) -> &str {
    match sf.kind(n) {
        K::Ident => sf.text_of(n),
        K::PropAccess => sf.name(n).map_or("", |x| sf.text_of(x)),
        _ => "",
    }
}

fn mk(name: String, queue_kind: &'static str, verb: &str) -> QueueRef {
    QueueRef { queue: queue_key(&name), label: js::take(&format!("{verb} {name}"), 160), name, queue_kind }
}

fn text_of_arg(ctx: &Ctx, node: Option<NodeRef>) -> Option<String> {
    ctx.project.const_string(node, 0).filter(|s| !s.is_empty())
}

fn topic_of(ctx: &Ctx, arg: Option<NodeRef>) -> Option<String> {
    let a = arg?;
    let prop = ctx.sf(a).object_prop(Some(a.n), "topic")?;
    text_of_arg(ctx, Some(a.at(prop)))
}

/// The publish, or a warning when the name is not a constant.
fn named(ctx: &Ctx, call: NodeRef, name: Option<String>, kind: &'static str, what: &str) -> Option<QueueRef> {
    if let Some(name) = name {
        return Some(mk(name, kind, "publish"));
    }
    ctx.warn(&format!("{}:{}: {what} is not a constant, the publish is not shown", ctx.rel(call.f), ctx.sf(call).line_of(call.n)));
    None
}

/// A publish call: `q.add(..)` (BullMQ), `boss.send('n')`, `producer.send({topic})`, `ch.sendToQueue('q')`,
/// `ch.publish(ex, key)`, `emitter.emit('e')`.
pub fn publish(ctx: &Ctx, call: NodeRef) -> Option<QueueRef> {
    let sf = ctx.sf(call);
    let callee = sf.unwrap_expr(sf.expr(call.n)?);
    if sf.kind(callee) != K::PropAccess {
        return None;
    }
    let method = sf.text_of(sf.name(callee)?);
    let arg = |i: usize| sf.arg(call.n, i).map(|a| call.at(a));
    let root = sf.unwrap_expr(sf.expr(callee)?);
    if method == "sendToQueue" {
        return named(ctx, call, text_of_arg(ctx, arg(0)), "queue", "queue name");
    }
    if method == "publish" && arg(1).is_some() {
        let key = text_of_arg(ctx, arg(1)).or_else(|| text_of_arg(ctx, arg(0)));
        let origin = origin_of(ctx, call.at(root), 0);
        if let Some(key) = key
            && origin.and_then(|o| o.ctor).is_none_or(|c| !c.contains("Boss"))
        {
            return Some(mk(key, "queue", "publish"));
        }
    }
    if !matches!(method, "add" | "addBulk" | "send" | "publish" | "emit") || !matches!(sf.kind(root), K::Ident | K::PropAccess) {
        return None;
    }
    let origin = origin_of(ctx, call.at(root), 0)?;
    let ctor = origin.ctor.as_deref();
    if ctor == Some("Queue") && matches!(method, "add" | "addBulk") {
        return named(ctx, call, text_of_arg(ctx, origin.args.first().copied()), "queue", "queue name");
    }
    if ctor == Some("PgBoss") && matches!(method, "send" | "publish") {
        return named(ctx, call, text_of_arg(ctx, arg(0)), "queue", "queue name");
    }
    if method == "send" && origin.call_name.as_deref() == Some("producer") {
        return named(ctx, call, topic_of(ctx, arg(0)), "topic", "kafka topic");
    }
    if method == "emit" && matches!(ctor, Some("EventEmitter" | "mitt")) {
        return text_of_arg(ctx, arg(0)).map(|n| mk(n, "event", "emit"));
    }
    None
}

fn fn_of(ctx: &Ctx, arg: Option<NodeRef>) -> Option<NodeRef> {
    let a = arg?;
    let sf = ctx.sf(a);
    if let Some(direct) = sf.fn_of_expr(Some(a.n)) {
        return Some(a.at(direct));
    }
    let e = sf.unwrap_expr(a.n);
    ctx.project.resolve_ident(a.at(e), sf.ident_text(e)?)?.func
}

/// A consumer registration: `new Worker('n', fn)`, `boss.work('n', fn)`, `ch.consume('q', fn)`, `emitter.on('e', fn)`,
/// kafka `subscribe({topic})`.
pub fn consumer(ctx: &Ctx, node: NodeRef) -> Option<ConsumerRef> {
    let sf = ctx.sf(node);
    let args: Vec<NodeRef> = sf.args(node.n).into_iter().map(|a| node.at(a)).collect();
    let arg = |i: usize| args.get(i).copied();
    let callee = sf.unwrap_expr(sf.expr(node.n)?);
    let made = |name: String, kind: &'static str, func: Option<NodeRef>| Some(ConsumerRef { q: mk(name, kind, "consume"), node, func });
    if sf.kind(node.n) == K::New {
        if sf.ident_text(callee) != Some("Worker") || args.is_empty() {
            return None;
        }
        return made(text_of_arg(ctx, arg(0))?, "queue", fn_of(ctx, arg(1)));
    }
    if sf.kind(callee) != K::PropAccess {
        return None;
    }
    let method = sf.text_of(sf.name(callee)?);
    let root = node.at(sf.unwrap_expr(sf.expr(callee)?));
    let two = args.len() >= 2;
    if method == "work" && two {
        let origin = origin_of(ctx, root, 0);
        if let Some(name) = text_of_arg(ctx, arg(0))
            && origin.and_then(|o| o.ctor).as_deref() == Some("PgBoss")
        {
            return made(name, "queue", fn_of(ctx, args.last().copied()));
        }
    }
    if method == "consume"
        && two
        && let Some(name) = text_of_arg(ctx, arg(0))
    {
        return made(name, "queue", fn_of(ctx, arg(1)));
    }
    if method == "on" && two {
        let origin = origin_of(ctx, root, 0);
        if let Some(name) = text_of_arg(ctx, arg(0))
            && matches!(origin.and_then(|o| o.ctor).as_deref(), Some("EventEmitter" | "mitt"))
        {
            return made(name, "event", fn_of(ctx, arg(1)));
        }
    }
    if method == "subscribe"
        && let Some(topic) = topic_of(ctx, arg(0))
    {
        return made(topic, "topic", None);
    }
    None
}

/// Every consumer registration in the project (files without queue words are skipped).
pub fn scan_consumers(ctx: &Ctx) -> Vec<ConsumerRef> {
    let mut out = Vec::new();
    for f in ctx.project.file_ids() {
        if (ctx.expired)() {
            break;
        }
        let sf = ctx.project.sf(f);
        if !jsre!(r"\b(EventEmitter|mitt|Worker|PgBoss)\b|\.consume\(|\.subscribe\(").is_match(&sf.text) {
            continue;
        }
        for n in sf.descendants(0) {
            if matches!(sf.kind(n), K::Call | K::New) {
                out.extend(consumer(ctx, NodeRef { f, n }));
            }
        }
    }
    out
}
