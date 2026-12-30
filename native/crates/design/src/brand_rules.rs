//! The brand identity rules (`shared/design-brand-rules.ts`) and `brand.ignores-scan` (`brand-rules.ts`), the one that needs the
//! code scan.
use crate::js;
use crate::model::{Model, items, opt_text, text};
use crate::schema::{effective_severity, parse_oklch, title_of};
use gora_canvas::jsmath;
use gora_scan::design::colors::{Rgba, color_delta, parse_color, to_hex, to_oklab};
use gora_scan::design::report::{RuleReport, Violation};
use gora_scan::design::types::DesignScan;
use gora_scan::jsre;
use indexmap::{IndexMap, IndexSet};
use serde_json::Value;
use std::collections::HashSet;

pub fn violation(at: impl Into<String>, message: impl Into<String>, fix: impl Into<String>) -> Violation {
    Violation { at: at.into(), message: message.into(), fix: fix.into() }
}

#[derive(Clone, Copy, Debug)]
pub struct Lch {
    pub l: f64,
    pub c: f64,
    pub h: f64,
}

fn lin(c: f64) -> f64 {
    let s = c / 255.0;
    if s <= 0.04045 { s / 12.92 } else { jsmath::pow((s + 0.055) / 1.055, 2.4) }
}

/// The digits of `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa` as three channels.
pub fn hex_channels(digits: &str) -> [f64; 3] {
    let long: String = if digits.len() <= 4 { digits.chars().flat_map(|c| [c, c]).collect() } else { digits.to_owned() };
    [0, 2, 4].map(|i| long.get(i..i + 2).and_then(|h| u8::from_str_radix(h, 16).ok()).map_or(0.0, f64::from))
}

fn is_hex_color(s: &str) -> bool {
    s.strip_prefix('#').is_some_and(|h| matches!(h.len(), 3 | 6 | 8) && h.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub fn hex_to_lch(hex: &str) -> Option<Lch> {
    let raw = js::trim(hex);
    if !is_hex_color(raw) {
        return None;
    }
    let [r, g, b] = hex_channels(&raw[1..]).map(lin);
    let l = jsmath::cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    let m = jsmath::cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    let s = jsmath::cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    let big = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
    let a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    let bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    let hue = (jsmath::atan2(bb, a) * 180.0) / std::f64::consts::PI;
    Some(Lch { l: big, c: jsmath::hypot(a, bb), h: if hue < 0.0 { hue + 360.0 } else { hue } })
}

pub fn oklch_to_lch(raw: &str) -> Option<Lch> {
    parse_oklch(raw).map(|p| Lch { l: p.l, c: p.c, h: p.h })
}

pub fn is_indigo_violet(c: &Lch) -> bool {
    c.h >= 258.0 && c.h <= 302.0 && c.c >= 0.14
}
fn is_blue(c: &Lch) -> bool {
    c.h >= 200.0 && c.h <= 275.0 && c.c >= 0.1
}
fn is_neutral(c: &Lch) -> bool {
    c.c < 0.035
}

const DEFAULT_INDIGO_HEX: [&str; 12] =
    ["#818cf8", "#6366f1", "#4f46e5", "#4338ca", "#a78bfa", "#8b5cf6", "#7c3aed", "#6d28d9", "#c084fc", "#a855f7", "#9333ea", "#7e22ce"];

pub struct Accent {
    pub label: String,
    pub lch: Lch,
    pub hex: Option<String>,
}

/// The accent colours the brand declares: its palettes and its accent colour tokens.
pub fn accents_of(brand: &Value) -> Vec<Accent> {
    let mut out = Vec::new();
    for (theme, field) in [("light", "palette"), ("dark", "paletteDark")] {
        if let Some(lch) = brand.get(field).and_then(|p| oklch_to_lch(text(p, "accent"))) {
            out.push(Accent { label: format!("the {theme} palette's accent"), lch, hex: None });
        }
    }
    for t in items(brand, "tokens") {
        let Some(themes) = t.get("themes").filter(|_| text(t, "type") == "color" && text(t, "role") == "accent") else { continue };
        for theme in ["light", "dark"] {
            let hex = text(themes, theme).to_lowercase();
            if let Some(lch) = hex_to_lch(&hex) {
                out.push(Accent { label: format!("{} ({theme})", text(t, "key")), lch, hex: Some(hex) });
            }
        }
    }
    out
}

fn rationale(b: &Value) -> Option<&Value> {
    b.get("rationale").filter(|r| r.is_object())
}

/// The rationale as one lower-case text.
pub fn rationale_text(b: &Value) -> String {
    let r = rationale(b);
    let part = |k: &str| r.map_or("", |r| text(r, k)).to_owned();
    let mut parts = vec![part("why"), part("projectDetail")];
    parts.extend(r.map_or(&[] as &[Value], |r| items(r, "sources")).iter().filter_map(|s| s.as_str().map(str::to_owned)));
    parts.join("\n").to_lowercase()
}

fn from_project(b: &Value) -> bool {
    rationale(b).is_some_and(|r| matches!(text(r, "basedOn"), "extracted" | "owner-reference"))
}

/// `(?<![\p{L}])(?:..)(?![\p{L}])`: every alternative is letters only, so it has to be a whole run of letters.
fn has_word(text: &str, words: &regex::Regex) -> bool {
    text.split(|c: char| !jsre!(r"^\p{L}$").is_match(c.encode_utf8(&mut [0; 4]))).any(|run| words.is_match(run))
}

fn blue_violet_words() -> &'static regex::Regex {
    jsre!(r"^(?:indigo|violet|purple|lilac|lavender|blue|navy|cobalt|ultramarine|azure|фиолет\p{L}*|лилов\p{L}*|сирен\p{L}*|индиго|пурпур\p{L}*|син(?:ий|яя|ее|его|ие|их|им|ем|юю)|голуб\p{L}*|лазур\p{L}*|кобальт\p{L}*)$", "i")
}
fn blue_words() -> &'static regex::Regex {
    jsre!(r"^(?:blue|navy|cobalt|ultramarine|azure|sky|cyan|син(?:ий|яя|ее|его|ие|их|им|ем|юю)|голуб\p{L}*|лазур\p{L}*|кобальт\p{L}*)$", "i")
}

