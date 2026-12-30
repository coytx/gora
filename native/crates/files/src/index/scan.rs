//! One walk over the roots (or over scoped paths): what is on disk now. An unchanged file costs one `lstat`.
use super::table::{Ident, Table};
use super::{Limit, LimitKind, Root};
use crate::hash::sha256_pieces;
use crate::record::{Error, Result, SharedCode};
use crate::rules::{PathIgnore, is_ordinary_name, is_ordinary_shared_path};
use crate::stat::{self, DirEntry, Stat, read_dir_sorted};
use hashbrown::{DefaultHashBuilder, HashTable};
use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::hash::BuildHasher;
use std::io;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::Arc;

/// A walk or a pass lends the lock it holds after this many items.
pub(crate) const YIELD_EVERY: usize = 64;

/// What a walk tells whoever runs it: a pass under the lock, or a full pass walking beside it.
pub(crate) trait Surroundings {
    /// A directory below a root was listed, empty or not.
    fn directory(&mut self, root_id: &str, relative_path: &str);
    fn unreadable(&mut self, path: &str, code: &str);
    fn limit(&mut self, limit: &Limit);
    /// Time to serve whoever waits for the lock.
    fn pause(&mut self, table: &Table);
}
/// Set in a scanned entry that is not an unchanged record: the rest indexes `Scan::new`.
pub(crate) const NEW: u32 = 1 << 31;

pub(crate) enum Digest {
    Fresh(String),
    /// The stat token is the cached record's: its hash and version are reused.
    Cached(u32),
}

/// A file that was observed and is not simply its record.
pub(crate) struct Observed {
    pub dir: u32,
    pub name: Box<str>,
    pub stat: Stat,
    pub digest: Digest,
}

#[derive(Default)]
pub(crate) struct Scan {
    /// Record slots (unchanged files) or `NEW | index`, in the order the walk met them.
    pub entries: Vec<u32>,
    pub new: Vec<Observed>,
    skipped_files: HashSet<(u16, String)>,
    skipped_dirs: HashSet<(u16, String)>,
}

impl Scan {
    pub fn dir_and_name<'a>(&'a self, table: &'a Table, entry: u32) -> (u32, &'a str) {
        if entry & NEW != 0 {
            let observed = &self.new[(entry & !NEW) as usize];
            (observed.dir, &observed.name)
        } else {
            (table.dir(entry), table.name(entry))
        }
    }

    pub fn root(&self, table: &Table, entry: u32) -> u16 {
        table.dir_root(self.dir_and_name(table, entry).0)
    }

    pub fn ident<'a>(&'a self, table: &'a Table, entry: u32) -> Ident<'a> {
        if entry & NEW != 0 {
            let stat = &self.new[(entry & !NEW) as usize].stat;
            Ident::Numbers { dev: stat.dev, ino: stat.ino, btime: stat.btime.ns() }
        } else {
            table.ident(entry)
        }
    }

    /// The file or a folder above it (or the root) could not be observed.
    pub fn skipped(&self, table: &Table, slot: u32) -> bool {
        if self.skipped_files.is_empty() && self.skipped_dirs.is_empty() {
            return false;
        }
        let root = table.root(slot);
        let path = table.path(slot);
        if self.skipped_files.contains(&(root, path.clone())) {
            return true;
        }
        if self.skipped_dirs.is_empty() {
            return false;
        }
        self.skipped_dirs.contains(&(root, String::new()))
            || path.rmatch_indices('/').any(|(end, _)| end > 0 && self.skipped_dirs.contains(&(root, path[..end].to_owned())))
    }
}

/// Present records by path, keyed by the folder and name the records already hold.
pub(crate) struct ByPath {
    first: HashTable<u32>,
    more: HashMap<u32, Vec<u32>>,
    hasher: DefaultHashBuilder,
}

impl ByPath {
    pub fn build(table: &Table, wanted: impl Fn(u32) -> bool) -> Self {
        let mut index = Self { first: HashTable::new(), more: HashMap::new(), hasher: DefaultHashBuilder::default() };
        for &slot in &table.order {
            if !table.present(slot) || !wanted(slot) {
                continue;
            }
            match index.get(table, table.dir(slot), table.name(slot)) {
                Some(first) => index.more.entry(first).or_default().push(slot),
                None => {
                    let hasher = &index.hasher;
                    let hash = |slot: u32| hasher.hash_one((table.dir(slot), table.name(slot)));
                    index.first.insert_unique(hash(slot), slot, |&other| hash(other));
                }
            }
        }
        index
    }

    pub fn get(&self, table: &Table, dir: u32, name: &str) -> Option<u32> {
        self.first
            .find(self.hasher.hash_one((dir, name)), |&slot| table.dir(slot) == dir && table.name(slot) == name)
            .copied()
    }

    /// The first record at this path, then any further ones, in index order.
    pub fn all(&self, table: &Table, dir: u32, name: &str) -> impl Iterator<Item = u32> {
        let first = self.get(table, dir, name);
        first.into_iter().chain(first.and_then(|slot| self.more.get(&slot)).into_iter().flatten().copied())
    }
}

