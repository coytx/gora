//! `extract/flow-db.ts`: Drizzle operations of a flow. A chain `X.<root>(...).<m>()...` is classified at its outermost
//! call; the table is found by resolving the argument, never by the name of the handle.
use super::drizzle::TableInfo;
use super::types::{Ctx, NodeRef};
use crate::ast::{Chain, ChainCall, F, K, SourceFile};
use crate::js;
use crate::jsre;
use crate::keys::table_key;
use std::collections::HashMap;

/// All nodes are in the file of the classified call.
pub struct DbDescr {
    pub op: &'static str,
    pub label: String,
    pub tables: Vec<String>,
    pub columns: Option<Vec<String>>,
    pub wheres: Vec<String>,
    pub joins: Vec<String>,
    pub raw: bool,
    pub inexact: bool,
    /// All call nodes of the chain (so inner calls are not visited again).
    pub chain: Vec<u32>,
    /// The arguments of the chain's calls that may hold nested calls worth visiting.
    pub args: Vec<u32>,
}

pub enum DbMatch {
    Step(Box<DbDescr>),
    Skip(Vec<u32>),
}

pub struct DbClassifier<'a> {
    tables: &'a [TableInfo],
    by_node: HashMap<NodeRef, usize>,
    by_ts_name: HashMap<&'a str, usize>,
    by_key: HashMap<&'a str, usize>,
}

fn step(op: &'static str, label: String, table: &str, chain: Vec<u32>, args: Vec<u32>) -> DbDescr {
    DbDescr { op, label: js::take(&label, 160), tables: vec![table.to_owned()], columns: None, wheres: Vec::new(), joins: Vec::new(), raw: false, inexact: false, chain, args }
}

fn column_name(sf: &SourceFile, e: u32) -> Option<&str> {
    let u = sf.unwrap_expr(e);
    match sf.kind(u) {
        K::PropAccess => sf.name(u).map(|n| sf.text_of(n)),
        K::Ident => Some(sf.text_of(u)),
        _ => None,
    }
}

fn keys_of_object(sf: &SourceFile, node: u32) -> Option<Vec<String>> {
    let o = sf.unwrap_expr(node);
    if sf.kind(o) != K::Object {
        return None;
    }
    let mut keys = Vec::new();
    for p in sf.properties(o) {
        let Some(name) = sf.name(p) else { continue };
        match sf.kind(p) {
            K::PropAssign | K::Method => keys.extend(sf.prop_key(name).filter(|k| !k.is_empty()).map(str::to_owned)),
            K::Shorthand => keys.push(sf.text_of(name).to_owned()),
            _ => {}
        }
    }
    keys.truncate(40);
    (!keys.is_empty()).then_some(keys)
}

