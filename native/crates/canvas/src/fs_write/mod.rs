//! The writing half of the canvas on disk, inside `.gora/design/canvas/` (the reading half is `fs_store`): every write stands in one
//! queue per working copy, goes to a temporary file that is renamed into place, and never passes through a symbolic link.
mod document;
mod lock;
mod safe;

pub use document::{BoardMove, DocumentFiles, Placed, SkippedBoard, WrittenBoard, WrittenDocument};
pub use lock::RootLock;

use crate::format::{CANVAS_DIR, limits};
use crate::fs_store::{StoreError, written};
use safe::{Dir, Kind, plain_name};
use sha2::{Digest, Sha256};
use std::fmt;
use std::path::Path;

/// `DesignStoreError`, and the failures of the disk.
#[derive(Debug)]
pub struct WriteError {
    /// `ROOT`, `UNSAFE`, `LIMIT`, `INVALID` or `IO`.
    pub code: &'static str,
    pub message: String,
}

impl WriteError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        WriteError { code, message: message.into() }
    }
    fn root() -> Self {
        Self::new("ROOT", "The working copy folder is missing or not a folder")
    }
    fn unsafe_path(message: impl Into<String>) -> Self {
        Self::new("UNSAFE", message)
    }
    fn limit(message: impl Into<String>) -> Self {
        Self::new("LIMIT", message)
    }
    fn invalid(message: impl Into<String>) -> Self {
        Self::new("INVALID", message)
    }
    fn io(e: std::io::Error) -> Self {
        Self::new("IO", e.to_string())
    }
}

impl fmt::Display for WriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for WriteError {}

impl From<StoreError> for WriteError {
    fn from(e: StoreError) -> Self {
        Self::new(e.code(), e.to_string())
    }
}

const BLOCKED: &str = "A file is in the way of the design folder";

fn random_name(prefix: &str, suffix: &str) -> Result<String, WriteError> {
    let mut bytes = [0u8; 6];
    getrandom::fill(&mut bytes).map_err(|e| WriteError::new("IO", e.to_string()))?;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!("{prefix}{hex}{suffix}"))
}

/// The folder `.gora/design/canvas`; `None` when it is not there.
fn canvas_dir(root: &Path) -> Result<Option<Dir>, WriteError> {
    let mut dir = Dir::root(root)?;
    for part in [".gora", "design", CANVAS_DIR] {
        match dir.child(part, "A file is in the way of the canvas folder")? {
            Some(child) => dir = child,
            None => return Ok(None),
        }
    }
    Ok(Some(dir))
}

/// A folder below `dir`; `None` when a part is missing or is a file.
fn descend(dir: &Dir, parts: &[&str]) -> Result<Option<Dir>, WriteError> {
    let mut at: Option<Dir> = None;
    for part in parts {
        let parent = at.as_ref().unwrap_or(dir);
        if parent.kind(part)? != Some(Kind::Dir) {
            return Ok(None);
        }
        at = parent.child(part, BLOCKED)?;
    }
    Ok(at)
}

/// A path relative to `.gora/design/`: folders made one level at a time, a temporary file beside the target, then a rename. The
/// caller holds the turn of the working copy.
fn write_in_turn(root: &Path, rel: &str, data: &[u8], max_bytes: usize) -> Result<(), WriteError> {
    if data.len() > max_bytes {
        return Err(WriteError::limit(format!("The file would be larger than {max_bytes} bytes")));
    }
    let mut dir = Dir::root(root)?;
    let mut parts: Vec<&str> = rel.split('/').collect();
    let Some(name) = parts.pop() else { return Err(WriteError::unsafe_path("The path leaves the design folder")) };
    for part in [".gora", "design"].into_iter().chain(parts) {
        dir = dir.make(plain_name(part)?, BLOCKED)?;
    }
    if dir.kind(name)?.is_some_and(|k| k != Kind::File) {
        return Err(WriteError::unsafe_path("A folder is in the way of the file"));
    }
    keep_unread(&dir, name)?;
    let tmp = random_name(".", ".tmp")?;
    dir.create(&tmp, data).and_then(|()| dir.rename(&tmp, &dir, name)).inspect_err(|_| {
        let _ = dir.remove(&tmp);
    })?;
    note_written(root, rel);
    Ok(())
}

/// A file nested too deep is not read, so what would replace it was made without it: it stays as it is.
fn keep_unread(folder: &Dir, name: &str) -> Result<(), WriteError> {
    let json = name.ends_with(".jsonl") || name.ends_with(".json");
    if json && folder.read(name, limits::FILE_BYTES.max(limits::META_BYTES)).is_some_and(|bytes| crate::json::too_deep(&bytes)) {
        return Err(WriteError::limit(format!("{name} is nested deeper than {} levels: it is not written over", crate::json::MAX_JSON_DEPTH)));
    }
    Ok(())
}

/// Tells the reader that a file of the canvas is new, whatever its stat says.
fn note_written(root: &Path, rel: &str) {
    if (rel.ends_with(".jsonl") || rel.ends_with(".json"))
        && let Ok(real) = std::fs::canonicalize(root)
    {
        written::note(real.join(".gora/design").join(rel));
    }
}

/// The writer with its queues; keep one for the life of the process and send every write of a working copy through it.
#[derive(Default)]
pub struct CanvasWriter {
    locks: lock::RootLocks,
}

impl CanvasWriter {
    pub fn new() -> Self {
        Self::default()
    }

    /// The turn of a working copy, for a caller that has several steps of its own. The other methods take the turn themselves:
    /// do not call them while holding it.
    pub fn lock(&self, root: &Path) -> RootLock<'_> {
        self.locks.acquire(root)
    }

    /// `writeDesignAtomic`: any file below `.gora/design/`.
    pub fn write_design_atomic(&self, root: &Path, rel: &str, data: &[u8], max_bytes: usize) -> Result<(), WriteError> {
        let _turn = self.lock(root);
        write_in_turn(root, rel, data, max_bytes)
    }

    /// Stores an image under `canvas/media/<hash>.<ext>` and returns the ref that names it.
    pub fn write_canvas_media(&self, root: &Path, bytes: &[u8], ext: &str) -> Result<String, WriteError> {
        let lower = ext.to_lowercase();
        let ext = lower.strip_prefix('.').unwrap_or(&lower);
        if !matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "gif" | "svg") {
            return Err(WriteError::invalid("Images may be png, jpg, webp, gif or svg"));
        }
        if bytes.len() > limits::MEDIA_BYTES {
            return Err(WriteError::limit(format!("An image may be at most {} bytes", limits::MEDIA_BYTES)));
        }
        let mut hash: String = Sha256::digest(bytes).iter().take(8).map(|b| format!("{b:02x}")).collect();
        hash.push('.');
        hash.push_str(ext);
        self.write_design_atomic(root, &format!("{CANVAS_DIR}/media/{hash}"), bytes, limits::MEDIA_BYTES)?;
        Ok(format!("media/{hash}"))
    }
}
