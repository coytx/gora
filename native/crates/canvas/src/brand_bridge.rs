//! The bridge from the project's brand (`brand.json`: OKLch palette, fonts, spacing scale, radii, colour tokens) to the variables of
//! the canvas, so a screen drawn with `$accent`, `pad=m` and `r=l` speaks the brand. The colours become the collection `Brand`
//! (it is looked up before the built-in `Gora` one), spacing and radii FLOAT variables, fonts STRING variables.
//!
//! The brand is taken as JSON: only `palette`, `paletteDark`, `fonts`, `spacing`, `radii` and `tokens` are read.
use crate::js;
use crate::jsmath;
use crate::model::*;
use crate::scales::{RADIUS, SPACE};
use crate::tokens::{CanvasTheme, default_token};
use crate::variables::hex_at;
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use serde_json::Value;
use std::f64::consts::PI;
use std::sync::LazyLock;

pub const BRAND_COLLECTION_ID: &str = "gora:brand";

fn clamp01(x: f64) -> f64 {
    js::min(1.0, js::max(0.0, x))
}

fn gamma(c: f64) -> f64 {
    if c <= 0.0031308 { 12.92 * c } else { 1.055 * jsmath::pow(c, 1.0 / 2.4) - 0.055 }
}

/// `Math.round(x).toString(16).padStart(2, "0")`
fn hex_byte(x: f64) -> String {
    let n = js::round(x);
    if n.is_nan() { "NaN".into() } else { format!("{:02x}", n as i64) }
}

fn hex2(c: f64) -> String {
    hex_byte(clamp01(c) * 255.0)
}

static OKLCH: LazyLock<Regex> = LazyLock::new(|| {
    let pattern = r"(?i-u:^oklch\()\s*([0-9.]+%?)\s+([0-9.]+)\s+([0-9.]+)(?i-u:deg)?\s*(?:/\s*([0-9.]+%?))?\s*\)$".replace(r"\s", js::SPACE_CLASS);
    Regex::new(&pattern).expect("a constant pattern")
});

/// A number, or a percent of one.
fn fraction(s: &str) -> f64 {
    let n = js::parse_float(s);
    if s.ends_with('%') { n / 100.0 } else { n }
}

/// `oklch(L C H)` (L as 0-1 or a percent, H in degrees, an optional `/ alpha`) to `#rrggbb` (`#rrggbbaa`).
pub fn oklch_to_hex(value: &str) -> Option<String> {
    let m = OKLCH.captures(js::trim(value))?;
    let lightness = fraction(&m[1]);
    let chroma = js::parse_float(&m[2]);
    let h = js::parse_float(&m[3]) * PI / 180.0;
    if ![lightness, chroma, h].iter().all(|n| n.is_finite()) {
        return None;
    }
    let (a, b) = (chroma * jsmath::cos(h), chroma * jsmath::sin(h));
    let cube = |x: f64| jsmath::pow(x, 3.0);
    let l = cube(lightness + 0.3963377774 * a + 0.2158037573 * b);
    let mm = cube(lightness - 0.1055613458 * a - 0.0638541728 * b);
    let s = cube(lightness - 0.0894841775 * a - 1.291485548 * b);
    let r = 4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s;
    let g = -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s;
    let bl = -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s;
    let alpha = m.get(4).map_or(1.0, |a| fraction(a.as_str()));
    let alpha = if alpha >= 1.0 { String::new() } else { hex2(alpha) };
    Some(format!("#{}{}{}{alpha}", hex2(gamma(r)), hex2(gamma(g)), hex2(gamma(bl))))
}

fn rgb(hex: &str) -> [f64; 3] {
    [hex_at(hex, 1, 3), hex_at(hex, 3, 5), hex_at(hex, 5, 7)]
}

/// `t` of the way from `a` to `b`.
pub fn mix_hex(a: &str, b: &str, t: f64) -> String {
    let (x, y) = (rgb(a), rgb(b));
    let mix = |i: usize| hex_byte(x[i] + (y[i] - x[i]) * t);
    format!("#{}{}{}", mix(0), mix(1), mix(2))
}

fn lum(hex: &str) -> f64 {
    let c = rgb(hex).map(|v| {
        let s = v / 255.0;
        if s <= 0.03928 { s / 12.92 } else { jsmath::pow((s + 0.055) / 1.055, 2.4) }
    });
    0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}

