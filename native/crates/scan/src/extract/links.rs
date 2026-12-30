//! `extract/links.ts`: "what goes where". For every endpoint handler, the Drizzle and Prisma operations, outgoing
//! HTTP/SDK calls and queue publishes reachable through function calls (depth 4).
use super::drizzle::TableInfo;
use super::flow_calls::resolve_callee;
use super::ordered::Ordered;
use super::prisma::PrismaModel;
use super::types::{Ctx, NodeRef, Warnings};
use super::{flow_external, flow_queue};
use crate::ast::K;
use crate::js::{self, Obj, str_of};
use crate::keys::{LIMIT_NAME, LOGIC_CALL_DEPTH, link_key};
use crate::obj;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

struct Links<'a, 'c> {
    ctx: &'a Ctx<'c>,
    /// The same scan with a sink for warnings: the detectors warn into the logic warnings through the flow extractor.
    quiet: &'a Ctx<'a>,
    table_by_node: HashMap<NodeRef, &'a TableInfo>,
    table_by_ts_name: HashMap<&'a str, &'a TableInfo>,
    prisma: HashMap<&'a str, &'a PrismaModel>,
    out: Ordered<Obj>,
    seen: HashSet<String>,
    visited: HashSet<NodeRef>,
    steps: usize,
}

impl<'a> Links<'a, '_> {
    fn table_of(&self, expr: Option<NodeRef>) -> Option<&'a TableInfo> {
        let d = self.ctx.project.resolve_expr(expr?)?;
        self.table_by_node.get(&d.node).copied()
    }

    fn evidence(&self, node: NodeRef) -> Value {
        json!([{ "file": self.ctx.rel(node.f), "line": self.ctx.sf(node).line_of(node.n) }])
    }

    fn add(&mut self, endpoint: &Obj, relation: &str, target_key: &str, target_name: &str, node: NodeRef) {
        if !self.seen.insert(format!("{relation}|{target_key}")) {
            return;
        }
        let from = str_of(endpoint, "key");
        let key = link_key(from, relation, target_key);
        let item = obj! {
            "key": key.clone(), "kind": "link", "name": js::take(&format!("{} {relation} {target_name}", str_of(endpoint, "name")), LIMIT_NAME),
            "evidence": self.evidence(node),
            "confidence": "exact", "origin": "extractor",
            "details": obj! { "from": from, "to": target_key, "relation": relation },
        };
        self.out.insert(&key, item);
    }

    fn node_item(&mut self, key: &str, kind: &str, name: &str, node: NodeRef, details: Obj) {
        if !self.out.contains(key) {
            let item = obj! { "key": key, "kind": kind, "name": name, "evidence": self.evidence(node), "confidence": "exact", "origin": "extractor", "details": details };
            self.out.insert(key, item);
        }
    }

    fn call(&mut self, endpoint: &Obj, call: NodeRef, depth: u32) {
        let sf = self.ctx.sf(call);
        let Some(callee) = sf.expr(call.n).map(|c| sf.unwrap_expr(c)) else { return };
        if sf.kind(callee) == K::PropAccess
            && let (Some(name), Some(object)) = (sf.name(callee), sf.expr(callee))
        {
            let name = sf.text_of(name);
            let reads = matches!(name, "findMany" | "findFirst" | "findUnique" | "findFirstOrThrow" | "findUniqueOrThrow" | "count" | "aggregate" | "groupBy");
            let writes = matches!(name, "create" | "createMany" | "createManyAndReturn" | "update" | "updateMany" | "upsert" | "delete" | "deleteMany");
            let holder = sf.unwrap_expr(object);
            if !self.prisma.is_empty() && (reads || writes) && sf.kind(holder) == K::PropAccess {
                let model = sf.name(holder).and_then(|n| self.prisma.get(sf.text_of(n))).copied();
                if let Some(m) = model {
                    self.add(endpoint, if writes { "writes" } else { "reads" }, &m.key, &m.table, call);
                }
            }
            let first = sf.arg(call.n, 0).map(|a| call.at(a));
            if matches!(name, "insert" | "update" | "delete") {
                if let Some(t) = self.table_of(first) {
                    self.add(endpoint, "writes", &t.key, &t.db_name, call);
                }
            } else if matches!(name, "from" | "innerJoin" | "leftJoin" | "rightJoin" | "fullJoin" | "crossJoin") {
                if let Some(t) = self.table_of(first) {
                    self.add(endpoint, "reads", &t.key, &t.db_name, call);
                }
            } else if matches!(name, "findMany" | "findFirst" | "findUnique") && sf.kind(holder) == K::PropAccess {
                // db.query.<table>.findMany(...)
                let q = sf.expr(holder).map(|o| sf.unwrap_expr(o));
                if q.is_some_and(|q| sf.kind(q) == K::PropAccess && sf.name(q).map(|n| sf.text_of(n)) == Some("query"))
                    && let Some(t) = sf.name(holder).and_then(|n| self.table_by_ts_name.get(sf.text_of(n))).copied()
                {
                    self.add(endpoint, "reads", &t.key, &t.db_name, call);
                }
            }
        }
        // outgoing calls and queue publishes (any callee shape)
        let e = flow_external::detect(self.quiet, call);
        if let Some(e) = &e {
            self.add(endpoint, "calls", &e.service, &e.name, call);
            let mut details = obj! { "serviceKind": e.service_kind };
            if let Some(h) = e.host.as_ref().filter(|h| !h.is_empty()) {
                details.insert("host".into(), h.as_str().into());
            }
            self.node_item(&e.service, "service", &e.name, call, details);
        }
        let q = flow_queue::publish(self.quiet, call);
        if let Some(q) = &q {
            self.add(endpoint, "publishes", &q.queue, &q.name, call);
            self.node_item(&q.queue, "queue", &q.name, call, obj! { "queueKind": q.queue_kind });
        }
        if e.is_none()
            && q.is_none()
            && depth < LOGIC_CALL_DEPTH
            && let Some(target) = resolve_callee(self.ctx, call)
        {
            self.visit(endpoint, target.func, depth + 1, None);
        }
    }

    fn visit(&mut self, endpoint: &Obj, func: NodeRef, depth: u32, only: Option<NodeRef>) {
        if !self.visited.insert(only.unwrap_or(func)) {
            return;
        }
        let sf = self.ctx.sf(func);
        let Some(body) = only.or_else(|| sf.body(func.n).map(|b| func.at(b))) else { return };
        let bsf = self.ctx.sf(body);
        for n in bsf.descendants(body.n) {
            if bsf.kind(n) != K::Call {
                continue;
            }
            self.steps += 1;
            // thousands of routes over one deep call graph are bounded by the scan's budget
            if self.steps > 20_000_000 || (self.steps.is_multiple_of(512) && (self.ctx.expired)()) {
                return;
            }
            self.call(endpoint, body.at(n), depth);
        }
    }
}

