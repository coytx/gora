//! Folder sizes: `sizeOf` of the trash and the `du` job. Symbolic links are never followed.
use crate::stat::{self, lstat};
use serde::Serialize;
use std::io;
use std::path::Path;
use std::time::Instant;

/// Bytes of the files under `path`. `deadline`: give up (an error) once it passes.
pub fn size_of(path: &Path, deadline: Option<Instant>) -> io::Result<i64> {
    if deadline.is_some_and(|at| Instant::now() > at) {
        return Err(io::Error::new(io::ErrorKind::TimedOut, "budget"));
    }
    let info = lstat(path)?;
    if !info.is_dir() {
        return Ok(if info.is_file() { info.size } else { 0 });
    }
    let mut total = 0i64;
    let Ok(entries) = stat::read_dir_sorted(path) else { return Ok(0) };
    for entry in entries {
        if entry.kind.is_symlink() {
            continue;
        }
        // Node cannot reopen a name that is not UTF-8: the whole sum fails there.
        if entry.name.to_str().is_none() {
            return Err(io::Error::from_raw_os_error(libc::ENOENT));
        }
        total += size_of(&path.join(&entry.name), deadline)?;
    }
    Ok(total)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct FolderCount {
    pub size: i64,
    pub files: u64,
    pub dirs: u64,
}

/// The `du` walk; `progress` is called every 1000 entries and returning false stops it.
pub fn folder_count(path: &Path, progress: &mut dyn FnMut(&FolderCount) -> bool) -> FolderCount {
    let mut count = FolderCount::default();
    let mut seen = 0u64;
    walk(path, &mut count, &mut seen, progress);
    count
}

fn walk(directory: &Path, count: &mut FolderCount, seen: &mut u64, progress: &mut dyn FnMut(&FolderCount) -> bool) -> bool {
    let Ok(entries) = std::fs::read_dir(directory) else { return true };
    for entry in entries {
        let Ok(entry) = entry else { continue };
        *seen += 1;
        if seen.is_multiple_of(1000) && !progress(count) {
            return false;
        }
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() {
            continue;
        }
        // A name Node cannot reopen: the folder is counted but not entered, the file has no size.
        let readable = entry.file_name().to_str().is_some();
        if kind.is_dir() {
            count.dirs += 1;
            if readable && !walk(&entry.path(), count, seen, progress) {
                return false;
            }
        } else if kind.is_file() {
            count.files += 1;
            if readable {
                count.size += lstat(entry.path()).map_or(0, |info| info.size);
            }
        }
    }
    true
}
