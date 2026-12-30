//! The parts of `serializeDesignFile` and `writeDesignFile` that extraction needs. The values are drafts built here from
//! an already validated model, so only the checks a draft can actually fail are made: the schema's trimming, alias type
//! mismatches a new token can introduce, a route's leading slash and the 64 KiB limit.
use super::js;
use super::model::{DESIGN_DIR, KeyParts, limits, parse_design_key};
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq)]
pub struct Issue {
    pub path: String,
    pub message: String,
}

pub fn issue_text(issues: &[Issue]) -> String {
    issues.iter().map(|i| if i.path.is_empty() { i.message.clone() } else { format!("{}: {}", i.path, i.message) }).collect::<Vec<_>>().join("; ")
}

const KEY_ORDER: &str = "version key id name title kind type role layer alias app stage project essence tone summary mood rationale why projectDetail sources basedOn archivedAt palette paletteDark fonts references directionRules route purpose prohibitions tokens typeScale spacing radii rules overrides apps dir framework checks uses variants regions states data actions steps successEnd implements value themes light dark size lineHeight weight family unit scale px check text label region use reads calls to mode el trigger ref planned localReason onSuccess onError notNeeded note source file bg surface fg muted border accent display body mono hash at by since expiresAt";

fn cmp_keys(order: &HashMap<&str, usize>, a: &str, b: &str) -> Ordering {
    match (order.get(a), order.get(b)) {
        (Some(x), Some(y)) => x.cmp(y),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => js::cmp_utf16(a, b),
    }
}

fn ordered(order: &HashMap<&str, usize>, v: &Value) -> Value {
    match v {
        Value::Array(a) => a.iter().map(|x| ordered(order, x)).collect(),
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort_by(|a, b| cmp_keys(order, a, b));
            Value::Object(keys.into_iter().map(|k| (k.clone(), ordered(order, &o[k]))).collect())
        }
        other => other.clone(),
    }
}

pub fn canonical_json(value: &Value) -> String {
    let order: HashMap<&str, usize> = KEY_ORDER.split(' ').enumerate().map(|(i, k)| (k, i)).collect();
    gora_jsval::stringify_pretty(&ordered(&order, value), 2) + "\n"
}

/// Every string of a design file is trimmed by its schema.
fn trimmed(v: &Value) -> Value {
    match v {
        Value::String(s) => Value::String(js::trim(s).to_owned()),
        Value::Array(a) => a.iter().map(trimmed).collect(),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), trimmed(x))).collect()),
        other => other.clone(),
    }
}

