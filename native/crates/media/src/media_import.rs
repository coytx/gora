//! `canvas-media-import.ts`: a file a board names (`fill=img:<path>`) stored in the canvas (`media/<hash>.<ext>`) and the reference
//! rewritten. Big files are scaled and packed as WebP; `img:gora:grain` is a built-in film grain tile.
use crate::node;
use gora_canvas::format::limits;
use gora_canvas::fs_write::CanvasWriter;
use gora_canvas::model::{Board, Node, Paint, PaintType};
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::io::{Read, Seek};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_SIDE: u32 = 2400;
pub const SOURCE_MAX_BYTES: u64 = 60 * 1024 * 1024;
/// A file this small that is already packed is stored as it is.
const KEEP_BYTES: u64 = 400 * 1024;

/// The grain tile as Node writes it: a 192 x 192 grey noise. Its bytes name it (`media/b3d04af6dbdcfcbe.png`), and no crate
/// deflates as Chromium's zlib does, so they are kept rather than made again.
pub const GRAIN_PNG: &[u8] = include_bytes!("../assets/grain-192.png");

/// The real file a path of the chat stands for, or the words that say why not (`locate` of the chat's files).
pub type LocateFile<'a> = dyn Fn(&str) -> Result<PathBuf, String> + 'a;

pub trait Transcoder {
    /// Writes `input` to `output` as WebP, no side longer than [`MAX_SIDE`].
    fn to_webp(&self, input: &Path, output: &Path) -> Result<(), String>;
}

pub fn is_stored_ref(reference: &str) -> bool {
    reference.starts_with("media/") || reference.starts_with("fig:")
}

static SVG: LazyLock<Regex> = LazyLock::new(|| {
    let s = r"[\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
    // the letters of the tags match in either case, ASCII only
    let pattern = format!(r"^{s}*(?:(?i-u:<\?xml)[^>]*>{s}*)?(?:<!--(?s:.*?)-->{s}*)*<(?i-u:svg)(?:{s}|>)");
    Regex::new(&pattern).expect("the svg pattern")
});
static ADDRESS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?i-u:[a-z][a-z0-9+.-]*)://").expect("the address pattern"));

/// The kind of a picture from its first bytes.
pub fn kind_of(head: &[u8]) -> Option<&'static str> {
    if head.len() >= 8 && head.starts_with(&[0x89, 0x50, 0x4e, 0x47]) {
        return Some("png");
    }
    if head.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("jpg");
    }
    if head.len() >= 12 && head.starts_with(b"RIFF") && &head[8..12] == b"WEBP" {
        return Some("webp");
    }
    if head.starts_with(b"GIF8") {
        return Some("gif");
    }
    SVG.is_match(&String::from_utf8_lossy(head)).then_some("svg")
}

