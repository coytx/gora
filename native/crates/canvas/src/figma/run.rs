//! Figma import end to end: a plugin export from the project's inbox, or a file read through a [`FigmaSource`], becomes the project's
//! canvas: boards and variables through the importer, images into `media/`, the Gora layer put back by node id, the document
//! written. Fonts, pictures and the fidelity report need a network and a browser: they are the host's.
use super::document::ImportedDoc;
use super::fnode::{get, list, present, str_of, string_of};
use super::fonts::{FontUse, collect_font_usage};
use super::import::{ImportOptions, ImportReport, Instances, import_figma_file};
use super::merge::{MergeStats, merge_import};
use super::outline::{FileOutline, outline_of};
use super::parse::parse_json;
use super::plugin_export::{LIBRARY_PAGE_ID, PluginExport, parse_plugin_export_text, render_key_of};
use super::source::{FigmaFileRef, FigmaSource};
use crate::fs_store::CanvasStore;
use crate::fs_write::{CanvasWriter, DocumentFiles, WrittenDocument};
use crate::model::Board;
use crate::js;
use indexmap::IndexMap;
use regex::Regex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const EXPORT_MAX_BYTES: usize = 260 * 1024 * 1024;
const INBOX_REL: [&str; 3] = [".gora", "design", "import"];
const IMAGE_MAX_BYTES: usize = 120 * 1024 * 1024;
const EXPORT_TTL: Duration = Duration::from_secs(120);
const IMAGE_WORKERS: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RunOptions {
    pub fonts: bool,
    pub fidelity: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImportProgress {
    /// `read`, `fetch`, `images`, `fonts`, `write`, `fidelity` or `done`.
    pub phase: &'static str,
    pub done: usize,
    pub total: usize,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FontResult {
    pub found: Vec<String>,
    pub missing: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FrameScore {
    pub id: String,
    pub name: String,
    pub score: Option<f64>,
    pub pixel_match: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FidelityResult {
    pub score: Option<f64>,
    pub frames: Vec<FrameScore>,
}

/// Figma's picture of a board, when there is one.
pub type ReferenceImage<'a> = dyn Fn(&str) -> Result<Option<Vec<u8>>, String> + Sync + 'a;

/// What the fidelity report is made of (`runFidelity`).
pub struct FidelityRequest<'a> {
    pub root: &'a Path,
    /// The merged document as it was written.
    pub doc: &'a ImportedDoc,
    /// The freshly imported boards (the report takes the first 24 itself and says when there are more).
    pub boards: &'a [Board],
    /// Top-level nodes of the Figma file by id.
    pub figma_frames: &'a HashMap<String, &'a Value>,
    pub reference: &'a ReferenceImage<'a>,
    pub source: &'a str,
    pub fonts_missing: &'a [String],
    pub notes: &'a [String],
}

/// The sidecar's side of an import.
pub trait ImportHost: Sync {
    fn progress(&self, _: ImportProgress) {}

    /// Downloads the families into the project (`media/fonts/`).
    fn download_fonts(&self, root: &Path, uses: &[FontUse], progress: &(dyn Fn(usize, usize) + Sync)) -> Result<FontResult, String>;

    fn fidelity(&self, request: FidelityRequest<'_>, progress: &(dyn Fn(usize, usize) + Sync)) -> Result<FidelityResult, String>;

    /// Stores an image of the file and returns its `media/...` ref.
    fn write_media(&self, writer: &CanvasWriter, root: &Path, bytes: &[u8], ext: &str) -> Result<String, String> {
        writer.write_canvas_media(root, bytes, ext).map_err(|e| e.message)
    }

    /// Runs the read, merge and write of the document in turn with the other writers of this canvas.
    fn in_turn(&self, _root: &Path, step: &mut dyn FnMut()) {
        step();
    }

    /// Milliseconds since 1970, for `importedAt`.
    fn now_ms(&self) -> u64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
    }
}

/// Where the pictures of one import come from.
pub trait ImportAssets: Sync {
    fn image_bytes(&self, image_ref: &str) -> Result<Option<Vec<u8>>, String>;
    fn prepare_references(&self, _: &[String]) -> Result<(), String> {
        Ok(())
    }
    fn reference(&self, board_id: &str) -> Result<Option<Vec<u8>>, String>;
}

/// The stores and the host an import works with.
#[derive(Clone, Copy)]
pub struct Importer<'a> {
    pub store: &'a CanvasStore,
    pub writer: &'a CanvasWriter,
    pub host: &'a dyn ImportHost,
}

pub struct PipelineInput<'a> {
    pub root: &'a Path,
    pub file: &'a Value,
    pub variables: Option<Value>,
    pub file_key: String,
    pub only: Vec<String>,
    pub options: RunOptions,
    /// `plugin` or `rest`.
    pub source: &'a str,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub struct ImportSummary {
    pub boards: usize,
    pub nodes: usize,
    pub images: usize,
    pub images_missing: usize,
    pub fonts_found: Vec<String>,
    pub fonts_missing: Vec<String>,
    pub fonts_skipped: bool,
    pub merge: MergeStats,
    pub issues: usize,
    pub unsupported: usize,
    pub instances: Instances,
    pub warnings: Vec<String>,
    pub score: Option<f64>,
    pub frames: Vec<FrameScore>,
}

impl ImportSummary {
    pub fn to_value(&self) -> Value {
        json!({
            "boards": self.boards,
            "nodes": self.nodes,
            "images": self.images,
            "imagesMissing": self.images_missing,
            "fonts": {"found": self.fonts_found, "missing": self.fonts_missing, "skipped": self.fonts_skipped},
            "merge": self.merge.to_value(),
            "issues": self.issues,
            "unsupported": self.unsupported,
            "instances": {"total": self.instances.total, "resolved": self.instances.resolved, "external": self.instances.external},
            "warnings": self.warnings,
            "score": self.score,
            "frames": self.frames.iter().map(|f| json!({"id": f.id, "name": f.name, "score": f.score, "pixelMatch": f.pixel_match})).collect::<Vec<_>>(),
        })
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    // a queue, counters and one cached value: each change is complete in itself
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

// ---- the inbox ----

/// `^\d{8}-\d{6}(?:-\d{1,3})?$`
fn is_stamp(s: &str) -> bool {
    let digits = |p: &str, min: usize, max: usize| (min..=max).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit());
    let mut parts = s.split('-');
    let (Some(day), Some(time)) = (parts.next(), parts.next()) else { return false };
    let rest = parts.next();
    digits(day, 8, 8) && digits(time, 6, 6) && rest.is_none_or(|r| digits(r, 1, 3)) && parts.next().is_none()
}

/// `^(?:export\.json|(?:media|renders)\/[A-Za-z0-9_-]{1,64}\.(?:png|jpg|gif|webp|bin))$`
fn is_inbox_path(rel: &str) -> bool {
    if rel == "export.json" {
        return true;
    }
    let Some((folder, file)) = rel.split_once('/') else { return false };
    let Some((stem, ext)) = file.split_once('.') else { return false };
    matches!(folder, "media" | "renders")
        && (1..=64).contains(&stem.len())
        && stem.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && matches!(ext, "png" | "jpg" | "gif" | "webp" | "bin")
}

fn real_root(root: &Path) -> Result<PathBuf, String> {
    std::fs::canonicalize(root).ok().filter(|p| p.is_dir()).ok_or_else(|| "The working copy folder is missing or not a folder".to_string())
}

fn inbox_dir(root: &Path, stamp: &str) -> Result<PathBuf, String> {
    if !is_stamp(stamp) {
        return Err("Not an inbox folder".into());
    }
    let mut dir = real_root(root)?;
    for part in INBOX_REL.iter().copied().chain([stamp]) {
        dir.push(part);
        if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            return Err("The inbox folder is not there".into());
        }
    }
    Ok(dir)
}

/// The file opened without following it, with its size; `None` when it is not a plain file.
fn open_plain(path: &Path) -> Option<(std::fs::File, u64)> {
    let flags = rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK;
    let file = std::fs::OpenOptions::new().read(true).custom_flags(flags.bits().cast_signed()).open(path).ok()?;
    let meta = file.metadata().ok()?;
    meta.is_file().then_some((file, meta.len()))
}

/// One inbox file's bytes; the name is checked to a fixed shape and the file itself is not followed.
fn read_inbox_file(root: &Path, stamp: &str, rel: &str, max: usize) -> Option<Vec<u8>> {
    if !is_inbox_path(rel) {
        return None;
    }
    let (file, size) = open_plain(&inbox_dir(root, stamp).ok()?.join(rel))?;
    if size > max as u64 {
        return None;
    }
    let mut out = Vec::with_capacity(usize::try_from(size).ok()?);
    file.take(size).read_to_end(&mut out).ok()?;
    out.resize(usize::try_from(size).ok()?, 0);
    Some(out)
}

#[derive(Clone, Debug, PartialEq)]
pub struct InboxEntry {
    pub stamp: String,
    pub name: String,
    pub bytes: u64,
    pub at: String,
}

static HEAD_NAME: LazyLock<Regex> = LazyLock::new(|| {
    let pattern = r#""name"\s*:\s*"((?:[^"\\]|\\[^\n\r\u{2028}\u{2029}])*)""#.replace(r"\s", js::SPACE_CLASS);
    Regex::new(&pattern).expect("a constant pattern")
});

/// The exports received so far, newest first. The name comes from the head of the file, which is not parsed.
pub fn list_inbox(root: &Path) -> Result<Vec<InboxEntry>, String> {
    let mut base = real_root(root)?;
    base.extend(INBOX_REL);
    let mut stamps: Vec<String> = std::fs::read_dir(&base).map(|d| d.filter_map(Result::ok).filter_map(|e| e.file_name().into_string().ok()).filter(|s| is_stamp(s)).collect()).unwrap_or_default();
    stamps.sort_unstable();
    stamps.reverse();
    stamps.truncate(30);
    let mut out = Vec::new();
    for stamp in stamps {
        let path = base.join(&stamp).join("export.json");
        let Ok(meta) = path.symlink_metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let mut name = String::new();
        if let Some((file, _)) = open_plain(&path) {
            let mut head = Vec::new();
            if file.take(4096).read_to_end(&mut head).is_ok()
                && let Some(found) = HEAD_NAME.captures(&String::from_utf8_lossy(&head)).and_then(|c| c.get(1))
            {
                name = found.as_str().to_string();
                if let Ok(Value::String(decoded)) = parse_json(&format!("\"{name}\"")) {
                    name = decoded;
                }
            }
        }
        // the stamp has the shape checked above: ASCII, 15 characters and more
        let part = |a: usize, b: usize| stamp.get(a..b).unwrap_or("");
        let at = format!("{}-{}-{}T{}:{}:{}Z", part(0, 4), part(4, 6), part(6, 8), part(9, 11), part(11, 13), part(13, 15));
        out.push(InboxEntry { name: if name.is_empty() { "Figma".into() } else { name }, bytes: meta.len(), at, stamp });
    }
    Ok(out)
}

/// The last parsed export (it can be hundreds of MB of JSON), kept for two minutes between the outline and the import.
#[derive(Default)]
pub struct InboxCache(Mutex<Option<(String, Arc<PluginExport>, Instant)>>);

impl InboxCache {
    pub fn read(&self, root: &Path, stamp: &str) -> Result<Arc<PluginExport>, String> {
        let key = format!("{}\0{stamp}", root.display());
        let mut kept = lock(&self.0);
        if let Some((k, value, at)) = kept.as_ref()
            && *k == key
            && at.elapsed() < EXPORT_TTL
        {
            return Ok(value.clone());
        }
        *kept = None;
        let bytes = read_inbox_file(root, stamp, "export.json", EXPORT_MAX_BYTES).ok_or("The export file is not there")?;
        let text = String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
        let value = Arc::new(parse_plugin_export_text(&text)?);
        *kept = Some((key, value.clone(), Instant::now()));
        Ok(value)
    }

    /// Called when a job ends.
    pub fn clear(&self) {
        *lock(&self.0) = None;
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct InboxOutline {
    pub outline: FileOutline,
    pub stamp: String,
    pub images: usize,
    pub renders: usize,
    pub variables: usize,
    pub library_components: usize,
    pub warnings: Vec<String>,
    pub file_key: Option<String>,
}

impl InboxOutline {
    pub fn to_value(&self) -> Value {
        let mut out = self.outline.to_value();
        out["stamp"] = json!(self.stamp);
        out["images"] = json!(self.images);
        out["renders"] = json!(self.renders);
        out["variables"] = json!(self.variables);
        out["libraryComponents"] = json!(self.library_components);
        out["warnings"] = json!(self.warnings);
        out["fileKey"] = json!(self.file_key);
        out
    }
}

pub fn inbox_outline(cache: &InboxCache, root: &Path, stamp: &str) -> Result<InboxOutline, String> {
    let x = cache.read(root, stamp)?;
    let mut outline = outline_of(&x.file)?;
    outline.pages.retain(|p| p.id != LIBRARY_PAGE_ID);
    outline.frames = outline.pages.iter().map(|p| p.frames.len()).sum();
    if outline.name.is_empty() {
        outline.name = "Figma".into();
    }
    Ok(InboxOutline {
        outline,
        stamp: stamp.to_string(),
        images: x.images.len(),
        renders: x.renders.len(),
        variables: x.variables.as_ref().and_then(|v| v.get("variables")).and_then(Value::as_object).map_or(0, serde_json::Map::len),
        library_components: x.used_components,
        warnings: x.warnings.clone(),
        file_key: x.file_key.clone(),
    })
}

// ---- the pipeline ----

fn sniff_ext(b: &[u8]) -> Option<&'static str> {
    if b.len() > 8 && b.starts_with(b"\x89PNG") {
        Some("png")
    } else if b.len() > 3 && b.starts_with(b"\xff\xd8\xff") {
        Some("jpg")
    } else if b.len() > 6 && b.starts_with(b"GIF") {
        Some("gif")
    } else if b.len() > 12 && b.starts_with(b"RIFF") && b.get(8..10) == Some(b"WE") {
        Some("webp")
    } else {
        None
    }
}

/// `Buffer.from(s, "base64")`: what is not of the alphabet is skipped, `=` ends it, both alphabets are read.
fn base64_bytes(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let (mut bits, mut n) = (0u32, 0u32);
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(v);
        n += 6;
        if n >= 8 {
            n -= 8;
            out.push((bits >> n) as u8);
        }
    }
    out
}

/// `new Date(ms).toISOString()`
fn iso_date(ms: u64) -> String {
    let (seconds, milli) = (ms / 1000, ms % 1000);
    let (days, rest) = ((seconds / 86_400) as i64, seconds % 86_400);
    // days since 1970 to a date of the proleptic Gregorian calendar (H. Hinnant, "civil_from_days")
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{milli:03}Z", rest / 3600, rest / 60 % 60, rest % 60)
}

fn top_frames(file: &Value) -> HashMap<String, &Value> {
    fn take<'a>(n: &'a Value, out: &mut HashMap<String, &'a Value>) {
        if !js::truthy(n) {
            return;
        }
        if str_of(get(n, "type")) == Some("SECTION") {
            for c in list(get(n, "children")) {
                take(c, out);
            }
            return;
        }
        out.insert(string_of(get(n, "id")), n);
    }
    let mut out = HashMap::new();
    let Some(document) = get(file, "document") else { return out };
    let pages: &[Value] = if str_of(get(document, "type")) == Some("CANVAS") { std::slice::from_ref(document) } else { list(get(document, "children")) };
    for page in pages {
        for n in list(get(page, "children")) {
            take(n, &mut out);
        }
    }
    out
}

