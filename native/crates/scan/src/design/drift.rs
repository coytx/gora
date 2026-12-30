//! `drift.ts`: design versus code. Pure functions over plain data.
use super::colors::same_color;
use super::css::{css_var_name_of_token, px_values};
use super::facts::{EndpointFact, RawFact, StateHints};
use super::js;
use super::keys::route_screen_key;
use super::matching::{app_of_screen_key, match_routes_to_screens};
use super::model::{DesignModel, Screen, canonical_endpoint_ref};
use super::types::{ScanBinding, ScanDrift, ScanRoute, ScanToken, Where, drift_id, limits};
use crate::jsre;
use crate::keys::endpoint_suffix_match;
use std::collections::{HashMap, HashSet};

pub struct DriftInput<'a> {
    pub model: &'a DesignModel,
    /// `screen_key` is set where a route is matched to a design screen.
    pub routes: &'a [ScanRoute],
    pub tokens: &'a [ScanToken],
    pub raw: &'a [RawFact],
    pub bindings: &'a [ScanBinding],
    /// By route id.
    pub states: &'a [(String, StateHints)],
    pub endpoints: &'a [EndpointFact],
    /// False when the server structure has no code snapshot: request-gone is then never reported.
    pub endpoints_known: bool,
    /// App ids found in code.
    pub scanned_apps: &'a [String],
}

/// Most severe first; the cap cuts from the end.
const SEVERITY: [&str; 8] =
    ["request-gone", "binding-without-call", "unplanned-call", "missing-in-code", "token-diverged", "state-not-found", "extra-in-code", "raw-value"];
/// A hostile model against hostile code could multiply without bound; the list is cut to 1500 anyway.
const MAX_FOUND: usize = 100_000;

fn clip(s: &str, n: usize) -> String {
    if js::len(s) > n { format!("{}…", js::take_str(s, n - 1)) } else { s.to_owned() }
}

/// An endpoint key without its unit prefix: `endpoint:orders/GET /x` -> `endpoint:GET /x`.
fn strip_unit(key: &str) -> std::borrow::Cow<'_, str> {
    jsre!(r"^endpoint:[a-z0-9][a-z0-9-]*\/([A-Z]+ \/)").replace(key, "endpoint:${1}")
}
pub fn canon_ref(reference: &str) -> String {
    let canon = canonical_endpoint_ref(reference).unwrap_or_else(|| js::trim(reference).to_owned());
    strip_unit(&canon).into_owned()
}
pub fn same_endpoint(a: &str, b: &str) -> bool {
    let (x, y) = (strip_unit(a), strip_unit(b));
    x == y || endpoint_suffix_match(&x, &y) || endpoint_suffix_match(&y, &x)
}

pub struct Ref {
    pub key: String,
    pub planned: bool,
}

/// The endpoints a screen reads and calls.
pub fn refs_of(screen: &Screen) -> Vec<Ref> {
    let reads = screen.data.iter().map(|d| Ref { key: canon_ref(&d.reads), planned: d.planned == Some(true) });
    let calls = screen
        .actions
        .iter()
        .filter_map(|a| a.calls.as_deref().filter(|c| !c.is_empty()).map(|c| Ref { key: canon_ref(c), planned: a.planned == Some(true) }));
    reads.chain(calls).collect()
}

fn norm_value(v: &str) -> String {
    let mut s = js::trim(v).to_lowercase();
    if let Some(rest) = s.strip_suffix("!important") {
        s = js::trim_end(rest).to_owned();
    }
    px_values(&js::squash_spaces(&s))
}

#[derive(Default)]
struct Out {
    items: Vec<ScanDrift>,
}

impl Out {
    fn push(&mut self, status: &str, subject: &str, message: &str, at: Option<(&str, Option<u32>)>, probable: bool) {
        if self.items.len() >= MAX_FOUND {
            return;
        }
        let at = at.filter(|w| !w.0.is_empty()).map(|(file, line)| Where { file: clip(file, limits::PATH), line: line.filter(|&l| l != 0) });
        let subject = clip(subject, limits::KEY);
        self.items.push(ScanDrift {
            id: drift_id(status, &subject, at.as_ref()),
            status: status.to_owned(),
            subject,
            message: clip(message, limits::TEXT),
            at,
            probable: probable.then_some(true),
        });
    }
}

