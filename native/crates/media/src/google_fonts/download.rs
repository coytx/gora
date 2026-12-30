//! Fetching families from Google Fonts: only its hosts, no redirects, at most [`MAX_FILES`] files of [`MAX_FILE`] bytes.
use super::css::{ParsedFace, parse_google_css};
use super::{FONTS_REL, FontManifest, MANIFEST_WRITE_BYTES, MAX_FILE, MAX_FILES, read_font_manifest};
use crate::node;
use gora_canvas::figma::{FontUse, collect_font_usage};
use gora_canvas::fs_write::{CanvasWriter, WriteError};
use gora_canvas::js;
use gora_canvas::model::{Board, VarValue, VariablesFile};
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use serde_json::{Map, Value, json};
use sha1::{Digest, Sha1};
use std::borrow::Borrow;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::Duration;

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const SUBSETS: [&str; 4] = ["latin", "latin-ext", "cyrillic", "cyrillic-ext"];
/// What a css answer may be (TypeScript has no cap; a real one is some tens of KB).
const CSS_BYTES: usize = 4 * 1024 * 1024;
/// The time a fetch gets while an agent's call waits for the fonts.
const ENSURE_TIMEOUT: Duration = Duration::from_millis(12_000);

static FAMILY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{L}\p{N} ._-]{1,60}$").expect("the family pattern"));

pub struct FetchRequest<'a> {
    pub url: &'a str,
    pub headers: &'a [(&'a str, &'a str)],
    /// A body longer than this is of no use: an implementation may stop reading after one byte more.
    pub max_bytes: usize,
    pub timeout: Option<Duration>,
}

pub struct FetchResponse {
    /// A 2xx answer. A redirect is not followed and is not ok.
    pub ok: bool,
    pub body: Vec<u8>,
}

/// The network. An implementation MUST NOT follow redirects: the host of every address is checked before it is asked for.
pub trait FontFetch {
    fn fetch(&self, request: &FetchRequest<'_>) -> Result<FetchResponse, String>;
}

#[derive(Clone, Debug)]
pub struct FontEnv {
    /// Where the css comes from.
    pub css_base: String,
    /// Hosts (with a port that is not the default) the font files may come from.
    pub file_hosts: Vec<String>,
    pub timeout: Option<Duration>,
}

impl Default for FontEnv {
    fn default() -> Self {
        FontEnv { css_base: "https://fonts.googleapis.com/css2".into(), file_hosts: vec!["fonts.gstatic.com".into()], timeout: None }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FontResult {
    pub found: Vec<String>,
    pub missing: Vec<String>,
    pub files: usize,
    pub bytes: usize,
}

/// `encodeURIComponent(family).replace(/%20/g, "+")`
fn encode_family(family: &str) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(family.len());
    for b in family.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => out.push(b as char),
            b' ' => out.push('+'),
            _ => {
                let _ = write!(out, "%{b:02X}");
            }
        }
    }
    out
}

/// The forms of the query, from the exact one to the bare name.
fn candidates(u: &FontUse) -> Vec<String> {
    let fam = encode_family(&u.family);
    let weights: &[f64] = if u.weights.is_empty() { &[400.0] } else { &u.weights };
    let list: Vec<String> = weights.iter().map(|w| gora_jsval::number_to_string(*w)).collect();
    let mut out = Vec::with_capacity(4);
    if u.italic {
        let both: Vec<String> = list.iter().map(|w| format!("0,{w}")).chain(list.iter().map(|w| format!("1,{w}"))).collect();
        out.push(format!("{fam}:ital,wght@{}", both.join(";")));
    }
    out.push(format!("{fam}:wght@{}", list.join(";")));
    out.push(format!("{fam}:wght@400;700"));
    out.push(fam);
    out
}

fn covers(face: &Value, weight: f64) -> bool {
    let Some(text) = face.get("weight").and_then(Value::as_str) else { return false };
    let parts: Vec<f64> = text.split(' ').map(|p| js::number(p).unwrap_or(f64::NAN)).collect();
    match parts.as_slice() {
        [from, to, ..] => weight >= *from && weight <= *to,
        [only] => *only == weight,
        [] => false,
    }
}

/// Every weight asked for (and italics) is already on disk.
fn known(manifest: &FontManifest, u: &FontUse) -> bool {
    let faces = manifest.faces(&u.family);
    let weights: &[f64] = if u.weights.is_empty() { &[400.0] } else { &u.weights };
    !faces.is_empty() && weights.iter().all(|w| faces.iter().any(|f| covers(f, *w))) && (!u.italic || faces.iter().any(|f| f.get("style").and_then(Value::as_str) == Some("italic")))
}