/// The images of the file into `media/`, four at a time.
fn fetch_images(importer: Importer<'_>, root: &Path, refs: &[String], assets: &dyn ImportAssets) -> (HashMap<String, String>, usize) {
    let queue: Mutex<VecDeque<&String>> = Mutex::new(refs.iter().collect());
    // files, missing, done
    let state: Mutex<(HashMap<String, String>, usize, usize)> = Mutex::default();
    let total = refs.len();
    importer.host.progress(ImportProgress { phase: "images", done: 0, total });
    let work = || {
        loop {
            let Some(image_ref) = lock(&queue).pop_front() else { break };
            let file = assets.image_bytes(image_ref).ok().flatten().and_then(|bytes| {
                let ext = sniff_ext(&bytes)?;
                importer.host.write_media(importer.writer, root, &bytes, ext).ok()
            });
            let mut state = lock(&state);
            match file {
                Some(file) => {
                    state.0.insert(image_ref.clone(), file);
                }
                None => state.1 += 1,
            }
            state.2 += 1;
            importer.host.progress(ImportProgress { phase: "images", done: state.2, total });
        }
    };
    std::thread::scope(|s| {
        for _ in 1..IMAGE_WORKERS.min(total) {
            s.spawn(work);
        }
        work();
    });
    let (files, missing, _) = state.into_inner().unwrap_or_else(PoisonError::into_inner);
    (files, missing)
}

