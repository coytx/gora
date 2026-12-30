//! Background work of the file manager (`server/file-manager/jobs.ts`): compress, extract and folder sizes, with
//! progress and cancel. Jobs live in memory.
//!
//! Extraction is zip-slip safe: names go through [`safe_entry_path`] and [`validate_name`], entries are written
//! only into a fresh `.gora-extract-*` folder that this code creates, and it creates no links. It is zip-bomb
//! safe: the declared total and the entry count are capped before anything is written.
use crate::control::{Control, DiskGate, Turn};
use crate::drive::{Manager, validate_name};
use crate::error::{Code, Error, Result};
use crate::fsx::{free_bytes, mkdir, now_ms};
use crate::remove::{remove_all, remove_all_with};
use crate::zip::{ZipLimits, ZipWriter, open_entry, read_directory, safe_entry_path};
use gora_files::drive::{Drive, EntryKind, FileEntry, folder_count};
use gora_files::jsutil::{basename, extname};
use gora_files::stat::{lstat, read_dir_sorted};
use serde::Serialize;
use std::collections::HashSet;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// A restricted caller's judgement of a real path.
pub type Allows = Arc<dyn Fn(&str) -> bool + Send + Sync>;

#[derive(Clone, Default)]
pub struct JobAccess {
    /// May the caller read this path (compress)?
    pub may_read: Option<Allows>,
    /// May the caller write here (extract, judged at the entry's final place)?
    pub may_write: Option<Allows>,
}

#[derive(Debug, Clone)]
pub struct JobLimits {
    /// Most bytes one extraction may write (never more than the free space minus 1 GiB).
    pub max_extract_bytes: u64,
    pub max_entries: usize,
    /// Unpacked/packed above this, with more than `bomb_min_bytes` unpacked, is refused.
    pub max_ratio: u64,
    pub bomb_min_bytes: u64,
    /// The free bytes to assume instead of asking the drive.
    pub free_bytes: Option<u64>,
}

impl Default for JobLimits {
    fn default() -> Self {
        Self { max_extract_bytes: 50 << 30, max_entries: 100_000, max_ratio: 200, bomb_min_bytes: 1 << 30, free_bytes: None }
    }
}

/// Counters an archive job fills while it runs.
#[derive(Debug, Clone, Copy, Default)]
pub struct Counts {
    pub total: u64,
    pub files: u64,
    pub skipped: u64,
}

fn extension_free(name: &str) -> &str {
    let ext = extname(name);
    if ext.len() < name.len() { &name[..name.len() - ext.len()] } else { name }
}

fn visible(name: &str) -> bool {
    Drive::visible(name, true)
}

fn readable(path: &Path) -> bool {
    rustix::fs::access(path, rustix::fs::Access::READ_OK).is_ok()
}

/// What one entry of a selection is handed to.
type Visit<'v> = dyn FnMut(&Path, &str, gora_files::stat::Stat, &mut Turn<'_>) -> Result<()> + 'v;

/// The walk of a selection: links, reserved names and what the caller may not read are left out.
struct Walk<'a, 'v> {
    may_read: Option<&'a Allows>,
    visit: &'a mut Visit<'v>,
    max_entries: usize,
    entries: usize,
    total: u64,
    skipped: u64,
    /// The download leaves out what it cannot look at; a job fails on it.
    lenient: bool,
}

