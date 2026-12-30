//! The downloaded fonts of a project as a style sheet.
use super::{MAX_FILE, fonts_dir, read_font_manifest};
use crate::node;
use base64::Engine;
use gora_canvas::js;
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

/// Base64 characters of font files one sheet may carry.
const SHEET_BUDGET: i64 = 14 * 1024 * 1024;

/// Google serves a variable font as one file under every weight asked for: such faces become one face with a weight range, so the
/// bytes are on the page once.
pub fn merge_faces(faces: &[Value]) -> Vec<Value> {
    let mut by: IndexMap<String, Value> = IndexMap::new();
    for face in faces {
        let range = face.get("range").filter(|r| !r.is_null()).map(js::string).unwrap_or_default();
        let key = format!("{}|{}|{range}", node::template(face.get("file")), node::template(face.get("style")));
        let Some(old) = by.get_mut(&key) else {
            by.insert(key, face.clone());
            continue;
        };
        let both = format!("{} {}", node::template(old.get("weight")), node::template(face.get("weight")));
        let weights: Vec<f64> = both.split(' ').filter_map(js::number).filter(|n| n.is_finite()).collect();
        let joined = format!("{} {}", gora_jsval::number_to_string(js::min_of(weights.iter().copied())), gora_jsval::number_to_string(js::max_of(weights.iter().copied())));
        if let Value::Object(old) = old {
            old.insert("weight".into(), json!(joined));
        }
    }
    by.into_values().collect()
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ProjectFonts {
    pub css: String,
    pub families: Vec<String>,
}

/// `^[0-9a-f]{12}\.woff2$`
fn is_font_file(name: &str) -> bool {
    name.strip_suffix(".woff2").is_some_and(|s| s.len() == 12 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// `^[U+0-9A-Fa-f,\s-]{1,400}$`
fn is_unicode_range(range: &str) -> bool {
    (1..=400).contains(&gora_jsval::js_len(range)) && range.chars().all(|c| c.is_ascii_hexdigit() || matches!(c, 'U' | '+' | ',' | '-') || js::is_space(c))
}

fn css_name(name: &str) -> String {
    static OTHER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"[^\p{L}\p{N} ._-]").expect("the name pattern"));
    OTHER.replace_all(name, "").into_owned()
}

fn read_face(file: &Path) -> Option<String> {
    let st = file.symlink_metadata().ok()?;
    if !st.is_file() || st.len() > MAX_FILE as u64 {
        return None;
    }
    let bytes = node::read_capped(file, MAX_FILE).ok().filter(|b| b.len() <= MAX_FILE)?;
    Some(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// The `@font-face` rules of the project's downloaded fonts (data: URLs, so the server page and the editor need no network).
pub fn project_fonts(root: &Path) -> ProjectFonts {
    let manifest = read_font_manifest(root);
    let mut out = ProjectFonts::default();
    let Some(dir) = fonts_dir(root) else { return out };
    let mut budget = SHEET_BUDGET;
    let mut cache: HashMap<String, String> = HashMap::new();
    for (family, entry) in gora_jsval::js_entries(&manifest.families) {
        let mut any = false;
        let faces = entry.get("faces").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
        for face in merge_faces(faces) {
            let file = node::template(face.get("file"));
            if !is_font_file(&file) || budget <= 0 {
                continue;
            }
            if !cache.contains_key(&file) {
                let Some(b64) = read_face(&dir.join(&file)) else { continue };
                budget -= b64.len() as i64;
                cache.insert(file.clone(), b64);
            }
            let Some(text) = face.get("weight").and_then(Value::as_str) else { continue };
            let digits: String = text.chars().filter(|c| c.is_ascii_digit() || *c == ' ').collect();
            let weight = if digits.is_empty() { "400" } else { &digits };
            let range = face.get("range").filter(|r| js::truthy(r)).map(js::string).filter(|r| is_unicode_range(r));
            let style = if face.get("style").and_then(Value::as_str) == Some("italic") { "italic" } else { "normal" };
            for part in ["@font-face{font-family:'", &css_name(family), "';font-style:", style, ";font-weight:", weight, ";font-display:block;src:url(data:font/woff2;base64,", &cache[&file], ") format('woff2');"] {
                out.css.push_str(part);
            }
            if let Some(range) = range {
                out.css.push_str("unicode-range:");
                out.css.push_str(&range);
                out.css.push(';');
            }
            out.css.push('}');
            any = true;
        }
        if any {
            out.families.push(family.clone());
        }
    }
    out
}

/// Changes when the project's fonts do: the manifest is rewritten after every download. The client keeps it as the sheet's `rev`.
pub fn fonts_stamp(root: &Path) -> String {
    let st = fonts_dir(root).and_then(|d| d.join("fonts.json").symlink_metadata().ok());
    // Node's mtimeMs and ctimeMs
    let ms = |seconds: i64, nanos: i64| gora_jsval::number_to_string(seconds as f64 * 1e3 + nanos as f64 / 1e6);
    st.map_or_else(|| "none".into(), |st| format!("{}-{}-{}", ms(st.mtime(), st.mtime_nsec()), ms(st.ctime(), st.ctime_nsec()), st.len()))
}

/// The sheets of the two working copies asked for last (`projectFontsShared`). Callers that ask at once share one reading.
#[derive(Default)]
pub struct FontSheets {
    held: Mutex<Vec<(PathBuf, String, Arc<ProjectFonts>)>>,
}

impl FontSheets {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, root: &Path) -> Arc<ProjectFonts> {
        // whole entries are pushed and removed: consistent across a panic
        let mut held = self.held.lock().unwrap_or_else(PoisonError::into_inner);
        let stamp = fonts_stamp(root);
        let hit = held.iter().position(|(r, ..)| r == root).map(|at| held.remove(at));
        let sheet = match hit {
            Some((_, old, sheet)) if old == stamp => sheet,
            _ => Arc::new(project_fonts(root)),
        };
        held.push((root.to_path_buf(), stamp, sheet.clone()));
        if held.len() > 2 {
            held.remove(0);
        }
        sheet
    }
}