fn plural(n: usize) -> &'static str {
    if n == 1 { "" } else { "s" }
}

/// Why an import failed: the code of `DesignStoreError` when the canvas could not be read or written, else `FIGMA`.
#[derive(Debug)]
pub struct ImportError {
    pub code: &'static str,
    pub message: String,
}

impl From<String> for ImportError {
    fn from(message: String) -> Self {
        ImportError { code: "FIGMA", message }
    }
}

impl From<&str> for ImportError {
    fn from(message: &str) -> Self {
        message.to_string().into()
    }
}

fn merge_and_write(importer: Importer<'_>, root: &Path, doc: ImportedDoc) -> Result<(ImportedDoc, MergeStats, WrittenDocument), ImportError> {
    let loaded = importer.store.read_canvas(root).map_err(|e| ImportError { code: e.code(), message: e.to_string() })?;
    let v1: HashSet<&str> = loaded.files.iter().filter(|f| f.v1).map(|f| f.id.as_str()).collect();
    let mut old = loaded.doc.clone();
    old.boards.retain(|b| !v1.contains(b.header.id.as_str()));
    old.index.pages.retain(|p| p.id != "v1");
    let (merged, stats) = merge_import((!old.boards.is_empty()).then_some(&old), doc);
    let files_to_write = DocumentFiles {
        index: &merged.index,
        index_text: merged.index_text(),
        variables_text: merged.variables_text(),
        components_text: merged.components_text(),
        styles_text: merged.styles_text(),
        boards: merged.boards.iter().map(|b| (&b.board.header, b.text())).collect(),
    };
    let written = importer.writer.write_document_files(root, files_to_write, false).map_err(|e| ImportError { code: e.code, message: e.message })?;
    Ok((merged, stats, written))
}

