//! `structure.scannerGaps.v1`: the tracker. The value is kept as JSON so that fields this code does not know survive a
//! write; a value the TypeScript would choke on is an error.
use super::mask::{mask_secrets, normalize_signature, pattern_id, sha_hex, strip_signature};
use super::source::{SNIPPET_LIMIT, STACKS_LIMIT, detect_stacks, language_of, read_source_line};
use crate::js::{self, cmp_utf16};
use crate::obj;
use crate::structure::schema::parse_json;
use crate::structure::{list, number, object, objects, text};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

type Obj = Map<String, Value>;

pub const KEY: &str = "structure.scannerGaps.v1";
pub const LIMIT_PATTERNS: usize = 500;
pub const LIMIT_EXAMPLES: usize = 5;
pub const LIMIT_SEEN: usize = 400;
pub const LIMIT_PROJECT_IDS: usize = 200;
pub const LIMIT_INSTALLS: usize = 500;
pub const LIMIT_SYNC_ITEMS: usize = 300;

const MALFORMED: &str = "the stored scanner gaps are malformed";

/// The stored value, or an empty tracker when it is absent or not of version 1.
pub fn load(raw: Option<&str>) -> Obj {
    match raw.and_then(parse_json) {
        Some(Value::Object(o)) if o.get("v").and_then(Value::as_f64) == Some(1.0) && o.get("patterns").is_some_and(Value::is_array) => o,
        _ => obj! { "v": 1, "patterns": Vec::<Value>::new() },
    }
}

/// The patterns in order with their place by id (a repeated id keeps the first place and the last value).
struct Patterns {
    rows: Vec<Obj>,
    at: HashMap<String, usize>,
}

impl Patterns {
    fn take(state: &mut Obj) -> Result<Patterns, String> {
        let rows = match state.get_mut("patterns") {
            Some(Value::Array(a)) => std::mem::take(a),
            _ => Vec::new(),
        };
        let mut out = Patterns { rows: Vec::with_capacity(rows.len()), at: HashMap::new() };
        for p in rows {
            let Value::Object(p) = p else { return Err(MALFORMED.into()) };
            let id = text(&p, "id").ok_or(MALFORMED)?.to_owned();
            match out.at.get(&id) {
                Some(&i) => out.rows[i] = p,
                None => {
                    out.at.insert(id, out.rows.len());
                    out.rows.push(p);
                }
            }
        }
        Ok(out)
    }

    fn push(&mut self, p: Obj) -> usize {
        self.at.insert(text(&p, "id").unwrap_or("").to_owned(), self.rows.len());
        self.rows.push(p);
        self.rows.len() - 1
    }

    fn find_or_add(&mut self, id: &str, kind: &str, language: &str, signature: &str, now: f64) -> &mut Obj {
        let i = match self.at.get(id) {
            Some(&i) => i,
            None => self.push(new_pattern(id, kind, language, signature, now)),
        };
        &mut self.rows[i]
    }

    fn put_back(self, state: &mut Obj) {
        state.insert("patterns".into(), Value::Array(bound_patterns(self.rows).into_iter().map(Value::Object).collect()));
    }
}

fn new_pattern(id: &str, kind: &str, language: &str, signature: &str, now: f64) -> Obj {
    let none = Vec::<Value>::new;
    obj! {
        "id": id, "kind": kind, "language": language, "stacks": none(), "signature": signature, "count": 0, "projects": 0, "projectIds": none(),
        "seen": none(), "firstSeen": js::num(now), "lastSeen": js::num(now), "status": "open", "examples": none(),
    }
}

fn array<'a>(p: &'a mut Obj, key: &str) -> Result<&'a mut Vec<Value>, String> {
    p.get_mut(key).and_then(Value::as_array_mut).ok_or_else(|| MALFORMED.to_owned())
}

/// Drops patterns above the limit: closed and ignored ones first, then the least seen.
pub fn bound_patterns(patterns: Vec<Obj>) -> Vec<Obj> {
    if patterns.len() <= LIMIT_PATTERNS {
        return patterns;
    }
    let open = |p: &Obj| text(p, "status") == Some("open");
    let mut order: Vec<usize> = (0..patterns.len()).collect();
    order.sort_by(|&a, &b| {
        let (a, b) = (&patterns[a], &patterns[b]);
        open(b).cmp(&open(a)).then_with(|| number(b, "lastSeen").unwrap_or(0.0).total_cmp(&number(a, "lastSeen").unwrap_or(0.0)))
    });
    let keep: HashSet<usize> = order.into_iter().take(LIMIT_PATTERNS).collect();
    patterns.into_iter().enumerate().filter(|(i, _)| keep.contains(i)).map(|(_, p)| p).collect()
}