fn token_drift(input: &DriftInput, out: &mut Out) {
    let mut by_name: HashMap<&str, Vec<&ScanToken>> = HashMap::new();
    for t in input.tokens {
        by_name.entry(&t.name).or_default().push(t);
    }
    for list in by_name.values_mut() {
        list.sort_by(|a, b| js::cmp_utf16(&a.id, &b.id));
    }
    for bt in input.model.brand_tokens() {
        if bt.alias.as_deref().is_some_and(|a| !a.is_empty()) {
            continue;
        }
        let parts: Vec<&str> = bt.key.strip_prefix("token:").unwrap_or(&bt.key).split('.').collect();
        let last = parts.last().copied().unwrap_or("");
        let is_color = bt.kind == "color";
        // the bare `--primary` form is only a candidate for a two-part key like token:color.primary
        let mut names = vec![css_var_name_of_token(&bt.key)];
        if parts.len() == 2 {
            names.push(format!("--{last}"));
            if is_color {
                names.push(format!("--color-{last}"));
            }
        }
        let mut seen = HashSet::new();
        let candidates: Vec<&ScanToken> = names.iter().filter(|n| seen.insert(n.as_str())).flat_map(|n| by_name.get(n.as_str()).into_iter().flatten().copied()).collect();
        type Pick = fn(&ScanToken) -> Option<&String>;
        let themes: Vec<(&str, Option<&str>, Pick)> = if is_color {
            vec![
                ("light", bt.themes.as_ref().map(|t| t.light.as_str()), |t| t.values.light.as_ref().or(t.values.default.as_ref())),
                ("dark", bt.themes.as_ref().map(|t| t.dark.as_str()), |t| t.values.dark.as_ref()),
            ]
        } else {
            vec![("light", bt.value.as_deref(), |t| t.values.default.as_ref().or(t.values.light.as_ref()))]
        };
        for (theme, want, pick) in themes {
            let Some(want) = want.filter(|w| !w.is_empty()) else { continue };
            let wants_color = is_color && same_color(want, want, true);
            for t in &candidates {
                let Some(have) = pick(t).filter(|h| !h.is_empty() && !jsre!(r"var\(|calc\(|env\(|\$\{").is_match(h)) else { continue };
                let differs = if is_color {
                    // only judge when both sides are colours
                    if !wants_color || !same_color(have, have, true) {
                        continue;
                    }
                    !same_color(want, have, true)
                } else {
                    norm_value(want) != norm_value(have)
                };
                if !differs {
                    break; // a candidate that agrees settles it
                }
                let subject = if theme == "dark" { format!("{}#dark", bt.key) } else { bt.key.clone() };
                let label = if is_color { format!(" ({theme})") } else { String::new() };
                let message = format!("Token {}{label} is {want} in the design but {have} in {} at {}.", bt.key, t.name, t.source.file);
                out.push("token-diverged", &subject, &message, Some((&t.source.file, t.source.line)), false);
                break;
            }
        }
    }
}

/// The drift list and whether it was cut.
pub fn compute_drift(input: &DriftInput) -> (Vec<ScanDrift>, bool) {
    let mut out = Out::default();
    run(input, &mut out);
    let mut seen = HashSet::new();
    let rank = |s: &str| SEVERITY.iter().position(|x| *x == s).unwrap_or(0);
    let mut items: Vec<ScanDrift> = out.items.into_iter().filter(|d| seen.insert(d.id.clone())).collect();
    items.sort_by(|a, b| rank(&a.status).cmp(&rank(&b.status)).then_with(|| js::cmp_utf16(&a.subject, &b.subject)).then_with(|| js::cmp_utf16(&a.id, &b.id)));
    let truncated = items.len() > limits::DRIFT;
    items.truncate(limits::DRIFT);
    (items, truncated)
}