fn merge_key(face: &Value) -> String {
    ["file", "weight", "style", "subset"].map(|k| node::template(face.get(k))).join("|")
}

/// `new URL(address)` with the checks of the download: https (or the loopback test server) on an allowed host.
fn allowed(address: &str, env: &FontEnv) -> bool {
    let Ok(url) = url::Url::parse(address) else { return false };
    let name = url.host_str().unwrap_or("");
    if !(url.scheme() == "https" || name == "127.0.0.1") {
        return false;
    }
    let host = url.port().map_or_else(|| name.to_string(), |port| format!("{name}:{port}"));
    env.file_hosts.contains(&host)
}

struct Download<'a> {
    writer: &'a CanvasWriter,
    root: &'a Path,
    env: &'a FontEnv,
    fetch: &'a dyn FontFetch,
    /// address to file, of this call
    have: HashMap<String, String>,
    total: usize,
}

impl Download<'_> {
    fn get(&self, url: &str, headers: &[(&str, &str)], max_bytes: usize) -> Option<Vec<u8>> {
        let request = FetchRequest { url, headers, max_bytes, timeout: self.env.timeout };
        self.fetch.fetch(&request).ok().filter(|r| r.ok).map(|r| r.body)
    }

    /// The faces of the first form of the query that has any.
    fn faces(&self, u: &FontUse) -> Vec<ParsedFace> {
        for query in candidates(u) {
            let url = format!("{}?family={query}&display=swap", self.env.css_base);
            let Some(body) = self.get(&url, &[("user-agent", UA), ("accept", "text/css")], CSS_BYTES) else { continue };
            if body.len() > CSS_BYTES {
                continue;
            }
            let text = String::from_utf8_lossy(&body);
            let faces: Vec<ParsedFace> = parse_google_css(text.strip_prefix('\u{feff}').unwrap_or(&text)).into_iter().filter(|f| SUBSETS.contains(&f.subset.as_str())).collect();
            if !faces.is_empty() {
                return faces;
            }
        }
        Vec::new()
    }

    /// The file of an address, fetched and stored once; `None` when it cannot be had.
    fn file(&mut self, url: &str, result: &mut FontResult) -> Option<String> {
        if let Some(file) = self.have.get(url) {
            return Some(file.clone());
        }
        let bytes = self.get(url, &[], MAX_FILE)?;
        if bytes.is_empty() || bytes.len() > MAX_FILE {
            return None;
        }
        let file = format!("{}.woff2", &node::hex(&Sha1::digest(url.as_bytes()))[..12]);
        self.writer.write_design_atomic(self.root, &format!("{FONTS_REL}/{file}"), &bytes, MAX_FILE).ok()?;
        self.have.insert(url.to_string(), file.clone());
        self.total += 1;
        result.files += 1;
        result.bytes += bytes.len();
        Some(file)
    }
}

/// Fetches the families into the project. A family that is not found or a failed download goes to `missing`; only a manifest that
/// cannot be written is an error.
pub fn download_google_fonts(writer: &CanvasWriter, root: &Path, uses: &[FontUse], env: &FontEnv, fetch: &dyn FontFetch, progress: &dyn Fn(usize, usize)) -> Result<FontResult, WriteError> {
    let mut manifest = read_font_manifest(root);
    let mut result = FontResult::default();
    let mut download = Download { writer, root, env, fetch, have: HashMap::new(), total: 0 };
    progress(0, uses.len());
    for (done, u) in uses.iter().enumerate() {
        progress(done + 1, uses.len());
        if !FAMILY.is_match(&u.family) {
            result.missing.push(u.family.clone());
            continue;
        }
        if known(&manifest, u) {
            result.found.push(u.family.clone());
            continue;
        }
        let mut stored: Vec<Value> = Vec::new();
        for face in download.faces(u) {
            if download.total >= MAX_FILES {
                break;
            }
            if !allowed(&face.url, env) {
                continue;
            }
            let Some(file) = download.file(&face.url, &mut result) else { continue };
            let mut entry = Map::new();
            entry.insert("file".into(), file.into());
            entry.insert("weight".into(), face.weight.into());
            entry.insert("style".into(), face.style.into());
            entry.insert("subset".into(), face.subset.into());
            if let Some(range) = face.range {
                entry.insert("range".into(), range.into());
            }
            stored.push(Value::Object(entry));
        }
        if stored.is_empty() {
            result.missing.push(u.family.clone());
            continue;
        }
        let mut merged: IndexMap<String, Value> = manifest.faces(&u.family).iter().map(|f| (merge_key(f), f.clone())).collect();
        for face in stored {
            merged.insert(merge_key(&face), face);
        }
        // `families["__proto__"] = ...` sets no property in JavaScript
        if u.family != "__proto__" {
            manifest.families.insert(u.family.clone(), json!({"faces": merged.into_values().collect::<Vec<_>>()}));
        }
        result.found.push(u.family.clone());
    }
    manifest.missing = merged_missing(&manifest.missing, &result);
    writer.write_design_atomic(root, &format!("{FONTS_REL}/fonts.json"), manifest.text().as_bytes(), MANIFEST_WRITE_BYTES)?;
    Ok(result)
}

