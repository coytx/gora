//! The fonts of a board's page: Geist and PT Sans built in, and the project's own from `canvas/media/fonts/`. The download from
//! Google Fonts stays with the host; this side says which families are wanted and reads what is stored.
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use gora_canvas::figma::{FontUse, collect_font_usage};
use gora_canvas::fs_store::canvas_dir;
use gora_canvas::{CanvasDocument, VarValue, js};
use gora_jsval::js_entries;
use indexmap::{IndexMap, IndexSet};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::sync::LazyLock;

const MAX_FILE: u64 = 3 * 1024 * 1024;
const MANIFEST_BYTES: u64 = 8 * 1024 * 1024;
const BUDGET: usize = 14 * 1024 * 1024;

const LATIN: &str = "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2212,U+2215,U+FEFF,U+FFFD";
const GEIST_LATIN: &str = "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";
const CYRILLIC: &str = "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116";
const CYRILLIC_EXT: &str = "U+0460-052F,U+1C80-1C8A,U+20B4,U+2DE0-2DFF,U+A640-A69F,U+FE2E-FE2F";
const RUBLE: &str = "U+20BD";
const SYMBOLS: &str = "U+2190-2193,U+2605,U+2713";

macro_rules! font {
    ($name:literal) => {
        include_bytes!(concat!("../../media/assets/fonts/", $name, ".woff2")) as &[u8]
    };
}

/// `canvasFontCss()`: exactly what the editor and the server page embed.
pub static CANVAS_FONT_CSS: LazyLock<String> = LazyLock::new(|| {
    let mut css = String::new();
    for (bytes, range) in [(font!("geist-latin"), GEIST_LATIN), (font!("geist-cyrillic"), CYRILLIC), (font!("geist-cyrillic-ext"), CYRILLIC_EXT)] {
        let b64 = STANDARD.encode(bytes);
        css.push_str(&format!("@font-face{{font-family:'Geist';font-style:normal;font-weight:100 900;font-display:block;src:url(data:font/woff2;base64,{b64}) format('woff2');unicode-range:{range}}}"));
    }
    for (bytes, weight, range) in [
        (font!("pt-sans-cyrillic-400-normal"), 400, CYRILLIC),
        (font!("pt-sans-cyrillic-700-normal"), 700, CYRILLIC),
        (font!("pt-sans-latin-400-normal"), 400, LATIN),
        (font!("pt-sans-latin-700-normal"), 700, LATIN),
        (font!("pt-sans-ruble-400-normal"), 400, RUBLE),
        (font!("pt-sans-ruble-700-normal"), 700, RUBLE),
        (font!("symbols-400-normal"), 400, SYMBOLS),
        (font!("symbols-700-normal"), 700, SYMBOLS),
    ] {
        let b64 = STANDARD.encode(bytes);
        css.push_str(&format!("@font-face{{font-family:'PT Sans';font-style:normal;font-weight:{weight};font-display:block;src:url(data:font/woff2;base64,{b64}) format('woff2');unicode-range:{range}}}"));
    }
    css
});

/// The families the brand and the text nodes need beyond the built-in ones, with their weights.
pub fn wanted_fonts(doc: &CanvasDocument) -> Vec<FontUse> {
    let mut want: IndexMap<String, FontUse> = IndexMap::new();
    let mut add = |u: FontUse| {
        if u.family == "Geist" || u.family == "PT Sans" {
            return;
        }
        match want.get_mut(&u.family) {
            Some(old) => {
                old.weights.extend(u.weights);
                old.weights.sort_by(|a, b| js::by_number(*a, *b));
                old.weights.dedup();
                old.italic |= u.italic;
            }
            None => {
                want.insert(u.family.clone(), u);
            }
        }
    };
    for c in &doc.variables.collections {
        for v in &c.variables {
            let weights: &[f64] = match v.name.as_str() {
                "font.display" => &[500.0, 600.0, 700.0, 800.0],
                "font.body" => &[400.0, 500.0, 600.0, 700.0],
                "font.mono" => &[400.0, 500.0, 600.0],
                _ => continue,
            };
            let value = v.values.get(&c.default_mode_id).or_else(|| v.values.values().next());
            if let Some(VarValue::Str(family)) = value
                && !js::trim(family).is_empty()
            {
                add(FontUse { family: js::trim(family).to_string(), weights: weights.to_vec(), italic: false });
            }
        }
    }
    collect_font_usage(&doc.boards).into_iter().for_each(&mut add);
    want.into_values().collect()
}