fn run(input: &DriftInput, out: &mut Out) {
    let screens = &input.model.screens;
    let screen_by_key: HashMap<&str, &Screen> = screens.iter().map(|s| (s.key.as_str(), s)).collect();
    let known = |r: &ScanRoute| r.screen_key.as_deref().filter(|k| screen_by_key.contains_key(k)).map(str::to_owned);
    // trust a screen key the caller set; fill the rest by matching
    let matched = match_routes_to_screens(input.routes.iter().filter(|r| known(r).is_none()), screens);
    let mut screen_of_route: HashMap<&str, String> = HashMap::new();
    for r in input.routes {
        if let Some(k) = known(r).or_else(|| matched.get(&r.id).cloned()) {
            screen_of_route.insert(&r.id, k);
        }
    }
    let mut sorted: Vec<&ScanRoute> = input.routes.iter().collect();
    sorted.sort_by(|a, b| js::cmp_utf16(&a.id, &b.id));
    let mut screen_routes: Vec<(&str, &ScanRoute)> = Vec::new();
    let mut route_of_screen: HashMap<&str, &ScanRoute> = HashMap::new();
    for r in sorted {
        if let Some(k) = screen_of_route.get(r.id.as_str())
            && !route_of_screen.contains_key(k.as_str())
        {
            route_of_screen.insert(k, r);
            screen_routes.push((k, r));
        }
    }
    let scanned: HashSet<&str> = input.scanned_apps.iter().map(String::as_str).collect();
    let apps_with_design: HashSet<&str> = screens.iter().map(|s| app_of_screen_key(&s.key)).collect();

    for s in screens {
        let app = app_of_screen_key(&s.key);
        if route_of_screen.contains_key(s.key.as_str()) || !scanned.contains(app) {
            continue;
        }
        let message = format!("Screen {} (route {}) is in the design but no route of app {app} matches it in the code.", s.key, s.route);
        out.push("missing-in-code", &s.key, &message, s.source_file().map(|f| (f, None)), false);
    }

    for r in input.routes {
        if screen_of_route.contains_key(r.id.as_str()) || r.confidence == "low" || !apps_with_design.contains(r.app.as_str()) {
            continue;
        }
        let message = format!("Route {} of app {} ({}) is in the code but has no screen in the design.", r.route, r.app, r.file);
        out.push("extra-in-code", &route_screen_key(&r.app, &r.route), &message, Some((&r.file, None)), false);
    }

    token_drift(input, out);

    for f in input.raw {
        if f.colors == 0 && f.sizes == 0 && f.spacing == 0 {
            continue;
        }
        let message = format!("{} has {} literal colours, {} literal sizes and {} literal spacing values outside tokens.", f.file, f.colors, f.sizes, f.spacing);
        out.push("raw-value", &f.file, &message, Some((&f.file, f.lines.first().copied())), false);
    }

    let states: HashMap<&str, &StateHints> = input.states.iter().map(|(id, h)| (id.as_str(), h)).collect();
    for &(key, r) in &screen_routes {
        let (Some(s), Some(hints)) = (screen_by_key.get(key), states.get(r.id.as_str())) else { continue };
        if r.file.is_empty() || r.confidence == "low" {
            continue;
        }
        for st in &s.states {
            let found = match st.id.as_str() {
                "loading" => hints.loading.found,
                "empty" => hints.empty.found,
                "error" => hints.error.found,
                _ => continue,
            };
            if st.not_needed.is_some() || found {
                continue;
            }
            let message = format!("Screen {key} describes a {} state but no sign of it was found in {} (a guess: it may be built another way).", st.id, r.file);
            out.push("state-not-found", &format!("{key}#{}", st.id), &message, Some((&r.file, None)), true);
        }
    }

    let refs: HashMap<&str, Vec<Ref>> = screen_by_key.iter().map(|(k, s)| (*k, refs_of(s))).collect();
    // unplanned-call: only for calls in the screen's own files; a shared module says nothing about one screen
    for b in input.bindings {
        let (Some(s_refs), Some(route)) = (refs.get(b.screen.as_str()), route_of_screen.get(b.screen.as_str())) else { continue };
        if route.files.as_ref().is_some_and(|f| !f.is_empty() && !f.contains(&b.file)) {
            continue;
        }
        if s_refs.iter().any(|r| same_endpoint(&r.key, &b.endpoint)) {
            continue;
        }
        let gone = if b.unmatched > 0 { " The request is also missing from the server structure." } else { "" };
        let message = format!("{}:{} calls {} for screen {}, but the design does not list that request.{gone}", b.file, b.line, b.endpoint, b.screen);
        out.push("unplanned-call", &format!("{}:{}", b.screen, b.endpoint), &message, Some((&b.file, Some(b.line))), false);
    }

    let mut reached: HashMap<&str, Vec<&str>> = HashMap::new();
    for b in input.bindings {
        reached.entry(&b.screen).or_default().push(&b.endpoint);
    }
    for &(key, r) in &screen_routes {
        let Some(s_refs) = refs.get(key).filter(|_| r.confidence != "low") else { continue };
        let calls = reached.get(key).map_or(&[][..], Vec::as_slice);
        for reference in s_refs {
            if reference.planned || calls.iter().any(|e| same_endpoint(&reference.key, e)) {
                continue;
            }
            let message = format!("Screen {key} uses {} in the design but {} has no call to it.", reference.key, r.file);
            out.push("binding-without-call", &format!("{key}:{}", reference.key), &message, Some((&r.file, None)), false);
        }
    }

    if input.endpoints_known {
        let live: Vec<&EndpointFact> = input.endpoints.iter().filter(|e| e.in_code || e.approved).collect();
        for s in screens {
            for reference in refs_of(s) {
                if reference.planned || live.iter().any(|e| same_endpoint(&reference.key, &e.key)) {
                    continue;
                }
                let message = format!("Screen {} uses {} but the server has no such request in code and none is approved in the plan.", s.key, reference.key);
                out.push("request-gone", &format!("{}:{}", s.key, reference.key), &message, None, false);
            }
        }
    }
}