pub fn extract_links(ctx: &Ctx, endpoints: &[Obj], tables: &[TableInfo], models: &[PrismaModel]) -> Vec<Obj> {
    let sink = Warnings::default();
    let quiet = Ctx { root: ctx.root.clone(), warnings: &sink, project: ctx.project, handlers: ctx.handlers, expired: ctx.expired, package_jsons: ctx.package_jsons };
    let mut table_by_ts_name = HashMap::new();
    for t in tables {
        table_by_ts_name.entry(t.ts_name.as_str()).or_insert(t);
    }
    let mut links = Links {
        ctx,
        quiet: &quiet,
        table_by_node: tables.iter().map(|t| (t.node, t)).collect(),
        table_by_ts_name,
        prisma: models.iter().map(|m| (m.delegate.as_str(), m)).collect(),
        out: Ordered::default(),
        seen: HashSet::new(),
        visited: HashSet::new(),
        steps: 0,
    };
    for endpoint in endpoints {
        if str_of(endpoint, "kind") != "endpoint" {
            continue;
        }
        if (ctx.expired)() {
            break;
        }
        let refs = ctx.handlers.borrow().get(str_of(endpoint, "key")).cloned().unwrap_or_default();
        links.seen.clear();
        links.visited.clear();
        for r in refs {
            links.visit(endpoint, r.func, 0, r.body);
        }
    }
    // services are keyed by their own key; links by link key
    links.out.into_values()
}
