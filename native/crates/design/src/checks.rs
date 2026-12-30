//! The rule checks of stages 1 and 2 and the link check (`shared/design-checks.ts`), with the overview the tab shows and the
//! one-line context.
use crate::brand_rules::{self, hex_channels, violation};
use crate::js;
use crate::keys::{action_key, kind_of, screen_of_key};
use crate::model::{Model, derive_links, design_node_keys, items, opt_text, text, unreachable_screens};
use crate::schema::{self, SCREEN_STATES, effective_severity, parse_oklch};
use gora_canvas::jsmath;
pub use gora_scan::design::report::{Finding, RuleReport, Violation};
use gora_scan::jsre;
use indexmap::IndexMap;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

pub type Rgb = [f64; 3];

/// `#rgb`, `#rrggbb` or `#rrggbbaa` as 0-255 channels (alpha ignored).
pub fn hex_to_rgb(hex: &str) -> Option<Rgb> {
    let digits = js::trim(hex).strip_prefix('#')?;
    (matches!(digits.len(), 3 | 4 | 6 | 8) && digits.bytes().all(|b| b.is_ascii_hexdigit())).then(|| hex_channels(digits))
}

fn linear(c: f64) -> f64 {
    let s = c / 255.0;
    if s <= 0.04045 { s / 12.92 } else { jsmath::pow((s + 0.055) / 1.055, 2.4) }
}

pub fn luminance([r, g, b]: Rgb) -> f64 {
    0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

pub fn contrast_ratio(a: Rgb, b: Rgb) -> f64 {
    let (la, lb) = (luminance(a), luminance(b));
    (la.max(lb) + 0.05) / (la.min(lb) + 0.05)
}

/// An OKLch colour string as sRGB channels (out of gamut is clamped).
pub fn oklch_to_rgb(raw: &str) -> Option<Rgb> {
    let p = parse_oklch(raw)?;
    let angle = (p.h * std::f64::consts::PI) / 180.0;
    let (a, b) = (p.c * jsmath::cos(angle), p.c * jsmath::sin(angle));
    let l_ = p.l + 0.3963377774 * a + 0.2158037573 * b;
    let m_ = p.l - 0.1055613458 * a - 0.0638541728 * b;
    let s_ = p.l - 0.0894841775 * a - 1.291485548 * b;
    let (l, m, s) = (jsmath::pow(l_, 3.0), jsmath::pow(m_, 3.0), jsmath::pow(s_, 3.0));
    let lin = [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
    Some(lin.map(|v| {
        let c = v.clamp(0.0, 1.0);
        let x = 255.0 * if c <= 0.0031308 { 12.92 * c } else { 1.055 * jsmath::pow(c, 1.0 / 2.4) - 0.055 };
        if x - x.floor() >= 0.5 { x.floor() + 1.0 } else { x.floor() }
    }))
}

const CONTRAST_MIN: f64 = 4.5;
const TYPE_SIZE_MAX: usize = 8;
const THEMES: [&str; 2] = ["light", "dark"];

/// The brand's tokens with one app's overrides laid over them.
pub fn tokens_of<'a>(model: &Model<'a>, app: Option<&str>) -> Vec<&'a Value> {
    let base = model.brand_tokens();
    let over = app
        .filter(|a| !a.is_empty())
        .and_then(|app| model.overrides().iter().find(|o| text(o, "app") == app))
        .map_or(&[] as &[Value], |o| items(o, "tokens"));
    if over.is_empty() {
        return base.iter().collect();
    }
    let keys: HashSet<&str> = over.iter().map(|t| text(t, "key")).collect();
    base.iter().filter(|t| !keys.contains(text(t, "key"))).chain(over).collect()
}

/// The token a slot token stands for (at most 8 hops); `None` when the chain is broken.
pub fn resolve_token<'a>(tokens: &[&'a Value], token: &'a Value) -> Option<&'a Value> {
    let by_key: HashMap<&str, &Value> = tokens.iter().map(|t| (text(t, "key"), *t)).collect();
    let mut cur = Some(token);
    for _ in 0..8 {
        let t = cur?;
        match opt_text(t, "alias").filter(|a| !a.is_empty()) {
            None => return Some(t),
            Some(alias) => cur = by_key.get(alias).copied(),
        }
    }
    None
}

