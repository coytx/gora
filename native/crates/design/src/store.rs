//! `store.ts`: `.gora/design/` of a working copy. A bad file is a gap, never an error; writes go to layout paths only, with no
//! symbolic link on the way and an atomic rename.
use crate::error::{DesignError, Result};
use crate::js;
use crate::keys::{DESIGN_DIR, FileKind, design_file_of_path};
use crate::parse::{DesignIssue, parse_design_file};
use crate::schema::limits;
use gora_canvas::fs_write::CanvasWriter;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

#[derive(Clone, Debug, PartialEq)]
pub struct Gap {
    pub path: String,
    pub message: String,
    pub line: Option<usize>,
}

impl Gap {
    pub fn to_value(&self) -> Value {
        let mut m = serde_json::Map::new();
        m.insert("path".into(), self.path.clone().into());
        m.insert("message".into(), self.message.clone().into());
        if let Some(line) = self.line.filter(|&l| l > 0) {
            m.insert("line".into(), line.into());
        }
        Value::Object(m)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct FileText {
    pub path: String,
    pub content: String,
}

/// The design of a working copy. Entities are the parsed values, keys in schema order.
#[derive(Clone, Debug, Default)]
pub struct LoadedDesign {
    /// `.gora/design/` exists.
    pub exists: bool,
    pub manifest: Option<Value>,
    pub brand: Option<Value>,
    pub brand_options: Vec<Value>,
    pub components: Vec<Value>,
    pub screens: Vec<Value>,
    pub journeys: Vec<Value>,
    /// Every layout file that was read, valid or not (the input of the approval hash).
    pub files: Vec<FileText>,
    pub gaps: Vec<Gap>,
}

impl LoadedDesign {
    pub fn file_pairs(&self) -> impl Iterator<Item = (&str, &str)> {
        self.files.iter().map(|f| (f.path.as_str(), f.content.as_str()))
    }
    pub fn file(&self, path: &str) -> Option<&str> {
        self.files.iter().find(|f| f.path == path).map(|f| f.content.as_str())
    }
}

const SCAN_CAP: usize = 2000;
const GAP_CAP: usize = 60;
const ISSUES_PER_FILE: usize = 5;

fn kind_limit(kind: FileKind) -> Option<usize> {
    match kind {
        FileKind::Screen => Some(limits::SCREENS),
        FileKind::Component => Some(limits::COMPONENTS),
        FileKind::Journey => Some(limits::JOURNEYS),
        FileKind::BrandOption => Some(limits::BRAND_HISTORY),
        _ => None,
    }
}

/// The one writer of the process: writes of a working copy stand in one queue.
pub fn writer() -> &'static CanvasWriter {
    static WRITER: LazyLock<CanvasWriter> = LazyLock::new(CanvasWriter::new);
    &WRITER
}

fn root_error() -> DesignError {
    DesignError::new("ROOT", "The working copy folder is missing or not a folder")
}
fn unsafe_error(message: impl Into<String>) -> DesignError {
    DesignError::new("UNSAFE", message)
}
const IN_THE_WAY: &str = "A file is in the way of the design folder";

pub fn real_root_of(root: &str) -> Result<PathBuf> {
    let real = fs::canonicalize(root).map_err(|_| root_error())?;
    if fs::symlink_metadata(&real).is_ok_and(|m| m.is_dir()) { Ok(real) } else { Err(root_error()) }
}

pub struct Entry {
    pub is_dir: bool,
    pub is_file: bool,
}

/// lstat that tells "not there" from "there"; a symbolic link is refused.
pub fn plain_entry(path: &Path) -> Result<Option<Entry>> {
    match fs::symlink_metadata(path) {
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(e.into()),
        Ok(m) if m.file_type().is_symlink() => Err(unsafe_error("A symbolic link on the design path is refused")),
        Ok(m) => Ok(Some(Entry { is_dir: m.is_dir(), is_file: m.is_file() })),
    }
}

/// The path under `.gora/design/` a layout file may have.
pub fn assert_layout_path(rel: &str) -> Result<(String, FileKind, Option<String>)> {
    let norm = rel.replace('\\', "/");
    let drive = norm.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) && norm.as_bytes().get(1) == Some(&b':');
    if norm.starts_with('/') || drive || norm.split('/').any(|s| matches!(s, "" | "." | "..")) {
        return Err(unsafe_error(format!("The path \"{rel}\" leaves the design folder")));
    }
    let Some((kind, key)) = design_file_of_path(&norm) else {
        return Err(unsafe_error(format!("The path \"{rel}\" is not part of the design layout")));
    };
    Ok((norm, kind, key))
}

