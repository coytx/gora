//! `extract/python.ts`: Flask, FastAPI, SQLAlchemy and SQL tables, plus reads/writes links from handler bodies.
use super::fastapi::extract_fastapi;
use super::flask::extract_flask;
use super::ordered::Ordered;
use super::py_parse::{PyFile, parse_py};
use super::py_registry::{PyHandler, PyRegistry};
use super::sql_tables::{SqlSource, extract_sql_tables};
use super::sqlalchemy::{SaTable, extract_sqlalchemy};
use crate::fs::ExtractorFs;
use crate::js::{self, Obj, str_of};
use crate::keys::{LIMIT_NAME, link_key, table_key};
use crate::{jsre, obj};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const MAX_FILE_CHARS: usize = 1_000_000;
const CALL_DEPTH: u32 = 2;

pub struct PythonOptions<'a> {
    pub fs: &'a dyn ExtractorFs,
    /// Absolute paths of .py and .sql files, already filtered by the walk.
    pub py_sources: &'a [String],
    pub sql_files: &'a [String],
    /// How many files may still be read.
    pub max_files: usize,
    pub expired: &'a (dyn Fn() -> bool + Sync),
    pub root: &'a str,
}

#[derive(Default)]
pub struct PythonResult {
    pub items: Vec<Obj>,
    pub stacks: Vec<&'static str>,
    pub scanned: usize,
    pub truncated: bool,
}

enum Read {
    Sql(String),
    Py(Box<PyFile>),
    TooLarge,
    Failed(String),
}

pub fn extract_python(opts: &PythonOptions, warn: &dyn Fn(&str)) -> PythonResult {
    let mut result = PythonResult::default();
    let all: Vec<(&str, bool)> = opts.sql_files.iter().map(|a| (a.as_str(), true)).chain(opts.py_sources.iter().map(|a| (a.as_str(), false))).collect();
    if all.is_empty() {
        return result;
    }
    let mut list = &all[..];
    if list.len() > opts.max_files {
        list = &list[..opts.max_files];
        result.truncated = true;
        warn(&format!("Truncated: more than {} Python and SQL files, only the first {} were scanned", opts.max_files, list.len()));
    }

    let mut py_files: Vec<PyFile> = Vec::new();
    // (rel, text, is_sql); the text of a Python file is kept in `py_files`
    let mut order: Vec<(String, Option<String>)> = Vec::new();
    for chunk in list.chunks(64) {
        if (opts.expired)() {
            result.truncated = true;
            warn(&format!("Truncated: the time budget ran out after {} Python and SQL files", result.scanned));
            break;
        }
        let read: Vec<(String, Read)> = crate::pool::map(chunk, |&(abs, sql)| {
            let rel = js::relative(opts.root, abs);
            let read = match opts.fs.read_file(abs) {
                Err(e) => Read::Failed(e),
                Ok(t) if t.len() > MAX_FILE_CHARS && js::js_len(&t) > MAX_FILE_CHARS => Read::TooLarge,
                Ok(t) if sql => Read::Sql(t),
                Ok(t) => Read::Py(Box::new(parse_py(&rel, t))),
            };
            (rel, read)
        });
        for (rel, read) in read {
            match read {
                Read::TooLarge => warn(&format!("{rel}: skipped, file is larger than {MAX_FILE_CHARS} characters")),
                Read::Failed(e) => warn(&format!("{rel}: cannot read ({e})")),
                Read::Sql(text) => {
                    order.push((rel, Some(text)));
                    result.scanned += 1;
                }
                Read::Py(file) => {
                    py_files.push(*file);
                    order.push((rel, None));
                    result.scanned += 1;
                }
            }
        }
    }

    let registry = PyRegistry::new(&py_files);
    let flask = extract_flask(&registry);
    let fastapi = extract_fastapi(&registry);
    let sa = extract_sqlalchemy(&py_files);
    let mut next_py = py_files.iter();
    let sources: Vec<SqlSource> = order
        .iter()
        .filter_map(|(rel, sql)| match sql {
            Some(text) => Some(SqlSource { rel, text, is_sql: true }),
            None => next_py.next().map(|f| SqlSource { rel, text: &f.text, is_sql: false }),
        })
        .collect();
    let sql = extract_sql_tables(&sources);

    let mut tables: Ordered<&Obj> = Ordered::default();
    for t in sa.iter().map(|s| &s.item).chain(&sql) {
        let key = str_of(t, "key");
        if !tables.contains(key) {
            tables.insert(key, t);
        }
    }
    let mut endpoints: Ordered<&Obj> = Ordered::default();
    for e in flask.items.iter().chain(&fastapi.items) {
        let key = str_of(e, "key");
        if !endpoints.contains(key) {
            endpoints.insert(key, e);
        }
    }
    let mut items: Vec<Obj> = endpoints.values().map(|e| (*e).clone()).collect();
    items.extend(tables.values().map(|t| (*t).clone()));
    items.extend(fk_links(&tables));
    let handlers: Vec<&PyHandler> = flask.handlers.iter().chain(&fastapi.handlers).collect();
    items.extend(handler_links(&endpoints, &handlers, &tables, &sa, &py_files, opts.expired));

    for (used, name) in [(!flask.items.is_empty(), "flask"), (!fastapi.items.is_empty(), "fastapi"), (!sa.is_empty(), "sqlalchemy"), (!sql.is_empty(), "sql")] {
        if used {
            result.stacks.push(name);
        }
    }
    result.items = items;
    result
}