fn color_themes<'a>(tokens: &[&'a Value], t: &'a Value) -> Option<&'a Value> {
    let r = resolve_token(tokens, t)?;
    r.get("themes").filter(|_| text(r, "type") == "color")
}

fn relation_phrase(relation: &str) -> &str {
    match relation {
        "navigates" => "leads to",
        "steps" => "has the step",
        "aliases" => "is an alias of",
        other => other,
    }
}

/// Links whose target is a design node that does not exist.
pub fn check_links(model: &Model) -> Vec<Violation> {
    let nodes = design_node_keys(model);
    derive_links(model)
        .into_iter()
        .filter(|l| !matches!(kind_of(&l.to), Some("endpoint" | "process")) && !nodes.contains(&l.to))
        .map(|l| {
            let via = l.via.as_deref().filter(|v| !v.is_empty());
            violation(
                l.from.clone(),
                format!("{} {} {}, which does not exist{}", l.from, relation_phrase(l.relation), l.to, via.map(|v| format!(" (via {v})")).unwrap_or_default()),
                format!("create {}, or point {} at an existing node", l.to, l.via.as_deref().unwrap_or(&l.from)),
            )
        })
        .collect()
}

const CONTRAST_PAIRS: [(&str, &str); 5] = [("text", "background"), ("text", "surface"), ("text-muted", "background"), ("text-muted", "surface"), ("accent-text", "accent")];

/// The app ids of the overrides, the base brand first.
fn apps<'a>(model: &Model<'a>) -> Vec<Option<&'a str>> {
    std::iter::once(None).chain(model.overrides().iter().map(|o| opt_text(o, "app"))).collect()
}

pub fn check_contrast(model: &Model) -> Vec<Violation> {
    let mut out = Vec::new();
    for app in apps(model) {
        let tokens = tokens_of(model, app);
        let own: HashSet<&str> = app
            .and_then(|app| model.overrides().iter().find(|o| text(o, "app") == app))
            .map_or(&[] as &[Value], |o| items(o, "tokens"))
            .iter()
            .map(|t| text(t, "key"))
            .collect();
        let by_role = |role: &str| tokens.iter().copied().filter(|t| text(t, "type") == "color" && text(t, "role") == role).collect::<Vec<_>>();
        for (fg_role, bg_role) in CONTRAST_PAIRS {
            let backgrounds = by_role(bg_role);
            for fg in by_role(fg_role) {
                for &bg in &backgrounds {
                    let (fg_key, bg_key) = (text(fg, "key"), text(bg, "key"));
                    // an override only judges the pairs it changed
                    if app.is_some() && !own.contains(fg_key) && !own.contains(bg_key) {
                        continue;
                    }
                    let (Some(f), Some(b)) = (color_themes(&tokens, fg), color_themes(&tokens, bg)) else { continue };
                    for theme in THEMES {
                        let (Some(fa), Some(ba)) = (hex_to_rgb(text(f, theme)), hex_to_rgb(text(b, theme))) else { continue };
                        let ratio = contrast_ratio(fa, ba);
                        if ratio < CONTRAST_MIN {
                            out.push(violation(
                                fg_key,
                                format!(
                                    "{fg_key} on {bg_key} has contrast {} in the {theme} theme ({} on {}); the minimum is 4.5{}",
                                    js::to_fixed(ratio, 2),
                                    text(f, theme),
                                    text(b, theme),
                                    app.map(|a| format!(" (app {a})")).unwrap_or_default()
                                ),
                                format!("change the {theme} value of {fg_key} or {bg_key} until the ratio is at least 4.5"),
                            ));
                        }
                    }
                }
            }
        }
    }
    // the direction's colours, when the brand carries them
    for (label, field) in [("light", "palette"), ("dark", "paletteDark")] {
        let Some(palette) = model.brand.and_then(|b| b.get(field)) else { continue };
        for fg_key in ["fg", "muted"] {
            let (Some(fg), Some(bg)) = (oklch_to_rgb(text(palette, fg_key)), oklch_to_rgb(text(palette, "bg"))) else { continue };
            let ratio = contrast_ratio(fg, bg);
            if ratio < CONTRAST_MIN {
                let how = if fg_key == "fg" { "make fg darker or lighter against bg" } else { "move muted away from bg" };
                out.push(violation(
                    "brand",
                    format!("The {label} palette: {fg_key} on bg has contrast {}; the minimum is 4.5", js::to_fixed(ratio, 2)),
                    format!("{how} in the {label} palette until the ratio is at least 4.5"),
                ));
            }
        }
    }
    out
}

