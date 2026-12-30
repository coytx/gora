//! The reading half of the canvas on disk, inside `.gora/design/canvas/`:
//!
//! ```text
//! index.json  variables.json  components.json  styles.json
//! pages/<page dir>/<slug>.<id>.jsonl      one file per board
//! media/<hash>.<ext>                      images
//! <app>/<slug>.<dev>.jsonl                v1 frames: read only, shown as boards of the page "v1"
//! ```
//! Reading never fails for a bad file: it is a gap and the rest loads.
mod load;
mod media;
mod revision;
pub(crate) mod written;

pub use load::{BoardFile, Gap, LoadedCanvas};
pub use revision::Revision;

use crate::format::{limits, parse_variables};
use crate::model::VariablesFile;
use std::collections::HashMap;
use std::fmt;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

#[derive(Debug)]
pub enum StoreError {
    /// The working copy folder is missing or not a folder.
    Root,
    /// Something on the design path is not what it must be.
    Unsafe(&'static str),
    Io(std::io::Error),
}

impl StoreError {
    /// The code of `DesignStoreError`.
    pub fn code(&self) -> &'static str {
        match self {
            StoreError::Root => "ROOT",
            StoreError::Unsafe(_) => "UNSAFE",
            StoreError::Io(_) => "IO",
        }
    }
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StoreError::Root => f.write_str("The working copy folder is missing or not a folder"),
            StoreError::Unsafe(message) => f.write_str(message),
            StoreError::Io(e) => e.fmt(f),
        }
    }
}

impl std::error::Error for StoreError {}

/// The folder `.gora/design/canvas` of a working copy, or `None` when it is not there; a symlink anywhere on it is refused.
pub fn canvas_dir(root: &Path) -> Result<Option<PathBuf>, StoreError> {
    let mut dir = std::fs::canonicalize(root).map_err(|_| StoreError::Root)?;
    if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return Err(StoreError::Root);
    }
    for part in [".gora", "design", crate::format::CANVAS_DIR] {
        dir.push(part);
        match dir.symlink_metadata() {
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => return Ok(None),
            Err(e) => return Err(StoreError::Io(e)),
            Ok(m) if m.is_symlink() => return Err(StoreError::Unsafe("A symbolic link on the design path is refused")),
            Ok(m) if !m.is_dir() => return Err(StoreError::Unsafe("A file is in the way of the canvas folder")),
            Ok(_) => {}
        }
    }
    Ok(Some(dir))
}

/// A small metadata file as text; `None` when it is not a plain file, too large or unreadable.
fn read_small(dir: &Path, name: &str) -> Option<String> {
    let file = dir.join(name);
    let st = file.symlink_metadata().ok()?;
    if !st.is_file() || st.len() > limits::META_BYTES as u64 {
        return None;
    }
    read_text(&file).ok()
}

/// `readFile(path, "utf8")`
fn read_text(path: &Path) -> std::io::Result<String> {
    Ok(String::from_utf8(std::fs::read(path)?).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // the maps stay consistent across a panic: every change is one insert or remove
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The reader with its caches; keep one for the life of the process.
#[derive(Default)]
pub struct CanvasStore {
    /// Parsed board files by path: a file is parsed again only when its inode, times or size changed.
    parsed: Mutex<load::ParsedCache>,
    /// The last document of a few working copies, by revision.
    shared: Mutex<HashMap<PathBuf, Shared>>,
    /// What the last revision of a canvas folder was made of.
    revisions: Mutex<HashMap<PathBuf, revision::Seen>>,
    tick: std::sync::atomic::AtomicU64,
}

struct Shared {
    used: u64,
    rev: String,
    loaded: Arc<LoadedCanvas>,
}

const SHARED_ROOTS: usize = 4;

impl CanvasStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Only the variables of the canvas.
    pub fn read_variables(&self, root: &Path) -> Result<Option<VariablesFile>, StoreError> {
        Ok(canvas_dir(root)?.map(|dir| parse_variables(read_small(&dir, "variables.json").as_deref())))
    }

    /// The text of `plan.json` beside the boards.
    pub fn read_plan_text(&self, root: &Path) -> Result<Option<String>, StoreError> {
        Ok(canvas_dir(root)?.and_then(|dir| read_small(&dir, "plan.json")))
    }

    /// `read_canvas` for the polled reads: the document is read again only when the revision changed.
    pub fn read_canvas_shared(&self, root: &Path) -> Result<(String, Arc<LoadedCanvas>), StoreError> {
        // the revision is taken first: a change made during the reading shows as a new one next time
        let rev = self.canvas_revision(root)?.rev;
        let used = self.tick.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if let Some(hit) = lock(&self.shared).get_mut(root)
            && hit.rev == rev
        {
            hit.used = used;
            return Ok((rev, hit.loaded.clone()));
        }
        let loaded = Arc::new(self.read_canvas(root)?);
        let mut shared = lock(&self.shared);
        shared.insert(root.to_path_buf(), Shared { used, rev: rev.clone(), loaded: loaded.clone() });
        while shared.len() > SHARED_ROOTS {
            let Some(oldest) = shared.iter().min_by_key(|e| e.1.used).map(|e| e.0.clone()) else { break };
            shared.remove(&oldest);
        }
        Ok((rev, loaded))
    }

    /// Drops everything remembered.
    pub fn clear(&self) {
        *lock(&self.parsed) = load::ParsedCache::default();
        lock(&self.shared).clear();
        lock(&self.revisions).clear();
    }
}
