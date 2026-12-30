//! The whole canvas: the files are listed in order, read and parsed in parallel, and put together in the listed order.
use super::{CanvasStore, StoreError, canvas_dir, lock, read_small, read_text, written};
use crate::design_keys::{is_dotted, is_slug};
use crate::format::{self, CANVAS_DIR, FrameIssue, is_page_dir, limits, parse_board};
use crate::format_v1::{is_dev_key, parse_frame};
use crate::js;
use crate::migrate_v1::migrate_v1_frame;
use crate::model::*;
use rayon::prelude::*;
use std::collections::{BTreeSet, HashMap};
use std::fs::Metadata;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const GAP_CAP: usize = 60;
/// Files parsed in parallel between two looks at the board limit.
const BATCH: usize = 256;
const PARSED_MAX_FILES: usize = 1500;
const PARSED_MAX_BYTES: usize = 128 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq)]
pub struct Gap {
    pub path: String,
    pub message: String,
}

#[derive(Clone, Debug)]
pub struct BoardFile {
    pub id: String,
    pub page: String,
    /// Relative to `.gora/design/`.
    pub path: String,
    /// Changes whenever the file does (mtime and size).
    pub key: String,
    pub errors: Arc<Vec<FrameIssue>>,
    pub warnings: Arc<Vec<FrameIssue>>,
    pub v1: bool,
}

#[derive(Clone, Debug, Default)]
pub struct LoadedCanvas {
    pub doc: CanvasDocument,
    pub files: Vec<BoardFile>,
    pub gaps: Vec<Gap>,
}

#[derive(Clone)]
struct Parsed {
    board: Arc<Board>,
    errors: Arc<Vec<FrameIssue>>,
    warnings: Arc<Vec<FrameIssue>>,
}

/// Everything that tells one state of a file from another without reading it.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(super) struct Stamp {
    ino: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
    size: u64,
    written: u64,
}

impl Stamp {
    pub(super) fn of(file: &Path, m: &Metadata) -> Stamp {
        Stamp { ino: m.ino(), mtime: (m.mtime(), m.mtime_nsec()), ctime: (m.ctime(), m.ctime_nsec()), size: m.len(), written: written::last(file) }
    }
}

struct Kept {
    used: u64,
    stamp: Stamp,
    bytes: usize,
    parsed: Parsed,
}

#[derive(Default)]
pub(super) struct ParsedCache {
    files: HashMap<PathBuf, Kept>,
    bytes: usize,
    tick: u64,
}

impl ParsedCache {
    fn get(&mut self, path: &Path, stamp: Stamp) -> Option<Parsed> {
        self.tick += 1;
        let tick = self.tick;
        let kept = self.files.get_mut(path).filter(|k| k.stamp == stamp)?;
        kept.used = tick;
        Some(kept.parsed.clone())
    }

    fn keep(&mut self, path: PathBuf, stamp: Stamp, bytes: usize, parsed: Parsed) {
        self.tick += 1;
        if let Some(old) = self.files.insert(path, Kept { used: self.tick, stamp, bytes, parsed }) {
            self.bytes -= old.bytes;
        }
        self.bytes += bytes;
        if self.files.len() <= PARSED_MAX_FILES && self.bytes <= PARSED_MAX_BYTES {
            return;
        }
        // drop the least recently used, a tenth below the limits so that this is rare
        let mut order: Vec<(u64, PathBuf)> = self.files.iter().map(|(p, k)| (k.used, p.clone())).collect();
        order.sort_unstable_by_key(|e| e.0);
        for (_, path) in order {
            let over = self.files.len() > PARSED_MAX_FILES || (self.bytes > PARSED_MAX_BYTES && self.files.len() > 1);
            if !over {
                break;
            }
            if let Some(old) = self.files.remove(&path) {
                self.bytes -= old.bytes;
            }
        }
    }
}

/// `${Math.round(mtimeMs)}-${size}`
pub(super) fn key_of(m: &Metadata) -> String {
    let ms = m.mtime() as f64 * 1000.0 + m.mtime_nsec() as f64 / 1e6;
    format!("{}-{}", gora_jsval::number_to_string(js::round(ms)), m.len())
}

