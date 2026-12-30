//! Move and copy of a selection.
use super::{ConflictMode, Manager, found, join_drive};
use crate::control::{Control, Turn};
use crate::error::{Code, Error, Result};
use crate::fsx::{chmod, copy_new, mkdir};
use crate::remove::remove_all_with;
use gora_files::drive::{FileEntry, Resolved};
use gora_files::jsutil::{basename, inside};
use gora_files::stat::lstat;
use std::path::Path;

fn holder(abs: &str) -> &str {
    abs.rsplit_once('/').map_or("", |(holder, _)| holder)
}

/// Node's `cp(from, to, { recursive: true, errorOnExist: true, force: false, filter: noLinks })`.
fn copy_tree(from: &Path, to: &Path, turn: &mut Turn<'_>) -> Result<()> {
    turn.step()?;
    let info = lstat(from)?;
    if info.is_symlink() {
        return Ok(());
    }
    if info.is_file() {
        let control = turn.control().clone();
        return copy_new(from, to, &mut |bytes| {
            control.add_bytes(bytes);
            turn.work(20)
        });
    }
    if !info.is_dir() {
        return Err(Error::Other(format!("cannot copy a socket, pipe or device: {}", from.display())));
    }
    // Writable while it is filled; the source's mode afterwards.
    mkdir(to, 0o700)?;
    for entry in gora_files::stat::read_dir_sorted(from)? {
        copy_tree(&from.join(&entry.name), &to.join(&entry.name), turn)?;
    }
    chmod(to, info.mode & 0o7777)?;
    Ok(())
}

impl Manager {
    fn movable(&self, path: &str, target: &Resolved) -> Result<Resolved> {
        let source = self.drive.resolve(path, true)?;
        if source.rel.is_empty() {
            return Err(Error::refused(Code::OutsideRoot, "srvFiles.cantMoveRoot"));
        }
        if inside(&source.abs, &target.abs) {
            return Err(Error::refused(Code::IntoItself, "srvFiles.cantMoveIntoSelf"));
        }
        Ok(source)
    }

    /// `on_conflict`: error · replace (the old item goes to the trash) · keepBoth (`name (2)`) · skip.
    pub fn move_items(&self, paths: &[String], to: &str, on_conflict: ConflictMode, control: &Control) -> Result<Vec<FileEntry>> {
        self.move_or_copy(paths, to, true, on_conflict, control)
    }

    pub fn copy_items(&self, paths: &[String], to: &str, on_conflict: ConflictMode, control: &Control) -> Result<Vec<FileEntry>> {
        self.move_or_copy(paths, to, false, on_conflict, control)
    }

    fn move_or_copy(&self, paths: &[String], to: &str, moving: bool, on_conflict: ConflictMode, control: &Control) -> Result<Vec<FileEntry>> {
        let target = self.drive.require_dir(to)?;
        if on_conflict == ConflictMode::Error {
            // Every destination is checked before anything moves, so a clash never leaves half of a selection moved.
            let mut clashes = Vec::new();
            for path in paths {
                let source = self.movable(path, &target)?;
                if holder(&source.abs) == target.abs {
                    continue;
                }
                let name = basename(&source.abs).to_owned();
                if found(format!("{}/{name}", target.abs))?.is_some() {
                    clashes.push(name);
                }
            }
            match clashes.as_slice() {
                [] => {}
                [name] => return Err(Error::with(Code::Exists, "srvFiles.existsHere", vec![("name", name.clone())])),
                many => {
                    let names = many.iter().take(5).map(|n| format!("«{n}»")).collect::<Vec<_>>().join(", ");
                    let mut params = vec![("names", names)];
                    let key = if many.len() > 5 {
                        params.push(("count", (many.len() - 5).to_string()));
                        "srvFiles.existsManyMore"
                    } else {
                        "srvFiles.existsMany"
                    };
                    return Err(Error::with(Code::Exists, key, params));
                }
            }
        }
        let mut results = Vec::new();
        let mut changed = Vec::new();
        let mut turn = control.turn()?;
        let done = paths.iter().try_for_each(|path| -> Result<()> {
            turn.step()?;
            let source = self.movable(path, &target)?;
            let name = basename(&source.abs).to_owned();
            let same_dir = holder(&source.abs) == target.abs;
            if moving && same_dir {
                results.extend(self.entry_of(path, &source.abs)?);
                return Ok(());
            }
            let mut final_name = if !moving && same_dir { self.free_name(&target.abs, &name)? } else { name.clone() };
            let mut dest = format!("{}/{final_name}", target.abs);
            if found(&dest)?.is_some() {
                match on_conflict {
                    ConflictMode::Skip => return Ok(()),
                    ConflictMode::KeepBoth => {
                        final_name = self.free_name(&target.abs, &name)?;
                        dest = format!("{}/{final_name}", target.abs);
                    }
                    ConflictMode::Replace => {
                        if inside(&dest, &source.abs) {
                            return Err(Error::with(Code::IntoItself, "srvFiles.cantReplaceInside", vec![("name", final_name.clone())]));
                        }
                        self.trash_replaced(&join_drive(to, &final_name), &dest, &target.root_id, &join_drive(&target.rel, &final_name))?;
                    }
                    ConflictMode::Error => {
                        return Err(Error::with(Code::Exists, "srvFiles.existsHere", vec![("name", final_name.clone())]));
                    }
                }
            }
            let dest_path = join_drive(to, &final_name);
            if moving {
                match std::fs::rename(&source.abs, &dest) {
                    Ok(()) => {}
                    Err(error) if error.raw_os_error() == Some(libc::EXDEV) => {
                        copy_tree(Path::new(&source.abs), Path::new(&dest), &mut turn)?;
                        remove_all_with(Path::new(&source.abs), &mut turn)?;
                    }
                    Err(error) => return Err(error.into()),
                }
                changed.push(path.clone());
                changed.push(dest_path.clone());
                self.relocated(path, Some(&dest_path));
                let _ = self.versions.relocate(&source.root_id, &source.rel, &target.root_id, &join_drive(&target.rel, &final_name));
            } else {
                copy_tree(Path::new(&source.abs), Path::new(&dest), &mut turn)?;
                changed.push(dest_path.clone());
            }
            results.extend(self.entry_of(&dest_path, &dest)?);
            Ok(())
        });
        self.mutated(&changed);
        done.map(|()| results)
    }
}