fn union_stacks(p: &mut Obj, more: impl IntoIterator<Item = String>) -> Result<(), String> {
    let mut all: Vec<String> = array(p, "stacks")?.iter().filter_map(Value::as_str).map(str::to_owned).chain(more).collect();
    all.sort_by(|a, b| cmp_utf16(a, b));
    all.dedup();
    all.truncate(STACKS_LIMIT);
    p.insert("stacks".into(), all.into());
    Ok(())
}

fn has_remote(p: &Obj) -> bool {
    object(p, "byInstall").is_some_and(|m| !m.is_empty()) || objects(p, "examples").any(remote_example)
}

fn remote_example(e: &Obj) -> bool {
    text(e, "installId").is_some_and(|i| !i.is_empty())
}

fn reopen(p: &mut Obj, now: f64) {
    p.insert("lastSeen".into(), js::num(now));
    if text(p, "status") == Some("fixed") {
        p.insert("status".into(), "open".into());
    }
}

pub struct SyncInput<'a> {
    pub project_id: &'a str,
    pub project_name: &'a str,
    /// Folders to read evidence files from, first match wins.
    pub roots: &'a [&'a str],
    pub now: f64,
}

pub struct SyncOutcome {
    pub patterns: usize,
    pub open: usize,
    /// The state differs from what came in and has to be written.
    pub changed: bool,
}

/// The project's current gaps: what an agent reported that the scanner's snapshot of the main copy does not have.
pub fn project_gaps<'a>(reported: Option<&'a Obj>, snapshot: Option<&'a Obj>) -> Vec<&'a Obj> {
    let have: HashSet<&str> = snapshot.into_iter().flat_map(|s| objects(s, "items")).filter_map(|i| text(i, "key")).collect();
    reported
        .into_iter()
        .flat_map(|r| objects(r, "items"))
        .filter(|i| text(i, "origin") == Some("agent") && !have.contains(text(i, "key").unwrap_or("")))
        .collect()
}

/// `syncScannerGaps`: new gaps join their pattern, examples of this project that are no gap any more are dropped, and a
/// pattern left without examples is `fixed`.
pub fn sync(state: &mut Obj, input: &SyncInput, items: &[&Obj]) -> Result<SyncOutcome, String> {
    let before = gora_jsval::stringify(&Value::Object(state.clone()));
    let mut patterns = Patterns::take(state)?;
    let mut stack_cache = HashMap::new();
    let project_hash = sha_hex(input.project_id)[..8].to_owned();
    // pattern id -> keys of this project's current gap items
    let mut current: HashMap<String, HashSet<String>> = HashMap::new();

    for item in items.iter().take(LIMIT_SYNC_ITEMS) {
        let Some(ev) = list(item, "evidence").first().and_then(Value::as_object) else { continue };
        let file = text(ev, "file").unwrap_or("");
        let line = number(ev, "line");
        let Some(src) = line.and_then(|l| read_source_line(input.roots, file, l)).filter(|s| !s.raw.is_empty()) else { continue };
        let language = language_of(file);
        let signature = normalize_signature(&src.raw);
        let kind = text(item, "kind").unwrap_or("");
        let key = text(item, "key").unwrap_or("");
        let id = pattern_id(&language, kind, &signature);
        let p = patterns.find_or_add(&id, kind, &language, &signature, input.now);
        current.entry(id).or_default().insert(key.to_owned());

        let seen_key = sha_hex(&format!("{}\0{kind}\0{key}", input.project_id))[..10].to_owned();
        let seen = array(p, "seen")?;
        if !seen.iter().any(|s| s.as_str() == Some(&seen_key)) {
            seen.push(seen_key.into());
            if seen.len() > LIMIT_SEEN {
                seen.remove(0);
            }
            let count = number(p, "count").ok_or(MALFORMED)? + 1.0;
            p.insert("count".into(), js::num(count));
        }
        let ids = array(p, "projectIds")?;
        if !ids.iter().any(|s| s.as_str() == Some(&project_hash)) && ids.len() < LIMIT_PROJECT_IDS {
            ids.push(project_hash.as_str().into());
        }
        let projects = ids.len();
        p.insert("projects".into(), projects.into());
        union_stacks(p, detect_stacks(&src.root, file, &mut stack_cache))?;
        reopen(p, input.now);
        let example = obj! {
            "projectId": input.project_id, "projectName": input.project_name, "file": file, "line": line.map(js::num),
            "snippet": src.snippet, "key": key, "name": text(item, "name").unwrap_or(""),
        };
        let examples = array(p, "examples")?;
        let at = examples.iter().position(|e| {
            e.as_object().is_some_and(|e| !remote_example(e) && text(e, "projectId") == Some(input.project_id) && text(e, "key") == Some(key))
        });
        match at {
            Some(i) => examples[i] = example.into(),
            None => examples.push(example.into()),
        }
        while examples.len() > LIMIT_EXAMPLES {
            examples.remove(0);
        }
    }

    // auto-close: examples of this project that are not a current gap any more
    for p in &mut patterns.rows {
        let keys = current.get(text(p, "id").unwrap_or(""));
        let examples = array(p, "examples")?;
        let had = examples.len();
        examples.retain(|e| {
            e.as_object().is_some_and(|e| remote_example(e) || text(e, "projectId") != Some(input.project_id) || keys.is_some_and(|k| k.contains(text(e, "key").unwrap_or(""))))
        });
        if examples.len() != had && examples.is_empty() && !has_remote(p) && text(p, "status") == Some("open") {
            p.insert("status".into(), "fixed".into());
        }
    }

    patterns.put_back(state);
    let changed = gora_jsval::stringify(&Value::Object(state.clone())) != before;
    Ok(SyncOutcome { patterns: list(state, "patterns").len(), open: objects(state, "patterns").filter(|p| text(p, "status") == Some("open")).count(), changed })
}