fn blank(r: &Value, k: &str) -> bool {
    js::trim(text(r, k)).is_empty()
}

pub fn check_brand_rationale(model: &Model) -> Vec<Violation> {
    let Some(b) = model.brand else { return Vec::new() };
    let r = rationale(b).filter(|r| !(blank(r, "why") && blank(r, "projectDetail") && items(r, "sources").is_empty() && text(r, "basedOn").is_empty()));
    let Some(r) = r else {
        return vec![violation(
            "brand",
            "The brand has no rationale, so nothing says why these decisions follow from this product",
            "add rationale {why, projectDetail, sources, basedOn} with set_brand (replace the brand with replace:true if you are writing a new one)",
        )];
    };
    let mut out = Vec::new();
    if blank(r, "why") {
        out.push(violation("brand", "The rationale has no why", "say in a few sentences why these colours, fonts and rules follow from THIS product, its audience and its domain"));
    }
    if blank(r, "projectDetail") {
        out.push(violation(
            "brand",
            "The rationale has no projectDetail",
            "name at least one detail that only this project has (a concrete object, number, place, phrase or file) and show where the brand uses it",
        ));
    }
    out
}

pub fn check_brand_complete(model: &Model) -> Vec<Violation> {
    let Some(b) = model.brand else { return Vec::new() };
    let mut out = Vec::new();
    if b.get("palette").is_none() {
        out.push(violation("brand", "The brand has no palette", "add palette {bg, surface, fg, muted, border, accent} as oklch(L C H) strings for the light theme"));
    } else if b.get("paletteDark").is_none() {
        out.push(violation("brand", "The brand has no dark palette", "add paletteDark with the same six colours for the dark theme"));
    }
    if b.get("fonts").is_none() {
        out.push(violation("brand", "The brand has no fonts", "add fonts {display, body, mono?}: the real faces, with the reason in the rationale"));
    }
    let rules = items(b, "directionRules").len();
    if rules < 3 {
        out.push(violation(
            "brand",
            format!("The brand has {rules} directionRules; it needs 3-5"),
            "write 3-5 rules a reviewer can observe on a finished screen (\"one accent, at most twice per screen\")",
        ));
    }
    out
}

fn effect_token(t: &Value) -> Option<&'static str> {
    let all = format!("{} {} {}", text(t, "key"), text(t, "value"), text(t, "note"));
    if jsre!(r"(gradient|glow|neon|halo)", "i").is_match(&all) {
        return Some("a gradient or glow");
    }
    let value = text(t, "value");
    if text(t, "type") == "shadow" && !value.is_empty() {
        let m = jsre!(r"^\s*(?:inset\s+)?0(?:px)?\s+0(?:px)?\s+(\d+(?:\.\d+)?)px", "i").captures(value);
        if m.and_then(|m| m[1].parse::<f64>().ok()).is_some_and(|n| n >= 16.0) {
            return Some("a glow (a wide shadow with no offset)");
        }
    }
    None
}