fn contrast(a: &str, b: &str) -> f64 {
    let (x, y) = (lum(a), lum(b));
    (js::max(x, y) + 0.05) / (js::min(x, y) + 0.05)
}

/// The text colour on an accent: white unless black reads better.
pub fn on_color(hex: &str) -> &'static str {
    if contrast("#ffffff", hex) >= contrast("#111111", hex) { "#ffffff" } else { "#111111" }
}

fn color_of(v: Option<&Value>) -> Option<String> {
    let t = js::trim(v?.as_str().filter(|v| !v.is_empty())?);
    let hex = t.strip_prefix('#').is_some_and(|d| (d.len() == 6 || d.len() == 8) && d.bytes().all(|b| b.is_ascii_hexdigit()));
    if hex { Some(t.to_lowercase()) } else { oklch_to_hex(t) }
}

const PALETTE_NAMES: [&str; 6] = ["bg", "surface", "fg", "muted", "border", "accent"];

/// Brand colour roles to canvas token names.
fn role_token(role: &str) -> Option<&'static str> {
    Some(match role {
        "background" => "bg",
        "surface" => "surface",
        "text" => "fg",
        "text-muted" => "muted",
        "accent" => "accent",
        "accent-text" => "accentFg",
        "border" => "border",
        "success" => "success",
        "warning" => "warning",
        "danger" => "danger",
        _ => return None,
    })
}

/// The name a brand colour has on the canvas: `token:color.cover-fg` is `coverFg`.
pub fn token_name_of(key: &str) -> String {
    let key = key.strip_prefix("token:").unwrap_or(key);
    let key = key.strip_prefix("color.").or_else(|| key.strip_prefix("colour.")).unwrap_or(key);
    let mut out = String::new();
    let mut gap = false;
    for c in key.chars() {
        if !c.is_ascii_alphanumeric() {
            gap = true;
            continue;
        }
        out.push(if gap { c.to_ascii_uppercase() } else { c });
        gap = false;
        if out.len() >= 40 {
            break;
        }
    }
    out
}

/// A `#rrggbb` as the `oklch(L C H)` a palette is written in.
pub fn hex_to_oklch(hex: &str) -> String {
    let [r, g, b] = rgb(hex).map(|v| {
        let x = v / 255.0;
        if x <= 0.04045 { x / 12.92 } else { jsmath::pow((x + 0.055) / 1.055, 2.4) }
    });
    let l = jsmath::cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    let m = jsmath::cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    let s = jsmath::cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    let lightness = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
    let a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    let bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    let chroma = jsmath::hypot(a, bb);
    let h = if chroma < 0.0005 { 0.0 } else { (jsmath::atan2(bb, a) * 180.0 / PI + 360.0) % 360.0 };
    let n = |v: f64, digits: usize| {
        let fixed = js::to_fixed(v, digits);
        gora_jsval::number_to_string(js::number(&fixed).unwrap_or(f64::NAN))
    };
    format!("oklch({} {} {})", n(js::min(1.0, lightness), 4), n(chroma, 4), n(h, 2))
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct BrandTokens {
    pub light: IndexMap<String, String>,
    pub dark: IndexMap<String, String>,
}

fn brand_tokens(brand: &Value) -> impl Iterator<Item = &Value> {
    brand.get("tokens").and_then(Value::as_array).into_iter().flatten()
}

fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

/// The two theme colours of a colour token.
fn pair(t: &Value) -> Option<(String, String)> {
    let themed = |theme: &str| t.get("themes").and_then(|th| th.get(theme)).filter(|v| !v.is_null());
    let value = t.get("value").filter(|v| !v.is_null());
    let light = color_of(themed("light").or(value))?;
    let dark = color_of(themed("dark").or_else(|| themed("light")).or(value))?;
    Some((light, dark))
}

/// Which colour token stands for a role of the canvas (the first of them), unless its own name is another colour of the canvas.
pub fn role_holders(brand: &Value) -> IndexMap<&'static str, &Value> {
    let mut out = IndexMap::new();
    for t in brand_tokens(brand) {
        let role = (text(t, "type") == Some("color")).then(|| text(t, "role").and_then(role_token)).flatten();
        let name = token_name_of(text(t, "key").unwrap_or(""));
        let Some(role) = role else { continue };
        let another = name != role && (default_token(CanvasTheme::Light, &name).is_some() || js::is_object_prototype_key(&name));
        if !out.contains_key(role) && !another && pair(t).is_some() {
            out.insert(role, t);
        }
    }
    out
}

