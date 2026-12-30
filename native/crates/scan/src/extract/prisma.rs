//! `extract/prisma.ts`: Prisma schemas read as text. Models become tables (columns, keys, indexes, relations), enums
//! become column value lists.
use super::ordered::Ordered;
use crate::js::{self, Obj};
use crate::keys::{LIMIT_COLUMNS, LIMIT_NAME, table_key};
use crate::{jsre, obj};
use serde_json::{Value, json};

pub struct PrismaModel {
    pub model: String,
    /// The database table name (`@@map` or the model name).
    pub table: String,
    pub key: String,
    /// The name of the delegate on the client (`user`, `userProfile`).
    pub delegate: String,
}

pub fn is_prisma_file(rel: &str) -> bool {
    rel.ends_with(".prisma")
}

struct RawField {
    name: String,
    ty: String,
    list: bool,
    optional: bool,
    attrs: String,
}

struct RawBlock {
    is_enum: bool,
    name: String,
    line: usize,
    fields: Vec<RawField>,
    block_attrs: Vec<String>,
    values: Vec<String>,
}

/// `//` outside of a string
fn strip_comment(line: &str) -> &str {
    let mut in_str = false;
    let mut prev = '\0';
    let mut chars = line.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if c == '"' && prev != '\\' {
            in_str = !in_str;
        } else if !in_str && c == '/' && chars.peek().is_some_and(|x| x.1 == '/') {
            return &line[..i];
        }
        prev = c;
    }
    line
}

fn parse_blocks(text: &str) -> Vec<RawBlock> {
    let mut blocks = Vec::new();
    let mut cur: Option<RawBlock> = None;
    for (i, raw) in text.split('\n').enumerate() {
        let line = js::trim(strip_comment(raw.strip_suffix('\r').unwrap_or(raw)));
        if line.is_empty() {
            continue;
        }
        let Some(block) = cur.as_mut() else {
            let Some(m) = jsre!(r"^(model|enum|view|type)\s+([A-Za-z_]\w*)\s*\{").captures(line) else { continue };
            let kind = &m[1];
            let real = kind == "model" || kind == "enum";
            // view and type blocks are read to their end and dropped (no name)
            let mut block = RawBlock { is_enum: kind == "enum", name: if real { m[2].to_owned() } else { String::new() }, line: i + 1, fields: Vec::new(), block_attrs: Vec::new(), values: Vec::new() };
            if real && line.contains('}') {
                // a one-line block: `enum Role { USER ADMIN }`
                if block.is_enum {
                    let from = line.find('{').map_or(0, |p| p + 1);
                    let to = line.rfind('}').unwrap_or(line.len());
                    block.values.extend(line.get(from..to).unwrap_or("").split(|c: char| js::is_js_space(c) || c == ',').filter(|v| jsre!(r"^[A-Za-z_]\w*$").is_match(v)).map(str::to_owned));
                }
                blocks.push(block);
            } else {
                cur = Some(block);
            }
            continue;
        };
        if line.starts_with('}') {
            if let Some(b) = cur.take().filter(|b| !b.name.is_empty()) {
                blocks.push(b);
            }
            continue;
        }
        if block.is_enum {
            if let Some(v) = jsre!(r"^([A-Za-z_]\w*)").captures(line)
                && !line.starts_with("@@")
            {
                block.values.push(v[1].to_owned());
            }
            continue;
        }
        if line.starts_with("@@") {
            block.block_attrs.push(line.to_owned());
            continue;
        }
        if let Some(m) = jsre!(r"^([A-Za-z_]\w*)\s+([A-Za-z_]\w*(?:\([^)]*\))?)(\[\])?(\?)?\s*(.*)$").captures(line) {
            block.fields.push(RawField { name: m[1].to_owned(), ty: m[2].to_owned(), list: m.get(3).is_some(), optional: m.get(4).is_some(), attrs: m.get(5).map_or("", |x| x.as_str()).to_owned() });
        }
    }
    blocks
}

fn attr_arg<'a>(attrs: &'a str, name: &str) -> Option<&'a str> {
    let i = attrs.find(&format!("@{name}("))?;
    let mut depth = 0i64;
    for (j, c) in attrs.bytes().enumerate().skip(i + name.len() + 1) {
        if c == b'(' {
            depth += 1;
        } else if c == b')' {
            depth -= 1;
            if depth == 0 {
                return attrs.get(i + name.len() + 2..j);
            }
        }
    }
    None
}

fn quoted(s: Option<&str>) -> Option<String> {
    jsre!("\"([^\"]*)\"").captures(s?).map(|m| m[1].to_owned())
}

fn list_of(s: Option<&str>, re: &regex::Regex) -> Vec<String> {
    let Some(m) = s.and_then(|s| re.captures(s)) else { return Vec::new() };
    m[1].split(',').map(js::trim).filter(|x| !x.is_empty()).map(str::to_owned).collect()
}

fn scalar(base: &str) -> Option<&'static str> {
    Some(match base {
        "String" => "string",
        "Int" | "BigInt" | "Float" | "Decimal" => "number",
        "Boolean" => "boolean",
        "DateTime" => "timestamp",
        "Json" => "json",
        "Bytes" => "bytes",
        _ => return None,
    })
}

pub struct Prisma {
    pub items: Vec<Obj>,
    pub models: Vec<PrismaModel>,
}

