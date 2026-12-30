//! The fonts of a project (`figma-fonts.ts: projectFonts`, which no other crate ports) and the part of them that goes into the app.
use crate::generate::sha256_hex;
use base64::Engine as _;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD};
use base64::engine::DecodePaddingMode;
use gora_canvas::fs_store::canvas_dir;
use gora_canvas::js;
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

/// `@font-face` rules with data: URLs and the families they declare.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProjectFonts {
    pub css: String,
    pub families: Vec<String>,
}

const MAX_FILE: u64 = 3 * 1024 * 1024;
const BUDGET: i64 = 14 * 1024 * 1024;

#[derive(Clone)]
struct Face {
    file: String,
    weight: Value,
    italic: bool,
    style: String,
    range: Option<String>,
}

/// Google serves a variable font as one file under every weight asked for: such faces become one with a weight range.
fn merge_faces(faces: &[Value]) -> Option<Vec<Face>> {
    let mut by: IndexMap<String, Face> = IndexMap::new();
    for f in faces {
        if f.is_null() {
            return None;
        }
        let text = |k: &str| f.get(k).map_or_else(|| "undefined".to_string(), js::string);
        let range = f.get("range").filter(|r| !r.is_null()).map(js::string);
        let face = Face {
            file: text("file"),
            weight: f.get("weight").cloned().unwrap_or(Value::Null),
            italic: f.get("style").and_then(Value::as_str) == Some("italic"),
            style: text("style"),
            range: f.get("range").filter(|r| js::truthy(r)).map(js::string),
        };
        let key = format!("{}|{}|{}", face.file, face.style, range.unwrap_or_default());
        match by.get_mut(&key) {
            None => {
                by.insert(key, face);
            }
            Some(old) => {
                let both = format!("{} {}", js::string(&old.weight), js::string(&face.weight));
                let numbers: Vec<f64> = both.split(' ').filter_map(js::number).filter(|n| n.is_finite()).collect();
                old.weight = Value::String(format!("{} {}", js_number(js::min_of(numbers.iter().copied())), js_number(js::max_of(numbers.iter().copied()))));
            }
        }
    }
    Some(by.into_values().collect())
}

fn js_number(n: f64) -> String {
    if n.is_infinite() { if n > 0.0 { "Infinity".into() } else { "-Infinity".into() } } else { gora_canvas::write::to_json(&n) }
}

/// `Object.entries` of the families of the manifest.
fn families_of(manifest: &Value) -> Option<Vec<(String, &Value)>> {
    if manifest.get("v").and_then(Value::as_f64) != Some(1.0) {
        return Some(Vec::new());
    }
    Some(match manifest.get("families")? {
        Value::Object(map) => {
            let mut entries: Vec<(String, &Value)> = map.iter().map(|(k, v)| (k.clone(), v)).collect();
            let index = |k: &str| k.parse::<u32>().ok().filter(|n| n.to_string() == k && *n != u32::MAX).map_or(u64::MAX, u64::from);
            entries.sort_by_key(|(k, _)| index(k));
            entries
        }
        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        _ => Vec::new(),
    })
}