pub fn check_brand_effects(model: &Model) -> Vec<Violation> {
    model
        .all_tokens()
        .filter_map(|t| {
            let (what, key) = (effect_token(t)?, text(t, "key"));
            Some(violation(
                key,
                format!("{key} is {what}; the brand is flat colour and real contrast"),
                "remove the token; a surface is a colour from the palette, depth comes from borders and spacing",
            ))
        })
        .collect()
}

pub fn check_accent_default(model: &Model) -> Vec<Violation> {
    let Some(b) = model.brand.filter(|b| !from_project(b)) else { return Vec::new() };
    let hits: Vec<Accent> = accents_of(b)
        .into_iter()
        .filter(|a| is_indigo_violet(&a.lch) || a.hex.as_deref().is_some_and(|h| DEFAULT_INDIGO_HEX.contains(&h)))
        .collect();
    let Some(first) = hits.first() else { return Vec::new() };
    // the rationale names the colour: a choice, not a default
    if has_word(&rationale_text(b), blue_violet_words()) {
        return Vec::new();
    }
    let hue = first.lch.h.floor() + if first.lch.h - first.lch.h.floor() >= 0.5 { 1.0 } else { 0.0 };
    vec![violation(
        "brand",
        format!(
            "The accent is the default indigo or violet ({}: hue {}, chroma {}), the colour most generated interfaces start with",
            first.label,
            js::num(hue),
            js::to_fixed(first.lch.c, 2)
        ),
        "pick an accent that comes from the project (its domain, its objects, its materials) and say so in the rationale; if the project really is this colour, say that in the rationale or set basedOn to extracted",
    )]
}

const DEFAULT_FONTS: [&str; 16] = [
    "inter", "system-ui", "system", "ui-sans-serif", "-apple-system", "blinkmacsystemfont", "segoe ui", "roboto", "arial", "helvetica", "helvetica neue",
    "sf pro", "sf pro text", "sf pro display", "san francisco", "open sans",
];

fn is_default_font(n: &str) -> bool {
    DEFAULT_FONTS.contains(&n) || n == "sans-serif" || n == "default"
}

fn font_name(raw: &str) -> String {
    js::trim(&raw.split(',').next().unwrap_or("").replace(['"', '\''], "")).to_lowercase()
}

/// `new RegExp("(^|[^a-z])" + name + "([^a-z]|$)", "i")`
fn mentions_name(text: &str, name: &str) -> bool {
    let pattern = format!("(?i)(^|[^a-z]){}([^a-z]|$)", regex::escape(name));
    regex::Regex::new(&pattern).is_ok_and(|re| re.is_match(text))
}

pub fn check_brand_generic(model: &Model) -> Vec<Violation> {
    let Some(b) = model.brand.filter(|b| !from_project(b)) else { return Vec::new() };
    let mut out = Vec::new();
    let said = rationale_text(b);
    if let Some(fonts) = b.get("fonts") {
        let (display, body) = (text(fonts, "display"), text(fonts, "body"));
        let names = [font_name(display), font_name(body)];
        if names.iter().all(|n| is_default_font(n)) && !names.iter().any(|n| !n.is_empty() && mentions_name(&said, n)) {
            out.push(violation(
                "brand",
                format!("Both fonts are the default stack ({display}, {body}) and the rationale does not mention them"),
                "choose faces for this product, or keep the default and say in the rationale why it suits this project",
            ));
        }
    }
    if let Some(p) = b.get("palette")
        && !accents_of(b).iter().any(|a| is_indigo_violet(&a.lch))
    {
        let neutral = ["bg", "surface", "fg", "muted", "border"].iter().all(|k| oklch_to_lch(text(p, k)).is_some_and(|n| is_neutral(&n)));
        if let Some(accent) = oklch_to_lch(text(p, "accent"))
            && is_blue(&accent)
            && neutral
            && !has_word(&said, blue_words())
        {
            let hue = accent.h.floor() + if accent.h - accent.h.floor() >= 0.5 { 1.0 } else { 0.0 };
            out.push(violation(
                "brand",
                format!("The palette is neutral grey plus one blue (accent hue {}), and the rationale does not tie the blue to the project", js::num(hue)),
                "tint the neutrals toward the project's own colour, or say in the rationale where this blue comes from",
            ));
        }
    }
    out
}