pub fn check_accent(model: &Model) -> Vec<Violation> {
    let mut out = Vec::new();
    let Some(brand) = model.brand else { return out };
    for app in apps(model) {
        let tokens = tokens_of(model, app);
        let mut distinct: IndexMap<String, &str> = IndexMap::new();
        for &t in tokens.iter().filter(|t| text(t, "type") == "color" && text(t, "role") == "accent") {
            if let Some(th) = color_themes(&tokens, t) {
                distinct.insert(format!("{}|{}", text(th, "light").to_lowercase(), text(th, "dark").to_lowercase()), text(t, "key"));
            }
        }
        if distinct.len() > 1 {
            let names: Vec<&str> = distinct.values().copied().collect();
            out.push(violation(
                names[0],
                format!(
                    "{} different accent colours ({}){}; a brand has one accent",
                    distinct.len(),
                    names.join(", "),
                    app.filter(|a| !a.is_empty()).map(|a| format!(" in app {a}")).unwrap_or_default()
                ),
                "keep one accent token; make the others slot tokens that alias it, or change their role",
            ));
        }
    }
    let mut sizes: Vec<f64> = items(brand, "typeScale").iter().filter_map(|s| s.get("size").and_then(Value::as_f64)).collect();
    sizes.sort_by(f64::total_cmp);
    sizes.dedup();
    if sizes.len() > TYPE_SIZE_MAX {
        out.push(violation(
            "brand",
            format!("The type scale has {} different sizes ({}); at most 8", sizes.len(), sizes.iter().map(|&n| js::num(n)).collect::<Vec<_>>().join(", ")),
            "merge neighbouring sizes into a scale of 6-8 steps",
        ));
    }
    out
}

pub fn check_token_layers(model: &Model) -> Vec<Violation> {
    let mut out = Vec::new();
    let tokens = tokens_of(model, None);
    let keys: HashSet<&str> = tokens.iter().map(|t| text(t, "key")).collect();
    for &t in &tokens {
        let (key, layer, color) = (text(t, "key"), text(t, "layer"), text(t, "type") == "color");
        if layer == "structure" && color {
            out.push(violation(
                key,
                format!("{key} is on the structure layer (scales and grid) but is a colour"),
                "set its layer to identity (the brand's own colour) or default, or make it a size/spacing token",
            ));
        }
        let alias = opt_text(t, "alias").filter(|a| !a.is_empty());
        if layer == "slot" && alias.is_some_and(|a| !keys.contains(a)) {
            continue; // dangling: reported by links.dangling
        }
        if layer == "slot" && alias.is_some() && resolve_token(&tokens, t).is_none() {
            out.push(violation(key, format!("{key} is a slot token whose alias chain does not end at a token with a value"), "point the alias at a token that holds a value"));
        }
        if matches!(layer, "identity" | "default") && color && text(t, "role").is_empty() {
            out.push(violation(
                key,
                format!("{key} is a {layer} colour without a role, so no contrast or accent rule can see it"),
                "give it a role (background, surface, text, accent, ...)",
            ));
        }
    }
    let colours: Vec<&&Value> = tokens.iter().filter(|t| text(t, "type") == "color").collect();
    if !colours.is_empty() {
        for role in ["background", "text"] {
            if !colours.iter().any(|t| text(t, "role") == role) {
                out.push(violation(
                    "brand",
                    format!("The brand has colour tokens but none with the role {role}, so contrast cannot be checked"),
                    format!("declare a colour token with role {role} (light and dark values)"),
                ));
            }
        }
    }
    out
}

fn find_state<'a>(holder: &'a Value, id: &str) -> Option<&'a Value> {
    items(holder, "states").iter().find(|s| text(s, "id") == id)
}

/// Described, or explicitly not needed with a reason.
pub fn state_covered(holder: &Value, id: &str) -> bool {
    items(holder, "states").iter().any(|s| text(s, "id") == id && opt_text(s, "notNeeded").is_none_or(|n| !n.is_empty()))
}