/// The colour tokens of a brand for both themes: the palette, the colour tokens with a role over it, and the tokens that follow.
pub fn brand_color_tokens(brand: &Value) -> BrandTokens {
    let mut out = BrandTokens::default();
    for (key, table) in [("palette", &mut out.light), ("paletteDark", &mut out.dark)] {
        for name in PALETTE_NAMES {
            if let Some(c) = color_of(brand.get(key).and_then(|p| p.get(name))) {
                table.insert(name.to_string(), c);
            }
        }
    }
    // a colour with a role stands for that role
    for (role, t) in role_holders(brand) {
        if let Some((light, dark)) = pair(t) {
            out.light.insert(role.to_string(), light);
            out.dark.insert(role.to_string(), dark);
        }
    }
    // and every colour of the brand is on the canvas under its own name
    for t in brand_tokens(brand).filter(|t| text(t, "type") == Some("color")) {
        let name = token_name_of(text(t, "key").unwrap_or(""));
        if let Some((light, dark)) = pair(t)
            && !name.is_empty()
        {
            out.light.insert(name.clone(), light);
            out.dark.insert(name, dark);
        }
    }
    for (theme, t) in [(CanvasTheme::Light, &mut out.light), (CanvasTheme::Dark, &mut out.dark)] {
        let base = |name: &str| default_token(theme, name).unwrap_or_default().to_string();
        let or_base = |t: &IndexMap<String, String>, name: &str| t.get(name).cloned().unwrap_or_else(|| base(name));
        let (bg, surface, border, accent) = (or_base(t, "bg"), or_base(t, "surface"), or_base(t, "border"), or_base(t, "accent"));
        if t.contains_key("accent") && !t.contains_key("accentFg") {
            t.insert("accentFg".into(), on_color(&accent).into());
        }
        if t.contains_key("surface") || t.contains_key("border") {
            t.entry("surface2".into()).or_insert_with(|| mix_hex(&surface, &border, 0.55));
            // the picked part of a switcher stands above its track
            let raised = if theme == CanvasTheme::Dark {
                mix_hex(t.get("surface2").unwrap_or(&surface), &or_base(t, "fg"), 0.14)
            } else if lum(&bg) >= lum(&surface) {
                bg.clone()
            } else {
                surface.clone()
            };
            t.entry("raised".into()).or_insert(raised);
        }
        if t.contains_key("accent") {
            let soft = mix_hex(&bg, &accent, if theme == CanvasTheme::Dark { 0.22 } else { 0.12 });
            t.entry("accentSoft".into()).or_insert(soft);
        }
    }
    out
}

fn variable(name: String, var_type: VariableType, light: VarValue, dark: VarValue) -> VariableDef {
    VariableDef { id: format!("gora:brand:{name}"), name, var_type, values: [("light".to_string(), light), ("dark".to_string(), dark)].into_iter().collect() }
}

/// FLOAT variables of the brand's spacing steps (ascending onto xs s m l xl ...) and radii (by id, and ascending onto s m l xl 2xl).
pub fn brand_scale_variables(brand: &Value) -> Vec<VariableDef> {
    let mut out = Vec::new();
    let mut float = |name: String, v: f64| out.push(variable(name, VariableType::Float, VarValue::Num(v), VarValue::Num(v)));
    let mut steps: Vec<f64> = brand.get("spacing").and_then(|s| s.get("scale")).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_f64).filter(|n| n.is_finite() && *n > 0.0).collect();
    steps.sort_by(f64::total_cmp);
    steps.dedup();
    // xs s m l xl 2xl 3xl
    for (v, (word, _)) in steps.iter().zip(&SPACE[1..]) {
        float(format!("space.{word}"), *v);
    }
    let mut radii: Vec<(String, f64)> = brand
        .get("radii")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|r| Some((r.get("id").map_or_else(|| "undefined".into(), js::string), r.get("px").and_then(Value::as_f64).filter(|n| n.is_finite() && *n >= 0.0)?)))
        .collect();
    radii.sort_by(|a, b| js::by_number(a.1, b.1));
    for (id, px) in &radii {
        float(format!("radius.{id}"), *px);
    }
    let used: IndexSet<&str> = radii.iter().map(|r| r.0.as_str()).collect();
    // s m l xl 2xl
    for ((_, px), (word, _)) in radii.iter().zip(&RADIUS[2..7]) {
        if !used.contains(word) {
            float(format!("radius.{word}"), *px);
        }
    }
    out
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct CanvasScales {
    pub space: IndexMap<String, f64>,
    pub radius: IndexMap<String, f64>,
}

