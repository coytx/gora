//! `stat` the way Node reports it (libuv: `statx` on Linux, birth time included).
use std::fs::File;
use std::io;
use std::path::Path;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Time {
    pub sec: i64,
    pub nsec: i64,
}

impl Time {
    /// `…Ns` of a `BigIntStats`.
    pub fn ns(self) -> i128 {
        i128::from(self.sec) * 1_000_000_000 + i128::from(self.nsec)
    }
    /// `…Ms` of a `Stats`: the same double Node computes.
    pub fn ms(self) -> f64 {
        self.sec as f64 * 1e3 + self.nsec as f64 / 1e6
    }
}

/// `dev` and `ino` are signed because Node's `BigIntStats` passes them through a `BigInt64Array`.
#[derive(Debug, Clone, Copy, Default)]
pub struct Stat {
    pub dev: i64,
    pub ino: i64,
    pub mode: u32,
    pub nlink: u64,
    pub uid: u32,
    pub gid: u32,
    pub size: i64,
    pub mtime: Time,
    pub ctime: Time,
    pub btime: Time,
}

const S_IFMT: u32 = 0o170000;

impl Stat {
    pub fn is_dir(&self) -> bool {
        self.mode & S_IFMT == 0o040000
    }
    pub fn is_file(&self) -> bool {
        self.mode & S_IFMT == 0o100000
    }
    pub fn is_symlink(&self) -> bool {
        self.mode & S_IFMT == 0o120000
    }
    pub fn identity(&self) -> String {
        format!("{}:{}:{}", self.dev, self.ino, self.btime.ns())
    }
    pub fn stat_token(&self) -> String {
        format!("{}:{}:{}:{}:{}", self.dev, self.ino, self.ctime.ns(), self.mtime.ns(), self.size)
    }
}

#[cfg(target_os = "linux")]
mod sys {
    use super::{Stat, Time};
    use rustix::fs::{AtFlags, CWD, Statx, StatxFlags, StatxTimestamp};
    use std::fs::File;
    use std::io;
    use std::path::Path;

    fn time(t: StatxTimestamp) -> Time {
        Time { sec: t.tv_sec, nsec: i64::from(t.tv_nsec) }
    }

    fn convert(s: Statx) -> Stat {
        Stat {
            dev: rustix::fs::makedev(s.stx_dev_major, s.stx_dev_minor) as i64,
            ino: s.stx_ino as i64,
            mode: u32::from(s.stx_mode),
            nlink: u64::from(s.stx_nlink),
            uid: s.stx_uid,
            gid: s.stx_gid,
            size: s.stx_size as i64,
            mtime: time(s.stx_mtime),
            ctime: time(s.stx_ctime),
            // Like libuv: taken as it comes, zero where the filesystem has none.
            btime: time(s.stx_btime),
        }
    }

    fn mask() -> StatxFlags {
        StatxFlags::BASIC_STATS | StatxFlags::BTIME
    }

    pub fn path(path: &Path, follow: bool) -> io::Result<Stat> {
        let flags = if follow { AtFlags::empty() } else { AtFlags::SYMLINK_NOFOLLOW };
        Ok(convert(rustix::fs::statx(CWD, path, flags, mask())?))
    }

    pub fn file(file: &File) -> io::Result<Stat> {
        Ok(convert(rustix::fs::statx(file, "", AtFlags::EMPTY_PATH, mask())?))
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
mod sys {
    use super::{Stat, Time};
    use std::fs::{File, Metadata};
    use std::io;
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;

    fn convert(m: &Metadata) -> Stat {
        let btime = m
            .created()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or_else(Time::default, |d| Time { sec: d.as_secs() as i64, nsec: i64::from(d.subsec_nanos()) });
        Stat {
            dev: m.dev() as i64,
            ino: m.ino() as i64,
            mode: m.mode(),
            nlink: m.nlink(),
            uid: m.uid(),
            gid: m.gid(),
            size: m.size() as i64,
            mtime: Time { sec: m.mtime(), nsec: m.mtime_nsec() },
            ctime: Time { sec: m.ctime(), nsec: m.ctime_nsec() },
            btime,
        }
    }

    pub fn path(path: &Path, follow: bool) -> io::Result<Stat> {
        Ok(convert(&if follow { std::fs::metadata(path) } else { std::fs::symlink_metadata(path) }?))
    }

    pub fn file(file: &File) -> io::Result<Stat> {
        Ok(convert(&file.metadata()?))
    }
}

pub fn lstat(path: impl AsRef<Path>) -> io::Result<Stat> {
    sys::path(path.as_ref(), false)
}
pub fn stat(path: impl AsRef<Path>) -> io::Result<Stat> {
    sys::path(path.as_ref(), true)
}
pub fn fstat(file: &File) -> io::Result<Stat> {
    sys::file(file)
}

/// The `code` Node puts on a system error.
pub fn code(error: &io::Error) -> &'static str {
    match error.raw_os_error() {
        Some(libc::ENOENT) => "ENOENT",
        Some(libc::ENOTDIR) => "ENOTDIR",
        Some(libc::EACCES) => "EACCES",
        Some(libc::EPERM) => "EPERM",
        Some(libc::ELOOP) => "ELOOP",
        Some(libc::EEXIST) => "EEXIST",
        Some(libc::EISDIR) => "EISDIR",
        Some(libc::ENAMETOOLONG) => "ENAMETOOLONG",
        Some(libc::ENOSPC) => "ENOSPC",
        Some(libc::EROFS) => "EROFS",
        Some(libc::EIO) => "EIO",
        Some(libc::EMFILE) => "EMFILE",
        Some(libc::EXDEV) => "EXDEV",
        _ => "error",
    }
}

pub fn absent(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ENOTDIR))
}

/// Files the server account may not read are skipped, never fatal for reconciliation.
pub fn denied(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(libc::EACCES | libc::EPERM))
}

pub struct DirEntry {
    pub name: std::ffi::OsString,
    pub kind: std::fs::FileType,
}

/// `readdir` as Node gives it: libuv sorts the names by their bytes.
pub fn read_dir_sorted(directory: impl AsRef<Path>) -> io::Result<Vec<DirEntry>> {
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        // An entry that vanished before its type was read is not there.
        match entry.file_type() {
            Ok(kind) => entries.push(DirEntry { name: entry.file_name(), kind }),
            Err(error) if absent(&error) => {}
            Err(error) => return Err(error),
        }
    }
    entries.sort_unstable_by(|a, b| a.name.as_encoded_bytes().cmp(b.name.as_encoded_bytes()));
    Ok(entries)
}
