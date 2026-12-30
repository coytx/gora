//! Previous versions of edited files (`server/file-manager/versions.ts`): `<dir>/<rootId>/<sha1(path)>/` holds
//! `<savedAtMs>-<sha256>` files and a `meta.json` naming the file.
use crate::error::Result;
use crate::fsx::{mkdir_all, now_ms, write_file, write_new};
use gora_files::hash::{hex, sha256_hex};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileVersion {
    pub id: String,
    pub saved_at: i64,
    pub size: u64,
    pub sha256: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Meta<'a> {
    root_id: &'a str,
    relative_path: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredMeta {
    relative_path: Option<serde_json::Value>,
}

/// `<10–16 digits>-<64 hex>`.
fn parse_id(id: &str) -> Option<(i64, &str)> {
    let (at, sha) = id.split_once('-')?;
    let digits = (10..=16).contains(&at.len()) && at.bytes().all(|b| b.is_ascii_digit());
    let hashed = sha.len() == 64 && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    (digits && hashed).then(|| at.parse().ok().map(|at| (at, sha))).flatten()
}

pub struct VersionStore {
    dir: PathBuf,
    pub min_interval_ms: i64,
    pub max_per_file: usize,
    pub max_age_ms: i64,
}

fn sorted_names(path: &Path) -> Vec<String> {
    crate::fsx::names(path).unwrap_or_default()
}

fn stored_path(meta: &Path) -> Option<String> {
    let meta: StoredMeta = serde_json::from_slice(&std::fs::read(meta).ok()?).ok()?;
    meta.relative_path?.as_str().map(str::to_owned)
}

impl VersionStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into(), min_interval_ms: 10 * 60_000, max_per_file: 50, max_age_ms: 30 * 24 * 3_600_000 }
    }

    fn folder(&self, root_id: &str, relative_path: &str) -> PathBuf {
        self.dir.join(root_id).join(hex(&Sha1::digest(relative_path.as_bytes())))
    }

    /// Newest first.
    pub fn list(&self, root_id: &str, relative_path: &str) -> Vec<FileVersion> {
        let dir = self.folder(root_id, relative_path);
        let mut out: Vec<FileVersion> = sorted_names(&dir)
            .into_iter()
            .filter_map(|name| {
                let (saved_at, sha256) = parse_id(&name).map(|(at, sha)| (at, sha.to_owned()))?;
                let info = std::fs::metadata(dir.join(&name)).ok().filter(std::fs::Metadata::is_file)?;
                Some(FileVersion { saved_at, sha256, size: info.len(), id: name })
            })
            .collect();
        out.sort_by_key(|version| std::cmp::Reverse(version.saved_at));
        out
    }

    fn trim(&self, root_id: &str, relative_path: &str) -> Result<()> {
        let dir = self.folder(root_id, relative_path);
        let cutoff = now_ms() - self.max_age_ms;
        for (index, version) in self.list(root_id, relative_path).into_iter().enumerate() {
            // The newest version is kept however old it is: it is the one undo step left.
            if index >= self.max_per_file || (index > 0 && version.saved_at < cutoff) {
                match std::fs::remove_file(dir.join(&version.id)) {
                    Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
                    _ => {}
                }
            }
        }
        Ok(())
    }

    /// Keeps the bytes about to be replaced, unless the newest version is recent (autosave) or holds the same
    /// bytes. `force` (restore) always keeps different bytes.
    pub fn save(&self, root_id: &str, relative_path: &str, data: &[u8], force: bool) -> Result<Option<FileVersion>> {
        let sha256 = sha256_hex(data);
        let latest = self.list(root_id, relative_path).into_iter().next();
        if let Some(latest) = &latest
            && (latest.sha256 == sha256 || (!force && now_ms() - latest.saved_at < self.min_interval_ms))
        {
            return Ok(None);
        }
        let dir = self.folder(root_id, relative_path);
        mkdir_all(&dir, 0o700)?;
        let meta = serde_json::to_vec(&Meta { root_id, relative_path }).unwrap_or_default();
        write_file(dir.join("meta.json"), &meta, 0o600)?;
        let mut saved_at = now_ms();
        if let Some(latest) = latest.filter(|latest| saved_at <= latest.saved_at) {
            saved_at = latest.saved_at + 1;
        }
        let id = format!("{saved_at}-{sha256}");
        write_new(dir.join(&id), data, 0o600)?;
        self.trim(root_id, relative_path)?;
        Ok(Some(FileVersion { id, saved_at, size: data.len() as u64, sha256 }))
    }

    pub fn read(&self, root_id: &str, relative_path: &str, id: &str) -> Option<Vec<u8>> {
        parse_id(id)?;
        std::fs::read(self.folder(root_id, relative_path).join(id)).ok()
    }

    /// A file (or a folder's files) moved: their versions follow.
    pub fn relocate(&self, root_id: &str, from: &str, to_root_id: &str, to: &str) -> Result<()> {
        let below = format!("{from}/");
        for key in sorted_names(&self.dir.join(root_id)) {
            let current = self.dir.join(root_id).join(&key);
            let Some(path) = stored_path(&current.join("meta.json")) else { continue };
            if path != from && !path.starts_with(&below) {
                continue;
            }
            let next = format!("{to}{}", &path[from.len()..]);
            let target = self.folder(to_root_id, &next);
            if std::fs::metadata(&target).is_ok() {
                continue;
            }
            mkdir_all(self.dir.join(to_root_id), 0o700)?;
            let _ = std::fs::rename(&current, &target);
            let meta = serde_json::to_vec(&Meta { root_id: to_root_id, relative_path: &next }).unwrap_or_default();
            let _ = write_file(target.join("meta.json"), &meta, 0o600);
        }
        Ok(())
    }

    /// Drop versions past their age (maintenance).
    pub fn prune(&self) -> Result<()> {
        for root_id in sorted_names(&self.dir) {
            for key in sorted_names(&self.dir.join(&root_id)) {
                if let Some(path) = stored_path(&self.dir.join(&root_id).join(&key).join("meta.json")) {
                    self.trim(&root_id, &path)?;
                }
            }
        }
        Ok(())
    }
}