impl Walk<'_, '_> {
    fn walk(&mut self, abs: &Path, name: &str, turn: &mut Turn<'_>) -> Result<()> {
        turn.work(1)?;
        if self.entries >= self.max_entries {
            return Err(Error::refused(Code::TooLarge, "srvFiles.jobs.tooManyForArchive"));
        }
        let info = match lstat(abs) {
            Ok(info) => info,
            Err(_) if self.lenient => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        if info.is_symlink() {
            return Ok(());
        }
        // Outside a restricted caller's scope (or sensitive there): left out, folder and all.
        if self.may_read.is_some_and(|may| !abs.to_str().is_some_and(|abs| may(abs))) {
            self.skipped += 1;
            return Ok(());
        }
        if info.is_file() {
            // An unreadable file is left out rather than breaking the archive halfway.
            if !readable(abs) {
                self.skipped += 1;
                return Ok(());
            }
            self.total += info.size.max(0) as u64;
            self.entries += 1;
            return (self.visit)(abs, name, info, turn);
        }
        if !info.is_dir() {
            return Ok(());
        }
        self.entries += 1;
        (self.visit)(abs, name, info, turn)?;
        for entry in read_dir_sorted(abs).unwrap_or_default() {
            // Staging names and reserved names (secrets, databases, keys) never go into an archive.
            let Some(child) = entry.name.to_str() else { continue };
            if entry.kind.is_symlink() || !visible(child) {
                continue;
            }
            self.walk(&abs.join(child), &format!("{name}/{child}"), turn)?;
        }
        Ok(())
    }

    fn selection(&mut self, selection: &[String], turn: &mut Turn<'_>) -> Result<()> {
        for (abs, top) in selection.iter().zip(top_names(selection)) {
            self.walk(Path::new(abs), &top, turn)?;
        }
        Ok(())
    }
}

/// The top names of a selection: two items with the same name (from different folders) get numbered.
pub fn top_names(paths: &[String]) -> Vec<String> {
    let mut tops = HashSet::new();
    paths
        .iter()
        .map(|abs| {
            let base = basename(abs);
            let mut top = base.to_owned();
            let ext = extname(abs);
            for n in 2.. {
                if !tops.contains(&top) {
                    break;
                }
                let stem = if ext.len() < base.len() { &base[..base.len() - ext.len()] } else { base };
                top = format!("{stem} ({n}){ext}");
            }
            tops.insert(top.clone());
            top
        })
        .collect()
}

fn mtime(info: &gora_files::stat::Stat) -> f64 {
    info.mtime.ms()
}

type Zip<W> = ZipWriter<BufWriter<W>>;

fn zip_writer<W: Write>(sink: W) -> Zip<W> {
    ZipWriter::new(BufWriter::with_capacity(256 * 1024, sink), 6)
}

/// One entry into the archive; true when it was a file.
fn add_item<W: Write>(zip: &mut Zip<W>, abs: &Path, name: &str, info: &gora_files::stat::Stat, turn: &mut Turn<'_>) -> Result<bool> {
    turn.step()?;
    if info.is_dir() {
        zip.add_directory(name, mtime(info))?;
        return Ok(false);
    }
    let control = turn.control().clone();
    let mut source = File::open(abs)?;
    zip.add_file(name, &mut source, info.size.max(0) as u64, mtime(info), info.mode & 0o777, &mut |bytes| {
        control.add_bytes(bytes);
        turn.work(8)
    })?;
    Ok(true)
}

/// Streams a zip of the located items into `sink` (the download route `/files/zip`) while walking them; there is
/// no entry limit.
pub fn stream_zip(sink: impl Write, items: &[String], may_read: Option<&Allows>, control: &Control) -> Result<()> {
    let mut zip = zip_writer(sink);
    let mut turn = control.turn()?;
    let mut visit = |abs: &Path, name: &str, info: gora_files::stat::Stat, turn: &mut Turn<'_>| {
        add_item(&mut zip, abs, name, &info, turn).map(drop)
    };
    Walk { may_read, visit: &mut visit, max_entries: usize::MAX, entries: 0, total: 0, skipped: 0, lenient: true }
        .selection(items, &mut turn)?;
    zip.finish()?;
    Ok(())
}

/// A validated compression, ready to run.
pub struct Compression {
    /// Drive folder the archive goes into, and its wanted name.
    pub dir: String,
    pub name: String,
    paths: Vec<String>,
}

