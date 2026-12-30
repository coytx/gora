//! The read side of the owner's file manager (`server/file-manager/core.ts`): a path is `<rootId>/<relative>`,
//! confined to the shared roots; listings, details, previews and search. Nothing here writes, apart from creating
//! a missing root folder as the TypeScript did.
mod kinds;
mod search;
mod sizes;
mod sort;

pub use kinds::{DEFAULT_MIME, FileCategory, file_category, file_version, mime_from_name, permission_string};
pub use search::SearchInput;
pub use sizes::{FolderCount, folder_count, size_of};
pub use sort::{compare_names, sort_entries};

use crate::catalog::NameCatalog;
use crate::hash::sha256_hex;
use crate::jsutil::{basename, inside, js_round, normalize};
use crate::rules::is_ordinary_shared_path;
use crate::stat::{self, Stat, read_dir_sorted};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

/// Largest file the text editor opens and saves.
pub const MAX_TEXT_BYTES: i64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DriveCode {
    NotFound,
    OutsideRoot,
    NotADirectory,
    NotAFile,
    TooLarge,
}

impl DriveCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotFound => "NOT_FOUND",
            Self::OutsideRoot => "OUTSIDE_ROOT",
            Self::NotADirectory => "NOT_A_DIRECTORY",
            Self::NotAFile => "NOT_A_FILE",
            Self::TooLarge => "TOO_LARGE",
        }
    }
}