enum Failure {
    Io(io::Error),
    Outside,
    Unstable,
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

pub(crate) struct Fingerprint {
    pub stat: Stat,
    /// `None`: the cached stat token matched, nothing was read.
    pub sha256: Option<String>,
}

fn open_nofollow(path: &Path) -> io::Result<File> {
    // O_NONBLOCK only matters if a file was swapped for a FIFO after it was listed.
    OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path)
}

fn fingerprint_inner(
    path: &Path,
    cached: impl Fn(&Stat) -> bool,
    between: &mut dyn FnMut(),
) -> std::result::Result<Fingerprint, Failure> {
    let mut file = open_nofollow(path)?;
    let before = stat::fstat(&file)?;
    if !before.is_file() || before.nlink != 1 {
        return Err(Failure::Outside);
    }
    if cached(&before) {
        return Ok(Fingerprint { stat: before, sha256: None });
    }
    let sha256 = sha256_pieces(&mut file, 64 * 1024, between)?;
    let after = stat::fstat(&file)?;
    if before.mtime != after.mtime || before.ctime != after.ctime || before.size != after.size {
        return Err(Failure::Unstable);
    }
    Ok(Fingerprint { stat: before, sha256: Some(sha256) })
}

/// `fingerprint` of one path for the API calls, with the TypeScript errors.
pub(crate) fn fingerprint(path: &Path, cached: impl Fn(&Stat) -> bool, between: &mut dyn FnMut()) -> Result<Fingerprint> {
    fingerprint_inner(path, cached, between).map_err(|failure| match failure {
        Failure::Io(error) => Error::Io(error),
        Failure::Outside => Error::shared(SharedCode::PathOutsideRoot, "Only unlinked regular shared files are available"),
        Failure::Unstable => Error::shared(SharedCode::UnstableSource, "The source changed while being read"),
    })
}

/// `lstat(a/b)` of a path that keeps Node's meaning of a trailing slash.
fn join_root(root: &str, relative: &str) -> String {
    if relative.is_empty() { root.to_owned() } else { format!("{}/{relative}", root.trim_end_matches('/')) }
}

pub(crate) struct Limits {
    pub max_directory_entries: usize,
    pub max_depth: usize,
    pub max_scanned_files: usize,
}

pub(crate) struct Scanner<'a> {
    /// A full pass beside the lock walks a shared table: a new directory copies it.
    pub table: &'a mut Arc<Table>,
    pub root: &'a Root,
    pub root_index: u16,
    pub present: &'a ByPath,
    pub ignored_names: &'a HashSet<String>,
    pub ignore: &'a PathIgnore,
    pub limits: &'a Limits,
    pub around: &'a mut dyn Surroundings,
    pub scan: &'a mut Scan,
    pub work: &'a mut usize,
    pub budget_reported: &'a mut bool,
}

