//! `bindings.ts`: which client calls a screen reaches through the import graph, and which files belong to a screen
//! alone. Calls come from the structure extractor's client parser; one that matches no unique endpoint stays unmatched.
use super::context::ScanContext;
use super::facts::{BindResult, CallFact, EndpointFact, ScreenCall};
use super::files::FileKind;
use super::graph::{ImportGraph, reachable};
use super::js;
use super::keys::route_screen_key;
use super::types::{CallTotals, ScanBinding, ScanRoute, limits, scan_id};
use crate::extract::clients::extract_clients;
use crate::extract::types::{Ctx, Handlers, PackageJson, Warnings};
use crate::jsre;
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

const MAX_DEPTH: u32 = 6;
const MAX_REACH: usize = 400;

fn package_jsons_of(ctx: &ScanContext) -> Vec<PackageJson> {
    let mut out = Vec::new();
    for f in &ctx.files {
        if f.kind != FileKind::Package {
            continue;
        }
        let Some(text) = ctx.text(&f.path) else { continue };
        if let Ok(Value::Object(json)) = serde_json::from_str::<Value>(text) {
            out.push(PackageJson { dir: crate::js::dirname(&f.abs).to_owned(), json });
        }
    }
    out
}

/// Every client call the parser finds, keyed by file (root-relative).
fn find_calls(ctx: &ScanContext, endpoints: &[EndpointFact]) -> HashMap<String, Vec<CallFact>> {
    let package_jsons = package_jsons_of(ctx);
    let warnings = Warnings::default();
    let handlers = RefCell::new(Handlers::default());
    let expired = || ctx.expired();
    let ectx = Ctx { root: ctx.root.clone(), warnings: &warnings, project: &ctx.project, handlers: &handlers, expired: &expired, package_jsons: &package_jsons };
    let items: Vec<crate::js::Obj> = endpoints
        .iter()
        .map(|e| crate::obj!("kind": "endpoint", "key": e.key.as_str(), "name": format!("{} {}", e.method, e.path), "method": e.method.as_str(), "path": e.path.as_str()))
        .collect();
    let found = extract_clients(&ectx, &items, &package_jsons, &[]);
    for w in warnings.take() {
        ctx.warn(&w);
    }
    let mut by_file: HashMap<String, Vec<CallFact>> = HashMap::new();
    for c in found.client_calls {
        let text = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("");
        let Some(evidence) = c.get("evidence").and_then(|e| e.get(0)) else { continue };
        let file = evidence.get("file").and_then(Value::as_str).unwrap_or("").to_owned();
        let line = evidence.get("line").and_then(Value::as_u64).unwrap_or(1) as u32;
        let method = text("method").to_owned();
        let call_key = format!("endpoint:{method} {}", text("pathShape"));
        let endpoint = c.get("endpoint").and_then(Value::as_str).map(str::to_owned);
        by_file.entry(file.clone()).or_default().push(CallFact { file, line, method, call_key, endpoint });
    }
    by_file
}

struct Pair<'a> {
    screen: std::rc::Rc<str>,
    call: &'a CallFact,
    own: bool,
    binding: ScanBinding,
}