#[derive(Debug)]
pub enum DriveError {
    /// A `FileManagerError`: `key` is the i18n message the caller renders in the interface language.
    Refused { code: DriveCode, key: &'static str },
    Io(io::Error),
    Catalog(String),
}

impl DriveError {
    fn refused(code: DriveCode, key: &'static str) -> Self {
        Self::Refused { code, key }
    }
    fn catalog(error: crate::record::Error) -> Self {
        Self::Catalog(error.to_string())
    }
}

impl std::fmt::Display for DriveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused { code, key } => write!(f, "{}: {key}", code.as_str()),
            Self::Io(error) => write!(f, "{}: {error}", stat::code(error)),
            Self::Catalog(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for DriveError {}

impl From<io::Error> for DriveError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

pub type Result<T> = std::result::Result<T, DriveError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    Dir,
    File,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortKey {
    #[default]
    Name,
    Mtime,
    Size,
    Kind,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FileLink {
    pub target: String,
    /// `<rootId>/<relative>` of the target when it is inside a drive root.
    pub path: Option<String>,
    pub broken: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub kind: EntryKind,
    pub size: i64,
    pub mtime_ms: i64,
    pub mime: Option<&'static str>,
    pub mode: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<FileLink>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub read_only: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDetails {
    #[serde(flatten)]
    pub entry: FileEntry,
    pub permissions: String,
    pub uid: u32,
    pub gid: u32,
    pub owner: Option<String>,
    pub group: Option<String>,
    pub created_ms: Option<i64>,
    pub changed_ms: i64,
    pub item_count: Option<usize>,
    pub category: FileCategory,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListInput {
    pub path: String,
    pub sort: SortKey,
    #[serde(rename = "direction", deserialize_with = "descending")]
    pub descending: bool,
    pub show_hidden: bool,
    pub links: bool,
    pub offset: usize,
    pub limit: Option<usize>,
}

fn descending<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<bool, D::Error> {
    Ok(Option::<String>::deserialize(deserializer)?.as_deref() == Some("desc"))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub path: String,
    pub entries: Vec<FileEntry>,
    pub total: usize,
    pub offset: usize,
    pub has_more: bool,
}

/// A confined item: its absolute path (real when it exists).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub root_id: String,
    pub rel: String,
    pub abs: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OpenFile {
    pub abs: String,
    pub size: i64,
    /// Unrounded, the double Node reports.
    pub mtime_ms: f64,
    pub mime: &'static str,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextPreview {
    pub path: String,
    pub name: String,
    pub text: String,
    pub truncated: bool,
    pub binary: bool,
    pub size: i64,
    pub mtime_ms: i64,
    /// sha256 of the bytes when the whole file was read and is text.
    pub revision: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub path: String,
    pub name: String,
    pub text: String,
    pub revision: String,
    pub mtime_ms: i64,
    pub size: i64,
}

/// Absolute paths not to list right now (pre-save copies awaiting cleanup).
pub type HiddenPaths = Box<dyn Fn(&str) -> bool + Send + Sync>;

pub struct DriveOptions {
    pub files_root: String,
    /// Root ids, in the order search visits them.
    pub roots: Vec<String>,
    /// Directory names skipped by search.
    pub ignored_directory_names: Vec<String>,
    pub catalog: Option<Arc<dyn NameCatalog>>,
    pub hidden_paths: Option<HiddenPaths>,
}

pub struct Drive {
    roots: Vec<(String, String)>,
    ignored: HashSet<String>,
    catalog: Option<Arc<dyn NameCatalog>>,
    hidden_paths: Option<HiddenPaths>,
    real_roots: Mutex<HashMap<String, String>>,
}

fn clean(path: &str) -> &str {
    path.trim_matches('/')
}

fn join_drive(dir: &str, name: &str) -> String {
    let dir = clean(dir);
    if dir.is_empty() { name.to_owned() } else { format!("{dir}/{name}") }
}

fn reserved_part(rel: &str) -> bool {
    rel.split('/').any(|part| part.starts_with(".gora-"))
}

fn real_path(path: &str) -> io::Result<String> {
    Ok(std::fs::canonicalize(path)?.to_string_lossy().into_owned())
}

/// `relative(base, real)` for a path known to be inside.
fn below<'a>(base: &str, real: &'a str) -> &'a str {
    real.strip_prefix(base.trim_end_matches('/')).unwrap_or(real).trim_start_matches('/')
}

/// uid/gid → name from /etc/passwd and /etc/group, read once.
fn accounts() -> &'static (HashMap<u64, String>, HashMap<u64, String>) {
    static ACCOUNTS: OnceLock<(HashMap<u64, String>, HashMap<u64, String>)> = OnceLock::new();
    ACCOUNTS.get_or_init(|| {
        let parse = |file: &str| {
            let text = std::fs::read(file).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
            text.split('\n')
                .filter_map(|line| {
                    let mut fields = line.split(':');
                    let (name, id) = (fields.next()?, fields.nth(1)?);
                    let numeric = !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit());
                    (!name.is_empty() && numeric).then(|| id.parse().ok().map(|id| (id, name.to_owned()))).flatten()
                })
                .collect()
        };
        (parse("/etc/passwd"), parse("/etc/group"))
    })
}

impl Drive {
    pub fn new(options: DriveOptions) -> Self {
        Self {
            roots: options.roots.into_iter().map(|id| {
                let path = crate::jsutil::join(&[&options.files_root, &id]);
                (id, path)
            }).collect(),
            ignored: options.ignored_directory_names.into_iter().collect(),
            catalog: options.catalog,
            hidden_paths: options.hidden_paths,
            real_roots: Mutex::new(HashMap::new()),
        }
    }

    pub fn root_ids(&self) -> impl Iterator<Item = &str> {
        self.roots.iter().map(|(id, _)| id.as_str())
    }

    fn root_path(&self, id: &str) -> Option<&str> {
        self.roots.iter().find(|(root, _)| root == id).map(|(_, path)| path.as_str())
    }

    fn split(&self, path: &str) -> Result<(String, String)> {
        let path = clean(path);
        let (root, rel) = path.split_once('/').unwrap_or((path, ""));
        if self.root_path(root).is_none() {
            return Err(DriveError::refused(DriveCode::OutsideRoot, "srvFiles.noSuchRoot"));
        }
        Ok((root.to_owned(), rel.to_owned()))
    }

