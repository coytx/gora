//! `extract/drizzle.ts`: Drizzle tables, enums, indexes and relations, read statically.
use super::types::{Ctx, Decl, NodeRef};
use crate::ast::{ChainCall, K, SourceFile};
use crate::js::{self, Obj};
use crate::keys::{self, link_key, table_key};
use crate::{jsre, obj};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub struct TableInfo {
    pub ts_name: String,
    pub db_name: String,
    pub key: String,
    /// The `VariableDeclaration`.
    pub node: NodeRef,
    /// TS property name -> column expression, in source order.
    pub props: Vec<(String, NodeRef)>,
    pub item: Obj,
}

impl TableInfo {
    pub fn prop(&self, ts_name: &str) -> Option<NodeRef> {
        self.props.iter().find(|p| p.0 == ts_name).map(|p| p.1)
    }
}

pub struct Drizzle {
    pub tables: Vec<TableInfo>,
    /// Table items followed by the `references` links.
    pub items: Vec<Obj>,
}

struct Col {
    name: String,
    field: Obj,
    ref_expr: Option<NodeRef>,
}

struct Reader<'a, 'c> {
    ctx: &'a Ctx<'c>,
    tables: Vec<TableInfo>,
    by_decl: HashMap<NodeRef, usize>,
    steps: u32,
}

/// The expression a function body returns: the body itself, or the last `return` of a block.
fn returned(sf: &SourceFile, body: u32) -> Option<u32> {
    if sf.kind(body) != K::Block {
        return Some(body);
    }
    sf.statements(body).filter(|&st| sf.kind(st) == K::Return).filter_map(|st| sf.expr(st)).last()
}

fn known_type(ctor: &str) -> Option<&'static str> {
    Some(match ctor {
        "uuid" => "uuid",
        "text" | "varchar" | "char" => "string",
        "integer" | "int" | "bigint" | "smallint" | "serial" | "bigserial" | "smallserial" => "number",
        "boolean" => "boolean",
        "timestamp" | "date" => "timestamp",
        "json" | "jsonb" => "json",
        _ => return None,
    })
}

impl Reader<'_, '_> {
    fn enum_values(&self, decl: Option<&Decl>) -> Option<Vec<String>> {
        let init = decl?.init?;
        let sf = self.ctx.sf(init);
        let e = sf.unwrap_expr(init.n);
        if sf.kind(e) != K::Call {
            return None;
        }
        let callee = sf.unwrap_expr(sf.expr(e)?);
        if !sf.ident_text(callee)?.ends_with("Enum") {
            return None;
        }
        let arr = sf.unwrap_expr(sf.arg(e, 1)?);
        if sf.kind(arr) != K::Array {
            return None;
        }
        Some(sf.elements(arr).filter_map(|x| sf.string_of(Some(x)).map(str::to_owned)).collect())
    }