/// A folder of its own under the temporary folder, removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Result<Scratch, String> {
        static COUNT: AtomicU64 = AtomicU64::new(0);
        let base = std::env::temp_dir();
        for _ in 0..64 {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.subsec_nanos());
            let dir = base.join(format!("canvas-img-{}-{nanos:08x}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed)));
            match std::fs::DirBuilder::new().mode(0o700).create(&dir) {
                Ok(()) => return Ok(Scratch(dir)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(node::fs_message(&e, "mkdtemp", Some(&dir))),
            }
        }
        Err("cannot make a temporary folder".into())
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Stored {
    pub from: String,
    pub reference: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ImageError {
    pub node: String,
    pub reference: String,
    pub message: String,
}

pub struct BoardImport<'b> {
    /// Borrowed when the board names no file.
    pub board: Cow<'b, Board>,
    pub stored: Vec<Stored>,
    pub errors: Vec<ImageError>,
}

#[derive(Clone, Copy)]
pub struct ImageImport<'a> {
    pub writer: &'a CanvasWriter,
    pub locate: &'a LocateFile<'a>,
    pub transcoder: &'a dyn Transcoder,
}

impl ImageImport<'_> {
    fn store(&self, root: &Path, bytes: &[u8], ext: &str) -> Result<String, String> {
        self.writer.write_canvas_media(root, bytes, ext).map_err(|e| e.message)
    }

    /// The file unchanged; the writer refuses what is larger than the media limit, so no more than that is read.
    fn as_is(&self, root: &Path, file: &Path, kind: &str) -> Result<String, String> {
        let bytes = node::read_capped(file, limits::MEDIA_BYTES).map_err(|e| node::fs_message(&e, "open", Some(file)))?;
        self.store(root, &bytes, kind)
    }

    fn packed(&self, root: &Path, file: &Path, out: &Path) -> Result<String, String> {
        self.transcoder.to_webp(file, out)?;
        let bytes = node::read_capped(out, limits::MEDIA_BYTES).map_err(|e| node::fs_message(&e, "open", Some(out)))?;
        self.store(root, &bytes, "webp")
    }

    /// Stores the picture a reference names and returns its `media/...` ref. The error is words the agent can act on.
    pub fn import_image(&self, root: &Path, reference: &str) -> Result<String, String> {
        if reference.eq_ignore_ascii_case("gora:grain") {
            return self.store(root, GRAIN_PNG, "png");
        }
        if ADDRESS.is_match(reference) || reference.starts_with("data:") {
            return Err("a picture is a file, not an address: save it into the project first, then img:<path>".into());
        }
        let found = (self.locate)(reference).or_else(|why| if reference.starts_with('/') { Err(why) } else { (self.locate)(&node::join(&[&root.to_string_lossy(), reference])) })?;
        let meta = std::fs::metadata(&found).map_err(|e| node::fs_message(&e, "stat", Some(&found)))?;
        let size = meta.len();
        if size > SOURCE_MAX_BYTES {
            return Err(format!("the picture is {} MB, at most {} MB", gora_canvas::js::round(size as f64 / 1_048_576.0), SOURCE_MAX_BYTES / 1_048_576));
        }
        if meta.is_dir() {
            return Err("EISDIR: illegal operation on a directory, read".into());
        }
        let mut head = Vec::new();
        let mut file = node::open_nonblocking(&found, rustix::fs::OFlags::empty()).map_err(|e| node::fs_message(&e, "open", Some(&found)))?;
        if meta.is_file() {
            file.rewind().and_then(|()| file.take(4096).read_to_end(&mut head)).map_err(|e| node::fs_message(&e, "read", None))?;
        }
        let kind = kind_of(&head).ok_or("not a PNG, JPEG, WebP, GIF or SVG picture")?;
        if kind == "svg" || kind == "gif" || (kind == "webp" && size <= KEEP_BYTES) {
            return self.as_is(root, &found, kind);
        }
        let dir = Scratch::new()?;
        match self.packed(root, &found, &dir.0.join("o.webp")) {
            Ok(stored) => Ok(stored),
            // no ffmpeg on this machine: the file as it is, when it is small enough to carry
            Err(_) if size <= limits::MEDIA_BYTES as u64 => self.as_is(root, &found, kind),
            Err(why) => Err(why),
        }
    }

    /// Stores every picture the board names by path and returns it with the stored references. `cache` (path to ref) is shared by
    /// the boards of one call.
    pub fn import_board_images<'b>(&self, root: &Path, board: &'b Board, cache: &mut IndexMap<String, String>) -> BoardImport<'b> {
        let mut stored = Vec::new();
        let mut errors = Vec::new();
        let mut changed: Vec<(usize, Node)> = Vec::new();
        for (at, n) in board.nodes.iter().enumerate() {
            let refs = path_refs(n);
            if refs.is_empty() {
                continue;
            }
            for reference in refs {
                if cache.contains_key(reference) {
                    continue;
                }
                match self.import_image(root, reference) {
                    Ok(new) => {
                        cache.insert(reference.to_string(), new.clone());
                        stored.push(Stored { from: reference.to_string(), reference: new });
                    }
                    Err(message) => errors.push(ImageError { node: n.id.clone(), reference: reference.to_string(), message }),
                }
            }
            changed.push((at, rewritten(n, cache)));
        }
        let board = if changed.is_empty() {
            Cow::Borrowed(board)
        } else {
            let mut copy = board.clone();
            for (at, n) in changed {
                copy.nodes[at] = n;
            }
            Cow::Owned(copy)
        };
        BoardImport { board, stored, errors }
    }
}

/// The image paints of a node (its own, and the ones an instance overrides) that still name a file.
fn path_refs(n: &Node) -> IndexSet<&str> {
    let mut out = IndexSet::new();
    for p in n.fills.iter().chain(&n.strokes).flatten() {
        if p.paint_type == PaintType::Image
            && let Some(r) = p.image_ref.as_deref().filter(|r| !r.is_empty() && !is_stored_ref(r))
        {
            out.insert(r);
        }
    }
    for (_, o) in n.overrides.iter().flat_map(node::entries) {
        for p in ["fills", "strokes"].iter().filter_map(|k| o.get(*k).and_then(Value::as_array)).flatten() {
            if p.get("type").and_then(Value::as_str) == Some("IMAGE")
                && let Some(r) = p.get("imageRef").and_then(Value::as_str).filter(|r| !r.is_empty() && !is_stored_ref(r))
            {
                out.insert(r);
            }
        }
    }
    out
}

fn swap_paints(paints: &mut [Paint], cache: &IndexMap<String, String>) {
    for p in paints {
        if p.paint_type == PaintType::Image
            && let Some(new) = p.image_ref.as_deref().and_then(|r| cache.get(r))
        {
            p.image_ref = Some(new.clone());
        }
    }
}

fn swap_override(o: &mut Map<String, Value>, cache: &IndexMap<String, String>) {
    for key in ["fills", "strokes"] {
        let Some(Value::Array(paints)) = o.get_mut(key) else { continue };
        for p in paints.iter_mut().filter_map(Value::as_object_mut) {
            if p.get("type").and_then(Value::as_str) != Some("IMAGE") {
                continue;
            }
            if let Some(new) = p.get("imageRef").and_then(Value::as_str).filter(|r| !r.is_empty()).and_then(|r| cache.get(r)) {
                p.insert("imageRef".into(), Value::String(new.clone()));
            }
        }
    }
}

fn rewritten(n: &Node, cache: &IndexMap<String, String>) -> Node {
    let mut n = n.clone();
    for paints in [&mut n.fills, &mut n.strokes].into_iter().flatten() {
        swap_paints(paints, cache);
    }
    for o in n.overrides.iter_mut().flat_map(IndexMap::values_mut) {
        swap_override(o, cache);
    }
    n
}