pub fn missing_screen_states(screen: &Value) -> Vec<&'static str> {
    SCREEN_STATES.iter().copied().filter(|id| !state_covered(screen, id)).collect()
}

pub fn check_component_states(model: &Model) -> Vec<Violation> {
    let mut out = Vec::new();
    for c in model.components {
        let missing: Vec<&str> = ["focus", "disabled"].into_iter().filter(|id| !state_covered(c, id)).collect();
        if !missing.is_empty() {
            let key = text(c, "key");
            out.push(violation(
                key,
                format!("{key} does not describe {}", missing.join(" and ")),
                format!("add state {} with a note on how it looks, or notNeeded with the reason", missing.iter().map(|m| format!("\"{m}\"")).collect::<Vec<_>>().join(" and ")),
            ));
        }
    }
    out
}

pub fn check_screen_states(model: &Model) -> Vec<Violation> {
    let mut out = Vec::new();
    for s in model.screens {
        let missing = missing_screen_states(s);
        if !missing.is_empty() {
            let (key, list) = (text(s, "key"), missing.join(", "));
            out.push(violation(
                key,
                format!("{key} has no {list} state"),
                format!("describe {list} (states[{{id, note}}]), or mark each one {{id, notNeeded: \"the reason\"}}; the five states are {}", SCREEN_STATES.join(", ")),
            ));
        }
    }
    out
}

const WEAK_REASONS: [&str; 14] = ["n/a", "na", "none", "no", "-", "--", "нет", "не нужно", "не надо", "todo", "tbd", "later", "позже", "потом"];

fn norm(t: &str) -> String {
    js::trim(&jsre!(r"[^\p{L}\p{N}]+").replace_all(&t.to_lowercase(), " ")).to_owned()
}

fn has_mutate(screen: &Value) -> bool {
    items(screen, "actions").iter().any(|a| text(a, "kind") == "mutate")
}

/// What an error note leaves out: why it happened, what to do, whether the input survives.
pub fn error_note_gaps(note: &str, screen: &Value) -> Vec<&'static str> {
    let note = js::trim(note);
    if js::len(note) < 20 {
        return vec!["what happened (the note is missing or too short to say what, why and what to do)"];
    }
    let why = jsre!(r"(because|cause|due to|reason|since|offline|network|timeout|timed out|unavailable|server|denied|expired|invalid|потому|из-за|причин|недоступ|сбой|таймаут|нет связи|сеть|отказ|истек|истёк)", "i");
    let todo = jsre!(r"(retry|try again|try |check|contact|reload|refresh|sign in|log in|go back|повтор|попробу|проверь|обратит|обнов|войд|нажм|свяж|вернит|исправ)", "i");
    let kept = jsre!(r"(keep|kept|preserv|retain|restore|draft|not lost|stays|stay |remain|saved|ввод|сохран|не теря|останет|черновик|не пропад|данные остаются)", "i");
    let mut gaps = Vec::new();
    if !why.is_match(note) {
        gaps.push("why it happened");
    }
    if !todo.is_match(note) {
        gaps.push("what the user can do next");
    }
    if has_mutate(screen) && !kept.is_match(note) {
        gaps.push("that the user's input is kept");
    }
    gaps
}

pub fn check_state_quality(model: &Model) -> Vec<Violation> {
    let mut out = Vec::new();
    for s in model.screens {
        let key = text(s, "key");
        for st in items(s, "states") {
            let Some(reason) = opt_text(st, "notNeeded") else { continue };
            let t = js::trim(reason);
            if js::len(t) < 8 || WEAK_REASONS.contains(&t.to_lowercase().as_str()) {
                let id = text(st, "id");
                out.push(violation(
                    key,
                    format!("{key}: the reason why \"{id}\" is not needed (\"{reason}\") is not a reason"),
                    format!("say in a sentence why this screen cannot be in the {id} state"),
                ));
            }
        }
        let (empty, error) = (find_state(s, "empty"), find_state(s, "error"));
        let needed_empty = empty.filter(|e| opt_text(e, "notNeeded").is_none());
        if needed_empty.is_some_and(|e| js::len(js::trim(text(e, "note"))) < 12) {
            out.push(violation(
                key,
                format!("{key}: the empty state has no real description"),
                "say why it is empty and what the user can do about it (a first action, a hint), not just a blank area",
            ));
        }
        if let Some(error) = error.filter(|e| opt_text(e, "notNeeded").is_none()) {
            let gaps = error_note_gaps(text(error, "note"), s);
            if !gaps.is_empty() {
                out.push(violation(
                    key,
                    format!("{key}: the error state does not say {}", gaps.join("; ")),
                    "an error message says what happened, why, what to do next, and keeps what the user typed",
                ));
            }
            let said = norm(text(error, "note"));
            if let Some(empty) = needed_empty
                && !said.is_empty()
                && said == norm(text(empty, "note"))
            {
                out.push(violation(
                    key,
                    format!("{key}: the error state is described exactly like the empty state"),
                    "an error is never shown as empty: describe the failure and the way out separately",
                ));
            }
        }
    }
    out
}

