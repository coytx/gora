//! Recursive delete that never follows a link, even one swapped in while it runs: every folder is opened from its
//! parent's descriptor with `O_NOFOLLOW`. Two descriptors at most are open however deep the tree is; the way back
//! up is `..`, checked to be the folder it came from.
use crate::control::{Control, Turn};
use crate::error::{Error, Result};
use rustix::fs::{AtFlags, CWD, Dir, FileType, Mode, OFlags, fstat, openat, statat, unlinkat};
use rustix::io::Errno;
use std::ffi::{CStr, CString, OsStr};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path};

/// How often a folder that fills up while it is emptied is emptied again.
const REFILLS: u8 = 3;

fn directory_flags() -> OFlags {
    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC
}

struct Frame {
    name: CString,
    id: (u64, u64),
    folders: Vec<CString>,
    refills: u8,
}

fn identity(fd: impl AsFd) -> Result<(u64, u64)> {
    let info = fstat(fd)?;
    #[allow(clippy::unnecessary_cast)] // the types differ between platforms
    Ok((info.st_dev as u64, info.st_ino as u64))
}

/// Unlinks everything that is not a folder and returns the folders. The names are read first: a directory that is
/// changed while it is read may skip entries.
fn unlink_files(folder: &OwnedFd, turn: &mut Turn<'_>) -> Result<Vec<CString>> {
    let mut entries = Vec::new();
    for entry in Dir::read_from(folder)? {
        let entry = entry?;
        let name = entry.file_name();
        if name != c"." && name != c".." {
            entries.push((name.to_owned(), entry.file_type()));
        }
    }
    let mut folders = Vec::new();
    for (name, kind) in entries {
        turn.step()?;
        if kind == FileType::Directory {
            folders.push(name);
            continue;
        }
        match unlinkat(folder, &name, AtFlags::empty()) {
            Ok(()) | Err(Errno::NOENT) => {}
            // Became a folder meanwhile, or the filesystem gives no type.
            Err(Errno::ISDIR | Errno::PERM) if is_folder(folder, &name) => folders.push(name),
            Err(error) => return Err(error.into()),
        }
    }
    Ok(folders)
}

fn is_folder(parent: impl AsFd, name: &CStr) -> bool {
    statat(parent, name, AtFlags::SYMLINK_NOFOLLOW).is_ok_and(|info| FileType::from_raw_mode(info.st_mode) == FileType::Directory)
}