/// The folder `.gora/design` below the real root; `None` when not there.
fn design_folder(real: &Path) -> Result<Option<PathBuf>> {
    let mut dir = real.to_path_buf();
    for part in DESIGN_DIR.split('/') {
        dir.push(part);
        match plain_entry(&dir)? {
            None => return Ok(None),
            Some(e) if !e.is_dir => return Err(unsafe_error(IN_THE_WAY)),
            Some(_) => {}
        }
    }
    Ok(Some(dir))
}

struct Listed {
    name: String,
    file: bool,
    dir: bool,
    link: bool,
}

/// `readdir` with types, in the order Node gives (libuv sorts by bytes); empty when unreadable.
fn list(dir: &Path) -> Vec<Listed> {
    let Ok(read) = fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<(std::ffi::OsString, Listed)> = read
        .filter_map(std::result::Result::ok)
        .filter_map(|e| {
            let t = e.file_type().ok()?;
            let os = e.file_name();
            let name = os.to_string_lossy().into_owned();
            Some((os, Listed { name, file: t.is_file(), dir: t.is_dir(), link: t.is_symlink() }))
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out.into_iter().map(|x| x.1).collect()
}

struct Candidate {
    rel: String,
    kind: FileKind,
}

struct Layout<'a> {
    out: Vec<Candidate>,
    scanned: usize,
    gaps: &'a mut Vec<Gap>,
}

impl Layout<'_> {
    fn gap(&mut self, path: impl Into<String>, message: impl Into<String>) {
        if self.gaps.len() < GAP_CAP {
            self.gaps.push(Gap { path: path.into(), message: message.into(), line: None });
        }
    }

    fn consider(&mut self, rel: String, kind: FileKind, e: &Listed) {
        self.scanned += 1;
        if self.scanned > SCAN_CAP {
            return;
        }
        if e.link {
            self.gap(rel, "a symbolic link is not read");
        } else if !e.file {
            self.gap(rel, "not a file");
        } else if !rel.ends_with(".json") {
            self.gap(rel, "not a .json file, not part of the design layout");
        } else if design_file_of_path(&rel).is_none() {
            self.gap(rel, "the file name does not fit the layout (lowercase letters, digits, hyphens; screens may use dots)");
        } else {
            self.out.push(Candidate { rel, kind });
        }
    }
}

/// The layout files; whatever does not belong becomes a gap.
fn scan_layout(dir: &Path, gaps: &mut Vec<Gap>) -> Vec<Candidate> {
    let mut l = Layout { out: Vec::new(), scanned: 0, gaps };
    for e in list(dir) {
        match e.name.as_str() {
            "design.json" => l.consider("design.json".into(), FileKind::Manifest, &e),
            "brand.json" => l.consider("brand.json".into(), FileKind::Brand, &e),
            name @ ("brand.options" | "components" | "journeys" | "screens") => {
                if !e.dir {
                    l.gap(name, "expected a folder");
                    continue;
                }
                if name == "screens" {
                    for app in list(&dir.join("screens")) {
                        if !app.dir {
                            l.gap(format!("screens/{}", app.name), "expected an app folder");
                            continue;
                        }
                        for f in list(&dir.join("screens").join(&app.name)) {
                            l.consider(format!("screens/{}/{}", app.name, f.name), FileKind::Screen, &f);
                        }
                    }
                } else {
                    let kind = match name {
                        "components" => FileKind::Component,
                        "journeys" => FileKind::Journey,
                        _ => FileKind::BrandOption,
                    };
                    for f in list(&dir.join(name)) {
                        l.consider(format!("{name}/{}", f.name), kind, &f);
                    }
                }
            }
            // the screen canvas and the design plugin's files: outside this model
            "canvas" | "refs" | "provider.json" => {}
            _ => l.gap(e.name.clone(), "not part of the design layout"),
        }
    }
    if l.scanned > SCAN_CAP {
        l.gap("", format!("more than {SCAN_CAP} entries in the design folder; the rest is not read"));
    }
    l.out
}