fn trivial_reason(r: &str) -> bool {
    let t = js::trim(r).to_lowercase();
    js::len(&t) < 4 || WEAK_REASONS.contains(&t.as_str())
}

/// Bound: leads somewhere, calls a request, or is local with a real reason.
pub fn is_action_bound(a: &Value) -> bool {
    match text(a, "kind") {
        "navigate" => !js::trim(text(a, "to")).is_empty(),
        "mutate" => !js::trim(text(a, "calls")).is_empty(),
        _ => !trivial_reason(text(a, "localReason")),
    }
}

pub fn check_action_binding(model: &Model) -> Vec<Violation> {
    let mut out = Vec::new();
    for s in model.screens {
        for a in items(s, "actions") {
            if is_action_bound(a) {
                continue;
            }
            let at = action_key(text(s, "key"), text(a, "id"));
            out.push(match text(a, "kind") {
                "navigate" => violation(at.clone(), format!("{at} is a navigation without a target screen"), "set `to` to the screen it opens"),
                "mutate" => violation(
                    at.clone(),
                    format!("{at} changes data but is not bound to a request"),
                    "bind it with design bind (endpoint \"METHOD /path\"), planned:true if the request does not exist yet",
                ),
                _ => violation(
                    at.clone(),
                    format!("{at} is marked local without a real reason (\"{}\")", text(a, "localReason")),
                    "say in a sentence why nothing needs the server (UI-only state, local preference ...), or bind it to a request",
                ),
            });
        }
    }
    out
}

pub fn check_action_outcomes(model: &Model) -> Vec<Violation> {
    let mut out = Vec::new();
    for s in model.screens {
        for a in items(s, "actions").iter().filter(|a| text(a, "kind") == "mutate") {
            let missing: Vec<&str> = ["onSuccess", "onError"].into_iter().filter(|f| js::trim(text(a, f)).is_empty()).collect();
            if !missing.is_empty() {
                let at = action_key(text(s, "key"), text(a, "id"));
                out.push(violation(
                    at.clone(),
                    format!("{at} changes data but does not describe {}", missing.join(" and ")),
                    "write what the user sees on success (onSuccess) and when the request fails (onError)",
                ));
            }
        }
    }
    out
}

pub fn check_reachable(model: &Model) -> Vec<Violation> {
    if model.screens.len() < 2 {
        return Vec::new();
    }
    let entry: HashSet<&str> = model.screens.iter().filter(|s| text(s, "route") == "/").map(|s| text(s, "key")).collect();
    unreachable_screens(model.screens, model.journeys)
        .into_iter()
        .filter(|k| !entry.contains(k.as_str()))
        .map(|k| {
            violation(
                k.clone(),
                format!("{k} is unreachable: no action leads to it and no journey passes through it"),
                "add a navigate action to it from another screen, put it into a journey, or remove it if it is not needed",
            )
        })
        .collect()
}

