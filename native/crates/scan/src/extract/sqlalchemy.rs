//! `extract/sqlalchemy.ts`: declarative classes with `__tablename__` and `Table("name", metadata, Column(...))`.
use super::py_parse::{PyFile, match_bracket, resolve_str, split_args, split_top};
use crate::js::{self, Obj};
use crate::keys::{LIMIT_COLUMNS, LIMIT_NAME, table_key};
use crate::{jsre, obj};
use serde_json::json;

pub struct SaTable {
    pub item: Obj,
    pub class_name: Option<String>,
}

fn type_name(expr: &str) -> String {
    let head = expr.split('(').next().unwrap_or("");
    let base = js::trim(head.rsplit('.').next().unwrap_or(""));
    let base = match base {
        "int" => "integer",
        "str" => "string",
        "bool" => "boolean",
        "bytes" => "binary",
        "dict" => "json",
        "list" => "array",
        other => other,
    };
    js::take(&base.to_lowercase(), 80)
}

/// A `Column(...)` / `mapped_column(...)` argument list (and the optional `Mapped[...]` annotation) as a field.
fn column_field(attr: &str, args: &str, annotation: Option<&str>, file: &PyFile) -> Obj {
    let a = split_args(args);
    let mut name = attr.to_owned();
    let mut ty: Option<String> = None;
    let mut fk: Option<String> = None;
    for p in &a.pos {
        if let Some(lit) = resolve_str(Some(p), &file.consts) {
            if ty.is_none() && name == attr {
                name = lit;
            }
            continue;
        }
        if jsre!(r"^(?:\w+\.)*ForeignKey\(").is_match(p) {
            let m = jsre!(r#"ForeignKey\(\s*(?:"([^"]+)"|'([^']+)')"#).captures(p);
            fk = m.and_then(|m| m.get(1).or_else(|| m.get(2)).map(|x| x.as_str().to_owned()));
            continue;
        }
        if ty.is_none() {
            ty = Some(type_name(p));
        }
    }
    let mut optional_annotation = false;
    if ty.is_none()
        && let Some(annotation) = annotation.filter(|a| !a.is_empty())
    {
        let trimmed = js::trim(annotation);
        let inner = jsre!(r"^Mapped\[\s*([\s\S]+)\]$").captures(trimmed).and_then(|m| m.get(1).map(|x| x.as_str())).unwrap_or(annotation);
        let opt = jsre!(r"^Optional\[\s*([\s\S]+)\]$").captures(js::trim(inner)).and_then(|m| m.get(1).map(|x| x.as_str()));
        optional_annotation = opt.is_some() || jsre!(r"\|\s*None\b").is_match(inner);
        ty = Some(type_name(&jsre!(r"\s*\|\s*None\b").replace(opt.unwrap_or(inner), "")));
    }
    let mut field = obj! { "name": js::take(&name, 120), "type": ty.unwrap_or_else(|| "unknown".into()) };
    let is_true = |k: &str| a.kw.get(k) == Some(&"True");
    let primary = is_true("primary_key");
    if primary {
        field.insert("primaryKey".into(), true.into());
    }
    if is_true("unique") {
        field.insert("unique".into(), true.into());
    }
    let nullable = a.kw.get("nullable").copied();
    let annotated = annotation.is_some_and(|a| !a.is_empty());
    if !primary && (nullable == Some("True") || (nullable.is_none() && (!annotated || optional_annotation))) {
        field.insert("nullable".into(), true.into());
    }
    if a.kw.contains_key("default") || a.kw.contains_key("server_default") {
        field.insert("optional".into(), true.into());
    }
    if let Some(fk) = fk.filter(|f| !f.is_empty()) {
        field.insert("ref".into(), js::take(&fk, 200).into());
    }
    field
}

fn table_item(name: &str, file: &str, line: usize, symbol: &str, columns: Vec<Obj>) -> Obj {
    obj! {
        "key": table_key(name), "kind": "table", "name": js::take(name, LIMIT_NAME),
        "evidence": json!([{ "file": file, "line": line, "symbol": symbol }]), "confidence": "exact", "origin": "extractor",
        "details": obj! { "columns": columns },
    }
}

pub fn extract_sqlalchemy(files: &[PyFile]) -> Vec<SaTable> {
    let mut out = Vec::new();
    // classes nested in classes and unclosed brackets repeat work: bounded in total
    let mut budget: i64 = 300_000_000;
    for file in files {
        if !jsre!(r"__tablename__|\bTable\s*\(").is_match(&file.text) {
            continue;
        }
        for c in file.classes() {
            if budget < 0 || out.len() >= 10_000 {
                break;
            }
            let body = c.body_from..(c.body_to + 1).min(file.line_count());
            let tablename = body.clone().find_map(|i| {
                let line = file.line(i);
                budget -= line.len() as i64;
                jsre!(r"^\s+__tablename__\s*=\s*(.+?)\s*(?:#.*)?$").captures(line).and_then(|m| m.get(1).map(|x| x.as_str()))
            });
            let Some(name) = tablename.and_then(|t| resolve_str(Some(t), &file.consts)).filter(|n| !n.is_empty()) else { continue };
            let mut columns = Vec::new();
            for i in body {
                let l = file.line(i);
                let Some(m) = jsre!(r"^\s{1,8}([A-Za-z_]\w*)\s*(?::\s*([^=]+?))?\s*=\s*((?:\w+\.)*(?:Column|mapped_column))\s*\(").captures(l) else { continue };
                let end = m.get(0).map_or(0, |x| x.end());
                let Some(paren) = l[end - 1..].find('(').map(|p| end - 1 + p) else { continue };
                let open = file.line_start(i) + paren;
                if let Some(close) = match_bracket(&file.text, open).filter(|&c| c > 0) {
                    budget -= (close - open) as i64;
                    let field = column_field(&m[1], &file.text[open + 1..close], m.get(2).map(|x| x.as_str()), file);
                    if columns.len() < LIMIT_COLUMNS {
                        columns.push(field);
                    }
                }
            }
            out.push(SaTable { class_name: Some(c.name.clone()), item: table_item(&name, &file.rel, c.line, &c.name, columns) });
        }
        let (mut line, mut counted) = (1, 0);
        for m in jsre!(r"^[ \t]*([A-Za-z_]\w*)\s*=\s*(?:\w+\.)*Table\s*\(", "m").captures_iter(&file.text) {
            let Some(whole) = m.get(0) else { continue };
            if budget < 0 || out.len() >= 10_000 {
                break;
            }
            let open = whole.end() - 1;
            budget -= 1000;
            let Some(close) = match_bracket(&file.text, open) else { continue };
            budget -= (close - open) as i64;
            let parts = split_top(&file.text[open + 1..close], ',');
            let Some(name) = resolve_str(parts.first().copied(), &file.consts).filter(|n| !n.is_empty()) else { continue };
            let mut columns = Vec::new();
            for p in parts.iter().skip(1) {
                if !jsre!(r"^(?:\w+\.)*(?:Column|mapped_column)\s*\(").is_match(p) {
                    continue;
                }
                let from = p.find('(').map_or(0, |x| x + 1);
                // `slice(from, lastIndexOf(")"))`: without a closing bracket the last character goes
                let to = p.rfind(')').unwrap_or_else(|| p.char_indices().next_back().map_or(0, |x| x.0));
                let field = column_field("", p.get(from..to).unwrap_or(""), None, file);
                if field.get("name").and_then(|n| n.as_str()).is_some_and(|n| !n.is_empty()) && columns.len() < LIMIT_COLUMNS {
                    columns.push(field);
                }
            }
            line += file.text.as_bytes()[counted..whole.start()].iter().filter(|&&b| b == b'\n').count();
            counted = whole.start();
            out.push(SaTable { class_name: None, item: table_item(&name, &file.rel, line, &m[1], columns) });
        }
    }
    out
}