fn str_at<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}
fn list_at<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v.get(k).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// An alias must point at a token of the same type and must not loop.
fn alias_issues<'a>(all: &[&'a Value], own: &[&'a Value], path: impl Fn(usize) -> String, out: &mut Vec<Issue>) {
    let by_key: HashMap<&str, &Value> = all.iter().map(|t| (str_at(t, "key"), *t)).collect();
    for (i, t) in own.iter().enumerate() {
        let alias = str_at(t, "alias");
        if alias.is_empty() {
            continue;
        }
        let at = format!("{}.alias", path(i));
        let target = by_key.get(alias).copied();
        let key = str_at(t, "key");
        if let Some(target) = target
            && str_at(target, "type") != str_at(t, "type")
        {
            out.push(Issue { path: at.clone(), message: format!("{key} ({}) aliases {alias}, a {} token", str_at(t, "type"), str_at(target, "type")) });
        }
        let mut seen = std::collections::HashSet::from([key]);
        let mut cur = target;
        while let Some(c) = cur.filter(|c| !str_at(c, "alias").is_empty()) {
            if seen.contains(str_at(c, "alias")) {
                out.push(Issue { path: at, message: format!("alias cycle through {key}") });
                break;
            }
            seen.insert(str_at(c, "key"));
            cur = by_key.get(str_at(c, "alias")).copied();
        }
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum DraftKind {
    Brand,
    Component,
    Screen,
}

/// The schema's length limits count UTF-16 units.
fn check_len(s: &str, path: &str, min: usize, max: usize, out: &mut Vec<Issue>) {
    let len = js::len(s);
    if len < min {
        out.push(Issue { path: path.to_owned(), message: format!("String must contain at least {min} character(s)") });
    } else if len > max {
        out.push(Issue { path: path.to_owned(), message: format!("String must contain at most {max} character(s)") });
    }
}

fn check_key(v: &Value, expected: &str, want: &KeyParts, out: &mut Vec<Issue>) {
    let key = str_at(v, "key");
    check_len(key, "key", 0, 400, out);
    if parse_design_key(key).as_ref() != Some(want) {
        out.push(Issue { path: "key".into(), message: expected.to_owned() });
    }
}

fn check_source(v: &Value, out: &mut Vec<Issue>) {
    if let Some(source) = v.get("source") {
        check_len(str_at(source, "file"), "source.file", 1, 500, out);
    }
}

/// `(canonical text, parsed value)` or the issues.
pub fn serialize_design_file(kind: DraftKind, value: &Value) -> Result<(String, Value), Vec<Issue>> {
    let parsed = trimmed(value);
    let mut issues = Vec::new();
    match kind {
        DraftKind::Screen => {
            check_key(&parsed, "expected a screen key like screen:web/orders.list", &KeyParts::Screen, &mut issues);
            let route = str_at(&parsed, "route");
            check_len(route, "route", 1, 200, &mut issues);
            if !route.starts_with('/') {
                issues.push(Issue { path: "route".into(), message: "a route starts with /".into() });
            }
            for (i, d) in list_at(&parsed, "data").iter().enumerate() {
                check_len(str_at(d, "reads"), &format!("data[{i}].reads"), 0, 400, &mut issues);
            }
            for (i, a) in list_at(&parsed, "actions").iter().enumerate() {
                check_len(str_at(a, "calls"), &format!("actions[{i}].calls"), 0, 400, &mut issues);
            }
            check_source(&parsed, &mut issues);
        }
        DraftKind::Brand => {
            let tokens: Vec<&Value> = list_at(&parsed, "tokens").iter().collect();
            alias_issues(&tokens, &tokens, |i| format!("tokens[{i}]"), &mut issues);
            for (oi, o) in list_at(&parsed, "overrides").iter().enumerate() {
                let own: Vec<&Value> = list_at(o, "tokens").iter().collect();
                let mut all: Vec<&Value> = tokens.iter().copied().filter(|t| !own.iter().any(|x| str_at(x, "key") == str_at(t, "key"))).collect();
                all.extend(own.iter().copied());
                alias_issues(&all, &own, |i| format!("overrides[{oi}].tokens[{i}]"), &mut issues);
            }
        }
        DraftKind::Component => {
            check_key(&parsed, "expected a component key like component:button", &KeyParts::Component, &mut issues);
            check_source(&parsed, &mut issues);
        }
    }
    if !issues.is_empty() {
        issues.truncate(60);
        return Err(issues);
    }
    let text = canonical_json(&parsed);
    if text.len() > limits::FILE_BYTES {
        return Err(vec![Issue { path: String::new(), message: format!("file would be larger than {} bytes", limits::FILE_BYTES) }]);
    }
    Ok((text, parsed))
}

// ---- writing ----
const UNSAFE_LINK: &str = "A symbolic link on the design path is refused";

/// `Ok(None)` when nothing is there, `Ok(Some(is_dir))` for a plain entry; a symlink is refused.
fn plain_entry(path: &Path) -> Result<Option<bool>, String> {
    match std::fs::symlink_metadata(path) {
        Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(e.to_string()),
        Ok(m) if m.file_type().is_symlink() => Err(UNSAFE_LINK.to_owned()),
        Ok(m) => Ok(Some(m.is_dir())),
    }
}

/// `rel` is a layout path this module derived from a valid key. Folders are made one level at a time with no symlink on
/// the way, then a temporary file in the same folder is renamed over the target.
pub fn write_design_atomic(root: &str, rel: &str, data: &[u8], max_bytes: usize) -> Result<(), String> {
    if data.len() > max_bytes {
        return Err(format!("The file would be larger than {max_bytes} bytes"));
    }
    if rel.split(['/', '\\']).any(|s| matches!(s, "" | "." | "..")) {
        return Err(format!("The path \"{rel}\" leaves the design folder"));
    }
    let missing = || "The working copy folder is missing or not a folder".to_owned();
    let real_root = std::fs::canonicalize(root).map_err(|_| missing())?;
    if !real_root.is_dir() {
        return Err(missing());
    }
    let mut folder: PathBuf = real_root.clone();
    let parts: Vec<&str> = rel.split('/').collect();
    for part in DESIGN_DIR.split('/').chain(parts[..parts.len().saturating_sub(1)].iter().copied()) {
        folder.push(part);
        match plain_entry(&folder)? {
            None => std::fs::create_dir(&folder).or_else(|e| if e.kind() == std::io::ErrorKind::AlreadyExists { Ok(()) } else { Err(e.to_string()) })?,
            Some(true) => {}
            Some(false) => return Err("A file is in the way of the design folder".to_owned()),
        }
    }
    let target = real_root.join(DESIGN_DIR).join(rel);
    if plain_entry(&target)? == Some(true) {
        return Err("A folder is in the way of the file".to_owned());
    }
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let serial = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let tmp = folder.join(format!(".{:012x}.tmp", (nanos as u64 ^ (u64::from(std::process::id()) << 32) ^ serial) & 0xffff_ffff_ffff));
    let written = (|| {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&tmp)?;
        file.write_all(data)?;
        drop(file);
        std::fs::rename(&tmp, &target)
    })();
    written.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

pub fn brand_without_tokens(brand: &Map<String, Value>) -> Map<String, Value> {
    brand.iter().filter(|(k, _)| *k != "tokens").map(|(k, v)| (k.clone(), v.clone())).collect()
}