const MIN_WHY: usize = 60;
const MIN_DETAIL: usize = 16;

fn words(s: &str) -> Vec<String> {
    jsre!(r"[\p{L}\p{N}]{4,}").find_iter(&s.to_lowercase()).map(|m| m.as_str().to_owned()).collect()
}

/// The words of this project: what its brand and screens call things.
fn project_words(model: &Model, b: &Value) -> HashSet<String> {
    let mut own = vec![text(b, "essence").to_owned(), text(b, "summary").to_owned()];
    for s in model.screens {
        own.push(text(s, "name").to_owned());
        own.push(text(s, "purpose").to_owned());
    }
    own.extend(model.components.iter().map(|c| format!("{} {}", text(c, "name"), text(c, "purpose"))));
    own.iter().flat_map(|t| words(t)).collect()
}

pub fn check_rationale_quality(model: &Model) -> Vec<Violation> {
    let Some(b) = model.brand else { return Vec::new() };
    let Some(r) = rationale(b) else { return Vec::new() };
    let mut out = Vec::new();
    let (why, detail) = (js::trim(text(r, "why")), js::trim(text(r, "projectDetail")));
    if items(r, "sources").is_empty() {
        out.push(violation("brand", "The rationale names no sources", "list what you studied: file paths (README, docs, styles), links the owner gave, or \"owner brief in chat\""));
    }
    if opt_text(r, "basedOn").is_none() {
        out.push(violation("brand", "The rationale does not say what the brand is based on", "set basedOn to new, extracted (taken from the project's code) or owner-reference"));
    }
    if !why.is_empty() && js::len(why) < MIN_WHY {
        out.push(violation(
            "brand",
            format!("The why is {} characters: too short to say why these decisions follow from this product", js::len(why)),
            "explain the link between the product, its audience and the choices (colour, type, rules), in a few sentences",
        ));
    }
    if !detail.is_empty() && js::len(detail) < MIN_DETAIL {
        out.push(violation(
            "brand",
            format!("The projectDetail is {} characters: it names no concrete detail", js::len(detail)),
            "name a concrete detail only this project has and where the brand uses it",
        ));
    }
    if !why.is_empty() && !detail.is_empty() && why.to_lowercase() == detail.to_lowercase() {
        out.push(violation("brand", "The projectDetail repeats the why word for word", "give a separate, concrete detail of this project"));
    }
    let buzz_re = jsre!(r"\b(modern|clean|professional|intuitive|user[- ]friendly|sleek|minimali(?:st|stic)|beautiful|elegant|cutting[- ]edge|state[- ]of[- ]the[- ]art|современн\w*|чист\w+|профессиональн\w*|интуитивн\w*|удобн\w*|стильн\w*|элегантн\w*)", "i");
    let buzz: IndexSet<String> = buzz_re.find_iter(why).map(|m| m.as_str().to_lowercase()).collect();
    if buzz.len() >= 2 {
        out.push(violation(
            "brand",
            format!("The why leans on generic words ({}) that fit any product", buzz.iter().take(4).map(String::as_str).collect::<Vec<_>>().join(", ")),
            "replace them with what is true of this product: who uses it, for what, in what situation",
        ));
    }
    let vocab = project_words(model, b);
    if js::len(why) >= MIN_WHY && vocab.len() >= 6 && !words(&format!("{why} {detail}")).iter().any(|w| vocab.contains(w)) {
        out.push(violation(
            "brand",
            "The rationale shares no words with what the project says about itself (its essence, summary, screens, components)",
            "tie the why to the product: use its own terms for its users, objects and tasks",
        ));
    }
    out
}

// ---- brand.ignores-scan ----
const SAME_BRAND_COLOUR: f64 = 10.0;
const CHROMA_MIN: f64 = 0.04;
const GENERIC_FAMILIES: [&str; 12] =
    ["sans-serif", "serif", "monospace", "system-ui", "ui-sans-serif", "ui-serif", "ui-monospace", "-apple-system", "blinkmacsystemfont", "inherit", "initial", "default"];

fn chroma(c: &Rgba) -> f64 {
    let o = to_oklab(c);
    jsmath::hypot(o.a, o.b)
}

fn token_values(t: &gora_scan::design::types::ScanToken) -> impl Iterator<Item = &str> {
    [t.values.light.as_deref(), t.values.dark.as_deref(), t.values.default.as_deref()].into_iter().flatten().filter(|v| !v.is_empty())
}