    fn root_real(&self, id: &str, path: &str) -> io::Result<String> {
        let mut cache = self.real_roots.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(real) = cache.get(id) {
            return Ok(real.clone());
        }
        std::fs::create_dir_all(path)?;
        let real = real_path(path)?;
        cache.insert(id.to_owned(), real.clone());
        Ok(real)
    }

    /// Absolute paths of the roots (for disk usage and content search).
    pub fn root_paths(&self) -> Result<Vec<(String, String)>> {
        self.roots.iter().map(|(id, path)| Ok((id.clone(), self.root_real(id, path)?))).collect()
    }

    /// Absolute path of an existing (or, without `must_exist`, a future) item, confined to its root.
    pub fn resolve(&self, path: &str, must_exist: bool) -> Result<Resolved> {
        let (root_id, rel) = self.split(path)?;
        let root = self.root_path(&root_id).unwrap_or_default().to_owned();
        std::fs::create_dir_all(&root)?;
        let root_real = real_path(&root)?;
        let unavailable = || DriveError::refused(DriveCode::OutsideRoot, "srvFiles.pathUnavailable");
        if !rel.is_empty() && (!is_ordinary_shared_path(&rel) || reserved_part(&rel)) {
            return Err(unavailable());
        }
        let mut current = root;
        let parts: Vec<&str> = if rel.is_empty() { Vec::new() } else { rel.split('/').collect() };
        for (i, part) in parts.iter().enumerate() {
            current.push('/');
            current.push_str(part);
            match stat::lstat(&current) {
                Ok(info) if info.is_symlink() => {
                    return Err(DriveError::refused(DriveCode::OutsideRoot, "srvFiles.symlinksUnsupported"));
                }
                Ok(_) => {}
                Err(error) if !stat::absent(&error) => return Err(error.into()),
                Err(_) if must_exist || i < parts.len() - 1 => {
                    return Err(DriveError::refused(DriveCode::NotFound, "srvFiles.notFound"));
                }
                Err(_) => return Ok(Resolved { root_id, rel, abs: current }),
            }
        }
        let real = real_path(&current)?;
        if !inside(&root_real, &real) {
            return Err(DriveError::refused(DriveCode::OutsideRoot, "srvFiles.pathOutside"));
        }
        Ok(Resolved { root_id, rel, abs: real })
    }

    pub fn require_dir(&self, path: &str) -> Result<Resolved> {
        let target = self.resolve(path, true)?;
        if !stat::stat(&target.abs)?.is_dir() {
            return Err(DriveError::refused(DriveCode::NotADirectory, "srvFiles.notFolder"));
        }
        Ok(target)
    }

    fn entry_from(path: &str, abs: &str, info: &Stat) -> Option<FileEntry> {
        if info.is_symlink() || (!info.is_file() && !info.is_dir()) {
            return None;
        }
        let name = basename(abs).to_owned();
        let file = info.is_file();
        Some(FileEntry {
            mime: file.then(|| mime_from_name(&name)),
            name,
            path: clean(path).to_owned(),
            kind: if file { EntryKind::File } else { EntryKind::Dir },
            size: if file { info.size } else { 0 },
            mtime_ms: js_round(info.mtime.ms()) as i64,
            mode: info.mode & 0o7777,
            link: None,
            read_only: false,
        })
    }