/// The tracker row as the interface shows it.
pub fn to_view(p: &Obj) -> Obj {
    let remote: Vec<&Obj> = object(p, "byInstall").into_iter().flat_map(|m| js::js_entries(m).into_iter().filter_map(|(_, v)| v.as_object())).collect();
    let total = |key: &str| number(p, key).map(|n| js::num(remote.iter().fold(n, |sum, r| sum + number(r, key).unwrap_or(f64::NAN))));
    let field = |key: &str| p.get(key).cloned();
    let examples: Vec<Value> = objects(p, "examples")
        .map(|e| {
            let mut out = e.clone();
            out.retain(|k, _| k != "installId");
            if let Some(install) = text(e, "installId").filter(|i| !i.is_empty()) {
                let short = js::js_take(install, 8);
                out.insert("projectId".into(), format!("install:{short}").into());
                out.insert("projectName".into(), format!("install {short}").into());
            }
            Value::Object(out)
        })
        .collect();
    let mut out = Obj::new();
    let mut put = |key: &str, value: Option<Value>| {
        if let Some(v) = value {
            out.insert(key.into(), v);
        }
    };
    for key in ["id", "kind", "language", "stacks", "signature"] {
        put(key, field(key));
    }
    put("count", total("count"));
    put("projects", total("projects"));
    for key in ["firstSeen", "lastSeen", "status"] {
        put(key, field(key));
    }
    put("examples", Some(examples.into()));
    put("sentAt", Some(field("sentAt").unwrap_or(Value::Null)));
    put("exampleSentAt", Some(field("exampleSentAt").unwrap_or(Value::Null)));
    if !remote.is_empty() {
        put("installs", Some(remote.len().into()));
    }
    out
}

fn status_order(status: Option<&str>) -> u8 {
    match status {
        Some("open") => 0,
        Some("ignored") => 1,
        _ => 2,
    }
}

/// All patterns, open first then by count; with a project only the patterns (and examples) of that project.
pub fn list_gaps(state: &Obj, project_id: Option<&str>) -> Obj {
    let project_id = project_id.filter(|p| !p.is_empty());
    let hash = project_id.map(|p| sha_hex(p)[..8].to_owned());
    let mut views: Vec<Obj> = objects(state, "patterns")
        .filter(|p| {
            hash.as_deref().is_none_or(|h| list(p, "projectIds").iter().any(|x| x.as_str() == Some(h)) || objects(p, "examples").any(|e| text(e, "projectId") == project_id))
        })
        .map(|p| {
            let mut v = to_view(p);
            if hash.is_some()
                && let Some(Value::Array(examples)) = v.get_mut("examples")
            {
                examples.retain(|e| e.get("projectId").and_then(Value::as_str) == project_id);
            }
            v
        })
        .collect();
    views.sort_by(|a, b| {
        status_order(text(a, "status"))
            .cmp(&status_order(text(b, "status")))
            .then_with(|| number(b, "count").unwrap_or(0.0).total_cmp(&number(a, "count").unwrap_or(0.0)))
            .then_with(|| number(b, "lastSeen").unwrap_or(0.0).total_cmp(&number(a, "lastSeen").unwrap_or(0.0)))
    });
    let open = views.iter().filter(|v| text(v, "status") == Some("open")).count();
    obj! { "gaps": views.into_iter().map(Value::Object).collect::<Vec<_>>(), "open": open }
}