fn issue_gaps(rel: &str, issues: &[DesignIssue]) -> impl Iterator<Item = Gap> {
    issues.iter().take(ISSUES_PER_FILE).map(move |i| Gap {
        path: rel.to_owned(),
        message: if i.path.is_empty() { i.message.clone() } else { format!("{}: {}", i.path, i.message) },
        line: i.line,
    })
}

enum Read {
    Content(String),
    TooLarge(u64),
    Unreadable,
}

fn read_one(path: &Path) -> Read {
    let Ok(st) = fs::symlink_metadata(path) else { return Read::Unreadable };
    if st.file_type().is_symlink() || !st.is_file() {
        return Read::Unreadable;
    }
    if st.len() > limits::FILE_BYTES as u64 {
        return Read::TooLarge(st.len());
    }
    match fs::read(path) {
        Ok(bytes) => Read::Content(String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())),
        Err(_) => Read::Unreadable,
    }
}

/// The whole model of a working copy. Fails only when the folder is missing or `.gora/design` is a symbolic link.
pub fn read_design_model(root: &str) -> Result<LoadedDesign> {
    let real = real_root_of(root)?;
    let Some(dir) = design_folder(&real)? else { return Ok(LoadedDesign::default()) };
    let mut loaded = LoadedDesign { exists: true, ..LoadedDesign::default() };
    let mut candidates = scan_layout(&dir, &mut loaded.gaps);
    candidates.sort_by(|a, b| js::cmp_utf16(&a.rel, &b.rel));
    let mut per_kind: HashMap<FileKind, usize> = HashMap::new();
    let mut to_read = Vec::new();
    for c in candidates {
        let n = per_kind.entry(c.kind).or_insert(0);
        *n += 1;
        if let Some(limit) = kind_limit(c.kind).filter(|l| *n > *l) {
            if loaded.gaps.len() < GAP_CAP {
                loaded.gaps.push(Gap { path: c.rel, message: format!("over the limit of {limit} files of this kind; not read"), line: None });
            }
            continue;
        }
        to_read.push(c);
    }
    for c in to_read {
        let gap = |loaded: &mut LoadedDesign, message: String| {
            if loaded.gaps.len() < GAP_CAP {
                loaded.gaps.push(Gap { path: c.rel.clone(), message, line: None });
            }
        };
        let content = match read_one(&dir.join(&c.rel)) {
            Read::Content(x) => x,
            Read::TooLarge(size) => {
                // the change of size still changes the approval hash
                loaded.files.push(FileText { path: c.rel.clone(), content: format!("\u{0}unread:{size}") });
                gap(&mut loaded, format!("file is larger than {} bytes; not read", limits::FILE_BYTES));
                continue;
            }
            Read::Unreadable => {
                gap(&mut loaded, "the file cannot be read".into());
                continue;
            }
        };
        let parsed = parse_design_file(c.kind, &content, Some(&c.rel));
        loaded.files.push(FileText { path: c.rel.clone(), content });
        match parsed {
            Err(issues) => {
                for g in issue_gaps(&c.rel, &issues) {
                    if loaded.gaps.len() < GAP_CAP {
                        loaded.gaps.push(g);
                    }
                }
            }
            Ok(value) => match c.kind {
                FileKind::Manifest => loaded.manifest = Some(value),
                FileKind::Brand => loaded.brand = Some(value),
                FileKind::BrandOption => loaded.brand_options.push(value),
                FileKind::Component => loaded.components.push(value),
                FileKind::Screen => loaded.screens.push(value),
                FileKind::Journey => loaded.journeys.push(value),
            },
        }
    }
    Ok(loaded)
}

