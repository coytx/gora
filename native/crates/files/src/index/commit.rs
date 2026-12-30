//! Publishing a staged replacement. The POSIX form is `posix-commit.py`: fcntl record locks cooperating with
//! Samba's strict locking, and the old inode kept as `Gora-conflict-*` so a late write is never lost.
use crate::record::{Error, Result, SharedCode};

pub trait Committer: Send + Sync {
    /// Replaces `relative_path` with the staged file beside it; returns the name the old inode was kept under.
    fn commit(&self, root: &str, relative_path: &str, stage_name: &str, expected_version: &str) -> Result<Option<String>>;
}

/// A plain atomic rename: isolated tests and roots without Samba.
pub struct RenameCommitter;

impl Committer for RenameCommitter {
    fn commit(&self, root: &str, relative_path: &str, stage_name: &str, _expected_version: &str) -> Result<Option<String>> {
        let target = format!("{root}/{relative_path}");
        let folder = target.rsplit_once('/').map_or("", |(folder, _)| folder);
        std::fs::rename(format!("{folder}/{stage_name}"), &target)?;
        Ok(None)
    }
}

pub struct PosixCommitter;

/// How much of a document's name its conflict copy keeps.
fn kept_name(name: &str) -> &str {
    let mut end = name.len().min(120);
    while !name.is_char_boundary(end) {
        end -= 1;
    }
    &name[..end]
}

/// True when `candidate` is the name a save keeps the old inode of `document` under.
pub(super) fn is_retained_copy(candidate: &str, document: &str) -> bool {
    let parts = candidate.strip_prefix("Gora-conflict-").and_then(|rest| rest.split_once("--"));
    parts.is_some_and(|(id, kept)| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()) && kept == kept_name(document))
}

impl Committer for PosixCommitter {
    fn commit(&self, root: &str, relative_path: &str, stage_name: &str, expected_version: &str) -> Result<Option<String>> {
        // Any failure is a conflict, as the helper's exit status was.
        posix::commit(root, relative_path, stage_name, expected_version).map(Some).map_err(|_| {
            Error::shared(SharedCode::FileConflict, "The Finder file changed or is in use; reload and retain both edits")
        })
    }
}

mod posix {
    use crate::hash::{sha256_reader, version_of};
    use crate::stat::fstat;
    use rustix::fs::{AtFlags, CWD, Mode, OFlags, linkat, openat, renameat, statat};
    use std::fs::File;
    use std::io;
    use std::os::fd::AsFd;

    fn conflict() -> io::Error {
        io::Error::other("conflict")
    }

    #[cfg(target_os = "linux")]
    fn lock(file: &File) -> io::Result<()> {
        // An open-file-description lock: it conflicts with Samba's record locks like `lockf`, and another
        // descriptor of the same file closed elsewhere in this process does not drop it.
        let lock = libc::flock { l_type: libc::F_WRLCK as libc::c_short, l_whence: libc::SEEK_SET as libc::c_short, l_start: 0, l_len: 0, l_pid: 0 };
        nix::fcntl::fcntl(file.as_fd(), nix::fcntl::FcntlArg::F_OFD_SETLK(&lock))?;
        Ok(())
    }

    #[cfg(not(target_os = "linux"))]
    fn lock(file: &File) -> io::Result<()> {
        let lock = libc::flock { l_type: libc::F_WRLCK as libc::c_short, l_whence: libc::SEEK_SET as libc::c_short, l_start: 0, l_len: 0, l_pid: 0 };
        nix::fcntl::fcntl(file.as_fd(), nix::fcntl::FcntlArg::F_SETLK(&lock))?;
        Ok(())
    }

    fn folder(at: impl AsFd, name: &str) -> io::Result<File> {
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        Ok(openat(at, name, flags, Mode::empty())?.into())
    }

    pub fn commit(root: &str, relative_path: &str, stage_name: &str, expected: &str) -> io::Result<String> {
        let parts: Vec<&str> = relative_path.split('/').collect();
        if parts.iter().any(|part| matches!(*part, "" | "." | "..")) || stage_name.contains('/') || !stage_name.starts_with(".gora-write-") {
            return Err(conflict());
        }
        let (name, parents) = parts.split_last().ok_or_else(conflict)?;
        let mut parent = folder(CWD, root)?;
        for part in parents {
            parent = folder(&parent, part)?;
        }
        let flags = OFlags::RDWR | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
        let mut target: File = openat(&parent, *name, flags, Mode::empty())?.into();
        let stage: File = openat(&parent, stage_name, flags, Mode::empty())?.into();
        let info = fstat(&target)?;
        if !info.is_file() || info.nlink != 1 {
            return Err(conflict());
        }
        lock(&target)?;
        lock(&stage)?;
        let before = fstat(&target)?;
        let digest = sha256_reader(&mut target, 1024 * 1024)?;
        let after = fstat(&target)?;
        if before.mtime != after.mtime || before.ctime != after.ctime || before.size != after.size {
            return Err(conflict());
        }
        if version_of(&before.stat_token(), &digest) != expected {
            return Err(conflict());
        }
        let named = statat(&parent, *name, AtFlags::SYMLINK_NOFOLLOW)?;
        if (named.st_dev as i64, named.st_ino as i64) != (info.dev, info.ino) {
            return Err(conflict());
        }
        let retained = format!("Gora-conflict-{}--{}", uuid::Uuid::new_v4().simple(), super::kept_name(name));
        linkat(&parent, *name, &parent, retained.as_str(), AtFlags::empty())?;
        renameat(&parent, stage_name, &parent, *name)?;
        parent.sync_all()?;
        Ok(retained)
    }
}