/// `status` is "open" or "ignored"; false when there is no such pattern.
pub fn set_status(state: &mut Obj, id: &str, status: &str) -> bool {
    let Some(Value::Array(patterns)) = state.get_mut("patterns") else { return false };
    let Some(p) = patterns.iter_mut().filter_map(Value::as_object_mut).find(|p| text(p, "id") == Some(id)) else { return false };
    let empty = list(p, "examples").is_empty() && !has_remote(p);
    p.insert("status".into(), if status == "open" && empty { "fixed" } else { status }.into());
    true
}

/// One pattern as another install reports it.
pub struct RemotePattern<'a> {
    pub kind: &'a str,
    pub language: &'a str,
    pub stacks: &'a [String],
    pub signature: &'a str,
    pub count: f64,
    pub projects: f64,
}

/// Merges one install's patterns: its counts replace its previous counts.
pub fn apply_remote_patterns(state: &mut Obj, install_id: &str, remote: &[RemotePattern], now: f64) -> Result<usize, String> {
    let mut patterns = Patterns::take(state)?;
    for r in remote {
        let signature = strip_signature(r.signature);
        let id = pattern_id(r.language, r.kind, &signature);
        let p = patterns.find_or_add(&id, r.kind, r.language, &signature, now);
        if p.get("byInstall").is_none_or(Value::is_null) {
            p.insert("byInstall".into(), Value::Object(Map::new()));
        }
        let installs = p.get_mut("byInstall").and_then(Value::as_object_mut).ok_or(MALFORMED)?;
        installs.insert(install_id.to_owned(), obj! { "count": js::num(r.count), "projects": js::num(r.projects), "at": js::num(now) }.into());
        if installs.len() > LIMIT_INSTALLS {
            let at = |v: &Value| v.get("at").and_then(Value::as_f64).unwrap_or(0.0);
            let oldest = js::js_entries(installs).into_iter().reduce(|best, x| if at(x.1) < at(best.1) { x } else { best }).map(|(k, _)| k.clone());
            if let Some(oldest) = oldest {
                installs.retain(|k, _| *k != oldest);
            }
        }
        union_stacks(p, r.stacks.iter().cloned())?;
        reopen(p, now);
    }
    patterns.put_back(state);
    Ok(remote.len())
}

/// Stores one example another install chose to send.
pub fn apply_remote_example(state: &mut Obj, install_id: &str, r: &RemotePattern, file: &str, snippet: &str, now: f64) -> Result<(), String> {
    let signature = strip_signature(r.signature);
    let id = pattern_id(r.language, r.kind, &signature);
    let mut rows: Vec<Obj> = match state.get_mut("patterns") {
        Some(Value::Array(a)) => std::mem::take(a).into_iter().map(|p| if let Value::Object(p) = p { Ok(p) } else { Err(MALFORMED.to_owned()) }).collect::<Result<_, _>>()?,
        _ => Vec::new(),
    };
    let i = match rows.iter().position(|p| text(p, "id") == Some(&id)) {
        Some(i) => i,
        None => {
            rows.push(new_pattern(&id, r.kind, r.language, &signature, now));
            rows.len() - 1
        }
    };
    let p = &mut rows[i];
    let snippet = js::take(&mask_secrets(snippet, "***"), SNIPPET_LIMIT);
    let file = js::take(js::basename(file), 120);
    let examples = array(p, "examples")?;
    if !examples.iter().any(|e| e.get("installId").and_then(Value::as_str) == Some(install_id) && e.get("snippet").and_then(Value::as_str) == Some(&snippet)) {
        examples.push(obj! { "projectId": "", "projectName": "", "file": file, "line": Value::Null, "snippet": snippet, "key": "", "name": "", "installId": install_id }.into());
        while examples.len() > LIMIT_EXAMPLES {
            examples.remove(0);
        }
    }
    union_stacks(p, r.stacks.iter().cloned())?;
    reopen(p, now);
    state.insert("patterns".into(), Value::Array(bound_patterns(rows).into_iter().map(Value::Object).collect()));
    Ok(())
}