/// What a reading of the model depends on: the layout's entries and their stats.
fn design_stamp(root: &str) -> Result<String> {
    let real = real_root_of(root)?;
    let mut dir = real.clone();
    for part in DESIGN_DIR.split('/') {
        dir.push(part);
        match plain_entry(&dir)? {
            None => return Ok(format!("{}|none", real.display())),
            Some(e) if !e.is_dir => return Ok(format!("{}|file", real.display())),
            Some(_) => {}
        }
    }
    let mut gaps = Vec::new();
    let candidates = scan_layout(&dir, &mut gaps);
    let mut stats: Vec<String> = candidates
        .iter()
        .map(|c| match fs::symlink_metadata(dir.join(&c.rel)) {
            Ok(m) => format!("{}:{}.{}:{}.{}:{}:{}", c.rel, m.mtime(), m.mtime_nsec(), m.ctime(), m.ctime_nsec(), m.size(), m.ino()),
            Err(_) => format!("{}:-", c.rel),
        })
        .collect();
    stats.sort();
    let gaps: Vec<Value> = gaps.iter().map(Gap::to_value).collect();
    Ok(format!("{}|{}|{}", real.display(), Value::Array(gaps), stats.join("|")))
}

/// Readings kept (8 working copies), each valid while its files are unchanged: `(root, stamp, model)`, the newest last.
type Models = Mutex<Vec<(String, String, Arc<LoadedDesign>)>>;
static MODELS: LazyLock<Models> = LazyLock::new(Mutex::default);

/// `read_design_model` for the polled reads: read again only when a file changed.
pub fn read_design_model_shared(root: &str) -> Result<Arc<LoadedDesign>> {
    let stamp = design_stamp(root)?;
    let hit = {
        let models = MODELS.lock().unwrap_or_else(PoisonError::into_inner);
        models.iter().find(|m| m.0 == root && m.1 == stamp).map(|m| Arc::clone(&m.2))
    };
    let loaded = match hit {
        Some(l) => l,
        None => Arc::new(read_design_model(root)?),
    };
    let mut models = MODELS.lock().unwrap_or_else(PoisonError::into_inner);
    models.retain(|m| m.0 != root);
    models.push((root.to_owned(), stamp, Arc::clone(&loaded)));
    if models.len() > 8 {
        models.remove(0);
    }
    Ok(loaded)
}

/// The number of layout files of a kind already read.
pub fn file_count_of_kind(loaded: &LoadedDesign, kind: FileKind) -> usize {
    loaded.files.iter().filter(|f| design_file_of_path(&f.path).is_some_and(|x| x.0 == kind)).count()
}

/// Write one layout file (canonical text), refusing a path outside the layout, a new file over the limit and text over 64 KB.
pub fn write_design_file(root: &str, rel: &str, text: &str, loaded: Option<&LoadedDesign>) -> Result<()> {
    let (path, kind, _) = assert_layout_path(rel)?;
    if text.len() > limits::FILE_BYTES {
        return Err(DesignError::new("LIMIT", format!("The file would be larger than {} bytes", limits::FILE_BYTES)));
    }
    if let (Some(limit), Some(loaded)) = (kind_limit(kind), loaded)
        && !loaded.files.iter().any(|f| f.path == path)
        && file_count_of_kind(loaded, kind) >= limit
    {
        return Err(DesignError::new("LIMIT", format!("The limit of {limit} files of this kind is reached")));
    }
    write_atomic(root, &path, text.as_bytes(), limits::FILE_BYTES)
}

/// A file below `.gora/design/` (a path the caller has vetted).
pub fn write_atomic(root: &str, rel: &str, data: &[u8], max_bytes: usize) -> Result<()> {
    Ok(writer().write_design_atomic(Path::new(root), rel, data, max_bytes)?)
}

/// Delete one layout file; true when it was there.
pub fn delete_design_file(root: &str, rel: &str) -> Result<bool> {
    let (path, _, _) = assert_layout_path(rel)?;
    let real = real_root_of(root)?;
    let mut cur = real.clone();
    let parts: Vec<&str> = path.split('/').collect();
    for part in DESIGN_DIR.split('/').chain(parts[..parts.len() - 1].iter().copied()) {
        cur.push(part);
        match plain_entry(&cur)? {
            None => return Ok(false),
            Some(e) if !e.is_dir => return Err(unsafe_error(IN_THE_WAY)),
            Some(_) => {}
        }
    }
    let target = real.join(DESIGN_DIR).join(&path);
    match plain_entry(&target)? {
        None => Ok(false),
        Some(e) if !e.is_file => Err(unsafe_error("A folder is in the way of the file")),
        Some(_) => {
            fs::remove_file(&target)?;
            Ok(true)
        }
    }
}