impl<'a> DbClassifier<'a> {
    pub fn new(tables: &'a [TableInfo]) -> DbClassifier<'a> {
        let mut c = DbClassifier { tables, by_node: HashMap::new(), by_ts_name: HashMap::new(), by_key: HashMap::new() };
        for (i, t) in tables.iter().enumerate() {
            c.by_node.insert(t.node, i);
            c.by_ts_name.entry(t.ts_name.as_str()).or_insert(i);
            c.by_key.entry(t.key.as_str()).or_insert(i);
        }
        c
    }

    fn table_of(&self, ctx: &Ctx, expr: Option<NodeRef>) -> Option<usize> {
        self.by_node.get(&ctx.project.resolve_expr(expr?)?.node).copied()
    }

    fn warn_at(&self, ctx: &Ctx, node: NodeRef, message: &str) {
        ctx.warn(&format!("{}:{}: {message}", ctx.rel(node.f), ctx.sf(node).line_of(node.n)));
    }

    /// Column names used in comparator calls inside a where expression; `true` when it is a variable that cannot be resolved.
    fn where_columns(&self, ctx: &Ctx, expr: Option<NodeRef>, out: &mut Vec<String>) -> bool {
        let Some(expr) = expr else { return false };
        let mut root = expr;
        let before = out.len();
        let sf = ctx.sf(expr);
        let u = sf.unwrap_expr(expr.n);
        let via_variable = sf.is_ident(u);
        if via_variable {
            match ctx.project.resolve_ident(expr.at(u), sf.text_of(u)).and_then(|d| d.init) {
                Some(init) => root = init,
                None => return true,
            }
        }
        let sf = ctx.sf(root);
        if let Some(body) = sf.fn_of_expr(Some(root.n)).and_then(|f| sf.body(f)) {
            root = root.at(body);
        }
        for n in sf.descendants(root.n) {
            if out.len() >= 6 {
                break;
            }
            if sf.kind(n) != K::Call {
                continue;
            }
            let Some(callee) = sf.expr(n).map(|c| sf.unwrap_expr(c)) else { continue };
            let name = match sf.kind(callee) {
                K::Ident => sf.text_of(callee),
                K::PropAccess => sf.name(callee).map_or("", |x| sf.text_of(x)),
                _ => "",
            };
            let comparator = matches!(name, "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "like" | "ilike" | "notLike" | "notIlike" | "inArray" | "notInArray" | "isNull" | "isNotNull" | "between" | "notBetween");
            let Some(first) = sf.arg(n, 0).filter(|_| comparator) else { continue };
            if let Some(col) = column_name(sf, first).filter(|c| !c.is_empty())
                && !out.iter().any(|x| x == col)
            {
                out.push(col.to_owned());
            }
        }
        // a variable whose initializer names no column is opaque to us
        via_variable && out.len() == before
    }

    /// The static text of a raw SQL expression with `${table}` interpolations replaced by the table name.
    fn raw_text(&self, ctx: &Ctx, expr: Option<NodeRef>) -> Option<String> {
        let expr = expr?;
        let sf = ctx.sf(expr);
        let e = sf.unwrap_expr(expr.n);
        if sf.kind(e) == K::TaggedTemplate {
            let tpl = sf.body(e)?;
            if sf.kind(tpl) == K::NoSubTemplate {
                return Some(sf.text_of(tpl).to_owned());
            }
            let mut text = sf.text_of(tpl).to_owned();
            for span in sf.elements(tpl) {
                let t = self.table_of(ctx, sf.expr(span).map(|x| expr.at(x)));
                text.push_str(t.map_or(" ? ", |t| &self.tables[t].db_name));
                text.push_str(sf.text_of(span));
                if text.len() > 2_000_000 {
                    return None;
                }
            }
            return Some(text);
        }
        if sf.kind(e) == K::Call {
            let callee = sf.unwrap_expr(sf.expr(e)?);
            if sf.kind(callee) == K::PropAccess && sf.name(callee).map(|n| sf.text_of(n)) == Some("raw") {
                return ctx.project.const_string(sf.arg(e, 0).map(|a| expr.at(a)), 0);
            }
        }
        ctx.project.const_string(Some(expr.at(e)), 0)
    }

    fn describe_raw(&self, ctx: &Ctx, text: &str, node: NodeRef) -> Option<DbDescr> {
        let mut found: Vec<usize> = Vec::new();
        for m in jsre!(r#"\b(from|join|into|update|delete\s+from|truncate(?:\s+table)?)\s+"?([a-z_][\w.]*)"?"#, "i").captures_iter(text) {
            if let Some(&t) = self.by_key.get(table_key(&m[2]).as_str())
                && !found.contains(&t)
            {
                found.push(t);
            }
        }
        if found.is_empty() {
            self.warn_at(ctx, node, "raw SQL without a recognised table");
            return None;
        }
        let op = match jsre!(r"^\s*(select|insert|update|delete)\b", "i").captures(text).map(|m| m[1].to_lowercase()).as_deref() {
            Some("select") => "select",
            Some("insert") => "insert",
            Some("update") => "update",
            Some("delete") => "delete",
            _ => "raw",
        };
        let names: Vec<&str> = found.iter().map(|&t| self.tables[t].db_name.as_str()).collect();
        let label = format!("{} {}", if op == "raw" { "SQL".to_owned() } else { op.to_uppercase() }, names.join(", "));
        let mut d = step(op, label, "", vec![node.n], Vec::new());
        d.tables = found.iter().map(|&t| self.tables[t].key.clone()).collect();
        d.raw = true;
        Some(d)
    }

    /// A statement-level `sql\`...\`` (or `sql.raw(...)`); the node it was read from and the step.
    pub fn classify_raw_statement(&self, ctx: &Ctx, expr: NodeRef) -> Option<(NodeRef, DbDescr)> {
        let sf = ctx.sf(expr);
        let e = sf.unwrap_expr(expr.n);
        let is_sql_tag = sf.kind(e) == K::TaggedTemplate && sf.field(e, F::Tag).and_then(|t| sf.ident_text(t)) == Some("sql");
        let is_sql_raw = sf.kind(e) == K::Call
            && sf.expr(e).is_some_and(|c| sf.kind(c) == K::PropAccess && sf.expr(c).and_then(|o| sf.ident_text(o)) == Some("sql") && sf.name(c).map(|n| sf.text_of(n)) == Some("raw"));
        if !is_sql_tag && !is_sql_raw {
            return None;
        }
        let at = expr.at(e);
        let text = self.raw_text(ctx, Some(at))?;
        Some((at, self.describe_raw(ctx, &text, at)?))
    }

    pub fn classify(&self, ctx: &Ctx, call: NodeRef) -> Option<DbMatch> {
        let sf = ctx.sf(call);
        let Chain { base, calls } = sf.chain_of(call.n);
        let chain_nodes: Vec<u32> = calls.iter().map(|c| c.node).collect();
        let args: Vec<u32> = calls.iter().flat_map(|c| sf.args(c.node)).collect();
        let at = |n: Option<u32>| n.map(|n| call.at(n));
        let arg0 = |c: &ChainCall| sf.arg(c.node, 0);
        let found = |d: DbDescr| Some(DbMatch::Step(Box::new(d)));

        // db.query.<table>.findMany({ where, with })
        if let (Some(base), Some(first)) = (base, calls.first())
            && !first.ident
            && matches!(first.name.as_str(), "findMany" | "findFirst" | "findUnique")
        {
            let holder = sf.unwrap_expr(base);
            if sf.kind(holder) == K::PropAccess
                && let Some(q) = sf.expr(holder).map(|o| sf.unwrap_expr(o))
                && sf.kind(q) == K::PropAccess
                && sf.name(q).map(|n| sf.text_of(n)) == Some("query")
            {
                let index = *self.by_ts_name.get(sf.text_of(sf.name(holder)?))?;
                let t = &self.tables[index];
                let cfg = arg0(first);
                let mut wheres = Vec::new();
                let inexact = self.where_columns(ctx, at(sf.object_prop(cfg, "where")), &mut wheres);
                let mut joins: Vec<String> = Vec::new();
                let with = sf.object_prop(cfg, "with").map(|w| sf.unwrap_expr(w));
                if let Some(w) = with.filter(|&w| sf.kind(w) == K::Object) {
                    for p in sf.properties(w) {
                        let Some(name) = sf.name(p) else { continue };
                        let k = match sf.kind(p) {
                            K::PropAssign => sf.prop_key(name),
                            K::Shorthand => Some(sf.text_of(name)),
                            _ => None,
                        };
                        let Some(k) = k.filter(|k| !k.is_empty()) else { continue };
                        let by_key = |s: &str| self.by_key.get(table_key(s).as_str()).copied();
                        let target = self.by_ts_name.get(k).copied().or_else(|| by_key(k)).or_else(|| by_key(&format!("{k}s"))).or_else(|| k.strip_suffix('s').and_then(by_key));
                        if let Some(target) = target.filter(|&x| x != index)
                            && !joins.contains(&self.tables[target].key)
                        {
                            joins.push(self.tables[target].key.clone());
                        }
                    }
                }
                let mut d = step("query", format!("SELECT {}", t.db_name), &t.key, chain_nodes, Vec::new());
                (d.wheres, d.joins, d.inexact) = (wheres, joins, inexact);
                return found(d);
            }
        }

        let root_index = calls.iter().position(|c| !c.ident && matches!(c.name.as_str(), "select" | "selectDistinct" | "selectDistinctOn" | "insert" | "update" | "delete" | "$count" | "execute"))?;
        let root = &calls[root_index];
        let tail = &calls[root_index..];
        let named = |name: &str| tail.iter().find(|c| c.name == name);
        let joined_wheres = || {
            let mut wheres = Vec::new();
            let mut inexact = false;
            for c in tail.iter().filter(|c| c.name == "where") {
                inexact = self.where_columns(ctx, at(arg0(c)), &mut wheres) || inexact;
            }
            (wheres, inexact)
        };

        if root.name == "execute" {
            let text = self.raw_text(ctx, at(arg0(root)))?;
            return match self.describe_raw(ctx, &text, call) {
                Some(mut d) => {
                    d.chain = chain_nodes;
                    found(d)
                }
                None => Some(DbMatch::Skip(chain_nodes)),
            };
        }
        if root.name == "$count" {
            let t = &self.tables[self.table_of(ctx, at(arg0(root)))?];
            let mut wheres = Vec::new();
            let inexact = self.where_columns(ctx, at(sf.arg(root.node, 1)), &mut wheres);
            let mut d = step("select", format!("SELECT {}", t.db_name), &t.key, chain_nodes, args);
            (d.wheres, d.inexact) = (wheres, inexact);
            return found(d);
        }
        if root.name.starts_with("select") {
            let from = named("from")?;
            let first = arg0(from);
            let Some(index) = self.table_of(ctx, at(first)) else {
                if first.is_some() {
                    self.warn_at(ctx, call, "dynamic table in a select, the step is not shown");
                }
                return Some(DbMatch::Skip(chain_nodes));
            };
            let t = &self.tables[index];
            let mut joins: Vec<String> = Vec::new();
            for c in tail.iter().filter(|c| matches!(c.name.as_str(), "innerJoin" | "leftJoin" | "rightJoin" | "fullJoin" | "crossJoin")) {
                if let Some(j) = self.table_of(ctx, at(arg0(c)))
                    && j != index
                    && !joins.contains(&self.tables[j].key)
                {
                    joins.push(self.tables[j].key.clone());
                }
            }
            let (wheres, inexact) = joined_wheres();
            let mut d = step("select", format!("SELECT {}", t.db_name), &t.key, chain_nodes, args);
            (d.wheres, d.joins, d.inexact) = (wheres, joins, inexact);
            return found(d);
        }
        // insert / update / delete: the first argument is the table
        let Some(index) = self.table_of(ctx, at(arg0(root))) else {
            let looks_drizzle = (root.name == "insert" && named("values").is_some()) || (root.name == "update" && named("set").is_some());
            if looks_drizzle {
                self.warn_at(ctx, call, &format!("dynamic table in {}, the step is not shown", root.name));
                return Some(DbMatch::Skip(chain_nodes));
            }
            return None;
        };
        let t = &self.tables[index];
        let (wheres, inexact) = joined_wheres();
        // `list.update(table)` or `set.insert(table)` are not Drizzle: the builder methods must follow
        if (root.name == "update" && named("set").is_none()) || (root.name == "insert" && named("values").is_none() && named("select").is_none()) {
            return None;
        }
        let mut d = match root.name.as_str() {
            "insert" => {
                let upsert = named("onConflictDoUpdate").is_some() || named("onConflictDoNothing").is_some();
                let label = if upsert { format!("INSERT {} ON CONFLICT", t.db_name) } else { format!("INSERT {}", t.db_name) };
                let mut d = step(if upsert { "upsert" } else { "insert" }, label, &t.key, chain_nodes, args);
                d.columns = named("values").and_then(arg0).and_then(|v| keys_of_object(sf, v));
                d
            }
            "update" => {
                let mut d = step("update", format!("UPDATE {}", t.db_name), &t.key, chain_nodes, args);
                d.columns = named("set").and_then(arg0).and_then(|v| keys_of_object(sf, v));
                d
            }
            _ => step("delete", format!("DELETE {}", t.db_name), &t.key, chain_nodes, args),
        };
        (d.wheres, d.inexact) = (wheres, inexact);
        found(d)
    }
}