pub fn run_pipeline(importer: Importer<'_>, input: PipelineInput<'_>, assets: &dyn ImportAssets) -> Result<ImportSummary, ImportError> {
    let host = importer.host;
    let root = input.root;
    let progress = |phase, done, total| host.progress(ImportProgress { phase, done, total });
    let mut warnings = input.warnings;
    let options = ImportOptions { variables: input.variables, file_key: Some(input.file_key), imported_at: Some(iso_date(host.now_ms())), only: input.only };
    let result = import_figma_file(input.file, &options)?;
    let (mut doc, report): (ImportedDoc, ImportReport) = (result.doc, result.report);
    if doc.boards.is_empty() {
        return Err("The file has no frames to import".into());
    }
    if !report.truncated.is_empty() {
        warnings.push(format!("the file is larger than the limits ({}): the rest was not imported", report.truncated.join(", ")));
    }

    // images
    let refs = report.image_refs.get(..400).unwrap_or(&report.image_refs);
    if report.image_refs.len() > refs.len() {
        warnings.push(format!("only {} of {} images were taken", refs.len(), report.image_refs.len()));
    }
    let (files, missing) = fetch_images(importer, root, refs, assets);
    doc.rewrite_image_refs(&files);
    if missing > 0 {
        warnings.push(format!("{missing} image{} could not be read: a quiet placeholder is drawn there", plural(missing)));
    }

    // fonts
    let fresh: Vec<Board> = doc.boards.iter().map(|b| b.board.clone()).collect();
    let uses = collect_font_usage(&fresh);
    let (mut fonts, mut fonts_skipped) = (FontResult::default(), !input.options.fonts);
    if input.options.fonts && !uses.is_empty() {
        progress("fonts", 0, uses.len());
        fonts = host.download_fonts(root, &uses, &|done, total| progress("fonts", done, total))?;
        fonts_skipped = false;
        if !fonts.missing.is_empty() {
            warnings.push(format!("fonts not found on Google Fonts, drawn in PT Sans: {}", fonts.missing.join(", ")));
        }
    }

    // the document: merged with what is on disk, the Gora layer put back
    progress("write", 0, 1);
    let mut incoming = Some(doc);
    let mut done = None;
    host.in_turn(root, &mut || {
        if let Some(doc) = incoming.take() {
            done = Some(merge_and_write(importer, root, doc));
        }
    });
    let (merged, stats, written) = done.ok_or("the document was not written")??;
    if !stats.lost.is_empty() {
        let n = stats.lost.len();
        warnings.push(format!("{n} Gora note{s} or layer{s} lost their place: the node is gone from Figma", s = plural(n)));
    }
    warnings.extend(written.skipped.iter().map(|s| format!("frame \"{}\" was not saved: {}", s.name, s.reason)));
    progress("write", 1, 1);

    // fidelity
    let mut fidelity = FidelityResult::default();
    if input.options.fidelity {
        let ids: Vec<String> = fresh.iter().take(24).map(|b| b.header.id.clone()).collect();
        progress("fidelity", 0, ids.len());
        if assets.prepare_references(&ids).is_err() {
            warnings.push("Figma's pictures could not be fetched: the report has boxes only".into());
        }
        let figma_frames = top_frames(input.file);
        let notes = warnings.get(..20).unwrap_or(&warnings).to_vec();
        let request = FidelityRequest {
            root,
            doc: &merged,
            boards: &fresh,
            figma_frames: &figma_frames,
            reference: &|id: &str| assets.reference(id),
            source: input.source,
            fonts_missing: &fonts.missing,
            notes: &notes,
        };
        fidelity = host.fidelity(request, &|done, total| progress("fidelity", done, total))?;
    }
    progress("done", 1, 1);
    Ok(ImportSummary {
        boards: written.boards,
        nodes: report.nodes,
        images: files.len(),
        images_missing: missing,
        fonts_found: fonts.found,
        fonts_missing: fonts.missing,
        fonts_skipped,
        merge: stats,
        issues: report.issues.len(),
        unsupported: report.unsupported.len(),
        instances: report.instances,
        warnings,
        score: fidelity.score,
        frames: fidelity.frames,
    })
}

