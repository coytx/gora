//! `code-checks.ts`: the stage 3 rules that need code, over the stored scan, the design model and the server's requests.
use super::css::{CssFile, CssTokenOptions, check_css_tokens};
use super::drift::{DriftInput, canon_ref, compute_drift, refs_of, same_endpoint};
use super::facts::EndpointFact;
use super::js;
use super::keys::route_screen_key;
use super::lint::{LintFile, LintOptions, lint_design_code};
use super::matching::match_routes_to_screens;
use super::model::{DesignModel, Screen, belongs_to, effective_severity, title_of};
use super::report::{RuleReport, Violation};
use super::types::{DesignScan, ScanRoute};
use crate::jsre;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// A screenshot attached to a state of a screen.
#[derive(Deserialize, Clone, Debug)]
pub struct ShotRef {
    pub screen: String,
    pub state: String,
}

pub struct CodeChecksInput<'a> {
    pub model: &'a DesignModel,
    pub scan: &'a DesignScan,
    pub endpoints: &'a [EndpointFact],
    /// False when the server structure has no code snapshot.
    pub endpoints_known: bool,
    /// Screen keys under an active claim.
    pub claimed: &'a HashSet<String>,
    pub shots: &'a [ShotRef],
    /// Keep only the violations of this entity (a screen with its actions).
    pub only: Option<&'a str>,
}

const VIOLATION_CAP: usize = 200;

fn no_text(s: &str) -> String {
    js::squash_spaces(js::trim(s))
}

struct Matched<'a> {
    screen: &'a Screen,
    route: &'a ScanRoute,
}

/// The design's screens paired with the scan's routes, freshly.
fn pairs<'a>(model: &'a DesignModel, scan: &'a DesignScan) -> Vec<Matched<'a>> {
    let by_route = match_routes_to_screens(&scan.routes, &model.screens);
    let screens: HashMap<&str, &Screen> = model.screens.iter().map(|s| (s.key.as_str(), s)).collect();
    scan.routes.iter().filter_map(|r| by_route.get(&r.id).and_then(|k| screens.get(k.as_str())).map(|&screen| Matched { screen, route: r })).collect()
}

fn files_of(route: &ScanRoute) -> &[String] {
    match route.files.as_deref() {
        Some(f) if !f.is_empty() => f,
        _ => std::slice::from_ref(&route.file),
    }
}

fn report(id: &str, severity: &str, mut violations: Vec<Violation>) -> RuleReport {
    violations.truncate(VIOLATION_CAP);
    RuleReport { id: id.into(), severity: severity.into(), title: title_of(id).into(), violations }
}

/// A blocking rule's finds in the claimed places, and the rest as warnings.
fn split_reports(reports: &mut Vec<RuleReport>, id: &str, severity: &str, own: Vec<Violation>, rest: Vec<Violation>) {
    reports.push(report(id, severity, own));
    if rest.is_empty() {
        return;
    }
    if severity == "block" {
        reports.push(report(id, "warn", rest));
    } else if let Some(last) = reports.last_mut() {
        last.violations.extend(rest);
    }
}