/// `[...new Set([...old.filter(m => !found.includes(m)), ...missing])].sort()`
fn merged_missing(old: &[Value], result: &FontResult) -> Vec<Value> {
    let mut seen: IndexSet<String> = IndexSet::new();
    let mut out: Vec<(String, Value)> = Vec::new();
    let kept = old.iter().filter(|m| !m.as_str().is_some_and(|m| result.found.iter().any(|f| f == m)));
    for value in kept.cloned().chain(result.missing.iter().map(|m| Value::String(m.clone()))) {
        // objects are all different to a Set; the other kinds are the same when they print the same
        let fresh = value.is_object() || value.is_array() || seen.insert(value.to_string());
        if fresh {
            out.push((js::string(&value), value));
        }
    }
    out.sort_by(|a, b| js::cmp_utf16(&a.0, &b.0));
    out.into_iter().map(|(_, v)| v).collect()
}

/// The weights a brand's fonts are fetched in: what the size words and the kit use.
fn brand_weights(role: &str) -> Option<&'static [f64]> {
    match role {
        "font.display" => Some(&[500.0, 600.0, 700.0, 800.0]),
        "font.body" => Some(&[400.0, 500.0, 600.0, 700.0]),
        "font.mono" => Some(&[400.0, 500.0, 600.0]),
        _ => None,
    }
}

/// The families a canvas names: the brand's variables and every text.
fn wanted<B: Borrow<Board>>(boards: &[B], variables: &VariablesFile) -> Vec<FontUse> {
    let mut want: IndexMap<String, FontUse> = IndexMap::new();
    let mut add = |u: FontUse| {
        if u.family == "Geist" || u.family == "PT Sans" {
            return;
        }
        match want.get_mut(&u.family) {
            Some(old) => {
                old.weights.extend(u.weights);
                old.weights.sort_by(f64::total_cmp);
                old.weights.dedup();
                old.italic |= u.italic;
            }
            None => {
                want.insert(u.family.clone(), u);
            }
        }
    };
    for collection in &variables.collections {
        for v in &collection.variables {
            let Some(weights) = brand_weights(&v.name) else { continue };
            let value = v.values.get(&collection.default_mode_id).or_else(|| node::entries(&v.values).first().map(|(_, v)| *v));
            let Some(family) = value.and_then(VarValue::as_str).map(js::trim).filter(|f| !f.is_empty()) else { continue };
            add(FontUse { family: family.to_string(), weights: weights.to_vec(), italic: false });
        }
    }
    collect_font_usage(boards).into_iter().for_each(&mut add);
    want.into_values().collect()
}

/// What was already asked for in this process, so that a family Google does not have is not asked for on every call.
#[derive(Default)]
pub struct FontDownloads {
    asked: Mutex<HashSet<String>>,
}

impl FontDownloads {
    pub fn new() -> Self {
        Self::default()
    }

    /// Fetches what the canvas needs and has not asked for yet. A failed download is tried again after a restart.
    pub fn ensure_canvas_fonts<B: Borrow<Board>>(&self, writer: &CanvasWriter, root: &Path, boards: &[B], variables: &VariablesFile, env: &FontEnv, fetch: &dyn FontFetch) -> Option<FontResult> {
        let mut todo = wanted(boards, variables);
        {
            // inserts only: the set is consistent across a panic
            let mut asked = self.asked.lock().unwrap_or_else(PoisonError::into_inner);
            todo.retain(|u| {
                let weights: Vec<String> = u.weights.iter().map(|w| gora_jsval::number_to_string(*w)).collect();
                asked.insert(format!("{}|{}|{}|{}", root.display(), u.family, weights.join(","), u.italic))
            });
        }
        if todo.is_empty() {
            return None;
        }
        let env = FontEnv { timeout: Some(ENSURE_TIMEOUT), ..env.clone() };
        download_google_fonts(writer, root, &todo, &env, fetch, &|_, _| {}).ok()
    }
}
