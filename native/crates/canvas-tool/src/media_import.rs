//! Pictures on the canvas: `fill=img:<path>` names a file of the chat's folders; it is stored as `media/<hash>.<ext>` and the
//! reference is rewritten.
use crate::host::Host;
use gora_canvas::format::limits::MEDIA_BYTES;
use gora_canvas::fs_write::CanvasWriter;
use gora_canvas::{Board, Node, PaintType};
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use serde_json::Value;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

const MAX_SIDE: u32 = 2400;
const SOURCE_MAX_BYTES: u64 = 60 * 1024 * 1024;
/// A file this small that is already packed is stored as it is.
const KEEP_BYTES: u64 = 400 * 1024;
/// The film grain tile of `img:gora:grain`: the bytes the TypeScript makes, so it has the same name.
const GRAIN: &[u8] = include_bytes!("../assets/grain.png");

static ADDRESS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^[a-z][a-z0-9+.-]*://").expect("a constant pattern"));
static SVG: LazyLock<Regex> = LazyLock::new(|| {
    const S: &str = r"[\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
    Regex::new(&format!(r"(?i)^{S}*(?:<\?xml[^>]*>{S}*)?(?:<!--(?s:.)*?-->{S}*)*<svg(?:{S}|>)")).expect("a constant pattern")
});

fn kind_of(head: &[u8]) -> Option<&'static str> {
    if head.starts_with(&[0x89, 0x50, 0x4e, 0x47]) && head.len() >= 8 {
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

pub fn is_stored_ref(reference: &str) -> bool {
    reference.starts_with("media/") || reference.starts_with("fig:")
}

/// `path.join(root, reference)` of Node: the `..` and `.` of the text are resolved without looking at the disk.
fn join(root: &Path, reference: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for c in root.join(reference.trim_start_matches('/')).components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// Stores the picture a reference names and returns its `media/...` ref, or words the agent can act on.
pub fn import_image(writer: &CanvasWriter, host: &dyn Host, root: &Path, chat_id: &str, reference: &str) -> Result<String, String> {
    let write = |bytes: &[u8], ext: &str| writer.write_canvas_media(root, bytes, ext).map_err(|e| e.message);
    if reference.eq_ignore_ascii_case("gora:grain") {
        return write(GRAIN, "png");
    }
    if ADDRESS.is_match(reference) || reference.starts_with("data:") {
        return Err("a picture is a file, not an address: save it into the project first, then img:<path>".into());
    }
    let mut found = host.locate_file(chat_id, reference);
    if found.is_err() && !Path::new(reference).is_absolute() {
        found = host.locate_file(chat_id, &join(root, reference).to_string_lossy());
    }
    let real = found?;
    let io = |e: std::io::Error| e.to_string();
    let size = std::fs::metadata(&real).map_err(io)?.len();
    if size > SOURCE_MAX_BYTES {
        return Err(format!("the picture is {} MB, at most {} MB", (size + 524_288) / 1_048_576, SOURCE_MAX_BYTES / 1_048_576));
    }
    let mut head = Vec::new();
    std::fs::File::open(&real).map_err(io)?.take(4096).read_to_end(&mut head).map_err(io)?;
    let Some(kind) = kind_of(&head) else { return Err("not a PNG, JPEG, WebP, GIF or SVG picture".into()) };
    let read = |path: &Path| -> Result<Vec<u8>, String> {
        let mut bytes = Vec::new();
        std::fs::File::open(path).map_err(io)?.take(SOURCE_MAX_BYTES + 1).read_to_end(&mut bytes).map_err(io)?;
        Ok(bytes)
    };
    let as_is = || write(&read(&real)?, kind);
    if kind == "svg" || kind == "gif" || (kind == "webp" && size <= KEEP_BYTES) {
        return as_is();
    }
    let dir = tempfile::Builder::new().prefix("canvas-img-").tempdir().map_err(io)?;
    let out = dir.path().join("o.webp");
    let packed = host.to_webp(&real, &out, MAX_SIDE).and_then(|()| write(&read(&out)?, "webp"));
    match packed {
        // no ffmpeg on this machine: the file as it is, when it is small enough to carry
        Err(_) if size <= MEDIA_BYTES as u64 => as_is(),
        other => other,
    }
}

/// The image paints of a node (its own, and the ones an instance overrides) that still name a file.
fn path_refs(n: &Node) -> IndexSet<String> {
    let mut out = IndexSet::new();
    let mut take = |reference: Option<&str>| {
        if let Some(r) = reference.filter(|r| !r.is_empty() && !is_stored_ref(r)) {
            out.insert(r.to_string());
        }
    };
    for p in n.fills.iter().chain(&n.strokes).flatten() {
        if p.paint_type == PaintType::Image {
            take(p.image_ref.as_deref());
        }
    }
    for o in n.overrides.iter().flat_map(|o| o.values()) {
        for p in ["fills", "strokes"].iter().filter_map(|k| o.get(*k).and_then(Value::as_array)).flatten() {
            if p.get("type").and_then(Value::as_str) == Some("IMAGE") {
                take(p.get("imageRef").and_then(Value::as_str));
            }
        }
    }
    out
}

pub struct ImageError {
    pub node: String,
    pub reference: String,
    pub message: String,
}

#[derive(Default)]
pub struct BoardImport {
    /// The board with the stored references, when a node named a file.
    pub board: Option<Board>,
    /// `(path as written, stored ref)`
    pub stored: Vec<(String, String)>,
    pub errors: Vec<ImageError>,
}

/// Stores every picture the board names by path. `cache`: what this call stored already.
pub fn import_board_images(writer: &CanvasWriter, host: &dyn Host, root: &Path, chat_id: &str, board: &Board, cache: &mut IndexMap<String, String>) -> BoardImport {
    let mut out = BoardImport::default();
    let mut nodes = board.nodes.clone();
    let mut changed = false;
    for n in &mut nodes {
        let refs = path_refs(n);
        if refs.is_empty() {
            continue;
        }
        for reference in refs {
            if cache.contains_key(&reference) {
                continue;
            }
            match import_image(writer, host, root, chat_id, &reference) {
                Ok(stored) => {
                    cache.insert(reference.clone(), stored.clone());
                    out.stored.push((reference, stored));
                }
                Err(message) => out.errors.push(ImageError { node: n.id.clone(), reference, message }),
            }
        }
        changed = true;
        for p in n.fills.iter_mut().chain(&mut n.strokes).flatten() {
            if p.paint_type == PaintType::Image
                && let Some(stored) = p.image_ref.as_ref().and_then(|r| cache.get(r))
            {
                p.image_ref = Some(stored.clone());
            }
        }
        for o in n.overrides.iter_mut().flat_map(|o| o.values_mut()) {
            for k in ["fills", "strokes"] {
                for p in o.get_mut(k).and_then(Value::as_array_mut).into_iter().flatten() {
                    let stored = (p.get("type").and_then(Value::as_str) == Some("IMAGE")).then(|| p.get("imageRef").and_then(Value::as_str).and_then(|r| cache.get(r))).flatten().cloned();
                    if let (Some(stored), Some(p)) = (stored, p.as_object_mut()) {
                        p.insert("imageRef".into(), stored.into());
                    }
                }
            }
        }
    }
    if changed {
        out.board = Some(Board { header: board.header.clone(), nodes });
    }
    out
}