pub fn run_code_checks(input: &CodeChecksInput) -> Vec<RuleReport> {
    let CodeChecksInput { model, scan, .. } = input;
    let only = input.only.filter(|o| !o.is_empty());
    let keep = |v: &Violation| only.is_none_or(|o| belongs_to(&v.at, o));
    let kept = |mut v: Vec<Violation>| {
        v.retain(|x| keep(x));
        v
    };
    let checks = model.checks();
    let mut reports = Vec::new();
    let matched = pairs(model, scan);
    let route_of: HashSet<&str> = matched.iter().map(|m| m.screen.key.as_str()).collect();
    let raw_by_file: HashMap<&str, _> = scan.raw_values.iter().map(|r| (r.file.as_str(), r)).collect();
    let mut raw_line: HashMap<&str, u32> = HashMap::new();
    for d in &scan.drift {
        if d.status == "raw-value"
            && let Some(line) = d.at.as_ref().and_then(|w| w.line).filter(|&l| l != 0)
        {
            raw_line.insert(&d.subject, line);
        }
    }

    // binding.exists
    let severity = effective_severity("binding.exists", checks);
    if severity != "off" {
        let mut v = Vec::new();
        let live: Vec<&EndpointFact> = input.endpoints.iter().filter(|e| e.in_code || e.approved).collect();
        // with no code snapshot and no approved plan nothing can be judged
        if input.endpoints_known || !live.is_empty() {
            for s in &model.screens {
                let reads = s.data.iter().map(|d| (s.key.clone(), d.reads.as_str(), d.planned == Some(true)));
                let calls = s
                    .actions
                    .iter()
                    .filter_map(|a| a.calls.as_deref().filter(|c| !c.is_empty()).map(|c| (format!("{}@{}", s.key, a.id), c, a.planned == Some(true))));
                for (at, reference, planned) in reads.chain(calls) {
                    let canon = canon_ref(reference);
                    if live.iter().any(|e| same_endpoint(&canon, &e.key)) {
                        continue;
                    }
                    let note = if planned { " (it is marked planned)" } else { "" };
                    v.push(Violation {
                        message: format!("{at} is bound to {reference}, which is in neither the code nor the approved server plan{note}"),
                        at,
                        fix: "Build the request (structure propose_plan, then the owner approves it) or bind the action to a request that exists (design bind).".into(),
                    });
                }
            }
        }
        reports.push(report("binding.exists", severity, kept(v)));
    }

    // code.raw-values: block in the files of a claimed screen, warn elsewhere
    let severity = effective_severity("code.raw-values", checks);
    if severity != "off" {
        let (mut in_claimed, mut elsewhere) = (Vec::new(), Vec::new());
        for m in &matched {
            for f in files_of(m.route) {
                let Some(raw) = raw_by_file.get(f.as_str()).filter(|r| r.colors + r.sizes + r.spacing > 0) else { continue };
                let line = raw_line.get(f.as_str()).map(|l| format!(":{l}")).unwrap_or_default();
                let v = Violation {
                    at: m.screen.key.clone(),
                    message: format!("{f}{line}: {} colour, {} size and {} spacing literals outside tokens", raw.colors, raw.sizes, raw.spacing),
                    fix: "Replace literal colours, pixel sizes and spacing with the brand tokens (var(--token) or the token's class).".into(),
                };
                if input.claimed.contains(&m.screen.key) { in_claimed.push(v) } else { elsewhere.push(v) }
            }
        }
        split_reports(&mut reports, "code.raw-values", severity, kept(in_claimed), kept(elsewhere));
    }

    // code.unplanned-calls: block for calls in the screen's own files, warn for calls in shared files
    let severity = effective_severity("code.unplanned-calls", checks);
    if severity != "off" {
        let (mut own, mut shared) = (Vec::new(), Vec::new());
        let mut seen = HashSet::new();
        let mut by_screen: HashMap<&str, Vec<_>> = HashMap::new();
        for b in &scan.bindings {
            by_screen.entry(&b.screen).or_default().push(b);
        }
        for m in &matched {
            let key = m.route.screen_key.clone().unwrap_or_else(|| route_screen_key(&m.route.app, &m.route.route));
            let refs = refs_of(m.screen);
            let own_files: HashSet<&str> = files_of(m.route).iter().map(String::as_str).collect();
            for b in by_screen.get(key.as_str()).into_iter().flatten() {
                if refs.iter().any(|r| same_endpoint(&r.key, &b.endpoint)) {
                    continue;
                }
                if !seen.insert(format!("{}|{}|{}|{}", m.screen.key, b.endpoint, b.file, b.line)) {
                    continue;
                }
                let unknown = if b.unmatched > 0 { " (not a request of the server structure)" } else { "" };
                let v = Violation {
                    at: m.screen.key.clone(),
                    message: format!("{}:{} calls {}{unknown}, which is not in the schema of {}", b.file, b.line, b.endpoint, m.screen.key),
                    fix: "Add the request to the screen (set_screen data or an action, then bind), or remove the call if the screen should not make it.".into(),
                };
                if own_files.contains(b.file.as_str()) { own.push(v) } else { shared.push(v) }
            }
        }
        split_reports(&mut reports, "code.unplanned-calls", severity, kept(own), kept(shared));
    }

    // css.token-drift: the brand's tokens against the CSS values, from the stored token list
    let severity = effective_severity("css.token-drift", checks);
    if severity != "off" {
        let (drift, _) = compute_drift(&DriftInput {
            model,
            routes: &scan.routes,
            tokens: &scan.tokens,
            raw: &[],
            bindings: &[],
            states: &[],
            endpoints: input.endpoints,
            endpoints_known: false,
            scanned_apps: &[],
        });
        let v: Vec<Violation> = drift
            .iter()
            .filter(|d| d.status == "token-diverged")
            .map(|d| {
                let place = d.at.as_ref().map(|w| match w.line.filter(|&l| l != 0) {
                    Some(l) => format!(" ({}:{l})", w.file),
                    None => format!(" ({})", w.file),
                });
                Violation {
                    at: d.subject.strip_suffix("#dark").unwrap_or(&d.subject).to_owned(),
                    message: format!("{}{}", no_text(&d.message), place.unwrap_or_default()),
                    fix: "Make the CSS value and the brand token agree: change the CSS token scope, or change the brand token if the CSS is the intended value.".into(),
                }
            })
            .collect();
        reports.push(report("css.token-drift", severity, kept(v)));
    }

    // shots.coverage
    let severity = effective_severity("shots.coverage", checks);
    if severity != "off" {
        let have: HashSet<String> = input.shots.iter().map(|s| format!("{}#{}", s.screen, s.state)).collect();
        let mut v = Vec::new();
        for s in &model.screens {
            if s.source.is_none() && !route_of.contains(s.key.as_str()) {
                continue;
            }
            let missing: Vec<&str> =
                s.states.iter().filter(|st| st.not_needed.is_none() && !have.contains(&format!("{}#{}", s.key, st.id))).map(|st| st.id.as_str()).collect();
            if !missing.is_empty() {
                let word = if missing.len() == 1 { "state" } else { "states" };
                v.push(Violation {
                    at: s.key.clone(),
                    message: format!("{} has no screenshot for {word} {}", s.key, missing.join(", ")),
                    fix: "Open each state in the preview and attach a screenshot (design attach_shot).".into(),
                });
            }
        }
        reports.push(report("shots.coverage", severity, kept(v)));
    }
    reports
}