pub fn check_journeys(model: &Model) -> Vec<Violation> {
    let mut out = Vec::new();
    let screens: HashMap<&str, &Value> = model.screens.iter().map(|s| (text(s, "key"), s)).collect();
    for j in model.journeys {
        let (key, end) = (text(j, "key"), text(j, "successEnd"));
        let covers = |r: &str| r == end || (kind_of(end) == Some("screen") && screen_of_key(r).as_deref() == Some(end));
        let steps = items(j, "steps");
        if !steps.iter().any(|s| covers(text(s, "ref"))) {
            out.push(violation(
                key,
                format!("{key} says it ends at {end}, but no step reaches it"),
                "add the step that arrives at the successful end, or change successEnd to the real last step",
            ));
        } else if let Some(last) = steps.last().filter(|l| !covers(text(l, "ref"))) {
            out.push(violation(
                key,
                format!("{key}: the last step is {}, not the successful end {end}", text(last, "ref")),
                "end the journey at its successful end, or move the end earlier",
            ));
        }
        for i in 1..steps.len() {
            let (Some(from), Some(to)) = (screen_of_key(text(&steps[i - 1], "ref")), screen_of_key(text(&steps[i], "ref"))) else { continue };
            let Some(src) = screens.get(from.as_str()) else { continue };
            if from == to || !screens.contains_key(to.as_str()) {
                continue;
            }
            if !items(src, "actions").iter().any(|a| text(a, "kind") == "navigate" && text(a, "to") == to) {
                out.push(violation(
                    key,
                    format!("{key}: step {} ({to}) cannot be reached from step {i} ({from}): no navigate action", i + 1),
                    format!("add a navigate action to {to} on {from}, or fix the order of the steps"),
                ));
            }
        }
    }
    out
}

fn rule(id: &str) -> Option<fn(&Model) -> Vec<Violation>> {
    Some(match id {
        "links.dangling" => check_links,
        "brand.contrast" => check_contrast,
        "brand.accent" => check_accent,
        "brand.tokens" => check_token_layers,
        "brand.rationale" => brand_rules::check_brand_rationale,
        "brand.complete" => brand_rules::check_brand_complete,
        "brand.effects" => brand_rules::check_brand_effects,
        "brand.accent-default" => brand_rules::check_accent_default,
        "brand.generic" => brand_rules::check_brand_generic,
        "brand.rationale-quality" => brand_rules::check_rationale_quality,
        "component.states" => check_component_states,
        "screen.states" => check_screen_states,
        "screen.state-quality" => check_state_quality,
        "action.binding" => check_action_binding,
        "action.outcomes" => check_action_outcomes,
        "screen.reachable" => check_reachable,
        "journey.success" => check_journeys,
        _ => return None,
    })
}

/// On `only`, on an action of that screen, or (for the brand) on one of its tokens.
pub fn belongs_to(at: &str, only: &str) -> bool {
    at == only || screen_of_key(at).as_deref() == Some(only) || (only == "brand" && kind_of(at) == Some("token"))
}

/// Every model rule with the manifest's strictness; `only` keeps the violations of one entity.
pub fn run_model_checks(model: &Model, only: Option<&str>) -> Vec<RuleReport> {
    let only = only.filter(|o| !o.is_empty());
    let mut out = Vec::new();
    for check in schema::checks() {
        let Some(run) = rule(check.id) else { continue };
        let severity = effective_severity(check.id, model.manifest);
        if severity == "off" {
            continue;
        }
        let mut violations = run(model);
        if let Some(only) = only {
            violations.retain(|v| belongs_to(&v.at, only));
        }
        out.push(RuleReport { id: check.id.into(), severity: severity.into(), title: check.title.into(), violations });
    }
    out
}

/// A violation with its rule and severity, flat.
pub fn flatten_findings(reports: &[RuleReport]) -> Vec<Finding> {
    reports
        .iter()
        .filter(|r| r.severity != "off")
        .flat_map(|r| {
            r.violations.iter().map(|v| Finding { rule: r.id.clone(), severity: r.severity.clone(), at: v.at.clone(), message: v.message.clone(), fix: v.fix.clone() })
        })
        .collect()
}

/// How many violations are of a rule whose severity blocks.
pub fn blocking_count(reports: &[RuleReport]) -> usize {
    reports.iter().filter(|r| r.severity == "block").map(|r| r.violations.len()).sum()
}

pub const OVERVIEW_FINDINGS_CAP: usize = 60;

fn after_last_slash(key: &str) -> &str {
    key.rsplit('/').next().unwrap_or(key)
}

