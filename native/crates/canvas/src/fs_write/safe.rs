//! Folders held open, one level at a time: nothing is reached through a symbolic link, also when the tree changes under us.
use super::WriteError;
use rustix::fs::{self, AtFlags, FileType, Mode, OFlags};
use rustix::io::Errno;
use std::io::{Read, Write};
use std::os::fd::OwnedFd;
use std::path::Path;

const DIR: OFlags = OFlags::RDONLY.union(OFlags::DIRECTORY).union(OFlags::NOFOLLOW).union(OFlags::CLOEXEC);

fn io(e: Errno) -> WriteError {
    WriteError::io(e.into())
}

pub(super) fn symlink_refused() -> WriteError {
    WriteError::unsafe_path("A symbolic link on the design path is refused")
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Kind {
    Dir,
    File,
    Other,
}

/// One name of a path: nothing that leads elsewhere.
pub(super) fn plain_name(name: &str) -> Result<&str, WriteError> {
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\0']) {
        return Err(WriteError::unsafe_path(format!("The path \"{name}\" leaves the design folder")));
    }
    Ok(name)
}

pub(super) struct Dir(OwnedFd);

impl Dir {
    /// The working copy folder, its own links resolved.
    pub fn root(root: &Path) -> Result<Dir, WriteError> {
        let real = std::fs::canonicalize(root).map_err(|_| WriteError::root())?;
        fs::open(&real, DIR, Mode::empty()).map(Dir).map_err(|_| WriteError::root())
    }

    /// What `name` is, or `None`; a symbolic link is refused.
    pub fn kind(&self, name: &str) -> Result<Option<Kind>, WriteError> {
        let stat = match fs::statat(&self.0, plain_name(name)?, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) => stat,
            Err(Errno::NOENT | Errno::NOTDIR) => return Ok(None),
            Err(e) => return Err(io(e)),
        };
        #[allow(clippy::unnecessary_cast)] // the width of the mode differs between systems
        match FileType::from_raw_mode(stat.st_mode as _) {
            FileType::Symlink => Err(symlink_refused()),
            FileType::Directory => Ok(Some(Kind::Dir)),
            FileType::RegularFile => Ok(Some(Kind::File)),
            _ => Ok(Some(Kind::Other)),
        }
    }

    fn open(&self, name: &str) -> Result<Dir, WriteError> {
        fs::openat(&self.0, name, DIR, Mode::empty()).map(Dir).map_err(|e| match e {
            Errno::LOOP => symlink_refused(),
            e => io(e),
        })
    }

    /// The folder `name`; `None` when it is not there. `blocked` is the message when something else is in its place.
    pub fn child(&self, name: &str, blocked: &str) -> Result<Option<Dir>, WriteError> {
        match self.kind(name)? {
            None => Ok(None),
            Some(Kind::Dir) => self.open(name).map(Some),
            Some(_) => Err(WriteError::unsafe_path(blocked)),
        }
    }

    /// The folder `name`, made when missing.
    pub fn make(&self, name: &str, blocked: &str) -> Result<Dir, WriteError> {
        if self.kind(name)?.is_none() {
            match fs::mkdirat(&self.0, name, Mode::from_raw_mode(0o777)) {
                Ok(()) | Err(Errno::EXIST) => {}
                Err(e) => return Err(io(e)),
            }
        }
        self.child(name, blocked)?.ok_or_else(|| WriteError::unsafe_path(blocked))
    }

    /// A new file (mode 0644), never an existing one.
    pub fn create(&self, name: &str, data: &[u8]) -> Result<(), WriteError> {
        let flags = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let fd = fs::openat(&self.0, plain_name(name)?, flags, Mode::from_raw_mode(0o644)).map_err(io)?;
        std::fs::File::from(fd).write_all(data).map_err(WriteError::io)
    }

    /// A plain file of at most `max` bytes; `None` otherwise.
    pub fn read(&self, name: &str, max: usize) -> Option<Vec<u8>> {
        let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        let file = std::fs::File::from(fs::openat(&self.0, plain_name(name).ok()?, flags, Mode::empty()).ok()?);
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.len() > max as u64 {
            return None;
        }
        let mut out = Vec::with_capacity(meta.len() as usize);
        file.take(max as u64 + 1).read_to_end(&mut out).ok()?;
        (out.len() <= max).then_some(out)
    }

    pub fn rename(&self, name: &str, to: &Dir, to_name: &str) -> Result<(), WriteError> {
        fs::renameat(&self.0, plain_name(name)?, &to.0, plain_name(to_name)?).map_err(io)
    }

    /// `unlink`: a folder stays.
    pub fn remove(&self, name: &str) -> Result<(), WriteError> {
        fs::unlinkat(&self.0, plain_name(name)?, AtFlags::empty()).map_err(io)
    }

    /// The names in the folder, in byte order; those that are not UTF-8 are left out.
    pub fn names(&self) -> Vec<String> {
        let Ok(entries) = fs::Dir::read_from(&self.0) else { return Vec::new() };
        let mut names: Vec<String> = entries.filter_map(Result::ok).filter_map(|e| e.file_name().to_str().ok().map(str::to_string)).filter(|n| n != "." && n != "..").collect();
        names.sort_unstable();
        names
    }

    /// `rm -rf name`, links removed and never followed.
    pub fn remove_tree(&self, name: &str) {
        self.remove_tree_at(name, 0);
    }

    fn remove_tree_at(&self, name: &str, depth: usize) {
        match fs::unlinkat(&self.0, name, AtFlags::empty()) {
            Ok(()) | Err(Errno::NOENT) => return,
            Err(_) => {}
        }
        if depth < 64
            && let Ok(child) = self.open(name)
        {
            for entry in child.names() {
                child.remove_tree_at(&entry, depth + 1);
            }
        }
        let _ = fs::unlinkat(&self.0, name, AtFlags::REMOVEDIR);
    }

    /// Every entry below, as `a/b`; links are listed and not followed.
    pub fn walk(&self, prefix: &str, out: &mut Vec<String>, depth: usize) {
        for name in self.names() {
            let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            if depth < 16
                && let Ok(child) = self.open(&name)
            {
                child.walk(&rel, out, depth + 1);
            }
            out.push(rel);
        }
    }
}
