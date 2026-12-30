//! What this process wrote itself. The kernel's file times move in ticks of some milliseconds and a freed inode number
//! is given out again, so two quick rewrites can leave a file with the same stat; a count of our own writes tells them apart.
use super::lock;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

#[derive(Default)]
struct Writes {
    count: u64,
    by_file: HashMap<PathBuf, u64>,
}

static WRITES: LazyLock<Mutex<Writes>> = LazyLock::new(Mutex::default);

/// After a file of the canvas was put in place; `file` below the resolved working copy.
pub(crate) fn note(file: PathBuf) {
    let mut writes = lock(&WRITES);
    writes.count += 1;
    let count = writes.count;
    writes.by_file.insert(file, count);
}

/// The number of this process's last write of the file, 0 when it wrote none.
pub(super) fn last(file: &Path) -> u64 {
    lock(&WRITES).by_file.get(file).copied().unwrap_or(0)
}