    /// Reads a column expression; helpers (`createdAt()`) are expanded up to depth 2.
    fn read_column(&mut self, expr: NodeRef, ts_name: &str, depth: u32) -> Col {
        let ctx = self.ctx;
        let sf = ctx.sf(expr);
        let chain = sf.chain_of(expr.n);
        let mut modifiers: HashSet<&str> = HashSet::new();
        let mut ref_expr = None;
        let mut root: Option<&ChainCall> = None;
        for (i, c) in chain.calls.iter().enumerate() {
            if i == 0 && c.ident {
                root = Some(c);
                continue;
            }
            modifiers.insert(&c.name);
            if c.name == "references"
                && let Some(a) = sf.arg(c.node, 0)
            {
                ref_expr = Some(expr.at(a));
            }
            if c.name == "array" {
                modifiers.insert("__array");
            }
        }
        let mut db_name = ts_name.to_owned();
        let mut ty = "unknown".to_owned();
        let mut enum_vals: Option<Vec<String>> = None;
        if let Some(root) = root {
            let given = sf.string_of(sf.arg(root.node, 0));
            let ctor = root.name.as_str();
            let other = jsre!(r"^(real|doublePrecision|numeric|decimal|float|double|time|timestamptz|interval|inet|cidr|macaddr|bytea|blob|binary|varbinary|tinyint|mediumint|year|datetime|longtext|mediumtext|tinytext|point|line|vector|geometry)$");
            let use_given = |db_name: &mut String| {
                if let Some(g) = given.filter(|g| !g.is_empty()) {
                    *db_name = g.to_owned();
                }
            };
            if known_type(ctor).is_some() || other.is_match(ctor) {
                ty = known_type(ctor).unwrap_or(ctor).to_owned();
                use_given(&mut db_name);
            } else {
                let decl = ctx.project.resolve_ident(expr.at(root.node), ctor);
                if let Some(values) = self.enum_values(decl.as_ref()) {
                    ty = "enum".into();
                    enum_vals = Some(values);
                    use_given(&mut db_name);
                } else {
                    let func = decl.and_then(|d| d.func).filter(|_| depth < 2);
                    match func.and_then(|f| self.helper_column(f, ts_name, depth + 1)) {
                        Some(inner) => {
                            ty = js::str_of(&inner.field, "type").to_owned();
                            enum_vals = inner.field.get("enum").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect());
                            if inner.name != ts_name {
                                db_name = inner.name;
                            } else if let Some(g) = given {
                                db_name = g.to_owned();
                            }
                            if inner.field.get("primaryKey") == Some(&Value::Bool(true)) {
                                modifiers.insert("primaryKey");
                            }
                            if inner.field.get("unique") == Some(&Value::Bool(true)) {
                                modifiers.insert("unique");
                            }
                            if inner.field.get("optional") == Some(&Value::Bool(false)) {
                                modifiers.insert("notNull");
                            }
                            ref_expr = ref_expr.or(inner.ref_expr);
                        }
                        None => use_given(&mut db_name),
                    }
                }
            }
        }
        if modifiers.contains("__array") {
            ty = "array".into();
        }
        let mut field = obj! {"name" => js::take(&db_name, 120), "type" => ty};
        if let Some(e) = enum_vals.filter(|e| !e.is_empty()) {
            field.insert("enum".into(), Value::from(e.into_iter().take(50).collect::<Vec<_>>()));
        }
        if modifiers.contains("primaryKey") {
            field.insert("primaryKey".into(), Value::Bool(true));
        }
        if modifiers.contains("unique") {
            field.insert("unique".into(), Value::Bool(true));
        }
        if modifiers.contains("notNull") || modifiers.contains("primaryKey") {
            field.insert("optional".into(), Value::Bool(false));
        } else {
            field.insert("nullable".into(), Value::Bool(true));
        }
        Col { name: db_name, field, ref_expr }
    }

    fn helper_column(&mut self, func: NodeRef, ts_name: &str, depth: u32) -> Option<Col> {
        self.steps = self.steps.checked_sub(1)?;
        let sf = self.ctx.sf(func);
        let expr = returned(sf, sf.body(func.n)?)?;
        Some(self.read_column(func.at(expr), ts_name, depth))
    }

    /// The database name of a column property (no references read).
    fn column_db_name(&mut self, table: usize, ts_name: &str) -> String {
        match self.tables[table].prop(ts_name) {
            Some(expr) => self.read_column(expr, ts_name, 0).name,
            None => ts_name.to_owned(),
        }
    }

    fn table_of_expr(&self, expr: NodeRef) -> Option<usize> {
        let d = self.ctx.project.resolve_expr(expr)?;
        self.by_decl.get(&d.node).copied()
    }

    fn ref_target(&mut self, ref_expr: NodeRef) -> Option<(usize, String)> {
        let sf = self.ctx.sf(ref_expr);
        let func = sf.fn_of_expr(Some(ref_expr.n))?;
        let body = sf.body(func)?;
        let target = returned(sf, body).unwrap_or(body);
        let pa = sf.unwrap_expr(target);
        if sf.kind(pa) != K::PropAccess {
            return None;
        }
        let table = self.table_of_expr(ref_expr.at(sf.expr(pa)?))?;
        let column = self.column_db_name(table, sf.text_of(sf.name(pa)?));
        Some((table, column))
    }

    fn read_indexes(&self, table: usize, db_of_ts: &HashMap<String, String>) -> Vec<Value> {
        let info = &self.tables[table];
        let node = info.node;
        let sf = self.ctx.sf(node);
        let Some(decl) = sf.init(node.n).map(|i| sf.unwrap_expr(i)).filter(|&d| sf.kind(d) == K::Call) else { return Vec::new() };
        let Some(third) = sf.arg(decl, 2) else { return Vec::new() };
        let mut body = sf.fn_of_expr(Some(third)).and_then(|f| sf.body(f)).unwrap_or(third);
        if sf.kind(body) == K::Block {
            match returned(sf, body) {
                Some(b) => body = b,
                None => return Vec::new(),
            }
        }
        let root = sf.unwrap_expr(body);
        let entries: Vec<u32> = match sf.kind(root) {
            K::Array => sf.elements(root).collect(),
            K::Object => sf.properties(root).filter(|&p| sf.kind(p) == K::PropAssign).filter_map(|p| sf.init(p)).collect(),
            _ => Vec::new(),
        };
        let col_text = |a: u32| -> String {
            let e = sf.unwrap_expr(a);
            match sf.kind(e) {
                K::PropAccess => {
                    let name = sf.name(e).map_or("", |n| sf.text_of(n));
                    db_of_ts.get(name).cloned().unwrap_or_else(|| name.to_owned())
                }
                K::TaggedTemplate => js::take(&js::squash_spaces(sf.get_text(e)), 120),
                K::Str => sf.text_of(e).to_owned(),
                _ => js::take(sf.get_text(e), 120),
            }
        };
        let cols = |list: Vec<u32>| list.into_iter().map(col_text).take(20).collect::<Vec<_>>();
        let mut out = Vec::new();
        for entry in entries {
            let chain = sf.chain_of(entry);
            let Some(first) = chain.calls.first().filter(|c| c.ident) else { continue };
            if matches!(first.name.as_str(), "index" | "uniqueIndex" | "unique") {
                let on = chain.calls.iter().find(|c| c.name == "on");
                let mut index = Obj::new();
                if let Some(name) = sf.string_of(sf.arg(first.node, 0)).filter(|n| !n.is_empty()) {
                    index.insert("name".into(), Value::from(name));
                }
                index.insert("columns".into(), Value::from(cols(on.map(|c| sf.args(c.node)).unwrap_or_default())));
                if first.name != "index" {
                    index.insert("unique".into(), Value::Bool(true));
                }
                out.push(Value::Object(index));
            } else if first.name == "primaryKey" {
                let arr = sf.object_prop(sf.arg(first.node, 0), "columns").map(|c| sf.unwrap_expr(c));
                if let Some(arr) = arr.filter(|&a| sf.kind(a) == K::Array) {
                    out.push(Value::Object(obj! {"columns" => cols(sf.elements(arr).collect()), "unique" => true}));
                }
            }
        }
        out
    }
}

