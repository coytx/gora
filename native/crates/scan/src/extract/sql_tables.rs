//! `extract/sql-tables.ts`: tables from `CREATE TABLE` in .sql files and in SQL strings inside source files;
//! `ALTER TABLE ... ADD COLUMN` extends a table found earlier.
use super::ordered::Ordered;
use super::py_parse::{match_bracket, split_top};
use crate::js::{self, Obj};
use crate::keys::{LIMIT_COLUMNS, LIMIT_NAME, table_key};
use crate::{jsre, obj};
use serde_json::{Value, json};
use std::collections::HashSet;

pub struct SqlSource<'a> {
    pub rel: &'a str,
    pub text: &'a str,
    pub is_sql: bool,
}

fn last_name(raw: &str) -> String {
    raw.rsplit('.').next().unwrap_or(raw).chars().filter(|c| !matches!(c, '`' | '"' | '[' | ']')).collect()
}

fn strip_comments(s: &str) -> String {
    let blocks = jsre!(r"\/\*[\s\S]*?\*\/").replace_all(s, " ");
    jsre!(r"--[^\n]*").replace_all(&blocks, " ").into_owned()
}

/// One column definition of a CREATE TABLE body; `None` for constraints and anything that is not a column.
pub fn parse_column_def(part_raw: &str) -> Option<Obj> {
    let part = js::trim(part_raw);
    if part.is_empty() || jsre!(r"^(constraint|primary\s+key|foreign\s+key|unique|check|index|key|exclude|like|fulltext|spatial|period)\b", "i").is_match(part) {
        return None;
    }
    let m = jsre!(r#"^[`"[]?([A-Za-z_][\w$]*)[`"\]]?\s+([A-Za-z_]\w*(?:\s+(?:precision|varying))?(?:\s*\([^)]*\))?(?:\s*\[\])?)"#).captures(part)?;
    let rest = &part[m.get(0).map_or(0, |x| x.end())..];
    let pk = jsre!(r"\bprimary\s+key\b", "i").is_match(rest);
    let not_null = jsre!(r"\bnot\s+null\b", "i").is_match(rest);
    let ty = jsre!(r"\s+").replace_all(&m[2], " ").to_lowercase();
    let mut field = obj! { "name": js::take(&m[1], 120), "type": js::take(&ty, 80) };
    if pk {
        field.insert("primaryKey".into(), true.into());
    }
    if jsre!(r"\bunique\b", "i").is_match(rest) {
        field.insert("unique".into(), true.into());
    }
    if !not_null && !pk {
        field.insert("nullable".into(), true.into());
    }
    if jsre!(r"\bdefault\b|\bauto_?increment\b|\bserial\b", "i").is_match(part) {
        field.insert("optional".into(), true.into());
    }
    if let Some(r) = jsre!(r#"\breferences\s+((?:[`"[]?[\w$]+[`"\]]?\.)*[`"[]?[\w$]+[`"\]]?)\s*(?:\(\s*[`"[]?([\w$]+))?"#, "i").captures(rest) {
        field.insert("ref".into(), js::take(&format!("{}.{}", last_name(&r[1]), r.get(2).map_or("id", |x| x.as_str())), 200).into());
    }
    Some(field)
}

fn names(s: &str) -> Vec<String> {
    s.split(',').map(|x| js::trim(x).chars().filter(|c| !matches!(c, '`' | '"' | '[' | ']')).collect()).collect()
}

fn column<'a>(cols: &'a mut [Obj], name: &str) -> Option<&'a mut Obj> {
    cols.iter_mut().find(|c| c.get("name").and_then(Value::as_str) == Some(name))
}