/// The size words the variables of a document add to the built-in ones (`space.m`, `radius.card`).
pub fn scales_of(vars: Option<&VariablesFile>) -> CanvasScales {
    let mut out = CanvasScales::default();
    for c in vars.iter().flat_map(|v| &v.collections) {
        for v in c.variables.iter().filter(|v| v.var_type == VariableType::Float) {
            let first = || v.values.iter().filter(|e| crate::json::is_index(e.0)).min_by_key(|e| e.0.parse::<u32>().unwrap_or(u32::MAX)).or_else(|| v.values.first()).map(|e| e.1);
            let Some(val) = v.values.get(&c.default_mode_id).or_else(first).and_then(VarValue::as_num).filter(|n| n.is_finite()) else { continue };
            let Some((kind, word)) = v.name.split_once('.') else { continue };
            if word.is_empty() || word.len() > 24 || !word.bytes().all(|b| b.is_ascii_alphanumeric()) {
                continue;
            }
            match kind {
                "space" => out.space.insert(word.to_lowercase(), val),
                "radius" => out.radius.insert(word.to_lowercase(), val),
                _ => None,
            };
        }
    }
    out
}

/// The order `Object.keys` gives.
fn keys_in_js_order(map: &IndexMap<String, String>) -> Vec<&String> {
    let mut indices: Vec<&String> = map.keys().filter(|k| crate::json::is_index(k)).collect();
    indices.sort_by_key(|k| k.parse::<u32>().unwrap_or(u32::MAX));
    indices.into_iter().chain(map.keys().filter(|k| !crate::json::is_index(k))).collect()
}

/// The collection `Brand` for a brand, or `None` when the brand gives nothing the canvas can use.
pub fn brand_collection(brand: &Value) -> Option<VariableCollection> {
    let tokens = brand_color_tokens(brand);
    let mut variables = Vec::new();
    let names: IndexSet<&String> = keys_in_js_order(&tokens.light).into_iter().chain(keys_in_js_order(&tokens.dark)).collect();
    for name in names {
        let pick = |table: &IndexMap<String, String>, theme| table.get(name).cloned().or_else(|| default_token(theme, name).map(str::to_string));
        if let (Some(light), Some(dark)) = (pick(&tokens.light, CanvasTheme::Light), pick(&tokens.dark, CanvasTheme::Dark)) {
            variables.push(variable(name.clone(), VariableType::Color, VarValue::Str(light), VarValue::Str(dark)));
        }
    }
    variables.extend(brand_scale_variables(brand));
    for role in ["display", "body", "mono"] {
        if let Some(font) = brand.get("fonts").and_then(|f| text(f, role)).filter(|f| !f.is_empty()) {
            variables.push(variable(format!("font.{role}"), VariableType::String, VarValue::Str(font.into()), VarValue::Str(font.into())));
        }
    }
    let mode = |id: &str, name: &str| VariableMode { mode_id: id.into(), name: name.into() };
    (!variables.is_empty()).then(|| VariableCollection {
        id: BRAND_COLLECTION_ID.into(),
        name: "Brand".into(),
        default_mode_id: "light".into(),
        modes: vec![mode("light", "Light"), mode("dark", "Dark")],
        variables,
    })
}

/// The document's variables with the collection `Brand` of this brand first; a brand with nothing to give removes it.
pub fn apply_brand_to_variables(vars: &VariablesFile, brand: &Value) -> VariablesFile {
    let rest = vars.collections.iter().filter(|c| c.id != BRAND_COLLECTION_ID).cloned();
    VariablesFile { collections: brand_collection(brand).into_iter().chain(rest).collect() }
}