// ---- the two sources ----

struct InboxAssets<'a> {
    root: &'a Path,
    stamp: &'a str,
    export: &'a PluginExport,
}

impl InboxAssets<'_> {
    /// `{file}` in the inbox, or `{base64}` in the export.
    fn bytes_of(&self, meta: Option<&Value>) -> Option<Vec<u8>> {
        let meta = meta.filter(|m| js::truthy(m))?;
        if let Some(file) = str_of(get(meta, "file")) {
            return read_inbox_file(self.root, self.stamp, file, IMAGE_MAX_BYTES);
        }
        str_of(get(meta, "base64")).filter(|s| !s.is_empty()).map(base64_bytes)
    }
}

impl ImportAssets for InboxAssets<'_> {
    fn image_bytes(&self, image_ref: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(self.bytes_of(self.export.images.get(image_ref)))
    }
    fn reference(&self, board_id: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(self.bytes_of(present(self.export.renders.get(board_id)).or_else(|| self.export.renders.get(&render_key_of(board_id)))))
    }
}

pub fn import_from_inbox(importer: Importer<'_>, cache: &InboxCache, root: &Path, stamp: &str, frames: &[String], options: RunOptions) -> Result<ImportSummary, ImportError> {
    let progress = |done| importer.host.progress(ImportProgress { phase: "read", done, total: 1 });
    progress(0);
    let x = cache.read(root, stamp)?;
    progress(1);
    let assets = InboxAssets { root, stamp, export: &x };
    let input = PipelineInput {
        root,
        file: &x.file,
        variables: x.variables.clone(),
        file_key: x.file_key.clone().unwrap_or_default(),
        only: frames.to_vec(),
        options,
        source: "plugin",
        warnings: x.warnings.clone(),
    };
    run_pipeline(importer, input, &assets)
}