/// `buildDesignOverview`: what the tab shows.
pub fn build_design_overview(model: &Model, reports: &[RuleReport], claimed_by: &HashMap<String, String>, cap: usize) -> Value {
    let all = flatten_findings(reports);
    let order = |s: &str| match s {
        "block" => 0,
        "warn" => 1,
        _ => 2,
    };
    let mut sorted: Vec<&Finding> = all.iter().collect();
    sorted.sort_by_key(|f| order(&f.severity));
    let total = |sev: &str| all.iter().filter(|f| f.severity == sev).count();
    let count = |key: &str, sev: &str| all.iter().filter(|f| f.severity == sev && belongs_to(&f.at, key)).count();
    let dot = |s: &Value, id: &str| match find_state(s, id) {
        None => "missing",
        Some(st) => match opt_text(st, "notNeeded") {
            None => "described",
            Some(n) if !n.is_empty() => "notNeeded",
            Some(_) => "missing",
        },
    };
    let screens: Vec<Value> = model
        .screens
        .iter()
        .map(|s| {
            let key = text(s, "key");
            let app = if kind_of(key) == Some("screen") { crate::keys::rest_of(key).split('/').next().unwrap_or("") } else { "" };
            let mut o = Map::new();
            o.insert("key".into(), key.into());
            o.insert("name".into(), opt_text(s, "name").unwrap_or_else(|| after_last_slash(key)).into());
            o.insert("route".into(), text(s, "route").into());
            o.insert("app".into(), app.into());
            o.insert("states".into(), SCREEN_STATES.iter().map(|id| json!({ "id": id, "status": dot(s, id) })).collect());
            let actions = items(s, "actions");
            o.insert("actions".into(), json!({ "total": actions.len(), "bound": actions.iter().filter(|a| is_action_bound(a)).count() }));
            o.insert("built".into(), s.get("source").is_some().into());
            if let Some(by) = claimed_by.get(key).filter(|b| !b.is_empty()) {
                o.insert("claimedBy".into(), by.as_str().into());
            }
            o.insert("blocking".into(), count(key, "block").into());
            o.insert("warnings".into(), count(key, "warn").into());
            Value::Object(o)
        })
        .collect();
    let brand = model.brand;
    let mut b = Map::new();
    b.insert("present".into(), brand.is_some().into());
    for k in ["summary", "mood"] {
        if let Some(v) = brand.and_then(|br| opt_text(br, k)).filter(|v| !v.is_empty()) {
            b.insert(k.into(), v.into());
        }
    }
    let length = |k: &str| brand.map_or(0, |br| items(br, k).len());
    for (name, field) in [("tokens", "tokens"), ("typeSteps", "typeScale"), ("rules", "rules"), ("prohibitions", "prohibitions")] {
        b.insert(name.into(), length(field).into());
    }
    b.insert("blocking".into(), count("brand", "block").into());
    let components: Vec<Value> = model
        .components
        .iter()
        .map(|c| {
            let key = text(c, "key");
            let missing: Vec<&str> = ["focus", "disabled"].into_iter().filter(|id| !state_covered(c, id)).collect();
            json!({
                "key": key,
                "name": opt_text(c, "name").unwrap_or_else(|| key.strip_prefix("component:").unwrap_or(key)),
                "states": items(c, "states").len(),
                "missing": missing,
            })
        })
        .collect();
    let journeys: Vec<Value> = model
        .journeys
        .iter()
        .map(|j| {
            let key = text(j, "key");
            json!({
                "key": key,
                "name": opt_text(j, "name").unwrap_or_else(|| key.strip_prefix("journey:").unwrap_or(key)),
                "steps": items(j, "steps").len(),
                "successEnd": text(j, "successEnd"),
                "ok": !all.iter().any(|f| f.at == key && (f.rule == "journey.success" || f.rule == "links.dangling")),
            })
        })
        .collect();
    json!({
        "brand": b,
        "components": components,
        "screens": screens,
        "journeys": journeys,
        "findings": sorted.into_iter().take(cap).collect::<Vec<_>>(),
        "findingsTotal": { "block": total("block"), "warn": total("warn"), "hint": total("hint") },
        "findingsCap": cap,
        "unbuilt": model.screens.iter().filter(|s| s.get("source").is_none()).count(),
    })
}

/// Russian plural: `14 экранов`.
pub fn ru_plural(n: usize, one: &str, few: &str, many: &str) -> String {
    let (m10, m100) = (n % 10, n % 100);
    let word = if m10 == 1 && m100 != 11 {
        one
    } else if (2..=4).contains(&m10) && !(12..=14).contains(&m100) {
        few
    } else {
        many
    };
    format!("{n} {word}")
}