    pub(crate) fn entry_of(&self, path: &str, abs: &str) -> Result<Option<FileEntry>> {
        match stat::lstat(abs) {
            Ok(info) => Ok(Self::entry_from(path, abs, &info)),
            Err(error) if stat::absent(&error) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    /// A symbolic link as a read-only entry; its target is resolved, never walked through.
    fn link_entry_of(&self, path: &str, abs: &str) -> Result<Option<FileEntry>> {
        let info = match stat::lstat(abs) {
            Ok(info) => info,
            Err(error) if stat::absent(&error) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        if !info.is_symlink() {
            return self.entry_of(path, abs);
        }
        let name = basename(abs).to_owned();
        let target = std::fs::read_link(abs).map(|t| t.to_string_lossy().into_owned()).unwrap_or_default();
        let real = real_path(abs).ok();
        let (mut resolved, mut kind, mut size, mut mtime) = (None, EntryKind::File, 0, info.mtime.ms());
        if let Some(real) = &real {
            for (id, root) in &self.roots {
                let base = self.root_real(id, root)?;
                if !inside(&base, real) {
                    continue;
                }
                let rel = below(&base, real);
                if rel.is_empty() || (is_ordinary_shared_path(rel) && !reserved_part(rel)) {
                    resolved = Some(if rel.is_empty() { id.clone() } else { format!("{id}/{rel}") });
                }
                break;
            }
            if resolved.is_some() {
                match stat::stat(real) {
                    Ok(found) => {
                        if found.is_dir() {
                            kind = EntryKind::Dir;
                        } else if found.is_file() {
                            size = found.size;
                        } else {
                            resolved = None;
                        }
                        mtime = found.mtime.ms();
                    }
                    Err(_) => resolved = None,
                }
            }
        }
        Ok(Some(FileEntry {
            mime: (kind == EntryKind::File).then(|| mime_from_name(&name)),
            name,
            path: clean(path).to_owned(),
            kind,
            size,
            mtime_ms: js_round(mtime) as i64,
            mode: info.mode & 0o7777,
            link: Some(FileLink { target, path: resolved, broken: real.is_none() }),
            read_only: true,
        }))
    }

    fn hidden(&self, abs: &str) -> bool {
        self.hidden_paths.as_ref().is_some_and(|hidden| hidden(abs))
    }

    /// Is the name visible in listings?
    pub fn visible(name: &str, show_hidden: bool) -> bool {
        !name.starts_with(".gora-") && is_ordinary_shared_path(name) && (show_hidden || !name.starts_with('.'))
    }

    /// The drive path of a REAL absolute path, or `None` outside every root or under a name the drive does not serve.
    pub fn drive_path_of(&self, abs: &str) -> Result<Option<String>> {
        let abs = normalize(abs);
        for (id, root) in &self.roots {
            let base = self.root_real(id, root)?;
            if !inside(&base, &abs) {
                continue;
            }
            let rel = below(&base, &abs).trim_end_matches('/');
            if rel.is_empty() {
                return Ok(Some(id.clone()));
            }
            return Ok((is_ordinary_shared_path(rel) && !reserved_part(rel)).then(|| format!("{id}/{rel}")));
        }
        Ok(None)
    }

    /// A folder's entries, sorted (folders first); `offset`/`limit` page the sorted list.
    pub fn list(&self, input: &ListInput) -> Result<Listing> {
        let dir = self.require_dir(&input.path)?;
        let base = clean(&input.path).to_owned();
        let mut all = Vec::new();
        for entry in read_dir_sorted(&dir.abs)? {
            let symlink = entry.kind.is_symlink();
            let Some(name) = entry.name.to_str() else { continue };
            if (symlink && !input.links) || !Self::visible(name, input.show_hidden) {
                continue;
            }
            let abs = format!("{}/{name}", dir.abs.trim_end_matches('/'));
            if self.hidden(&abs) {
                continue;
            }
            let path = join_drive(&base, name);
            let entry = if symlink { self.link_entry_of(&path, &abs)? } else { self.entry_of(&path, &abs)? };
            all.extend(entry);
        }
        sort_entries(&mut all, input.sort, input.descending);
        let total = all.len();
        let offset = input.offset;
        let entries: Vec<FileEntry> = all.into_iter().skip(offset).take(input.limit.unwrap_or(usize::MAX)).collect();
        let has_more = offset.saturating_add(entries.len()) < total;
        Ok(Listing { path: base, entries, total, offset, has_more })
    }

    /// Everything about one item (permissions, owner, dates, item count).
    pub fn stat(&self, path: &str) -> Result<FileDetails> {
        let target = self.resolve(path, true)?;
        let not_found = || DriveError::refused(DriveCode::NotFound, "srvFiles.notFound");
        let entry = self.entry_of(clean(path), &target.abs)?.ok_or_else(not_found)?;
        let info = stat::lstat(&target.abs)?;
        let (users, groups) = accounts();
        let item_count = (entry.kind == EntryKind::Dir).then(|| {
            read_dir_sorted(&target.abs)
                .unwrap_or_default()
                .iter()
                .filter(|d| {
                    let name = d.name.to_string_lossy();
                    !d.kind.is_symlink() && Self::visible(&name, false) && !self.hidden(&format!("{}/{name}", target.abs))
                })
                .count()
        });
        let birth = info.btime.ms();
        Ok(FileDetails {
            permissions: permission_string(info.mode & 0o7777),
            uid: info.uid,
            gid: info.gid,
            owner: users.get(&u64::from(info.uid)).cloned(),
            group: groups.get(&u64::from(info.gid)).cloned(),
            created_ms: (birth > 0.0).then(|| js_round(birth) as i64),
            changed_ms: js_round(info.ctime.ms()) as i64,
            item_count,
            category: file_category(&entry.name, entry.kind == EntryKind::Dir),
            entry,
        })
    }

    /// A confined regular file for streaming.
    pub fn open_for_read(&self, path: &str) -> Result<OpenFile> {
        let target = self.resolve(path, true)?;
        let info = stat::lstat(&target.abs)?;
        if !info.is_file() {
            return Err(DriveError::refused(DriveCode::NotAFile, "srvFiles.notFile"));
        }
        let name = basename(&target.abs).to_owned();
        Ok(OpenFile { size: info.size, mtime_ms: info.mtime.ms(), mime: mime_from_name(&name), name, abs: target.abs })
    }

    /// A confined existing file or folder (for archive jobs and folder sizes).
    pub fn locate(&self, path: &str) -> Result<(Resolved, EntryKind)> {
        let target = self.resolve(path, true)?;
        let info = stat::lstat(&target.abs)?;
        if !info.is_file() && !info.is_dir() {
            return Err(DriveError::refused(DriveCode::NotAFile, "srvFiles.notFileOrFolder"));
        }
        Ok((target, if info.is_dir() { EntryKind::Dir } else { EntryKind::File }))
    }

    fn read_head(abs: &str, length: u64) -> io::Result<Vec<u8>> {
        let file = OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(abs)?;
        let mut head = Vec::new();
        file.take(length).read_to_end(&mut head)?;
        Ok(head)
    }

    /// Text preview: up to `max_bytes` (default 512 KiB, at most 4 MiB); `binary` when the head has a NUL.
    pub fn read_text(&self, path: &str, max_bytes: Option<i64>) -> Result<TextPreview> {
        let file = self.open_for_read(path)?;
        let max = max_bytes.unwrap_or(512 * 1024).min(MAX_TEXT_BYTES);
        let head = Self::read_head(&file.abs, max.min(file.size).max(0) as u64)?;
        let binary = head.iter().take(8000).any(|b| *b == 0);
        let truncated = file.size > head.len() as i64;
        Ok(TextPreview {
            path: clean(path).to_owned(),
            name: file.name,
            text: if binary { String::new() } else { String::from_utf8_lossy(&head).into_owned() },
            truncated,
            binary,
            size: file.size,
            mtime_ms: js_round(file.mtime_ms) as i64,
            revision: (!binary && !truncated).then(|| sha256_hex(&head)),
        })
    }

    /// The whole note with its revision.
    pub fn read_note(&self, path: &str) -> Result<Note> {
        let file = self.open_for_read(path)?;
        if file.size > MAX_TEXT_BYTES {
            return Err(DriveError::refused(DriveCode::TooLarge, "srvFiles.noteTooBigEditor"));
        }
        let data = std::fs::read(&file.abs)?;
        Ok(Note {
            path: clean(path).to_owned(),
            name: file.name,
            text: String::from_utf8_lossy(&data).into_owned(),
            revision: sha256_hex(&data),
            mtime_ms: js_round(file.mtime_ms) as i64,
            size: data.len() as i64,
        })
    }
}
