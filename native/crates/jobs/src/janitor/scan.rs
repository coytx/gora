//! Sizes, scans and the guarded deletes of the sweep. Every delete proves its path again and then walks it from the
//! allowed root without following any link on the way.
use super::policy::{is_regenerable_name, is_safe_artifact_path, is_safe_worktree_path, porcelain_counts_as_work};
use crate::control::{Control, Turn};
use crate::error::{Error, Result};
use crate::git::{RunLimits, git, run};
use crate::remove::{remove_all_with, remove_below};
use gora_files::stat::{lstat, read_dir_sorted};
use serde::Serialize;
use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub struct Size {
    pub bytes: u64,
    /// The size could not be read in time (or at all).
    pub partial: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactScan {
    pub newest_at: f64,
    pub bytes: u64,
}

const MAX_SCANNED: u64 = 50_000;

struct Usage {
    blocks: u64,
    linked: HashSet<(i64, i64)>,
    deadline: Instant,
}

impl Usage {
    /// False: give up, as `du` exiting with an error did.
    fn add(&mut self, path: &Path, turn: &mut Turn<'_>) -> Result<bool> {
        turn.step()?;
        if Instant::now() > self.deadline {
            return Ok(false);
        }
        let info = match std::fs::symlink_metadata(path) {
            Ok(info) => info,
            // Gone while walking: du reports it, unless it was never listed.
            Err(_) => return Ok(false),
        };
        use std::os::unix::fs::MetadataExt;
        if !info.is_dir() {
            if info.nlink() > 1 && !self.linked.insert((info.dev() as i64, info.ino() as i64)) {
                return Ok(true);
            }
            self.blocks += info.blocks();
            return Ok(true);
        }
        self.blocks += info.blocks();
        let Ok(entries) = std::fs::read_dir(path) else { return Ok(false) };
        for entry in entries {
            let Ok(entry) = entry else { return Ok(false) };
            if !self.add(&entry.path(), turn)? {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

/// `du -sk` with its 30 s limit: allocated bytes, hard links once, links not followed.
pub fn disk_usage(path: &Path, limit: Duration, control: &Control) -> Result<Size> {
    let mut turn = control.turn()?;
    let mut usage = Usage { blocks: 0, linked: HashSet::new(), deadline: Instant::now() + limit };
    Ok(if usage.add(path, &mut turn)? {
        Size { bytes: usage.blocks.div_ceil(2) * 1024, partial: false }
    } else {
        Size { bytes: 0, partial: true }
    })
}

struct Scan {
    newest: f64,
    bytes: u64,
    seen: u64,
}

impl Scan {
    /// False ends the whole walk (a folder that could not be listed).
    fn walk(&mut self, dir: &Path, turn: &mut Turn<'_>) -> Result<bool> {
        let Ok(entries) = read_dir_sorted(dir) else { return Ok(false) };
        for entry in entries {
            self.seen += 1;
            if self.seen > MAX_SCANNED {
                return Ok(true);
            }
            turn.step()?;
            let path = dir.join(&entry.name);
            // A file removed while we walk is skipped: it must not cut the scan short.
            let Ok(info) = lstat(&path) else { continue };
            self.newest = self.newest.max(info.mtime.ms());
            if info.is_dir() {
                if !self.walk(&path, turn)? {
                    return Ok(false);
                }
            } else {
                self.bytes += info.size.max(0) as u64;
            }
        }
        Ok(true)
    }
}

/// Newest modification time and file bytes of a task's artifacts folder.
pub fn scan_artifact(path: &Path, control: &Control) -> Result<ArtifactScan> {
    let mut turn = control.turn()?;
    let mut scan = Scan { newest: 0.0, bytes: 0, seen: 0 };
    if let Ok(info) = lstat(path) {
        scan.newest = info.mtime.ms().max(0.0);
        scan.walk(path, &mut turn)?;
    }
    Ok(ArtifactScan { newest_at: scan.newest, bytes: scan.bytes })
}

fn names(dir: &Path) -> Vec<String> {
    crate::fsx::names(dir).unwrap_or_default()
}

const GIT_LIMITS: RunLimits = RunLimits { timeout: Duration::from_secs(120), max_output: 64 * 1024 * 1024 };

/// The paths of `rels` that git ignores: one `check-ignore` for all, one each if that fails.
fn ignored(worktree: &Path, rels: &[String], control: &Control) -> Result<HashSet<String>> {
    if rels.is_empty() {
        return Ok(HashSet::new());
    }
    let mut input = Vec::new();
    for rel in rels {
        input.extend_from_slice(rel.as_bytes());
        input.push(0);
    }
    let batch = run(&mut git(worktree, &["check-ignore", "--stdin", "-z"]), Some(input), GIT_LIMITS, control)?;
    // 0: some are ignored, 1: none are, anything else: one bad path spoiled the batch.
    if matches!(batch.code, Some(0 | 1)) {
        return Ok(batch.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()).collect());
    }
    let mut found = HashSet::new();
    for rel in rels {
        let one = run(&mut git(worktree, &["check-ignore", "-q", "--", rel]), None, GIT_LIMITS, control)?;
        if one.code == Some(0) {
            found.insert(rel.clone());
        }
    }
    Ok(found)
}

/// Strippable regenerable folders of a worktree (top level and one package deep), git-ignored only.
pub fn regenerable_folders(worktree: &str, control: &Control) -> Result<Vec<String>> {
    let kind = |path: &str| lstat(path).ok();
    let mut candidates = Vec::new();
    let mut turn = control.turn()?;
    for name in names(Path::new(worktree)) {
        turn.step()?;
        if is_regenerable_name(&name) {
            candidates.push(name);
        } else if !name.starts_with('.') && kind(&format!("{worktree}/{name}")).is_some_and(|info| info.is_dir()) {
            for inner in names(&Path::new(worktree).join(&name)) {
                turn.step()?;
                if is_regenerable_name(&inner) {
                    candidates.push(format!("{name}/{inner}"));
                }
            }
        }
    }
    drop(turn);
    candidates.retain(|rel| kind(&format!("{worktree}/{rel}")).is_some_and(|info| info.is_dir() || info.is_symlink()));
    // Only what git itself ignores: a tracked `dist` or `build` is somebody's source.
    let ignored = ignored(Path::new(worktree), &candidates, control)?;
    Ok(candidates.into_iter().filter(|rel| ignored.contains(rel)).map(|rel| format!("{worktree}/{rel}")).collect())
}

/// Nothing uncommitted apart from `.gora/`. Errors when git cannot read the worktree.
pub fn worktree_is_clean(worktree: &str, control: &Control) -> Result<bool> {
    let output = run(&mut git(Path::new(worktree), &["status", "--porcelain=v1", "--untracked-files=normal"]), None, GIT_LIMITS, control)?;
    if output.code != Some(0) {
        return Err(Error::Other(format!("git failed: {}", String::from_utf8_lossy(&output.stderr).trim())));
    }
    Ok(!String::from_utf8_lossy(&output.stdout).split('\n').filter(|l| !l.is_empty()).any(porcelain_counts_as_work))
}

fn refused(path: &str) -> Error {
    Error::Other(format!("refusing to delete {path}"))
}

/// Deletes one regenerable folder found by [`regenerable_folders`]; a link there is unlinked, never followed.
pub fn strip_regenerable<P: AsRef<str>>(
    worktree: &str,
    folder: &str,
    worktrees_root: &str,
    project_paths: &[P],
    control: &Control,
) -> Result<()> {
    let rel = folder.strip_prefix(worktree).and_then(|rest| rest.strip_prefix('/')).ok_or_else(|| refused(folder))?;
    let parts: Vec<&str> = rel.split('/').collect();
    let plain = (1..=2).contains(&parts.len()) && parts.iter().all(|p| !p.is_empty() && *p != "." && *p != "..");
    let named = parts.last().is_some_and(|last| is_regenerable_name(last));
    if !plain || !named || !is_safe_worktree_path(worktree, worktrees_root, project_paths) {
        return Err(refused(folder));
    }
    remove_below(Path::new(worktree), Path::new(folder), false, control)
}

/// Deletes `<artifacts root>/<project>/<chat>`.
pub fn remove_artifact(artifacts_root: &str, path: &str, control: &Control) -> Result<()> {
    if !is_safe_artifact_path(path, artifacts_root) || lstat(path).is_ok_and(|info| info.is_symlink()) {
        return Err(refused(path));
    }
    remove_below(Path::new(artifacts_root), Path::new(path), true, control)
}

/// Empties one cache folder; the folder stays. A cache that is itself a link is left alone.
pub fn clear_cache(dir: &str, control: &Control) -> Result<()> {
    use rustix::fs::{CWD, Mode, OFlags, openat};
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let folder = openat(CWD, Path::new(dir), flags, Mode::empty())?;
    let mut turn = control.turn()?;
    for entry in rustix::fs::Dir::read_from(&folder)?.collect::<std::result::Result<Vec<_>, _>>()? {
        let name = entry.file_name();
        if name != c"." && name != c".." {
            crate::remove::remove_at(&folder, name, &mut turn)?;
        }
    }
    Ok(())
}

/// A sweep's `rm`: a link is unlinked, a folder goes recursively without following links.
pub fn remove_path(path: &Path, control: &Control) -> Result<()> {
    let mut turn = control.turn()?;
    lstat(path)?;
    remove_all_with(path, &mut turn)
}