struct RestAssets<'a> {
    client: &'a dyn FigmaSource,
    file_key: &'a str,
    fills: serde_json::Map<String, Value>,
    renders: Mutex<IndexMap<String, Vec<u8>>>,
}

impl ImportAssets for RestAssets<'_> {
    fn image_bytes(&self, image_ref: &str) -> Result<Option<Vec<u8>>, String> {
        match self.fills.get(image_ref).and_then(Value::as_str).filter(|u| !u.is_empty()) {
            Some(url) => self.client.download(url),
            None => Ok(None),
        }
    }
    fn prepare_references(&self, ids: &[String]) -> Result<(), String> {
        let urls = self.client.get_renders(self.file_key, ids, 1)?;
        for id in ids {
            if let Some(url) = urls.get(id).and_then(Value::as_str).filter(|u| !u.is_empty())
                && let Some(bytes) = self.client.download(url)?
            {
                lock(&self.renders).insert(id.clone(), bytes);
            }
        }
        Ok(())
    }
    fn reference(&self, board_id: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(lock(&self.renders).get(board_id).cloned())
    }
}

pub fn import_from_rest(importer: Importer<'_>, client: &dyn FigmaSource, root: &Path, file_ref: &FigmaFileRef, options: RunOptions) -> Result<ImportSummary, ImportError> {
    importer.host.progress(ImportProgress { phase: "fetch", done: 0, total: 1 });
    let file = client.get_file(file_ref)?;
    let variables = client.get_variables(&file_ref.file_key)?;
    let mut warnings = Vec::new();
    let skipped = list(get(&file, "skipped"));
    if !skipped.is_empty() {
        let first: Vec<String> = skipped.iter().take(5).map(|v| if v.is_null() { String::new() } else { js::string(v) }).collect();
        warnings.push(format!("{} frame{} could not be read from Figma (too large or missing): {}", skipped.len(), plural(skipped.len()), first.join(", ")));
    }
    if variables.is_none() {
        warnings.push("variables are not available on this Figma plan: colours are kept as values".into());
    }
    let fills = client.get_image_fills(&file_ref.file_key).unwrap_or_else(|_| {
        warnings.push("image fills could not be listed".into());
        serde_json::Map::new()
    });
    let assets = RestAssets { client, file_key: &file_ref.file_key, fills, renders: Mutex::default() };
    let input = PipelineInput { root, file: &file, variables, file_key: file_ref.file_key.clone(), only: file_ref.node_ids.clone(), options, source: "rest", warnings };
    run_pipeline(importer, input, &assets)
}
