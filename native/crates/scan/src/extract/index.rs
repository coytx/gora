//! `extract/index.ts`: the single extraction of one root. Project code is read and parsed, never run.
use super::clients::extract_clients;
use super::drizzle::extract_drizzle_tables;
use super::flow::extract_flows;
use super::hono::extract_hono_endpoints;
use super::links::extract_links;
use super::logic_graph::{GraphInput, build_logic_graph};
use super::node_http::extract_node_http;
use super::prisma::extract_prisma;
use super::python::{PythonOptions, extract_python};
use super::resolve::Project;
use super::types::{Ctx, Handlers, PackageJson, Warnings};
use crate::ast::{self, ParseError, ScriptKind, SourceFile};
use crate::fs::ExtractorFs;
use crate::js::{self, Obj, str_of};
use crate::keys::LIMIT_ITEMS;
use crate::walk::{Listing, is_js_file, looks_bundled, walk_root};
use crate::{jsre, obj};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashSet;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const MAX_FILE_CHARS: usize = 1_000_000;
const FLOW_BUDGET_MS: u64 = 12_000;
const DEFAULT_MAX_FILES: usize = 3000;
const DEFAULT_BUDGET_MS: u64 = 20_000;

pub struct ExtractOptions<'a> {
    /// Absolute path of the project.
    pub root: String,
    pub fs: &'a dyn ExtractorFs,
    pub max_files: Option<usize>,
    pub budget_ms: Option<u64>,
    /// Root-relative folders that alone are read (and the root's own files).
    pub scope_dirs: Option<Vec<String>>,
    pub exclude_dirs: Vec<String>,
    /// Its files are read first and only cutting them counts as truncation.
    pub primary_dir: Option<String>,
    /// Only the client apps and their calls.
    pub clients_only: bool,
    /// Milliseconds since the epoch; the system clock when `None`.
    pub now: Option<&'a (dyn Fn() -> u64 + Sync)>,
}

impl<'a> ExtractOptions<'a> {
    pub fn new(root: &str, fs: &'a dyn ExtractorFs) -> ExtractOptions<'a> {
        ExtractOptions { root: root.to_owned(), fs, max_files: None, budget_ms: None, scope_dirs: None, exclude_dirs: Vec::new(), primary_dir: None, clients_only: false, now: None }
    }

    pub(crate) fn clock(&self) -> u64 {
        match self.now {
            Some(f) => f(),
            None => SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64),
        }
    }
}

#[derive(Debug, Default)]
pub struct ExtractResult {
    pub items: Vec<Obj>,
    pub stacks: Vec<String>,
    pub files_scanned: usize,
    pub truncated: bool,
    pub warnings: Vec<String>,
    pub duration_ms: u64,
    /// The `LogicSnapshot`.
    pub logic: Obj,
    /// The TypeScript code could not write this snapshot as JSON (see `FlowExtraction::unserialisable`): the caller
    /// must not save it, to behave the same.
    pub logic_unserialisable: bool,
    pub units: Option<Vec<Obj>>,
    pub seen_stacks: Option<Vec<String>>,
    pub copies: Option<Vec<Value>>,
}