fn ignore_absent(result: std::result::Result<(), Errno>) -> Result<()> {
    match result {
        Ok(()) | Err(Errno::NOENT) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

/// `rm -rf` of `name` inside `parent`: a link is unlinked, never followed.
pub fn remove_at(parent: impl AsFd, name: &CStr, turn: &mut Turn<'_>) -> Result<()> {
    turn.step()?;
    let parent = parent.as_fd();
    let top = match openat(parent, name, directory_flags(), Mode::empty()) {
        Ok(folder) => folder,
        Err(Errno::NOENT) => return Ok(()),
        Err(Errno::LOOP | Errno::NOTDIR) => return ignore_absent(unlinkat(parent, name, AtFlags::empty())),
        // An unreadable folder can still go when it is empty.
        Err(error) => return unlinkat(parent, name, AtFlags::REMOVEDIR).map_err(|_| Error::from(error)),
    };
    let id = identity(&top)?;
    let folders = unlink_files(&top, turn)?;
    let mut stack = vec![Frame { name: name.to_owned(), id, folders, refills: 0 }];
    let mut current = top;
    loop {
        let Some(frame) = stack.last_mut() else { return Ok(()) };
        if let Some(next) = frame.folders.pop() {
            match openat(&current, &next, directory_flags(), Mode::empty()) {
                Ok(folder) => {
                    let id = identity(&folder)?;
                    let folders = unlink_files(&folder, turn)?;
                    stack.push(Frame { name: next, id, folders, refills: 0 });
                    current = folder;
                }
                Err(Errno::NOENT) => {}
                Err(Errno::LOOP | Errno::NOTDIR) => ignore_absent(unlinkat(&current, &next, AtFlags::empty()))?,
                Err(error) => unlinkat(&current, &next, AtFlags::REMOVEDIR).map_err(|_| Error::from(error))?,
            }
            continue;
        }
        let Some(done) = stack.pop() else { return Ok(()) };
        let Some(above) = stack.last() else {
            match unlinkat(parent, &done.name, AtFlags::REMOVEDIR) {
                Err(Errno::NOTEMPTY) if done.refills < REFILLS => {
                    let folders = unlink_files(&current, turn)?;
                    stack.push(Frame { folders, refills: done.refills + 1, ..done });
                    continue;
                }
                result => return ignore_absent(result),
            }
        };
        let up = openat(&current, c"..", directory_flags(), Mode::empty())?;
        if identity(&up)? != above.id {
            return Err(Error::Other("a folder was moved while it was being deleted".into()));
        }
        match unlinkat(&up, &done.name, AtFlags::REMOVEDIR) {
            Err(Errno::NOTEMPTY) if done.refills < REFILLS => {
                let folders = unlink_files(&current, turn)?;
                stack.push(Frame { folders, refills: done.refills + 1, ..done });
            }
            result => {
                ignore_absent(result)?;
                current = up;
            }
        }
    }
}

fn c_name(name: &OsStr) -> Result<CString> {
    CString::new(name.as_bytes()).map_err(|_| Error::Other("a name with a NUL byte".into()))
}

/// The parent folder (links on the way are followed, as for any path) and the last name of `path`.
fn split(path: &Path) -> Result<(OwnedFd, CString)> {
    let Some(Component::Normal(name)) = path.components().next_back() else {
        return Err(Error::Other(format!("refusing to delete {}", path.display())));
    };
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let folder = openat(CWD, parent, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC, Mode::empty())?;
    Ok((folder, c_name(name)?))
}

/// Node's `rm(path, { recursive: true, force: true })`.
pub fn remove_all(path: &Path, control: &Control) -> Result<()> {
    let mut turn = control.turn()?;
    remove_all_with(path, &mut turn)
}

pub fn remove_all_with(path: &Path, turn: &mut Turn<'_>) -> Result<()> {
    match split(path) {
        Ok((parent, name)) => remove_at(parent, &name, turn),
        Err(Error::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

/// Deletes `path`, which must lie below `root`, refusing when any folder between them is a link: a path that was
/// proved safe by its text must also be that place on the disk.
/// With `follow_root` off the root itself must not be a link either.
pub fn remove_below(root: &Path, path: &Path, follow_root: bool, control: &Control) -> Result<()> {
    let refused = || Error::Other(format!("refusing to delete {}", path.display()));
    let rel = path.strip_prefix(root).map_err(|_| refused())?;
    let mut names = Vec::new();
    for part in rel.components() {
        match part {
            Component::Normal(name) => names.push(c_name(name)?),
            _ => return Err(refused()),
        }
    }
    let Some(last) = names.pop() else { return Err(refused()) };
    let mut turn = control.turn()?;
    let mut flags = directory_flags();
    if follow_root {
        flags -= OFlags::NOFOLLOW;
    }
    let mut folder = match openat(CWD, root, flags, Mode::empty()) {
        Ok(folder) => folder,
        Err(Errno::NOENT) => return Ok(()),
        Err(Errno::LOOP | Errno::NOTDIR) => return Err(refused()),
        Err(error) => return Err(error.into()),
    };
    for name in names {
        folder = match openat(&folder, &name, directory_flags(), Mode::empty()) {
            Ok(next) => next,
            Err(Errno::NOENT) => return Ok(()),
            Err(Errno::LOOP | Errno::NOTDIR) => return Err(refused()),
            Err(error) => return Err(error.into()),
        };
    }
    remove_at(&folder, &last, &mut turn)
}