/// A directory entry without following it. Names are in byte order, as Node lists them.
pub(super) struct Entry {
    pub name: String,
    pub path: PathBuf,
    pub is_file: bool,
    pub is_dir: bool,
    pub is_symlink: bool,
}

/// Empty when the folder cannot be listed.
pub(super) fn list(dir: &Path) -> Vec<Entry> {
    let Ok(read) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut entries: Vec<std::fs::DirEntry> = read.filter_map(Result::ok).collect();
    entries.sort_by_key(std::fs::DirEntry::file_name);
    entries
        .into_iter()
        .filter_map(|e| {
            let kind = e.file_type().ok()?;
            // a name that is not UTF-8 gets replacement characters, and then no such file is found
            Some(match e.file_name().into_string() {
                Ok(name) => Entry { path: e.path(), name, is_file: kind.is_file(), is_dir: kind.is_dir(), is_symlink: kind.is_symlink() },
                Err(raw) => {
                    let name = raw.to_string_lossy().into_owned();
                    Entry { path: dir.join(&name), name, is_file: kind.is_file(), is_dir: kind.is_dir(), is_symlink: kind.is_symlink() }
                }
            })
        })
        .collect()
}

/// `^(.+)\.([a-z][a-z0-9]{0,15})\.jsonl$` with a dotted slug.
fn is_v1_file(name: &str) -> bool {
    name.strip_suffix(".jsonl").and_then(|s| s.rsplit_once('.')).is_some_and(|(slug, dev)| is_dev_key(dev) && is_dotted(slug))
}

enum Item {
    Gap(String, String),
    File { rel: String, abs: PathBuf, page: String, v1: bool },
}

enum Read {
    Board { stamp: Stamp, bytes: usize, key: String, parsed: Parsed, fresh: bool },
    Gap(String),
}

fn plan(dir: &Path, index: &CanvasIndex) -> Vec<Item> {
    let mut items = Vec::new();
    // v2 boards, page by page
    let mut page_dirs: Vec<&str> = index.pages.iter().map(|p| p.dir.as_str()).collect::<BTreeSet<_>>().into_iter().collect();
    page_dirs.sort_by(|a, b| js::cmp_utf16(a, b));
    for page in page_dirs.into_iter().filter(|d| is_page_dir(d)) {
        let mut files: Vec<Entry> = list(&dir.join("pages").join(page)).into_iter().filter(|f| f.name.ends_with(".jsonl")).collect();
        files.sort_by(|a, b| js::cmp_utf16(&a.name, &b.name));
        for f in files {
            let rel = format!("{CANVAS_DIR}/pages/{page}/{}", f.name);
            items.push(if f.is_symlink || !f.is_file {
                Item::Gap(rel, "a symbolic link or a folder is not read".into())
            } else {
                Item::File { rel, abs: f.path, page: page.to_string(), v1: false }
            });
        }
    }
    // v1 frames: <app>/<slug>.<dev>.jsonl
    for app in list(dir) {
        if app.name == "pages" || app.name == "media" || app.name.starts_with('.') || app.is_file {
            continue;
        }
        if !app.is_dir || !is_slug(&app.name) {
            items.push(Item::Gap(format!("{CANVAS_DIR}/{}", app.name), "not an app folder of the canvas".into()));
            continue;
        }
        for f in list(&app.path) {
            if f.is_file && is_v1_file(&f.name) {
                items.push(Item::File { rel: format!("{CANVAS_DIR}/{}/{}", app.name, f.name), abs: f.path, page: "v1".into(), v1: true });
            }
        }
    }
    items
}