/// What of `wanted` was not asked for before by this process.
pub(crate) fn not_asked(asked: &mut HashSet<String>, root: &Path, wanted: Vec<FontUse>) -> Vec<FontUse> {
    wanted
        .into_iter()
        .filter(|u| {
            let weights = u.weights.iter().map(|w| gora_jsval::number_to_string(*w)).collect::<Vec<_>>().join(",");
            asked.insert(format!("{}|{}|{weights}|{}", root.display(), u.family, u.italic))
        })
        .collect()
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ProjectFonts {
    pub css: String,
    pub families: Vec<String>,
}

struct Face<'a> {
    file: &'a str,
    weight: String,
    style: &'a str,
    range: Option<&'a str>,
}

/// One face per file, style and range; a variable font listed under several weights gets a weight range.
fn merge_faces(faces: &[Value]) -> Vec<Face<'_>> {
    let mut by: IndexMap<String, Face<'_>> = IndexMap::new();
    for f in faces {
        let text = |k: &str| f.get(k).and_then(Value::as_str);
        let (file, weight, style, range) = (text("file").unwrap_or(""), text("weight").unwrap_or(""), text("style").unwrap_or(""), text("range"));
        let key = format!("{file}|{style}|{}", range.unwrap_or(""));
        match by.get_mut(&key) {
            None => {
                by.insert(key, Face { file, weight: weight.to_string(), style, range });
            }
            Some(old) => {
                let numbers: Vec<f64> = format!("{} {weight}", old.weight).split(' ').filter_map(|s| if s.is_empty() { Some(0.0) } else { js::number(s) }).filter(|n| n.is_finite()).collect();
                let (low, high) = (js::min_of(numbers.iter().copied()), js::max_of(numbers.iter().copied()));
                old.weight = format!("{} {}", gora_jsval::number_to_string(low), gora_jsval::number_to_string(high));
            }
        }
    }
    by.into_values().collect()
}

fn read_capped(path: &Path, max: u64) -> Option<Vec<u8>> {
    let file = std::fs::File::open(path).ok()?;
    let mut out = Vec::new();
    file.take(max + 1).read_to_end(&mut out).ok()?;
    (out.len() as u64 <= max).then_some(out)
}

/// The stored families as `@font-face` rules.
pub fn project_fonts(root: &Path) -> ProjectFonts {
    let none = ProjectFonts::default();
    let Ok(Some(dir)) = canvas_dir(root) else { return none };
    let fonts = dir.join("media").join("fonts");
    let Some(manifest) = read_capped(&fonts.join("fonts.json"), MANIFEST_BYTES).and_then(|b| gora_canvas::json::parse(&String::from_utf8_lossy(&b))) else { return none };
    if manifest.get("v").and_then(Value::as_f64) != Some(1.0) {
        return none;
    }
    let Some(families) = manifest.get("families").and_then(Value::as_object) else { return none };
    let mut out = ProjectFonts::default();
    let mut budget = BUDGET as i64;
    let mut cache: HashMap<&str, String> = HashMap::new();
    let mut seen: IndexSet<&str> = IndexSet::new();
    for (family, entry) in js_entries(families) {
        let Some(faces) = entry.get("faces").and_then(Value::as_array) else { return none };
        let name: String = family.chars().filter(|c| c.is_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-')).collect();
        for face in merge_faces(faces) {
            let stem = face.file.strip_suffix(".woff2");
            if !stem.is_some_and(|s| s.len() == 12 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))) || budget <= 0 {
                continue;
            }
            let b64 = match cache.get(face.file) {
                Some(b64) => b64,
                None => {
                    let path = fonts.join(face.file);
                    let plain = path.symlink_metadata().is_ok_and(|m| m.is_file() && m.len() <= MAX_FILE);
                    let Some(bytes) = plain.then(|| read_capped(&path, MAX_FILE)).flatten() else { continue };
                    let encoded = STANDARD.encode(bytes);
                    budget -= encoded.len() as i64;
                    cache.entry(face.file).or_insert(encoded)
                }
            };
            let mut weight: String = face.weight.chars().filter(|c| c.is_ascii_digit() || *c == ' ').collect();
            if weight.is_empty() {
                weight.push_str("400");
            }
            let range_ok = |r: &str| !r.is_empty() && r.len() <= 400 && r.chars().all(|c| c.is_ascii_hexdigit() || matches!(c, 'U' | '+' | ',' | '-') || js::is_space(c));
            let range = face.range.filter(|r| range_ok(r)).map(|r| format!("unicode-range:{r};")).unwrap_or_default();
            let style = if face.style == "italic" { "italic" } else { "normal" };
            out.css.push_str(&format!("@font-face{{font-family:'{name}';font-style:{style};font-weight:{weight};font-display:block;src:url(data:font/woff2;base64,{b64}) format('woff2');{range}}}"));
            seen.insert(family.as_str());
        }
    }
    out.families = seen.into_iter().map(str::to_string).collect();
    out
}