// ---- anti-slop lint over the files of the screens a task claims ----
const MAX_LINT_FILES: usize = 60;
const MAX_LINT_BYTES: usize = 200_000;
const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;

/// Relative, and never climbing out of the root.
fn safe_rel(rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') {
        return false;
    }
    let mut parts: Vec<&str> = Vec::new();
    for s in rel.split('/') {
        match s {
            "" | "." => {}
            ".." if parts.last().is_some_and(|p| *p != "..") => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    !parts.iter().any(|p| p.split('\\').any(|x| x == ".."))
}

/// The first 200k UTF-16 units of a regular file; `None` when it vanished, is unreadable or is not a file.
fn read_capped(root: &str, rel: &str) -> Option<String> {
    use std::io::Read;
    // `join(root, rel)`: the path is relative here
    let path = Path::new(root).join(rel);
    if !std::fs::metadata(&path).ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(&path).ok()?.take(MAX_READ_BYTES).read_to_end(&mut bytes).ok()?;
    Some(js::take(&String::from_utf8_lossy(&bytes), MAX_LINT_BYTES))
}

pub fn lint_screens(root: &str, model: &DesignModel, scan: &DesignScan, screen_keys: &[String], claimed: Option<&HashSet<String>>) -> Vec<RuleReport> {
    let mut reports: Vec<RuleReport> = Vec::new();
    let matched = pairs(model, scan);
    let mut accent_names = vec!["accent".to_owned()];
    accent_names.extend(model.brand_tokens().iter().filter(|t| t.role.as_deref() == Some("accent")).filter_map(|t| t.key.rsplit('.').next().map(str::to_owned)));
    let options = LintOptions { checks: model.checks(), accent_names };
    let mut done = HashSet::new();
    for key in screen_keys {
        if !done.insert(key) {
            continue;
        }
        let Some(m) = matched.iter().find(|x| x.screen.key == *key) else { continue };
        let loaded: Vec<(&str, String)> =
            files_of(m.route).iter().filter(|f| safe_rel(f)).take(MAX_LINT_FILES).filter_map(|f| read_capped(root, f).map(|c| (f.as_str(), c))).collect();
        if loaded.is_empty() {
            continue;
        }
        let files: Vec<LintFile> = loaded.iter().map(|(path, content)| LintFile { path, content }).collect();
        let is_claimed = claimed.is_none_or(|c| c.contains(key));
        for r in lint_design_code(&files, &options) {
            // like the other rules: a blocking finding blocks only in the files of a claimed screen
            let severity = if !is_claimed && r.severity == "block" { "warn" } else { r.severity.as_str() };
            let at = match reports.iter().position(|x| x.id == r.rule && x.severity == severity) {
                Some(i) => i,
                None => {
                    reports.push(report(&r.rule, severity, Vec::new()));
                    reports.len() - 1
                }
            };
            reports[at].violations.push(Violation { at: key.clone(), message: format!("{}: {}", r.at, no_text(&r.message)), fix: r.fix.clone() });
        }
    }
    reports
}

// ---- CSS variables used but declared nowhere ----
const MAX_STYLE_FILES: usize = 300;
const MAX_STYLE_BYTES: usize = 6_000_000;

pub fn undeclared_token_reports(root: &str, model: &DesignModel, style_files: &[String]) -> Vec<RuleReport> {
    let severity = effective_severity("css.token-drift", model.checks());
    if severity == "off" {
        return Vec::new();
    }
    let candidates: Vec<&String> = style_files.iter().filter(|f| safe_rel(f)).collect();
    // a variable declared in a stylesheet that was not read would read as "declared nowhere": over the cap, say nothing
    if candidates.len() > MAX_STYLE_FILES {
        return Vec::new();
    }
    let mut loaded: Vec<(&str, String)> = Vec::new();
    let mut units = 0;
    for f in candidates {
        let Some(content) = read_capped(root, f) else { continue };
        units += js::len(&content);
        if units > MAX_STYLE_BYTES {
            return Vec::new();
        }
        loaded.push((f, content));
    }
    if loaded.is_empty() {
        return Vec::new();
    }
    let files: Vec<CssFile> = loaded.iter().map(|(path, content)| CssFile { path, content }).collect();
    let result = check_css_tokens(&files, &model.brand_tokens(), &CssTokenOptions { checks: model.checks(), claimed_files: None });
    let violations: Vec<Violation> = result
        .findings
        .into_iter()
        .filter(|f| f.rule == "css.token-drift" && f.message.contains("undeclared token"))
        .filter(|f| {
            // variables a library defines at runtime
            let name = jsre!(r"var\((--[\w-]+)\)").captures(&f.message).and_then(|m| m.get(1)).map_or("", |g| g.as_str());
            !jsre!(r"^--(tw-|radix-|cmdk-|vaul-|sonner-|rsbs-|swiper-|embla-)").is_match(name)
        })
        .map(|f| Violation { message: no_text(&f.message), at: f.at, fix: f.fix })
        .collect();
    if violations.is_empty() { Vec::new() } else { vec![report("css.token-drift", severity, violations)] }
}