impl CanvasStore {
    fn read_file(&self, abs: &Path, v1: bool) -> Read {
        let cannot = || Read::Gap("the file cannot be read".into());
        let Ok(st) = abs.symlink_metadata() else { return cannot() };
        if st.len() > limits::FILE_BYTES as u64 {
            return Read::Gap(format!("file is larger than {} bytes; not read", limits::FILE_BYTES));
        }
        let stamp = Stamp::of(abs, &st);
        let key = key_of(&st);
        if let Some(parsed) = lock(&self.parsed).get(abs, stamp) {
            return Read::Board { stamp, bytes: 0, key, parsed, fresh: false };
        }
        let Ok(text) = read_text(abs) else { return cannot() };
        let (board, errors, warnings) = if v1 {
            let parsed = parse_frame(&text);
            let Some(frame) = parsed.frame else {
                let why = parsed.errors.first().map_or("unreadable", |e| &e.message);
                return Read::Gap(format!("v1 frame: {why}"));
            };
            (migrate_v1_frame(&frame), parsed.errors, parsed.warnings)
        } else {
            let parsed = parse_board(&text);
            let Some(board) = parsed.board else {
                let first = parsed.errors.first();
                return Read::Gap(format!("line {}: {}", first.map_or(1, |e| e.line), first.map_or("unreadable", |e| &e.message)));
            };
            (board, parsed.errors, parsed.warnings)
        };
        let parsed = Parsed { board: Arc::new(board), errors: Arc::new(errors), warnings: Arc::new(warnings) };
        Read::Board { stamp, bytes: text.len(), key, parsed, fresh: true }
    }

    /// The whole canvas. Boards are shared with the cache: changing one (`Arc::make_mut`) copies it first.
    pub fn read_canvas(&self, root: &Path) -> Result<LoadedCanvas, StoreError> {
        let mut out = LoadedCanvas::default();
        let Some(dir) = canvas_dir(root)? else { return Ok(out) };
        let meta: Vec<Option<String>> = ["index.json", "variables.json", "components.json", "styles.json"].par_iter().map(|name| read_small(&dir, name)).collect();
        out.doc.index = format::parse_index(meta[0].as_deref());
        out.doc.variables = format::parse_variables(meta[1].as_deref());
        out.doc.components = format::parse_record(meta[2].as_deref());
        out.doc.styles = format::parse_record(meta[3].as_deref());
        let items = plan(&dir, &out.doc.index);
        let gaps = &mut out.gaps;
        let mut gap = |path: &str, message: String| {
            if gaps.len() < GAP_CAP {
                gaps.push(Gap { path: path.to_string(), message });
            }
        };
        for batch in items.chunks(BATCH) {
            let full = out.doc.boards.len() >= limits::BOARDS;
            let read: Vec<Option<Read>> = batch
                .par_iter()
                .map(|item| match item {
                    Item::File { abs, v1, .. } if !full => Some(self.read_file(abs, *v1)),
                    _ => None,
                })
                .collect();
            for (item, read) in batch.iter().zip(read) {
                let (rel, abs, page, v1) = match item {
                    Item::Gap(path, message) => {
                        gap(path, message.clone());
                        continue;
                    }
                    Item::File { rel, abs, page, v1 } => (rel, abs, page, *v1),
                };
                let read = match read {
                    Some(read) if out.doc.boards.len() < limits::BOARDS => read,
                    _ => {
                        gap(rel, format!("more than {} boards; the rest is not read", limits::BOARDS));
                        continue;
                    }
                };
                match read {
                    Read::Gap(message) => gap(rel, message),
                    Read::Board { stamp, bytes, key, parsed, fresh } => {
                        if fresh {
                            lock(&self.parsed).keep(abs.clone(), stamp, bytes, parsed.clone());
                        }
                        let header = &parsed.board.header;
                        let page = if v1 {
                            "v1".to_string()
                        } else if header.page.is_empty() {
                            page.clone()
                        } else {
                            header.page.clone()
                        };
                        if !v1 {
                            for e in parsed.errors.iter().take(3) {
                                gap(rel, format!("line {}: {}", e.line, e.message));
                            }
                        }
                        out.files.push(BoardFile { id: header.id.clone(), page, path: rel.clone(), key, errors: parsed.errors, warnings: parsed.warnings, v1 });
                        out.doc.boards.push(parsed.board);
                    }
                }
            }
        }
        if out.doc.boards.iter().any(|b| b.header.page == "v1") && !out.doc.index.pages.iter().any(|p| p.id == "v1") {
            out.doc.index.pages.push(PageInfo { id: "v1".into(), name: "v1".into(), dir: "v1".into(), ..Default::default() });
        }
        Ok(out)
    }
}