/// Checks a compress request; `archive_name` is the interface language's «Архив».
pub fn plan_compress(manager: &Manager, paths: &[String], dir: Option<&str>, name: Option<&str>, archive_name: &str) -> Result<Compression> {
    let Some(first_path) = paths.first() else { return Err(Error::refused(Code::NotFound, "srvFiles.jobs.nothingToArchive")) };
    let (first, kind) = manager.drive().locate(first_path)?;
    let dir = dir.map_or_else(|| crate::drive::parent_of(first_path), str::to_owned);
    if dir.is_empty() {
        return Err(Error::refused(Code::OutsideRoot, "srvFiles.jobs.pickArchiveFolder"));
    }
    let fallback = if paths.len() == 1 {
        let base = basename(&first.abs);
        format!("{}.zip", if kind == EntryKind::Dir { base } else { extension_free(base) })
    } else {
        format!("{archive_name}.zip")
    };
    let wanted = name.map(gora_files::jsutil::js_trim).filter(|n| !n.is_empty());
    let mut name = validate_name(wanted.unwrap_or(&fallback))?;
    if !name.to_ascii_lowercase().ends_with(".zip") {
        name = validate_name(&format!("{name}.zip"))?;
    }
    Ok(Compression { dir, name, paths: paths.to_vec() })
}

pub fn run_compress(
    manager: &Manager,
    plan: &Compression,
    access: &JobAccess,
    limits: &JobLimits,
    counts: &Mutex<Counts>,
    control: &Control,
) -> Result<FileEntry> {
    let mut selection = Vec::new();
    for path in &plan.paths {
        selection.push(manager.drive().locate(path)?.0.abs);
    }
    let mut turn = control.turn()?;
    let mut items = Vec::new();
    let mut visit = |abs: &Path, name: &str, info: gora_files::stat::Stat, _: &mut Turn<'_>| {
        items.push((abs.to_owned(), name.to_owned(), info));
        Ok(())
    };
    let may_read = access.may_read.as_ref();
    let mut walk = Walk { may_read, visit: &mut visit, max_entries: limits.max_entries, entries: 0, total: 0, skipped: 0, lenient: false };
    let walked = walk.selection(&selection, &mut turn);
    let (total, skipped) = (walk.total, walk.skipped);
    {
        let mut counts = counts.lock().unwrap_or_else(PoisonError::into_inner);
        (counts.total, counts.skipped) = (total, skipped);
    }
    walked?;
    manager.publish_file(&plan.dir, &plan.name, |stage| {
        let out = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(stage)?;
        let mut zip = zip_writer(out);
        for (abs, name, info) in &items {
            if add_item(&mut zip, abs, name, info, &mut turn)? {
                counts.lock().unwrap_or_else(PoisonError::into_inner).files += 1;
            }
        }
        zip.finish()?;
        Ok(())
    })
}

/// A validated extraction.
pub struct Extraction {
    pub archive: String,
    pub archive_path: String,
    pub dir: String,
    dir_abs: String,
}

pub fn plan_extract(manager: &Manager, path: &str, dir: Option<&str>) -> Result<Extraction> {
    let (archive, kind) = manager.drive().locate(path)?;
    if kind != EntryKind::File {
        return Err(Error::refused(Code::NotAFile, "srvFiles.jobs.notArchive"));
    }
    if !archive.abs.to_ascii_lowercase().ends_with(".zip") {
        return Err(Error::refused(Code::NotAFile, "srvFiles.jobs.zipOnly"));
    }
    let dir = dir.map_or_else(|| crate::drive::parent_of(path), str::to_owned);
    let (target, kind) = manager.drive().locate(&dir)?;
    if kind != EntryKind::Dir {
        return Err(Error::refused(Code::NotADirectory, "srvFiles.notFolder"));
    }
    Ok(Extraction { archive_path: path.trim_matches('/').to_owned(), archive: archive.abs, dir, dir_abs: target.abs })
}