/// The colours the scan read that carry a hue, each once: `#hex` and its value.
fn scanned_colours(scan: &DesignScan) -> IndexMap<String, Rgba> {
    let mut out = IndexMap::new();
    for t in &scan.tokens {
        if t.kind.as_deref().is_some_and(|k| !k.is_empty() && k != "color") {
            continue;
        }
        for v in token_values(t) {
            if let Some(rgba) = parse_color(v, true)
                && rgba.a > 0.0
                && chroma(&rgba) >= CHROMA_MIN
            {
                out.insert(to_hex(&rgba), rgba);
            }
        }
    }
    out
}

fn scanned_fonts(scan: &DesignScan) -> IndexSet<String> {
    let mut out = IndexSet::new();
    for t in scan.tokens.iter().filter(|t| t.kind.as_deref() == Some("font")) {
        for v in token_values(t) {
            let n = font_name(v);
            if !n.is_empty() && !GENERIC_FAMILIES.contains(&n.as_str()) && !n.starts_with("var(") {
                out.insert(n);
            }
        }
    }
    out
}

fn brand_colours(b: &Value) -> Vec<Rgba> {
    let mut raw: Vec<&str> = Vec::new();
    for field in ["palette", "paletteDark"] {
        if let Some(Value::Object(p)) = b.get(field) {
            raw.extend(p.values().filter_map(Value::as_str));
        }
    }
    for t in items(b, "tokens") {
        if let Some(themes) = t.get("themes").filter(|_| text(t, "type") == "color") {
            raw.extend([text(themes, "light"), text(themes, "dark")]);
        }
    }
    raw.into_iter().filter_map(|v| parse_color(v, false)).collect()
}

pub fn check_brand_ignores_scan(brand: Option<&Value>, scan: &DesignScan) -> Vec<Violation> {
    let Some(brand) = brand else { return Vec::new() };
    let mine = brand_colours(brand);
    let colours = scanned_colours(scan);
    let fonts = scanned_fonts(scan);
    let colour_ignored = !colours.is_empty() && !mine.is_empty() && !colours.values().any(|c| mine.iter().any(|m| color_delta(c, m) <= SAME_BRAND_COLOUR));
    let mine_fonts: Vec<String> =
        brand.get("fonts").map_or_else(Vec::new, |f| ["display", "body", "mono"].iter().map(|k| text(f, k)).filter(|f| !f.is_empty()).map(font_name).collect());
    let font_ignored = !fonts.is_empty() && !mine_fonts.is_empty() && !fonts.iter().any(|f| mine_fonts.iter().any(|m| m == f || m.contains(f.as_str()) || f.contains(m.as_str())));
    if !colour_ignored && !font_ignored {
        return Vec::new();
    }
    let said = rationale_text(brand);
    let mentions = colours.keys().any(|c| said.contains(c.get(1..).unwrap_or(""))) || fonts.iter().any(|f| said.contains(f.as_str()));
    let replaces = jsre!(r"(replac|instead of|rebrand|redesign|abandon|no longer|drop the|вместо|замен|отказ|перерисов|сознательно|переход на)", "i");
    if mentions || replaces.is_match(&said) {
        return Vec::new();
    }
    let mut what = Vec::new();
    if colour_ignored {
        what.push(format!("colours ({})", colours.keys().take(3).map(String::as_str).collect::<Vec<_>>().join(", ")));
    }
    if font_ignored {
        what.push(format!("fonts ({})", fonts.iter().take(3).map(String::as_str).collect::<Vec<_>>().join(", ")));
    }
    vec![violation(
        "brand",
        format!("The project's code already uses {} and the brand uses none of them, and the rationale does not say why", what.join(" and ")),
        "improve the brand that is there (design extract, then basedOn extracted); if replacing it is deliberate, say so in the rationale",
    )]
}

/// The rule's report for the code stage; `None` when the manifest turns it off.
pub fn brand_scan_report(brand: Option<&Value>, scan: &DesignScan, manifest: Option<&Value>, keep: &dyn Fn(&Violation) -> bool) -> Option<RuleReport> {
    let severity = effective_severity("brand.ignores-scan", manifest);
    (severity != "off").then(|| RuleReport {
        id: "brand.ignores-scan".into(),
        severity: severity.to_owned(),
        title: title_of("brand.ignores-scan").into(),
        violations: check_brand_ignores_scan(brand, scan).into_iter().filter(|v| keep(v)).collect(),
    })
}