pub fn extract_drizzle_tables(ctx: &Ctx) -> Drizzle {
    let mut r = Reader { ctx, tables: Vec::new(), by_decl: HashMap::new(), steps: 100_000 };

    // pass 1: tables
    for file in ctx.project.file_ids() {
        if (ctx.expired)() {
            break;
        }
        let sf = ctx.project.sf(file);
        if !jsre!(r"(pgTable|sqliteTable|mysqlTable|singlestoreTable|\.table\s*\()").is_match(&sf.text) {
            continue;
        }
        for st in sf.statements(0).filter(|&st| sf.kind(st) == K::VarStmt) {
            for d in sf.fields(st, crate::ast::F::Decl) {
                let (Some(name_node), Some(init)) = (sf.name(d).filter(|&n| sf.is_ident(n)), sf.init(d)) else { continue };
                let call = sf.unwrap_expr(init);
                if sf.kind(call) != K::Call {
                    continue;
                }
                let Some(callee) = sf.expr(call).map(|c| sf.unwrap_expr(c)) else { continue };
                let is_table = sf.ident_text(callee).is_some_and(|t| matches!(t, "pgTable" | "sqliteTable" | "mysqlTable" | "singlestoreTable"))
                    || (sf.kind(callee) == K::PropAccess && sf.name(callee).map(|n| sf.text_of(n)) == Some("table") && sf.arg(call, 1).is_some());
                if !is_table {
                    continue;
                }
                let Some(name) = sf.string_of(sf.arg(call, 0)).filter(|n| !n.is_empty()) else { continue };
                let Some(cols) = sf.arg(call, 1).map(|c| sf.unwrap_expr(c)).filter(|&c| sf.kind(c) == K::Object) else { continue };
                let mut props: Vec<(String, NodeRef)> = Vec::new();
                let mut at: HashMap<String, usize> = HashMap::new();
                for p in sf.properties(cols) {
                    let Some(pname) = sf.name(p) else { continue };
                    let entry = match sf.kind(p) {
                        K::PropAssign => sf.prop_key(pname).and_then(|k| sf.init(p).map(|i| (k.to_owned(), i))),
                        K::Shorthand => Some((sf.text_of(pname).to_owned(), pname)),
                        _ => None,
                    };
                    let Some((key, value)) = entry else { continue };
                    let value = NodeRef { f: file, n: value };
                    match at.get(&key) {
                        Some(&i) => props[i].1 = value,
                        None => {
                            at.insert(key.clone(), props.len());
                            props.push((key, value));
                        }
                    }
                }
                let ts_name = sf.text_of(name_node).to_owned();
                let key = table_key(name);
                let evidence = obj! {"file" => ctx.rel(file), "line" => sf.line_of(name_node), "symbol" => ts_name.clone()};
                let item = obj! {
                    "key" => key.clone(), "kind" => "table", "name" => name, "evidence" => vec![Value::Object(evidence)],
                    "confidence" => "exact", "origin" => "extractor", "details" => Obj::new(),
                };
                let node = NodeRef { f: file, n: d };
                r.by_decl.insert(node, r.tables.len());
                r.tables.push(TableInfo { ts_name, db_name: name.to_owned(), key, node, props, item });
            }
        }
    }

    let mut processed = 0;
    let mut links: Vec<Obj> = Vec::new();
    let mut link_keys = HashSet::new();
    let mut relations_of: Vec<Vec<Value>> = vec![Vec::new(); r.tables.len()];

    // pass 2: columns, indexes, references
    for t in 0..r.tables.len() {
        if (ctx.expired)() {
            break;
        }
        let mut columns: Vec<Value> = Vec::new();
        let mut db_of_ts = HashMap::new();
        for i in 0..r.tables[t].props.len() {
            let (ts_name, expr) = r.tables[t].props[i].clone();
            let mut col = r.read_column(expr, &ts_name, 0);
            db_of_ts.insert(ts_name, col.name.clone());
            if let Some(ref_expr) = col.ref_expr
                && let Some((target, column)) = r.ref_target(ref_expr)
            {
                let (info, table) = (&r.tables[t], &r.tables[target]);
                col.field.insert("ref".into(), Value::from(format!("{}.{column}", table.db_name)));
                relations_of[t].push(Value::Object(obj! {"to" => table.db_name.clone(), "kind" => "fk", "via" => col.name.clone()}));
                let lk = link_key(&info.key, "references", &table.key);
                if link_keys.insert(lk.clone()) {
                    let name = js::take(&format!("{} references {}", info.db_name, table.db_name), keys::LIMIT_NAME);
                    let evidence = obj! {"file" => ctx.rel(info.node.f), "line" => ctx.sf(expr).line_of(expr.n), "symbol" => info.ts_name.clone()};
                    let details = obj! {"from" => info.key.clone(), "to" => table.key.clone(), "relation" => "references"};
                    links.push(obj! {
                        "key" => lk, "kind" => "link", "name" => name, "evidence" => vec![Value::Object(evidence)],
                        "confidence" => "exact", "origin" => "extractor", "details" => details,
                    });
                }
            }
            if columns.len() < keys::LIMIT_COLUMNS {
                columns.push(Value::Object(col.field));
            }
        }
        let mut indexes = r.read_indexes(t, &db_of_ts);
        let mut details = obj! {"columns" => columns};
        if !indexes.is_empty() {
            indexes.truncate(60);
            details.insert("indexes".into(), Value::from(indexes));
        }
        details.insert("relations".into(), Value::Array(Vec::new()));
        r.tables[t].item.insert("details".into(), Value::Object(details));
        processed = t + 1;
    }

    // relations(table, ({one, many}) => ({ x: one(T, ...), y: many(T) }))
    for file in ctx.project.file_ids() {
        if (ctx.expired)() {
            break;
        }
        let sf = ctx.project.sf(file);
        if !jsre!(r"\brelations\s*\(").is_match(&sf.text) {
            continue;
        }
        let at = |n: u32| NodeRef { f: file, n };
        for st in sf.statements(0).filter(|&st| sf.kind(st) == K::VarStmt) {
            for d in sf.fields(st, crate::ast::F::Decl) {
                let Some(call) = sf.init(d).map(|i| sf.unwrap_expr(i)).filter(|&c| sf.kind(c) == K::Call) else { continue };
                if sf.expr(call).map(|c| sf.unwrap_expr(c)).and_then(|c| sf.ident_text(c)) != Some("relations") {
                    continue;
                }
                let (Some(first), Some(second)) = (sf.arg(call, 0), sf.arg(call, 1)) else { continue };
                let owner = r.table_of_expr(at(first));
                let (Some(owner), Some(func)) = (owner, sf.fn_of_expr(Some(second))) else { continue };
                let Some(body) = sf.body(func) else { continue };
                let o = sf.unwrap_expr(returned(sf, body).unwrap_or(body));
                if sf.kind(o) != K::Object {
                    continue;
                }
                for p in sf.properties(o).filter(|&p| sf.kind(p) == K::PropAssign) {
                    let Some(init) = sf.init(p) else { continue };
                    let chain = sf.chain_of(init);
                    let Some(rc) = chain.calls.first().filter(|c| c.ident && (c.name == "one" || c.name == "many")) else { continue };
                    let Some(arg) = sf.arg(rc.node, 0) else { continue };
                    if let Some(target) = r.table_of_expr(at(arg))
                        && relations_of[owner].len() < 60
                    {
                        let entry = obj! {"to" => r.tables[target].db_name.clone(), "kind" => rc.name.clone()};
                        relations_of[owner].push(Value::Object(entry));
                    }
                }
            }
        }
    }
    for (t, relations) in relations_of.into_iter().enumerate() {
        let Some(Value::Object(details)) = r.tables[t].item.get_mut("details") else { continue };
        if relations.is_empty() {
            details.shift_remove("relations");
        } else {
            details.insert("relations".into(), Value::Array(relations));
        }
    }
    let mut items: Vec<Obj> = r.tables.iter().take(processed).map(|t| t.item.clone()).collect();
    items.extend(links);
    Drizzle { tables: r.tables, items }
}