fn extract_into(
    archive: &Path,
    stage: &Path,
    limits: &JobLimits,
    counts: &Mutex<Counts>,
    turn: &mut Turn<'_>,
) -> Result<()> {
    let control = turn.control().clone();
    let entries = read_directory(archive, ZipLimits { max_entries: limits.max_entries as u64, ..ZipLimits::default() })?;
    let archive_size = lstat(archive)?.size.max(0) as u64;
    let declared = entries.iter().filter(|e| !e.directory).fold(0u64, |sum, e| sum.saturating_add(e.size));
    let free = match limits.free_bytes {
        Some(free) => free,
        None => free_bytes(stage)?,
    };
    // Below 1 GiB free the limit is negative, and nothing fits, not even an empty total.
    if i128::from(declared) > i128::from(limits.max_extract_bytes).min(i128::from(free) - (1 << 30)) {
        return Err(Error::refused(Code::TooLarge, "srvFiles.jobs.wontFit"));
    }
    if declared > limits.bomb_min_bytes && declared > archive_size.max(1).saturating_mul(limits.max_ratio) {
        return Err(Error::refused(Code::TooLarge, "srvFiles.jobs.suspiciousRatio"));
    }
    counts.lock().unwrap_or_else(PoisonError::into_inner).total = declared;
    // Only folders this job created exist under the stage: no link can redirect a path.
    let mut made: HashSet<String> = HashSet::from([String::new()]);
    let ensure_dir = |made: &mut HashSet<String>, parts: &[String]| -> Result<()> {
        let mut rel = String::new();
        for part in parts {
            if !rel.is_empty() {
                rel.push('/');
            }
            rel.push_str(part);
            if made.contains(&rel) {
                continue;
            }
            let abs = stage.join(&rel);
            match mkdir(&abs, 0o755) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
            if !lstat(&abs)?.is_dir() {
                return Err(Error::Other("not a directory".into()));
            }
            made.insert(rel.clone());
        }
        Ok(())
    };
    let skip = || counts.lock().unwrap_or_else(PoisonError::into_inner).skipped += 1;
    for entry in &entries {
        turn.step()?;
        let names = safe_entry_path(&entry.name).and_then(|parts| parts.iter().map(|p| validate_name(p).ok()).collect::<Option<Vec<_>>>());
        let unusable = !entry.directory && (entry.encrypted || (entry.method != 0 && entry.method != 8));
        let Some(names) = names.filter(|_| !entry.symlink && !unusable) else {
            skip();
            continue;
        };
        let outcome = (|| -> Result<bool> {
            if entry.directory {
                ensure_dir(&mut made, &names)?;
                return Ok(true);
            }
            ensure_dir(&mut made, &names[..names.len() - 1])?;
            let rel = names.join("/");
            if made.contains(&rel) {
                return Ok(false);
            }
            let target = stage.join(&rel);
            let mode = if entry.mode.is_some_and(|mode| mode & 0o100 != 0) { 0o755 } else { 0o644 };
            let data = open_entry(archive, entry)?;
            // A second entry with the same name never overwrites the first.
            let mut out = std::fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(&target)?;
            data.copy_to(&mut out, &mut |bytes| {
                control.add_bytes(bytes);
                turn.work(8)
            })?;
            let modified = if entry.mtime_ms >= 0.0 {
                UNIX_EPOCH + Duration::from_millis(entry.mtime_ms as u64)
            } else {
                UNIX_EPOCH - Duration::from_millis((-entry.mtime_ms) as u64)
            };
            let _ = out.set_times(std::fs::FileTimes::new().set_accessed(SystemTime::now()).set_modified(modified));
            made.insert(rel);
            counts.lock().unwrap_or_else(PoisonError::into_inner).files += 1;
            Ok(true)
        })();
        match outcome {
            Ok(true) => {}
            Ok(false) => skip(),
            Err(error) => {
                control.check()?;
                if error.code() == Some(Code::ZipFormat) || error.errno() == Some(libc::ENOSPC) {
                    return Err(error);
                }
                skip();
            }
        }
    }
    Ok(())
}

/// Files under a staged entry (1 for a file), for the counters when it is dropped.
fn count_staged(abs: &Path) -> u64 {
    if !lstat(abs).is_ok_and(|info| info.is_dir()) {
        return 1;
    }
    read_dir_sorted(abs)
        .unwrap_or_default()
        .iter()
        .map(|entry| if entry.kind.is_dir() { count_staged(&abs.join(&entry.name)) } else { 1 })
        .sum()
}