impl Scanner<'_> {
    fn tick(&mut self) {
        *self.work += 1;
        if self.work.is_multiple_of(YIELD_EVERY) {
            self.around.pause(self.table);
        }
    }

    fn limited(&mut self, kind: LimitKind, path: &str) {
        if kind == LimitKind::ScannedFiles {
            if *self.budget_reported {
                return;
            }
            *self.budget_reported = true;
        }
        self.around.limit(&Limit { kind, path: path.to_owned() });
    }

    fn skip_dir(&mut self, relative: &str) {
        self.scan.skipped_dirs.insert((self.root_index, relative.to_owned()));
    }

    fn skip_file(&mut self, relative: &str) {
        self.scan.skipped_files.insert((self.root_index, relative.to_owned()));
    }

    /// `dir` and `name` are the record form of `child`.
    fn observe(&mut self, child: &str, dir: u32, name: &str) -> Result<()> {
        let path = join_root(&self.root.path, child);
        let cached = self.present.get(self.table, dir, name);
        match self.observe_inner(Path::new(&path), cached) {
            Ok(Ok(slot)) => self.scan.entries.push(slot),
            Ok(Err(found)) => {
                let digest = match found.sha256 {
                    Some(sha256) => Digest::Fresh(sha256),
                    None => Digest::Cached(cached.unwrap_or_default()),
                };
                self.scan.entries.push(NEW | self.scan.new.len() as u32);
                self.scan.new.push(Observed { dir, name: name.into(), stat: found.stat, digest });
            }
            Err(Failure::Io(error)) => {
                if stat::absent(&error) || error.raw_os_error() == Some(libc::ELOOP) {
                } else if stat::denied(&error) {
                    self.skip_file(child);
                    self.around.unreadable(&path, stat::code(&error));
                } else {
                    return Err(Error::Io(error));
                }
            }
            Err(Failure::Outside) => {}
            Err(Failure::Unstable) => self.skip_file(child),
        }
        Ok(())
    }

    /// `Ok(slot)`: the file is its record.
    fn observe_inner(&mut self, path: &Path, cached: Option<u32>) -> std::result::Result<std::result::Result<u32, Fingerprint>, Failure> {
        let (table, around) = (&**self.table, &mut *self.around);
        let cached = cached.filter(|&slot| table.has_token(slot));
        if let Some(slot) = cached {
            let current = stat::lstat(path)?;
            if current.nlink == 1 && table.token_matches(slot, &current) {
                return Ok(Ok(slot));
            }
        }
        let cached = |found: &Stat| cached.is_some_and(|slot| table.token_matches(slot, found));
        Ok(Err(fingerprint_inner(path, cached, &mut || around.pause(table))?))
    }

    pub fn walk(&mut self, relative: &str, depth: usize) -> Result<()> {
        let directory = join_root(&self.root.path, relative);
        if depth > self.limits.max_depth {
            self.skip_dir(relative);
            self.limited(LimitKind::Depth, &directory);
            return Ok(());
        }
        if self.scan.entries.len() >= self.limits.max_scanned_files {
            self.skip_dir(relative);
            self.limited(LimitKind::ScannedFiles, &directory);
            return Ok(());
        }
        let listed = (|| -> io::Result<Option<Vec<DirEntry>>> {
            if !relative.is_empty() && !stat::lstat(&directory)?.is_dir() {
                return Ok(None);
            }
            read_dir_sorted(&directory).map(Some)
        })();
        let entries = match listed {
            Ok(Some(entries)) => entries,
            Ok(None) => return Ok(()),
            Err(error) if stat::absent(&error) => return Ok(()),
            Err(error) if stat::denied(&error) => {
                self.skip_dir(relative);
                self.around.unreadable(&directory, stat::code(&error));
                return Ok(());
            }
            Err(error) => return Err(error.into()),
        };
        if !relative.is_empty() {
            self.around.directory(&self.root.id, relative);
        }
        if entries.len() > self.limits.max_directory_entries {
            self.skip_dir(relative);
            self.limited(LimitKind::DirectoryEntries, &directory);
            return Ok(());
        }
        let prefix = if relative.is_empty() { String::new() } else { format!("{relative}/") };
        let dir = Table::dir_id(self.table, self.root_index, &prefix);
        // Files wait in a batch until a subfolder (or the end) so the record order is the TypeScript one.
        let mut batch: Vec<&str> = Vec::new();
        for entry in &entries {
            self.tick();
            // A name that is not UTF-8 cannot be opened again under the text Node would give it.
            let Some(name) = entry.name.to_str() else { continue };
            if !is_ordinary_name(name) || entry.kind.is_symlink() {
                continue;
            }
            if entry.kind.is_dir() {
                let child = format!("{prefix}{name}");
                if self.ignored_names.contains(name) || self.ignore.directory(&self.root.id, &child) {
                    continue;
                }
                self.flush(&mut batch, &prefix, dir)?;
                self.walk(&child, depth + 1)?;
            } else if entry.kind.is_file() {
                if self.scan.entries.len() + batch.len() >= self.limits.max_scanned_files {
                    self.skip_file(&format!("{prefix}{name}"));
                    self.limited(LimitKind::ScannedFiles, &directory);
                    continue;
                }
                batch.push(name);
            }
        }
        self.flush(&mut batch, &prefix, dir)
    }

    fn flush(&mut self, batch: &mut Vec<&str>, prefix: &str, dir: u32) -> Result<()> {
        let mut child = String::from(prefix);
        for name in batch.drain(..) {
            child.truncate(prefix.len());
            child.push_str(name);
            self.observe(&child, dir, name)?;
            self.tick();
        }
        Ok(())
    }

    /// A scoped path: every component a real directory (no symlink), the last one a file or a folder.
    pub fn walk_scope(&mut self, prefix: &str) -> Result<()> {
        let parts: Vec<&str> = prefix.split('/').collect();
        if !is_ordinary_shared_path(prefix) || parts.iter().any(|part| self.ignored_names.contains(*part)) {
            return Ok(());
        }
        let mut current = self.root.path.clone();
        let mut so_far = String::new();
        for (i, part) in parts.iter().enumerate() {
            current = join_root(&current, part);
            if i > 0 {
                so_far.push('/');
            }
            so_far.push_str(part);
            if self.ignore.directory(&self.root.id, &so_far) {
                return Ok(());
            }
            let info = match stat::lstat(&current) {
                Ok(info) => info,
                Err(error) if stat::absent(&error) => return Ok(()),
                Err(error) if stat::denied(&error) => {
                    self.skip_dir(prefix);
                    self.around.unreadable(&current, stat::code(&error));
                    return Ok(());
                }
                Err(error) => return Err(error.into()),
            };
            if info.is_symlink() {
                return Ok(());
            }
            if i < parts.len() - 1 {
                if !info.is_dir() {
                    return Ok(());
                }
                continue;
            }
            if info.is_file() {
                let (folder, name) = Table::split(prefix);
                let dir = Table::dir_id(self.table, self.root_index, folder);
                self.observe(prefix, dir, name)?;
            } else if info.is_dir() {
                self.walk(prefix, parts.len())?;
            }
        }
        Ok(())
    }
}