fn read_fonts(dir: &Path) -> Option<ProjectFonts> {
    static NOT_NAME: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"[^\p{L}\p{N} ._-]").ok());
    let manifest = crate::write::read_json(&dir.join("media/fonts/fonts.json"))?;
    let mut out = ProjectFonts::default();
    let mut budget = BUDGET;
    let mut cache: HashMap<String, String> = HashMap::new();
    for (family, entry) in families_of(&manifest)? {
        let mut any = false;
        let faces = merge_faces(entry.get("faces")?.as_array()?)?;
        let name = NOT_NAME.as_ref()?.replace_all(&family, "");
        for face in faces {
            let valid = face.file.strip_suffix(".woff2").is_some_and(|h| h.len() == 12 && h.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
            if !valid || budget <= 0 {
                continue;
            }
            if !cache.contains_key(&face.file) {
                let path = dir.join("media/fonts").join(&face.file);
                let Ok(meta) = path.symlink_metadata() else { continue };
                if !meta.is_file() || meta.len() > MAX_FILE {
                    continue;
                }
                let Ok(bytes) = std::fs::read(&path) else { continue };
                let encoded = STANDARD.encode(bytes);
                budget -= encoded.len() as i64;
                cache.insert(face.file.clone(), encoded);
            }
            let Some(encoded) = cache.get(&face.file).filter(|e| !e.is_empty()) else { continue };
            let mut weight: String = face.weight.as_str()?.chars().filter(|c| c.is_ascii_digit() || *c == ' ').collect();
            if weight.is_empty() {
                weight.push_str("400");
            }
            let range = face
                .range
                .as_deref()
                .filter(|r| (1..=400).contains(&r.chars().count()) && r.chars().all(|c| matches!(c, 'U' | '+' | ',' | '-') || c.is_ascii_hexdigit() || js::is_space(c)))
                .map_or_else(String::new, |r| format!("unicode-range:{r};"));
            let style = if face.italic { "italic" } else { "normal" };
            out.css.push_str(&format!("@font-face{{font-family:'{name}';font-style:{style};font-weight:{weight};font-display:block;src:url(data:font/woff2;base64,{encoded}) format('woff2');{range}}}"));
            any = true;
        }
        if any {
            out.families.push(family);
        }
    }
    Some(out)
}

/// The downloaded fonts of a working copy; empty when there are none or the manifest cannot be read.
pub fn project_fonts(root: &Path) -> ProjectFonts {
    canvas_dir(root).ok().flatten().and_then(|dir| read_fonts(&dir)).unwrap_or_default()
}

pub(crate) struct FontFiles {
    pub css: String,
    pub files: IndexMap<String, Vec<u8>>,
}

/// `Buffer.from(text, "base64")`: padding is optional and ends the data.
pub(crate) fn decode_base64(text: &str) -> Vec<u8> {
    let data = text.split('=').next().unwrap_or("");
    let data = &data[..data.len() - usize::from(data.len() % 4 == 1)];
    let lenient = GeneralPurpose::new(&base64::alphabet::STANDARD, GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true));
    lenient.decode(data).unwrap_or_default()
}

/// The `@font-face` rules of the families the markup names, with each font as a file of the app instead of a data: URL.
pub(crate) fn font_files(css: &str, used: &IndexSet<String>) -> FontFiles {
    let mut out = FontFiles { css: String::new(), files: IndexMap::new() };
    let mut rules: Vec<String> = Vec::new();
    let mut rest = css;
    const OPEN: &str = "@font-face{";
    const SOURCE: &str = "url(data:font/woff2;base64,";
    while let Some(at) = rest.find(OPEN) {
        let Some(end) = rest[at..].find('}') else { break };
        let rule = &rest[at..=at + end];
        rest = &rest[at + end + 1..];
        let family = rule.split_once("font-family:'").and_then(|(_, r)| r.split_once('\'')).map(|(f, _)| f);
        let data = rule.match_indices(SOURCE).find_map(|(from, _)| {
            let body = &rule[from + SOURCE.len()..];
            let len = body.find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '='))).unwrap_or(body.len());
            (len > 0 && body[len..].starts_with(')')).then(|| (from, &body[..len]))
        });
        let (Some(family), Some((from, encoded))) = (family, data) else { continue };
        if family.is_empty() || !used.contains(family) {
            continue;
        }
        let mut name = sha256_hex(encoded);
        name.truncate(12);
        let name = format!("fonts/{name}.woff2");
        out.files.insert(format!("public/{name}"), decode_base64(encoded));
        let tail = &rule[from + SOURCE.len() + encoded.len() + 1..];
        rules.push(format!("{}url(\"/{name}\"){tail}", &rule[..from]));
    }
    out.css = rules.join("\n");
    out
}