/// Removes every staged entry whose final path the caller may not write.
fn prune_staged(stage: &Path, final_dir: &str, may_write: &Allows, counts: &Mutex<Counts>, turn: &mut Turn<'_>) -> Result<()> {
    for entry in read_dir_sorted(stage)? {
        let staged = stage.join(&entry.name);
        let wanted = format!("{final_dir}/{}", entry.name.to_string_lossy());
        if !may_write(&wanted) {
            let files = count_staged(&staged);
            remove_all_with(&staged, turn)?;
            let mut counts = counts.lock().unwrap_or_else(PoisonError::into_inner);
            counts.files = counts.files.saturating_sub(files);
            counts.skipped += files.max(1);
            continue;
        }
        if entry.kind.is_dir() {
            prune_staged(&staged, &wanted, may_write, counts, turn)?;
        }
    }
    Ok(())
}

/// Removes a staging folder whatever happened.
struct Staging(PathBuf);

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = remove_all(&self.0, &Control::new());
    }
}

pub fn run_extract(
    manager: &Manager,
    plan: &Extraction,
    access: &JobAccess,
    limits: &JobLimits,
    archive_name: &str,
    counts: &Mutex<Counts>,
    control: &Control,
) -> Result<FileEntry> {
    let stage_of = || format!("{}/.gora-extract-{}", plan.dir_abs, uuid::Uuid::new_v4());
    let stage = stage_of();
    mkdir(&stage, 0o755)?;
    let _cleanup = Staging(PathBuf::from(&stage));
    let mut turn = control.turn()?;
    extract_into(Path::new(&plan.archive), Path::new(&stage), limits, counts, &mut turn)?;
    let top = read_dir_sorted(&stage)?;
    let single = match top.as_slice() {
        [only] => only.name.to_str().filter(|name| lstat(format!("{stage}/{name}")).is_ok_and(|info| info.is_dir())),
        _ => None,
    };
    let published = match single {
        Some(name) => name.to_owned(),
        None => {
            let stem = extension_free(basename(&plan.archive));
            if stem.is_empty() { archive_name.to_owned() } else { stem.to_owned() }
        }
    };
    if let Some(may_write) = &access.may_write {
        // Judged at the final place (the wanted name; a numbered one only differs by « (n)»).
        let final_dir = format!("{}/{published}", plan.dir_abs);
        if !may_write(&final_dir) {
            return Err(Error::refused(Code::OutsideRoot, "srvFiles.jobs.notAllowedHere"));
        }
        let root = single.map_or_else(|| stage.clone(), |name| format!("{stage}/{name}"));
        prune_staged(Path::new(&root), &final_dir, may_write, counts, &mut turn)?;
    }
    if let Some(name) = single {
        let inner = stage_of();
        std::fs::rename(format!("{stage}/{name}"), &inner)?;
        let published = manager.publish_directory(&plan.dir, &inner, name);
        if published.is_err() {
            remove_all(Path::new(&inner), &Control::new())?;
        }
        return published;
    }
    manager.publish_directory(&plan.dir, &stage, &published)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum JobKind {
    Compress,
    Extract,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum JobState {
    Running,
    Done,
    Failed,
    Cancelled,
}

/// Why a job failed: the i18n key and parameters of its message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct JobError {
    pub key: &'static str,
    pub params: Vec<(&'static str, String)>,
}

pub fn job_error(error: &Error) -> JobError {
    let key = match error {
        Error::Refused { key, params, .. } => return JobError { key, params: params.clone() },
        _ if error.errno() == Some(libc::ENOSPC) => "srvFiles.jobs.noSpace",
        _ if matches!(error.errno(), Some(libc::EACCES | libc::EPERM)) => "srvFiles.jobs.noPermission",
        _ => "srvFiles.jobs.operationFailed",
    };
    JobError { key, params: Vec::new() }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileJob {
    pub id: String,
    pub kind: JobKind,
    pub state: JobState,
    pub title: String,
    /// Bytes processed / expected.
    pub done: u64,
    pub total: u64,
    pub files: u64,
    pub skipped: u64,
    pub result: Option<FileEntry>,
    pub error: Option<JobError>,
    pub sources: Vec<String>,
    pub target: String,
    pub started_at: i64,
    pub finished_at: Option<i64>,
}

struct Running {
    job: Mutex<FileJob>,
    counts: Mutex<Counts>,
    control: Control,
}

impl Running {
    fn view(&self) -> FileJob {
        let mut job = self.job.lock().unwrap_or_else(PoisonError::into_inner).clone();
        let counts = *self.counts.lock().unwrap_or_else(PoisonError::into_inner);
        (job.done, job.total, job.files, job.skipped) = (self.control.bytes(), counts.total, counts.files, counts.skipped);
        job
    }

    fn finished(&self) -> bool {
        self.job.lock().unwrap_or_else(PoisonError::into_inner).state != JobState::Running
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SizeState {
    Running,
    Done,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSize {
    pub path: String,
    pub state: SizeState,
    pub size: i64,
    pub files: u64,
    pub dirs: u64,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub error: Option<String>,
}

pub struct FileJobs {
    manager: Arc<Manager>,
    limits: JobLimits,
    gate: Arc<DiskGate>,
    jobs: Mutex<Vec<Arc<Running>>>,
    /// Oldest first, as the `Map` of the TypeScript.
    sizes: Mutex<Vec<Arc<Mutex<FolderSize>>>>,
}

impl FileJobs {
    pub fn new(manager: Arc<Manager>, limits: JobLimits, gate: Arc<DiskGate>) -> Self {
        Self { manager, limits, gate, jobs: Mutex::default(), sizes: Mutex::default() }
    }

    fn start(
        &self,
        kind: JobKind,
        title: String,
        sources: Vec<String>,
        target: String,
        run: impl FnOnce(&Running) -> Result<FileEntry> + Send + 'static,
    ) -> FileJob {
        let running = Arc::new(Running {
            job: Mutex::new(FileJob {
                id: uuid::Uuid::new_v4().to_string(),
                kind,
                state: JobState::Running,
                title,
                done: 0,
                total: 0,
                files: 0,
                skipped: 0,
                result: None,
                error: None,
                sources,
                target,
                started_at: now_ms(),
                finished_at: None,
            }),
            counts: Mutex::default(),
            control: Control::gated(self.gate.clone()),
        });
        {
            let mut jobs = self.jobs.lock().unwrap_or_else(PoisonError::into_inner);
            jobs.push(running.clone());
            // Finished jobs are kept for the panel; only the latest 50.
            let mut excess = jobs.iter().filter(|j| j.finished()).count().saturating_sub(50);
            jobs.retain(|job| {
                let old = excess > 0 && job.finished();
                excess -= usize::from(old);
                !old
            });
        }
        let view = running.view();
        std::thread::spawn(move || {
            let result = run(&running);
            let mut job = running.job.lock().unwrap_or_else(PoisonError::into_inner);
            match result {
                Ok(entry) => {
                    job.result = Some(entry);
                    job.state = JobState::Done;
                }
                Err(_) if running.control.is_cancelled() => job.state = JobState::Cancelled,
                Err(error) => {
                    job.state = JobState::Failed;
                    job.error = Some(job_error(&error));
                }
            }
            job.finished_at = Some(now_ms());
        });
        view
    }

    pub fn compress(
        &self,
        paths: &[String],
        dir: Option<&str>,
        name: Option<&str>,
        access: JobAccess,
        archive_name: &str,
    ) -> Result<FileJob> {
        let plan = plan_compress(&self.manager, paths, dir, name, archive_name)?;
        let (manager, limits) = (self.manager.clone(), self.limits.clone());
        Ok(self.start(JobKind::Compress, plan.name.clone(), paths.to_vec(), plan.dir.clone(), move |running| {
            run_compress(&manager, &plan, &access, &limits, &running.counts, &running.control)
        }))
    }

    pub fn extract(&self, path: &str, dir: Option<&str>, access: JobAccess, archive_name: &str) -> Result<FileJob> {
        let plan = plan_extract(&self.manager, path, dir)?;
        let (manager, limits, archive_name) = (self.manager.clone(), self.limits.clone(), archive_name.to_owned());
        let title = basename(&plan.archive).to_owned();
        Ok(self.start(JobKind::Extract, title, vec![plan.archive_path.clone()], plan.dir.clone(), move |running| {
            run_extract(&manager, &plan, &access, &limits, &archive_name, &running.counts, &running.control)
        }))
    }

    /// Newest first.
    pub fn list(&self) -> Vec<FileJob> {
        let mut jobs: Vec<FileJob> = self.jobs.lock().unwrap_or_else(PoisonError::into_inner).iter().map(|j| j.view()).collect();
        jobs.sort_by_key(|job| std::cmp::Reverse(job.started_at));
        jobs
    }

    fn find(&self, id: &str) -> Option<Arc<Running>> {
        let jobs = self.jobs.lock().unwrap_or_else(PoisonError::into_inner);
        jobs.iter().find(|j| j.job.lock().unwrap_or_else(PoisonError::into_inner).id == id).cloned()
    }

    pub fn get(&self, id: &str) -> Option<FileJob> {
        self.find(id).map(|job| job.view())
    }

    pub fn cancel(&self, id: &str) -> bool {
        match self.find(id) {
            Some(job) if !job.finished() => {
                job.control.cancel();
                true
            }
            _ => false,
        }
    }

    /// A folder's total size, counted in the background and kept 10 minutes; `refresh` counts again.
    pub fn du(&self, path: &str, refresh: bool) -> Result<FolderSize> {
        let (located, kind) = self.manager.drive().locate(path)?;
        let key = path.trim_matches('/').to_owned();
        let mut sizes = self.sizes.lock().unwrap_or_else(PoisonError::into_inner);
        let position = sizes.iter().position(|s| s.lock().unwrap_or_else(PoisonError::into_inner).path == key);
        if let Some(at) = position {
            let cached = sizes[at].lock().unwrap_or_else(PoisonError::into_inner).clone();
            let fresh = !refresh && now_ms() - cached.finished_at.unwrap_or(0) < 10 * 60_000;
            if cached.state == SizeState::Running || fresh {
                return Ok(cached);
            }
        }
        let now = now_ms();
        let mut record =
            FolderSize { path: key, state: SizeState::Running, size: 0, files: 0, dirs: 0, started_at: now, finished_at: None, error: None };
        if kind == EntryKind::File {
            (record.size, record.files) = (lstat(&located.abs)?.size, 1);
            (record.state, record.finished_at) = (SizeState::Done, Some(now));
            return Ok(record);
        }
        let shared = Arc::new(Mutex::new(record.clone()));
        match position {
            Some(at) => sizes[at] = shared.clone(),
            None => sizes.push(shared.clone()),
        }
        if sizes.len() > 500 {
            sizes.remove(0);
        }
        let control = Control::gated(self.gate.clone());
        std::thread::spawn(move || measure(Path::new(&located.abs), &shared, &control));
        Ok(record)
    }
}

/// The `du` walk, publishing its progress every 1000 entries.
fn measure(abs: &Path, record: &Mutex<FolderSize>, control: &Control) {
    let Ok(mut turn) = control.turn() else { return };
    let publish = |count: &gora_files::drive::FolderCount| {
        let mut record = record.lock().unwrap_or_else(PoisonError::into_inner);
        (record.size, record.files, record.dirs) = (count.size, count.files, count.dirs);
    };
    let count = folder_count(abs, &mut |count| {
        publish(count);
        turn.work(1000).is_ok()
    });
    publish(&count);
    let mut record = record.lock().unwrap_or_else(PoisonError::into_inner);
    record.state = SizeState::Done;
    record.finished_at = Some(now_ms());
}