fn columns(t: &Obj) -> &[Value] {
    t.get("details").and_then(|d| d.get("columns")).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// `references` links between tables whose columns point at another found table.
fn fk_links(tables: &Ordered<&Obj>) -> Vec<Obj> {
    let mut out = Vec::new();
    for t in tables.values() {
        let mut seen = HashSet::new();
        let from = str_of(t, "key");
        for c in columns(t) {
            let Some(r) = c.get("ref").and_then(Value::as_str).filter(|r| !r.is_empty()) else { continue };
            let to = table_key(r.split('.').next().unwrap_or(""));
            let Some(target) = tables.get(&to) else { continue };
            if to == from || !seen.insert(to.clone()) {
                continue;
            }
            let evidence: Vec<&Value> = t.get("evidence").and_then(|e| e.get(0)).into_iter().collect();
            out.push(obj! {
                "key": link_key(from, "references", &to), "kind": "link",
                "name": js::take(&format!("{} references {}", str_of(t, "name"), str_of(target, "name")), LIMIT_NAME),
                "evidence": json!(evidence), "confidence": "exact", "origin": "extractor",
                "details": obj! { "from": from, "to": to.clone(), "relation": "references" },
            });
        }
    }
    out
}

const IDENT: &str = r#"((?:[\x60"\[]?[\w$]+[\x60"\]]?\.)*[\x60"\[]?[\w$]+[\x60"\]]?)"#;

fn table_name(raw: &str) -> String {
    raw.rsplit('.').next().unwrap_or(raw).chars().filter(|c| !matches!(c, '`' | '"' | '[' | ']')).collect()
}

/// The last `units` UTF-16 units before `at`.
fn before(s: &str, at: usize, units: usize) -> &str {
    let mut n = 0;
    let mut from = at;
    for (i, c) in s[..at].char_indices().rev() {
        n += c.len_utf16();
        if n > units {
            break;
        }
        from = i;
    }
    &s[from..at]
}

/// reads/writes links: SQL text and SQLAlchemy model use in an endpoint's handler and the functions of the same file it
/// calls (depth 2).
fn handler_links(endpoints: &Ordered<&Obj>, handlers: &[&PyHandler], tables: &Ordered<&Obj>, sa: &[SaTable], files: &[PyFile], expired: &dyn Fn() -> bool) -> Vec<Obj> {
    if tables.is_empty() || handlers.is_empty() {
        return Vec::new();
    }
    let writes: Vec<regex::Regex> = [format!(r"\binsert\s+(?:or\s+\w+\s+)?into\s+{IDENT}"), format!(r"\bupdate\s+{IDENT}\s+set\b"), format!(r"\bdelete\s+from\s+{IDENT}")]
        .iter()
        .filter_map(|p| crate::jsre::build(p, "i").ok())
        .collect();
    let Ok(reads) = crate::jsre::build(&format!(r"\b(from|join)\s+{IDENT}"), "i") else { return Vec::new() };
    let mut model_table: HashMap<&str, &str> = HashMap::new();
    for s in sa {
        if let Some(c) = s.class_name.as_deref().filter(|c| !c.is_empty()) {
            model_table.insert(c, str_of(&s.item, "key"));
        }
    }
    let mut out: Ordered<Obj> = Ordered::default();
    let mut file_funcs: HashMap<usize, HashMap<&str, usize>> = HashMap::new();
    // the same handler bodies are read once per route: bounded in total
    let mut budget: i64 = 400_000_000;
    for h in handlers {
        if expired() || budget < 0 {
            break;
        }
        let Some(&endpoint) = endpoints.get(&h.key) else { continue };
        let file = &files[h.file];
        let funcs = file_funcs.entry(h.file).or_insert_with(|| {
            let mut m = HashMap::new();
            for (i, f) in file.funcs().iter().enumerate().filter(|(_, f)| f.indent == 0) {
                m.entry(f.name.as_str()).or_insert(i);
            }
            m
        });
        let mut seen = HashSet::new();
        let mut add = |relation: &str, key: &str, line: usize| {
            let Some(target) = tables.get(key) else { return };
            let lk = link_key(&h.key, relation, key);
            if out.contains(&lk) {
                return;
            }
            let item = obj! {
                "key": lk.clone(), "kind": "link",
                "name": js::take(&format!("{} {relation} {}", str_of(endpoint, "name"), str_of(target, "name")), LIMIT_NAME),
                "evidence": json!([{ "file": file.rel, "line": line }]), "confidence": "exact", "origin": "extractor",
                "details": obj! { "from": h.key.as_str(), "to": key, "relation": relation },
            };
            out.insert(&lk, item);
        };
        // depth first in source order, as the recursion did
        let mut stack = vec![(h.func, 0)];
        while let Some((index, depth)) = stack.pop() {
            if !seen.insert(index) {
                continue;
            }
            let f = &file.funcs()[index];
            let body = file.lines_text(f.body_from, f.body_to);
            budget -= body.len() as i64 + 1;
            let newlines: Vec<usize> = body.match_indices('\n').map(|(i, _)| i).collect();
            let line_at = |i: usize| f.body_from + 1 + newlines.partition_point(|&n| n < i);
            for re in &writes {
                for m in re.captures_iter(body) {
                    add("writes", &table_key(&table_name(&m[1])), line_at(m.get(0).map_or(0, |x| x.start())));
                }
            }
            for m in reads.captures_iter(body) {
                let Some(whole) = m.get(0) else { continue };
                let after = js::take(&body[whole.end()..], 8);
                if jsre!(r"delete\s+$", "i").is_match(before(body, whole.start(), 8)) || jsre!(r"^\s+import\b").is_match(&after) {
                    continue;
                }
                add("reads", &table_key(&table_name(&m[2])), line_at(whole.start()));
            }
            if !model_table.is_empty() {
                let uses = [
                    ("reads", jsre!(r"\b([A-Z]\w*)\.query\b|\.query\(\s*([A-Z]\w*)|\bselect\(\s*([A-Z]\w*)")),
                    ("writes", jsre!(r"\.add\(\s*([A-Z]\w*)\(|\bdelete\(\s*([A-Z]\w*)\b")),
                ];
                for (relation, re) in uses {
                    for m in re.captures_iter(body) {
                        let name = m.iter().skip(1).flatten().next().map_or("", |x| x.as_str());
                        if let Some(k) = model_table.get(name) {
                            add(relation, k, line_at(m.get(0).map_or(0, |x| x.start())));
                        }
                    }
                }
            }
            if depth >= CALL_DEPTH {
                continue;
            }
            let mut callees = Vec::new();
            for m in jsre!(r"([A-Za-z_]\w*)\s*\(").captures_iter(body) {
                let start = m.get(0).map_or(0, |x| x.start());
                // `(?<![\w.])`
                if body[..start].chars().next_back().is_some_and(|c| c == '.' || c == '_' || c.is_ascii_alphanumeric()) {
                    continue;
                }
                if let Some(&callee) = funcs.get(&m[1]).filter(|&&c| c != index) {
                    callees.push((callee, depth + 1));
                }
            }
            stack.extend(callees.into_iter().rev());
        }
    }
    out.into_values()
}
