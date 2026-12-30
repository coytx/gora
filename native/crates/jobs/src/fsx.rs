//! Small file operations with Node's semantics.
use crate::error::Result;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

/// `Date.now()`.
pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}

/// `mkdir(path, { recursive: true, mode })`.
pub fn mkdir_all(path: impl AsRef<Path>, mode: u32) -> io::Result<()> {
    std::fs::DirBuilder::new().recursive(true).mode(mode).create(path)
}

pub fn mkdir(path: impl AsRef<Path>, mode: u32) -> io::Result<()> {
    std::fs::DirBuilder::new().mode(mode).create(path)
}

/// `writeFile(path, data, { flag: "wx", mode })`: the umask applies, as in Node.
pub fn write_new(path: impl AsRef<Path>, data: &[u8], mode: u32) -> io::Result<()> {
    OpenOptions::new().write(true).create_new(true).mode(mode).open(path)?.write_all(data)
}

/// `writeFile(path, data, { mode })`: truncates an existing file, whose mode stays.
pub fn write_file(path: impl AsRef<Path>, data: &[u8], mode: u32) -> io::Result<()> {
    OpenOptions::new().write(true).create(true).truncate(true).mode(mode).open(path)?.write_all(data)
}

pub fn chmod(path: impl AsRef<Path>, mode: u32) -> io::Result<()> {
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
}

#[cfg(target_os = "linux")]
fn reflink(from: &File, to: &File) -> bool {
    rustix::fs::ioctl_ficlone(to, from).is_ok()
}

#[cfg(not(target_os = "linux"))]
fn reflink(_from: &File, _to: &File) -> bool {
    false
}

/// `copyFile(from, to, COPYFILE_EXCL | COPYFILE_FICLONE)`: a reflink where the filesystem can, the source's mode.
/// `step` sees every copied chunk and may stop the copy; a partial copy is removed, as libuv does.
pub fn copy_new(from: &Path, to: &Path, step: &mut dyn FnMut(u64) -> Result<()>) -> Result<()> {
    let mut source = File::open(from)?;
    let mode = source.metadata()?.permissions().mode();
    let mut target = OpenOptions::new().write(true).create_new(true).mode(mode).open(to)?;
    let copied = (|| -> Result<()> {
        target.set_permissions(std::fs::Permissions::from_mode(mode & 0o7777))?;
        if reflink(&source, &target) {
            return Ok(());
        }
        loop {
            // `io::copy` between two files uses copy_file_range.
            let copied = io::copy(&mut (&mut source).take(8 * 1024 * 1024), &mut target)?;
            if copied == 0 {
                return Ok(());
            }
            step(copied)?;
        }
    })();
    if copied.is_err() {
        let _ = std::fs::remove_file(to);
    }
    copied
}

/// Bytes the server account may still write where `path` lives (`statfs`: `bavail * bsize`).
pub fn free_bytes(path: &Path) -> io::Result<u64> {
    let info = rustix::fs::statfs(path)?;
    #[allow(clippy::unnecessary_cast)] // the types differ between platforms
    Ok((info.f_bavail as u64).saturating_mul(info.f_bsize as u64))
}

/// Names of a folder in the order Node's `readdir` gives them (bytes); names that are not UTF-8 are left out,
/// as nothing Node did with their mangled form could reach them.
pub fn names(path: impl AsRef<Path>) -> io::Result<Vec<String>> {
    Ok(gora_files::stat::read_dir_sorted(path)?.into_iter().filter_map(|entry| entry.name.into_string().ok()).collect())
}

/// The part of a file's text Node gives: invalid UTF-8 becomes U+FFFD.
pub fn lossy(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned())
}
