//! Saves of indexed files through the shared-file index (`server/file-manager/index-commit.ts`). The index keeps
//! the replaced inode as `Gora-conflict-*`; a copy nobody wrote to within the grace time is removed.
use crate::error::{Error, Result};
use gora_files::SharedFileIndex;
use gora_files::hash::{hash_file, sha256_hex};
use gora_files::jsutil::{basename, join};
use gora_files::record::{self, SharedCode};
use gora_files::stat::lstat;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Committed {
    Written,
    Conflict,
    /// Not an indexed file: the caller writes it itself.
    Unindexed,
}

pub trait Commit: Send + Sync {
    fn commit_existing(&self, root_id: &str, relative_path: &str, expected_sha256: &str, data: &[u8]) -> Result<Committed>;
    /// A whole file streamed, when the file there is still the writer's base.
    fn commit_existing_file(
        &self,
        root_id: &str,
        relative_path: &str,
        is_base: &dyn Fn() -> bool,
        content: &mut dyn Read,
    ) -> Result<Committed>;
    /// A pre-save copy awaiting cleanup: not listed.
    fn hidden(&self, abs: &str) -> bool;
}

/// The name part the committer keeps in a retained copy's name: the first 120 bytes, whole characters only.
pub fn retained_suffix(name: &str) -> String {
    let bytes = &name.as_bytes()[..name.len().min(120)];
    String::from_utf8_lossy(bytes).trim_end_matches('\u{FFFD}').to_owned()
}

pub struct IndexCommit {
    index: Arc<Mutex<SharedFileIndex>>,
    /// Root id to its absolute folder.
    roots: HashMap<String, String>,
    grace: Duration,
    pending: Arc<Mutex<HashSet<String>>>,
}

fn index_error(error: record::Error) -> Error {
    match error {
        record::Error::Io(error) => Error::Io(error),
        other => Error::Other(other.to_string()),
    }
}

fn outcome(result: record::Result<()>) -> Result<Committed> {
    match result {
        Ok(()) => Ok(Committed::Written),
        Err(error) => match error.code() {
            Some(SharedCode::FileConflict) => Ok(Committed::Conflict),
            Some(SharedCode::SourceMissing) => Ok(Committed::Unindexed),
            _ => Err(index_error(error)),
        },
    }
}

impl IndexCommit {
    pub fn new(index: Arc<Mutex<SharedFileIndex>>, roots: HashMap<String, String>) -> Self {
        Self { index, roots, grace: Duration::from_secs(15), pending: Arc::default() }
    }

    pub fn with_grace(mut self, grace: Duration) -> Self {
        self.grace = grace;
        self
    }

    /// Retained copies of the replaced inode wait out the grace time; untouched ones go.
    fn settle_retained(&self, absolute: &str, inode: i64, expected_sha256: &str) {
        let (dir, _) = absolute.rsplit_once('/').unwrap_or(("", absolute));
        // Canonical paths: the file manager lists real directories.
        let dir = std::fs::canonicalize(dir).map_or_else(|_| dir.to_owned(), |real| real.to_string_lossy().into_owned());
        let suffix = format!("--{}", retained_suffix(basename(absolute)));
        for entry in crate::fsx::names(&dir).unwrap_or_default() {
            if !entry.starts_with("Gora-conflict-") || !entry.ends_with(&suffix) {
                continue;
            }
            let copy = format!("{dir}/{entry}");
            if !lstat(&copy).is_ok_and(|info| info.is_file() && info.ino == inode) {
                continue;
            }
            self.pending.lock().unwrap_or_else(PoisonError::into_inner).insert(copy.clone());
            let (pending, grace, expected) = (self.pending.clone(), self.grace, expected_sha256.to_owned());
            std::thread::spawn(move || {
                std::thread::sleep(grace);
                match hash_file(Path::new(&copy)) {
                    Ok(hash) if hash == expected => {
                        let _ = std::fs::remove_file(&copy);
                    }
                    Ok(_) => eprintln!("[file-manager] kept {}: it changed after the file was saved", basename(&copy)),
                    Err(_) => {}
                }
                pending.lock().unwrap_or_else(PoisonError::into_inner).remove(&copy);
            });
        }
    }
}

impl Commit for IndexCommit {
    fn commit_existing(&self, root_id: &str, relative_path: &str, expected_sha256: &str, data: &[u8]) -> Result<Committed> {
        let mut index = self.index.lock().unwrap_or_else(PoisonError::into_inner);
        let record = index.get_by_path(root_id, relative_path).map_err(index_error)?;
        let (Some(record), Some(root)) = (record, self.roots.get(root_id)) else { return Ok(Committed::Unindexed) };
        let absolute = join(&[root, relative_path]);
        let current = match index.read_version(&record.id) {
            Ok(current) => current,
            Err(error) => return outcome(Err(error)),
        };
        if sha256_hex(&current.data) != expected_sha256 {
            return Ok(Committed::Conflict);
        }
        let before = lstat(&absolute)?;
        let mut content = data;
        let result = outcome(index.write_if_version(&record.id, &current.version, &mut content).map(drop))?;
        drop(index);
        if result == Committed::Written {
            self.settle_retained(&absolute, before.ino, expected_sha256);
        }
        Ok(result)
    }

    fn commit_existing_file(
        &self,
        root_id: &str,
        relative_path: &str,
        is_base: &dyn Fn() -> bool,
        content: &mut dyn Read,
    ) -> Result<Committed> {
        let Some(root) = self.roots.get(root_id) else { return Ok(Committed::Unindexed) };
        let absolute = join(&[root, relative_path]);
        let mut index = self.index.lock().unwrap_or_else(PoisonError::into_inner);
        // The index's version of the file as it is now (its record may lag behind a recent write).
        if let Err(error) = index.refresh(&[(root_id, relative_path)]) {
            return outcome(Err(error));
        }
        let Some(record) = index.get_by_path(root_id, relative_path).map_err(index_error)? else { return Ok(Committed::Unindexed) };
        if !is_base() {
            return Ok(Committed::Conflict);
        }
        let before = lstat(&absolute)?;
        let result = outcome(index.write_if_version(&record.id, &record.version, content).map(drop))?;
        drop(index);
        if result == Committed::Written {
            self.settle_retained(&absolute, before.ino, &record.sha256);
        }
        Ok(result)
    }

    fn hidden(&self, abs: &str) -> bool {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner).contains(abs)
    }
}