/// Keeps a fair share of bindings per screen when over the cap. Input is sorted by screen, file, line.
fn cap_fairly(pairs: Vec<Pair<'_>>, cap: usize) -> Vec<Pair<'_>> {
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut at: HashMap<&str, usize> = HashMap::new();
    for (i, p) in pairs.iter().enumerate() {
        let g = *at.entry(&p.screen).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[g].push(i);
    }
    // own-file calls first, then shared-file calls; inside each by file and line
    for g in &mut groups {
        g.sort_by(|&a, &b| {
            let (a, b) = (&pairs[a], &pairs[b]);
            b.own.cmp(&a.own).then_with(|| js::cmp_utf16(&a.call.file, &b.call.file)).then_with(|| a.call.line.cmp(&b.call.line))
        });
    }
    let per_screen = (cap / groups.len().max(1)).max(5);
    let sum = |level: usize| groups.iter().map(|g| g.len().min(level)).sum::<usize>();
    let mut limits: Vec<usize> = groups.iter().map(|g| g.len().min(per_screen)).collect();
    if sum(per_screen) > cap {
        // trim the biggest screens first: the largest level whose sum fits, then the remainder in screen order
        let mut level = per_screen;
        while level > 0 && sum(level) > cap {
            level -= 1;
        }
        limits = groups.iter().map(|g| g.len().min(level)).collect();
        let mut total: usize = limits.iter().sum();
        for (i, g) in groups.iter().enumerate() {
            if total >= cap {
                break;
            }
            if limits[i] < g.len().min(per_screen) {
                limits[i] += 1;
                total += 1;
            }
        }
    }
    let mut kept = vec![false; pairs.len()];
    for (g, limit) in groups.iter().zip(limits) {
        for &i in g.iter().take(limit) {
            kept[i] = true;
        }
    }
    drop(at);
    pairs.into_iter().enumerate().filter(|(i, _)| kept[*i]).map(|(_, p)| p).collect()
}

pub fn bind_calls(ctx: &ScanContext, graph: &ImportGraph, routes: &[ScanRoute], endpoints: &[EndpointFact], max_bindings: usize) -> BindResult {
    let calls_by_file = find_calls(ctx, endpoints);
    let eligible: Vec<&ScanRoute> = routes.iter().filter(|r| r.confidence != "low").collect();
    let file_kind: HashMap<&str, FileKind> = ctx.files.iter().map(|f| (f.path.as_str(), f.kind)).collect();

    // Ownership counts the routes that are real screens: a low-confidence route points at the router file, which would
    // make every file "shared".
    let mut reach: HashMap<&str, Vec<(String, u32)>> = HashMap::new();
    let mut owners: HashMap<String, u32> = HashMap::new();
    let mut reach_cut = false;
    for r in &eligible {
        if ctx.expired() {
            reach_cut = true;
            ctx.truncate("The time budget ran out while following imports from screens");
            break;
        }
        let depth = reachable(graph, &r.file, MAX_DEPTH, MAX_REACH);
        if depth.len() >= MAX_REACH {
            ctx.truncate(&format!("A screen reaches more than {MAX_REACH} files: only the nearest were followed"));
        }
        for (f, _) in &depth {
            *owners.entry(f.clone()).or_default() += 1;
        }
        reach.insert(&r.id, depth);
    }

    let mut pairs: Vec<Pair> = Vec::new();
    let mut sites: HashMap<(&str, u32), &CallFact> = HashMap::new();
    // hostile trees could multiply calls by screens without bound
    const MAX_PAIRS: usize = 200_000;
    'routes: for r in &eligible {
        let Some(depth) = reach.get(r.id.as_str()) else { continue };
        let screen: std::rc::Rc<str> = match &r.screen_key {
            Some(k) => k.as_str().into(),
            None => route_screen_key(&r.app, &r.route).into(),
        };
        let mut seen = HashSet::new();
        for (file, _) in depth {
            for call in calls_by_file.get(file).into_iter().flatten() {
                let endpoint = call.endpoint.as_ref().unwrap_or(&call.call_key);
                let id = scan_id("binding", &[&screen, endpoint, &call.file, &call.line.to_string()]);
                if !seen.insert(id.clone()) {
                    continue;
                }
                sites.insert((&call.file, call.line), call);
                if pairs.len() >= MAX_PAIRS {
                    ctx.truncate("Too many call bindings: the rest were not listed");
                    break 'routes;
                }
                let matched = u32::from(call.endpoint.as_ref().is_some_and(|e| !e.is_empty()));
                pairs.push(Pair {
                    screen: screen.clone(),
                    call,
                    own: *file == r.file || owners.get(file).copied().unwrap_or(0) == 1,
                    binding: ScanBinding {
                        id,
                        screen: screen.to_string(),
                        endpoint: endpoint.clone(),
                        file: call.file.clone(),
                        line: call.line,
                        matched,
                        unmatched: 1 - matched,
                    },
                });
            }
        }
    }
    pairs.sort_by(|a, b| {
        js::cmp_utf16(&a.screen, &b.screen)
            .then_with(|| js::cmp_utf16(&a.call.file, &b.call.file))
            .then_with(|| a.call.line.cmp(&b.call.line))
            .then_with(|| js::cmp_utf16(&a.binding.endpoint, &b.binding.endpoint))
    });
    if pairs.len() > max_bindings {
        let before = pairs.len();
        pairs = cap_fairly(pairs, max_bindings);
        ctx.truncate(&format!("More than {max_bindings} call bindings: {} were left out, a fair share per screen was kept", before - pairs.len()));
    }

    // totals count distinct call sites reached by any screen, before the cap
    let total = sites.len() as u32;
    let matched = sites.values().filter(|c| c.endpoint.as_ref().is_some_and(|e| !e.is_empty())).count() as u32;

    // files that belong to one screen alone: its own file, the Next siblings, then what no other screen reaches
    let mut files: HashMap<String, Vec<String>> = HashMap::new();
    for r in &eligible {
        // a cut reach loop gives partial ownership, which must not claim files: route file only
        if reach_cut {
            files.insert(r.id.clone(), vec![r.file.clone()]);
            continue;
        }
        let Some(depth) = reach.get(r.id.as_str()) else { continue };
        let mut list: Vec<&str> = vec![&r.file];
        let mut listed: HashSet<&str> = HashSet::from([r.file.as_str()]);
        if r.kind == "next-app" {
            let dir = crate::js::dirname(&r.file);
            for f in &ctx.files {
                if f.kind == FileKind::Source
                    && crate::js::dirname(&f.path) == dir
                    && jsre!(r"^(loading|error|template)\.(tsx|ts|jsx|js|mjs|cjs)$").is_match(js::base_of(&f.path))
                    && listed.insert(&f.path)
                {
                    list.push(&f.path);
                }
            }
        }
        let mut own: Vec<&(String, u32)> = depth
            .iter()
            .filter(|(f, _)| matches!(file_kind.get(f.as_str()), Some(FileKind::Source | FileKind::Style)) && owners.get(f).copied().unwrap_or(0) == 1)
            .collect();
        own.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| js::cmp_utf16(&a.0, &b.0)));
        for (f, _) in own {
            if listed.insert(f) {
                list.push(f);
            }
        }
        if list.len() > limits::ROUTE_FILES {
            ctx.truncate(&format!("A screen owns more than {} files: only the nearest are listed", limits::ROUTE_FILES));
        }
        files.insert(r.id.clone(), list.into_iter().take(limits::ROUTE_FILES).map(str::to_owned).collect());
    }

    let calls = pairs.iter().map(|p| ScreenCall { call: p.call.clone(), screen: p.screen.to_string() }).collect();
    BindResult {
        bindings: pairs.into_iter().map(|p| p.binding).collect(),
        calls,
        totals: CallTotals { total, matched, unmatched: total - matched },
        files,
    }
}