impl ExtractResult {
    /// The object with the key order of the TypeScript result.
    pub fn to_json(&self) -> Value {
        let mut out = obj! {
            "items": self.items.iter().cloned().map(Value::Object).collect::<Vec<_>>(), "stacks": self.stacks.clone(), "filesScanned": self.files_scanned,
            "truncated": self.truncated, "warnings": self.warnings.clone(), "durationMs": self.duration_ms, "logic": self.logic.clone(),
        };
        if let Some(u) = &self.units {
            out.insert("units".into(), u.iter().cloned().map(Value::Object).collect::<Vec<_>>().into());
        }
        if let Some(s) = &self.seen_stacks {
            out.insert("seenStacks".into(), s.clone().into());
        }
        if let Some(c) = &self.copies {
            out.insert("copies".into(), c.clone().into());
        }
        out.into()
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn snapshot(at: u64, flows: Vec<Obj>, apps: Vec<Obj>, client_calls: Vec<Obj>, modules: Vec<Obj>, edges: Vec<Obj>, truncated: bool, warnings: Vec<String>) -> Obj {
    let list = |v: Vec<Obj>| Value::Array(v.into_iter().map(Value::Object).collect());
    let mut out = obj! { "v": 1, "source": "extract", "extractedAt": at };
    out.insert("flows".into(), list(flows));
    out.insert("apps".into(), list(apps));
    out.insert("clientCalls".into(), list(client_calls));
    out.insert("modules".into(), list(modules));
    out.insert("edges".into(), list(edges));
    out.insert("truncated".into(), truncated.into());
    out.insert("warnings".into(), warnings.into());
    out
}

fn script_kind(abs: &str) -> ScriptKind {
    if jsre!(r"\.(js|mjs|cjs)$").is_match(abs) {
        ScriptKind::Js
    } else if abs.ends_with(".jsx") {
        ScriptKind::Jsx
    } else if abs.ends_with('x') {
        ScriptKind::Tsx
    } else {
        ScriptKind::Ts
    }
}

enum Read {
    TooLarge,
    Bundled,
    Parsed(Box<SourceFile>),
    Failed(String),
}

fn read_and_parse(fs: &dyn ExtractorFs, abs: &str) -> Read {
    let text = match fs.read_file(abs) {
        Ok(t) => t,
        Err(e) => return Read::Failed(e),
    };
    if text.len() > MAX_FILE_CHARS && js::js_len(&text) > MAX_FILE_CHARS {
        return Read::TooLarge;
    }
    if is_js_file(abs) && looks_bundled(&text) {
        return Read::Bundled;
    }
    match ast::parse(text, script_kind(abs)) {
        Ok(sf) => Read::Parsed(Box::new(sf)),
        Err(e @ ParseError::TooDeep) => Read::Failed(e.to_string()),
    }
}

fn under(rel: &str, dir: &str) -> bool {
    rel.strip_prefix(dir).is_some_and(|r| r.is_empty() || r.starts_with('/'))
}

fn scope(listing: &mut Listing, opts: &ExtractOptions) {
    if opts.scope_dirs.is_none() && opts.exclude_dirs.is_empty() {
        return;
    }
    let in_scope = |abs: &String| {
        let rel = js::relative(&opts.root, abs);
        if opts.exclude_dirs.iter().any(|d| !d.is_empty() && under(&rel, d)) {
            return false;
        }
        opts.scope_dirs.as_ref().is_none_or(|dirs| !rel.contains('/') || dirs.iter().any(|d| under(&rel, d)))
    };
    for list in [&mut listing.sources, &mut listing.packages, &mut listing.tsconfigs, &mut listing.py_sources, &mut listing.sql_files, &mut listing.prisma_files] {
        list.retain(in_scope);
    }
}

/// One extraction of `opts.root`. Runs on the current thread, which needs a deep stack: see `extract_structure`.
pub(crate) fn run(opts: &ExtractOptions) -> ExtractResult {
    let started = opts.clock();
    let clock = Instant::now();
    let max_files = opts.max_files.unwrap_or(DEFAULT_MAX_FILES);
    let budget_ms = opts.budget_ms.unwrap_or(DEFAULT_BUDGET_MS);
    // an injected clock decides the budget in tests; otherwise the monotonic one
    let elapsed = || match opts.now {
        Some(f) => f().saturating_sub(started),
        None => clock.elapsed().as_millis() as u64,
    };
    let expired = || elapsed() >= budget_ms;
    let root = opts.root.as_str();
    let fs = opts.fs;
    let warnings = Warnings::default();
    let mut truncated = false;

    let mut project = Project::new(root);
    let mut listing = walk_root(root, fs, &opts.exclude_dirs, opts.scope_dirs.as_deref());
    scope(&mut listing, opts);
    let primary = opts.primary_dir.as_deref().filter(|d| !d.is_empty());
    let is_own = |abs: &String| primary.is_some_and(|p| under(&js::relative(root, abs), p));
    if primary.is_some() {
        listing.sources.sort_by_key(|a| !is_own(a));
        listing.py_sources.sort_by_key(|a| !is_own(a));
    }
    let mut sources = std::mem::take(&mut listing.sources);
    if sources.len() > max_files {
        // with a primary folder the list starts with its own files: cutting only the tail is not a truncation of the unit
        let own = if primary.is_some() { sources.iter().filter(|a| is_own(a)).count() } else { sources.len() };
        sources.truncate(max_files);
        if own > max_files || primary.is_none() {
            truncated = true;
            warnings.push(&format!("Truncated: more than {max_files} source files, only the first {max_files} were scanned"));
        }
    }

    let mut scanned = 0;
    let mut bundled = 0;
    // read and parsed in parallel, taken in the listed order; the budget is checked between chunks
    for chunk in sources.chunks(32) {
        if expired() {
            truncated = true;
            warnings.push(&format!("Truncated: the time budget ({budget_ms} ms) ran out after {scanned} files"));
            break;
        }
        for (abs, read) in chunk.iter().zip(crate::pool::map(chunk, |abs| read_and_parse(fs, abs))) {
            let rel = js::relative(root, abs);
            match read {
                Read::TooLarge => warnings.push(&format!("{rel}: skipped, file is larger than {MAX_FILE_CHARS} characters")),
                Read::Bundled => bundled += 1,
                Read::Failed(e) => warnings.push(&format!("{rel}: cannot read ({e})")),
                Read::Parsed(sf) => {
                    if let Some(line) = sf.error_line {
                        warnings.push(&format!("{rel}:{line}: syntax error, the file is only partly analysed"));
                    }
                    project.add_file(abs, *sf);
                    scanned += 1;
                }
            }
        }
    }
    if bundled > 0 {
        warnings.push(&format!("{bundled} minified or bundled JavaScript file{} skipped", if bundled == 1 { "" } else { "s" }));
    }
    project.load_configs(fs, &listing.packages, &listing.tsconfigs);
    let package_jsons: Vec<PackageJson> = listing
        .packages
        .iter()
        .filter_map(|abs| {
            let json = serde_json::from_str::<Value>(&fs.read_file(abs).ok()?).ok()?;
            Some(PackageJson { dir: js::dirname(abs).to_owned(), json: match json { Value::Object(o) => o, _ => Obj::new() } })
        })
        .collect();

    let handlers = RefCell::new(Handlers::default());
    let ctx = Ctx { root: root.to_owned(), warnings: &warnings, project: &project, handlers: &handlers, expired: &expired, package_jsons: &package_jsons };
    let duration = || opts.clock().saturating_sub(started);
    if opts.clients_only {
        let silent = Warnings::default();
        let found = extract_clients(&Ctx { warnings: &silent, root: root.to_owned(), ..ctx }, &[], &package_jsons, &[]);
        let logic = snapshot(opts.clock(), Vec::new(), found.apps, found.client_calls, Vec::new(), Vec::new(), truncated, Vec::new());
        return ExtractResult { files_scanned: scanned, truncated, warnings: warnings.take(), duration_ms: duration(), logic, ..ExtractResult::default() };
    }

    let hono = extract_hono_endpoints(&ctx);
    let node = extract_node_http(&ctx);
    // helper scripts (dev mocks, seeders) start small servers of their own: not part of the service's API
    let in_scripts = |e: &Obj| {
        let file = e.get("evidence").and_then(|v| v.get(0)).and_then(|v| v.get("file")).and_then(Value::as_str).unwrap_or("");
        jsre!(r"(^|\/)scripts\/").is_match(file)
    };
    let hono_keys: HashSet<&str> = hono.iter().map(|h| str_of(h, "key")).collect();
    let endpoints: Vec<Obj> = hono.iter().chain(node.endpoints.iter().filter(|e| !hono_keys.contains(str_of(e, "key")))).filter(|e| !in_scripts(e)).cloned().collect();
    let drizzle = extract_drizzle_tables(&ctx);
    let prisma_sources: Vec<(String, String)> = listing.prisma_files.iter().take(40).filter_map(|abs| fs.read_file(abs).ok().map(|t| (js::relative(root, abs), t))).collect();
    let prisma = extract_prisma(&prisma_sources);
    let kind_is = |i: &Obj, k: &str| str_of(i, "kind") == k;
    let tables: Vec<Obj> = drizzle.items.iter().filter(|i| kind_is(i, "table")).chain(&prisma.items).cloned().collect();
    let link_items = extract_links(&ctx, &endpoints, &drizzle.tables, &prisma.models);

    // stage 2: flows, client apps and the map, with their own warnings and sub-budget
    let logic_warnings = Warnings::default();
    let flow_start = elapsed();
    let flow_expired = || expired() || elapsed() - flow_start >= FLOW_BUDGET_MS;
    let flow_ctx = Ctx { warnings: &logic_warnings, root: root.to_owned(), ..ctx };
    let fx = extract_flows(&flow_ctx, &endpoints, &drizzle.tables, &flow_expired);
    let handler_files: Vec<u32> = handlers.borrow().values().flat_map(|h| h.iter().map(|x| x.func.f)).collect();
    let cl = extract_clients(&flow_ctx, &endpoints, &package_jsons, &handler_files);
    let graph = build_logic_graph(&GraphInput { flows: &fx.flows, handler_files: &fx.handler_files, apps: &cl.apps, client_calls: &cl.client_calls, consumers: &fx.consumers });
    let consumer_items: Vec<Obj> = fx
        .consumers
        .iter()
        .map(|c| {
            obj! {
                "key": c.queue.as_str(), "kind": "queue", "name": c.name.as_str(), "evidence": json!([{ "file": c.file, "line": c.line }]),
                "confidence": "exact", "origin": "extractor", "details": obj! { "queueKind": c.queue_kind },
            }
        })
        .collect();
    let logic_truncated = fx.truncated || graph.truncated || flow_expired();
    if flow_expired() && !fx.truncated {
        logic_warnings.push(&format!("Truncated: the flow time budget ({FLOW_BUDGET_MS} ms) ran out"));
    }
    let logic_unserialisable = fx.unserialisable;
    let logic = snapshot(opts.clock(), fx.flows, cl.apps, cl.client_calls, graph.modules, graph.edges, logic_truncated, logic_warnings.take());

    // the Python and SQL files keep a budget of their own: a full TypeScript list must not drop the SQL migrations
    let py = extract_python(
        &PythonOptions {
            fs,
            py_sources: &listing.py_sources,
            sql_files: &listing.sql_files,
            max_files: max_files.saturating_sub(sources.len()).max((max_files / 2).min(300)),
            expired: &|| match opts.now {
                Some(f) => f().saturating_sub(started) >= budget_ms,
                None => clock.elapsed().as_millis() as u64 >= budget_ms,
            },
            root,
        },
        &|m| warnings.push(m),
    );

    let mut items: Vec<Obj> = Vec::new();
    let mut keys: HashSet<String> = HashSet::new();
    let mut put = |list: &mut dyn Iterator<Item = &Obj>| {
        for item in list {
            if keys.insert(str_of(item, "key").to_owned()) {
                items.push(item.clone());
            }
        }
    };
    put(&mut endpoints.iter());
    put(&mut tables.iter());
    put(&mut node.events.iter());
    put(&mut link_items.iter().filter(|i| kind_is(i, "service") || kind_is(i, "queue")));
    put(&mut consumer_items.iter());
    put(&mut drizzle.items.iter().filter(|i| kind_is(i, "link")));
    put(&mut link_items.iter().filter(|i| kind_is(i, "link")));
    put(&mut py.items.iter());
    scanned += py.scanned;
    truncated |= py.truncated;
    if expired() && !truncated {
        truncated = true;
        warnings.push(&format!("Truncated: the time budget ({budget_ms} ms) ran out"));
    }
    if items.len() > LIMIT_ITEMS {
        items.truncate(LIMIT_ITEMS);
        truncated = true;
        warnings.push(&format!("Truncated: more than {LIMIT_ITEMS} items"));
    }

    let mut stacks: Vec<String> = Vec::new();
    if !hono.is_empty() {
        stacks.push("hono".into());
    }
    if drizzle.items.iter().any(|i| kind_is(i, "table")) {
        stacks.push("drizzle".into());
    }
    for s in &node.stacks {
        if !stacks.contains(s) {
            stacks.push(s.clone());
        }
    }
    if !prisma.items.is_empty() {
        stacks.push("prisma".into());
    }
    stacks.extend(py.stacks.iter().map(|s| (*s).to_owned()));
    ExtractResult { items, stacks, files_scanned: scanned, truncated, warnings: warnings.take(), duration_ms: duration(), logic, logic_unserialisable, ..ExtractResult::default() }
}