/// Table level constraints folded into the columns.
fn apply_constraint(part_raw: &str, cols: &mut [Obj]) {
    let part = jsre!(r"^constraint\s+\S+\s+", "i").replace(js::trim(part_raw), "");
    if let Some(m) = jsre!(r"^primary\s+key\s*\(([^)]*)\)", "i").captures(&part) {
        for n in names(&m[1]) {
            if let Some(c) = column(cols, &n) {
                c.insert("primaryKey".into(), true.into());
                c.shift_remove("nullable");
            }
        }
        return;
    }
    if let Some(m) = jsre!(r"^unique\s*(?:key\s+\S+\s*)?\(([^)]*)\)", "i").captures(&part) {
        let ns = names(&m[1]);
        if ns.len() == 1
            && let Some(c) = column(cols, &ns[0])
        {
            c.insert("unique".into(), true.into());
        }
        return;
    }
    if let Some(m) = jsre!(r#"^foreign\s+key\s*\(([^)]*)\)\s*references\s+((?:[`"[]?[\w$]+[`"\]]?\.)*[`"[]?[\w$]+[`"\]]?)\s*(?:\(\s*[`"[]?([\w$]+))?"#, "i").captures(&part)
        && let Some(c) = column(cols, &names(&m[1])[0])
        && !c.contains_key("ref")
    {
        c.insert("ref".into(), js::take(&format!("{}.{}", last_name(&m[2]), m.get(3).map_or("id", |x| x.as_str())), 200).into());
    }
}

struct Table {
    name: String,
    file: String,
    line: usize,
    columns: Vec<Obj>,
}

fn has(cols: &[Obj], col: &Obj) -> bool {
    cols.iter().any(|c| c.get("name") == col.get("name"))
}

pub fn extract_sql_tables(sources: &[SqlSource]) -> Vec<Obj> {
    let mut tables: Ordered<Table> = Ordered::default();
    // a file of unclosed `create table (` must not cost more than a few passes over itself
    let mut budget: i64 = 200_000_000;
    for src in sources {
        if !src.is_sql && !jsre!(r"create\s+(?:\w+\s+)?table", "i").is_match(src.text) {
            continue;
        }
        let stripped;
        let text = if src.is_sql {
            stripped = strip_comments(src.text);
            stripped.as_str()
        } else {
            src.text
        };
        let create = jsre!(r#"\bcreate\s+(?:(?:global\s+|local\s+)?(?:temp|temporary|unlogged)\s+)?table\s+(?:if\s+not\s+exists\s+)?((?:[`"[]?[\w$]+[`"\]]?\.)*[`"[]?[\w$]+[`"\]]?)\s*\("#, "i");
        let (mut line, mut counted) = (1, 0);
        for m in create.captures_iter(text) {
            let Some(whole) = m.get(0) else { continue };
            let open = whole.end() - 1;
            budget -= 1000;
            if budget < 0 {
                break;
            }
            let Some(close) = match_bracket(text, open) else { continue };
            budget -= (close - open) as i64;
            let name = last_name(&m[1]);
            let key = table_key(&name);
            let mut columns: Vec<Obj> = Vec::new();
            let mut constraints = Vec::new();
            let body = strip_comments(&text[open + 1..close]);
            for part in split_top(&body, ',') {
                match parse_column_def(part) {
                    Some(col) => {
                        if !has(&columns, &col) && columns.len() < LIMIT_COLUMNS {
                            columns.push(col);
                        }
                    }
                    None => constraints.push(part),
                }
            }
            for c in constraints.into_iter().take(1000) {
                apply_constraint(c, &mut columns);
            }
            if let Some(existing) = tables.get_mut(&key) {
                let known: HashSet<String> = existing.columns.iter().filter_map(|c| c.get("name").and_then(Value::as_str).map(str::to_owned)).collect();
                for c in columns {
                    if !c.get("name").and_then(Value::as_str).is_some_and(|n| known.contains(n)) && existing.columns.len() < LIMIT_COLUMNS {
                        existing.columns.push(c);
                    }
                }
                continue;
            }
            line += text.as_bytes()[counted..whole.start()].iter().filter(|&&b| b == b'\n').count();
            counted = whole.start();
            tables.insert(&key, Table { name, file: src.rel.to_owned(), line, columns });
        }
    }
    for src in sources {
        if !src.is_sql || !jsre!(r"alter\s+table", "i").is_match(src.text) {
            continue;
        }
        let stripped = strip_comments(src.text);
        let alter = jsre!(r#"\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?((?:[`"[]?[\w$]+[`"\]]?\.)*[`"[]?[\w$]+[`"\]]?)\s+(add\s[^;]*);"#, "i");
        for m in alter.captures_iter(&stripped) {
            let Some(t) = tables.get_mut(&table_key(&last_name(&m[1]))) else { continue };
            for clause in split_top(&m[2], ',') {
                let add = jsre!(r"^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?([\s\S]+)$", "i").captures(clause);
                let col = add.and_then(|a| a.get(1).and_then(|x| parse_column_def(x.as_str())));
                if let Some(col) = col
                    && !has(&t.columns, &col)
                    && t.columns.len() < LIMIT_COLUMNS
                {
                    t.columns.push(col);
                }
            }
        }
    }
    let keys: Vec<String> = tables.iter().map(|(k, _)| k.to_owned()).collect();
    keys.into_iter()
        .filter_map(|key| tables.remove(&key).map(|t| (key, t)))
        .map(|(key, t)| {
            obj! {
                "key": key, "kind": "table", "name": js::take(&t.name, LIMIT_NAME), "evidence": json!([{ "file": t.file, "line": t.line }]),
                "confidence": "exact", "origin": "extractor", "details": obj! { "columns": t.columns },
            }
        })
        .collect()
}