/// `files`: root-relative path and text.
pub fn extract_prisma(files: &[(String, String)]) -> Prisma {
    let mut model_blocks: Vec<(&str, RawBlock)> = Vec::new();
    let mut enums: Ordered<Vec<String>> = Ordered::default();
    for (rel, text) in files {
        for b in parse_blocks(text) {
            if b.is_enum {
                enums.insert(&b.name, b.values);
            } else {
                model_blocks.push((rel, b));
            }
        }
    }
    let mut table_of: Ordered<String> = Ordered::default();
    for (_, block) in &model_blocks {
        let mapped = block.block_attrs.iter().filter_map(|a| if a.starts_with("@@map") { quoted(Some(a)) } else { None }).find(|x| !x.is_empty());
        table_of.insert(&block.name, mapped.unwrap_or_else(|| block.name.clone()));
    }
    let mut items: Vec<Obj> = Vec::new();
    let mut models = Vec::new();
    let mut keys = std::collections::HashSet::new();
    for (file, block) in &model_blocks {
        let Some(table) = table_of.get(&block.name) else { continue };
        let key = table_key(table);
        if !keys.insert(key.clone()) {
            continue;
        }
        let is_relation = |f: &RawField| table_of.contains(&f.ty);
        let mut col_name: Ordered<String> = Ordered::default();
        for f in block.fields.iter().filter(|f| !is_relation(f)) {
            col_name.insert(&f.name, quoted(attr_arg(&f.attrs, "map")).unwrap_or_else(|| f.name.clone()));
        }
        let db_col = |n: &str| col_name.get(n).cloned().unwrap_or_else(|| n.to_owned());
        // foreign key columns: field name -> "table.column"
        let mut fk_ref: Ordered<String> = Ordered::default();
        let mut relations: Vec<Value> = Vec::new();
        for f in &block.fields {
            let Some(target) = table_of.get(&f.ty) else { continue };
            let rel = attr_arg(&f.attrs, "relation");
            let fields = list_of(rel, jsre!(r"fields\s*:\s*\[([^\]]*)\]"));
            let refs = list_of(rel, jsre!(r"references\s*:\s*\[([^\]]*)\]"));
            if !fields.is_empty() {
                for (i, n) in fields.iter().enumerate() {
                    fk_ref.insert(n, format!("{target}.{}", refs.get(i).map_or("id", String::as_str)));
                }
                let via: Vec<String> = fields.iter().map(|n| db_col(n)).collect();
                relations.push(json!({ "to": target, "kind": "fk", "via": js::take(&via.join(", "), 160) }));
            } else {
                relations.push(json!({ "to": target, "kind": if f.list { "many" } else { "one" } }));
            }
        }
        let mut columns: Vec<Obj> = Vec::new();
        for f in block.fields.iter().filter(|f| !is_relation(f)) {
            let is_enum = enums.contains(&f.ty);
            let base = f.ty.split('(').next().unwrap_or("");
            let ty = if f.list {
                "array".to_owned()
            } else if is_enum {
                "enum".to_owned()
            } else {
                scalar(base).map_or_else(|| if base == "Unsupported" { "unknown".to_owned() } else { base.to_lowercase() }, str::to_owned)
            };
            let mut field = obj! { "name": js::take(&db_col(&f.name), 120), "type": ty };
            if let Some(values) = enums.get(&f.ty) {
                field.insert("enum".into(), json!(values.iter().take(50).collect::<Vec<_>>()));
            }
            if jsre!(r"@id\b").is_match(&f.attrs) {
                field.insert("primaryKey".into(), true.into());
            }
            if jsre!(r"@unique\b").is_match(&f.attrs) {
                field.insert("unique".into(), true.into());
            }
            if f.optional {
                field.insert("nullable".into(), true.into());
            }
            if f.attrs.contains("@default(") || jsre!(r"@updatedAt\b").is_match(&f.attrs) {
                field.insert("optional".into(), true.into());
            }
            if let Some(r) = fk_ref.get(&f.name) {
                field.insert("ref".into(), js::take(r, 200).into());
            }
            columns.push(field);
        }
        let mut indexes: Vec<Value> = Vec::new();
        for a in &block.block_attrs {
            let Some(m) = jsre!(r"^@@(id|unique|index)\(\s*\[([^\]]*)\]").captures(a) else { continue };
            let cols: Vec<String> = m[2].split(',').map(|x| db_col(js::trim(x).split('(').next().unwrap_or(""))).filter(|c| !c.is_empty()).collect();
            if &m[1] == "id" {
                for c in &mut columns {
                    if c.get("name").and_then(Value::as_str).is_some_and(|n| cols.iter().any(|x| x == n)) {
                        c.insert("primaryKey".into(), true.into());
                    }
                }
                continue;
            }
            let name = quoted(jsre!("(?:name|map)\\s*:\\s*\"[^\"]*\"").find(a).map(|x| x.as_str()));
            let mut index = Obj::new();
            if let Some(n) = name.filter(|n| !n.is_empty()) {
                index.insert("name".into(), js::take(&n, 160).into());
            }
            index.insert("columns".into(), json!(cols.iter().take(20).collect::<Vec<_>>()));
            if &m[1] == "unique" {
                index.insert("unique".into(), true.into());
            }
            indexes.push(index.into());
        }
        columns.truncate(LIMIT_COLUMNS);
        let mut details = obj! { "columns": columns };
        if !indexes.is_empty() {
            indexes.truncate(60);
            details.insert("indexes".into(), indexes.into());
        }
        if !relations.is_empty() {
            relations.truncate(60);
            details.insert("relations".into(), relations.into());
        }
        items.push(obj! {
            "key": key.clone(), "kind": "table", "name": js::take(table, LIMIT_NAME),
            "evidence": json!([{ "file": file, "line": block.line, "symbol": block.name }]),
            "confidence": "exact", "origin": "extractor", "details": details,
        });
        let mut chars = block.name.chars();
        let delegate = chars.next().map(|c| c.to_lowercase().chain(chars).collect()).unwrap_or_default();
        models.push(PrismaModel { model: block.name.clone(), table: table.clone(), key, delegate });
    }
    Prisma { items, models }
}
