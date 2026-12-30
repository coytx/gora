//! `verify/fingerprint.ts`: sha256 over the format version, normalized command, folder, env value hashes,
//! toolchain, docker image ids and the (path, blob id) list of every input file.
use super::command::{default_toolchain, hash_env, parse_command, parse_probe, sha};
use super::glob::{ALWAYS_IGNORED, GlobSet, NEVER};
use crate::control::Control;
use crate::error::Result;
use crate::git::{RunLimits, output_text};
use gora_files::hash::hex;
use gora_files::jsutil::{basename, js_trim, join, utf16_cmp};
use regex::Regex;
use serde::Serialize;
use sha1::{Digest, Sha1};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::Duration;

pub const FINGERPRINT_VERSION: &str = "v2";
const TOOLCHAIN_TTL_MS: i64 = 30_000;
const IMAGE_TTL_MS: i64 = 60_000;
const LOCKFILES: &[&str] = &[
    "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "poetry.lock", "uv.lock", "Pipfile.lock", "requirements.txt",
    "go.sum", "Cargo.lock",
];

/// Everything a fingerprint takes from the outside.
pub trait Deps: Sync {
    /// `git -c core.quotepath=off <args>` in `cwd`; an error on a non-zero exit.
    fn git(&self, cwd: &str, args: &[&str], input: Option<Vec<u8>>) -> Result<String>;
    /// A version probe from the fixed allowlist; `None` when it fails.
    fn probe(&self, command: &str, cwd: &str) -> Option<String>;
    fn docker_image_id(&self, image: &str) -> Option<String>;
    fn read_file(&self, path: &Path) -> std::io::Result<Vec<u8>> {
        std::fs::read(path)
    }
    fn now(&self) -> i64 {
        crate::fsx::now_ms()
    }
    fn env(&self) -> &HashMap<String, String>;
}

/// The server's wiring: programs run with the caller's environment.
pub struct RealDeps {
    pub env: HashMap<String, String>,
    pub control: Control,
}

impl RealDeps {
    pub fn new(env: HashMap<String, String>, control: Control) -> Self {
        Self { env, control }
    }

    fn run(&self, program: &str, args: &[&str], cwd: Option<&str>, env: Option<&HashMap<String, String>>, timeout: u64) -> Result<String> {
        let mut command = Command::new(program);
        command.args(args);
        if let Some(cwd) = cwd {
            command.current_dir(cwd);
        }
        if let Some(env) = env {
            command.env_clear().envs(env);
        }
        output_text(&mut command, None, RunLimits { timeout: Duration::from_secs(timeout), ..RunLimits::default() }, &self.control)
    }
}

/// `node_modules/.bin` folders from the check's folder upwards.
fn bin_dirs(cwd: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut dir = cwd.to_owned();
    for _ in 0..8 {
        let bin = join(&[&dir, "node_modules", ".bin"]);
        if Path::new(&bin).exists() {
            out.push(bin);
        }
        let up = posix_dirname(&dir);
        if up == dir {
            break;
        }
        dir = up;
    }
    out
}

pub(crate) fn posix_dirname(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return "/".into();
    }
    match trimmed.rfind('/') {
        Some(0) => "/".into(),
        Some(at) => trimmed[..at].to_owned(),
        None => ".".into(),
    }
}

impl Deps for RealDeps {
    fn git(&self, cwd: &str, args: &[&str], input: Option<Vec<u8>>) -> Result<String> {
        let mut command = Command::new("git");
        command.args(["-c", "core.quotepath=off"]).args(args).current_dir(cwd);
        output_text(&mut command, input, RunLimits::default(), &self.control)
    }

    fn probe(&self, command: &str, cwd: &str) -> Option<String> {
        let (bin, arg) = parse_probe(command)?;
        let mut dirs = bin_dirs(cwd);
        dirs.extend(self.env.get("PATH").map_or("", String::as_str).split(':').map(str::to_owned));
        dirs.retain(|d| !d.is_empty());
        let mut env = self.env.clone();
        env.insert("PATH".into(), dirs.join(":"));
        let text = self.run(&bin, &[&arg], Some(cwd), Some(&env), 5).ok()?;
        Some(gora_jsval::js_take(js_trim(&text), 200).to_owned())
    }

    fn docker_image_id(&self, image: &str) -> Option<String> {
        let text = self.run("docker", &["image", "inspect", "--format", "{{.Id}}", image], None, Some(&self.env), 8).ok()?;
        Some(js_trim(&text).to_owned()).filter(|id| !id.is_empty())
    }

    fn env(&self) -> &HashMap<String, String> {
        &self.env
    }
}

/// Toolchain and image answers, kept a short while between runs.
#[derive(Default)]
pub struct Memo {
    toolchain: Mutex<HashMap<String, (i64, String)>>,
    images: Mutex<HashMap<String, (i64, Option<String>)>>,
}

/// The working tree's file ids, taken once per verify call.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct TreeSnapshot {
    pub root: String,
    /// Posix path relative to the root → git blob id (or a content sha1 for files git cannot hash).
    pub blobs: BTreeMap<String, String>,
    pub head: Option<String>,
    /// Files that differ from HEAD (dirty or untracked).
    pub dirty: BTreeSet<String>,
    pub untracked: BTreeSet<String>,
}

fn with_mode(id: &str, mode: &str) -> String {
    if mode == "100644" || mode == "100664" { id.to_owned() } else { format!("{id}:{mode}") }
}

fn content_id(deps: &dyn Deps, root: &str, path: &str) -> Option<String> {
    let data = deps.read_file(Path::new(&join(&[root, path]))).ok()?;
    Some(hex(&Sha1::digest(&data)))
}

fn hash_objects(deps: &dyn Deps, root: &str, paths: &[String]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let newline = |p: &&String| p.contains(['\n', '\r']);
    let plain: Vec<&String> = paths.iter().filter(|p| !newline(p)).collect();
    for chunk in plain.chunks(4000) {
        let mut input = Vec::new();
        for path in chunk {
            input.extend_from_slice(path.as_bytes());
            input.push(b'\n');
        }
        if let Ok(text) = deps.git(root, &["hash-object", "--stdin-paths"], Some(input)) {
            let ids: Vec<&str> = text.split('\n').filter(|l| !l.is_empty()).collect();
            if ids.len() == chunk.len() {
                out.extend(chunk.iter().zip(ids).map(|(p, id)| ((*p).clone(), id.to_owned())));
                continue;
            }
        }
        // An unreadable file in the batch: one by one.
        out.extend(chunk.iter().filter_map(|p| content_id(deps, root, p).map(|id| ((*p).clone(), id))));
    }
    out.extend(paths.iter().filter(newline).filter_map(|p| content_id(deps, root, p).map(|id| (p.clone(), id))));
    out
}

/// The modes of `:100644 100755 … M`.
fn new_mode(head: &str) -> Option<&str> {
    let mut fields = head.strip_prefix(':')?.splitn(3, ' ');
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let (old, new) = (fields.next()?, fields.next()?);
    (digits(old) && digits(new) && fields.next().is_some()).then_some(new)
}

pub fn snapshot_tree(root: &str, deps: &dyn Deps) -> Result<TreeSnapshot> {
    let mut snapshot = TreeSnapshot { root: root.to_owned(), ..TreeSnapshot::default() };
    for entry in deps.git(root, &["ls-files", "-s", "-z"], None)?.split('\0').filter(|e| !e.is_empty()) {
        let Some((head, path)) = entry.split_once('\t') else { continue };
        let mut fields = head.split(' ');
        let (mode, id) = (fields.next().unwrap_or(""), fields.next().unwrap_or(""));
        // A submodule is its commit id.
        let id = if mode == "160000" { format!("gitlink:{id}") } else { with_mode(id, mode) };
        snapshot.blobs.insert(path.to_owned(), id);
    }
    let mut to_hash: Vec<String> = Vec::new();
    let status = deps.git(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all"], None)?;
    let mut records = status.split('\0');
    while let Some(record) = records.next() {
        let bytes = record.as_bytes();
        if bytes.len() < 4 || !record.is_char_boundary(3) {
            continue;
        }
        let (x, y, path) = (bytes[0], bytes[1], record[3..].to_owned());
        if x == b'R' || x == b'C' {
            records.next(); // the next record is the old name
        }
        if x == b'?' {
            snapshot.untracked.insert(path.clone());
            snapshot.dirty.insert(path.clone());
            to_hash.push(path);
        } else if matches!(y, b'M' | b'A' | b'T' | b'U') || x == b'U' {
            snapshot.dirty.insert(path.clone());
            to_hash.push(path);
        } else if y == b'D' || (x == b'D' && y == b' ') {
            snapshot.blobs.remove(&path);
            snapshot.dirty.insert(path);
        } else if x != b' ' && x != b'!' {
            snapshot.dirty.insert(path);
        }
    }
    // `--assume-unchanged` and `--skip-worktree` hide edits from status: such files are read from disk.
    if let Ok(listed) = deps.git(root, &["ls-files", "-v", "-z"], None) {
        let mut queued: BTreeSet<String> = to_hash.iter().cloned().collect();
        for entry in listed.split('\0') {
            let Some(tag) = entry.bytes().next() else { continue };
            if !b"hsS".contains(&tag) {
                continue;
            }
            let path = entry.get(2..).unwrap_or("").to_owned();
            if snapshot.blobs.contains_key(&path) && queued.insert(path.clone()) {
                snapshot.dirty.insert(path.clone());
                to_hash.push(path);
            }
        }
    }
    if !to_hash.is_empty() {
        for (path, id) in hash_objects(deps, root, &to_hash) {
            snapshot.blobs.insert(path, id);
        }
    }
    // A mode change leaves the blob id as it was: the new mode comes from the working tree.
    if let Ok(raw) = deps.git(root, &["diff-files", "-z", "--raw"], None) {
        let raw: Vec<&str> = raw.split('\0').collect();
        for pair in raw.chunks(2) {
            let [head, path] = pair else { continue };
            let Some(mode) = new_mode(head).filter(|mode| *mode != "160000") else { continue };
            if let Some(id) = snapshot.blobs.get_mut(*path) {
                *id = with_mode(id.split(':').next().unwrap_or(""), mode);
            }
        }
    }
    // A dirty path that could not be hashed (deleted after the listing) is not an input.
    for path in &to_hash {
        if !snapshot.blobs.contains_key(path) {
            snapshot.dirty.insert(path.clone());
        }
    }
    snapshot.head = deps.git(root, &["rev-parse", "HEAD"], None).ok().map(|head| js_trim(&head).to_owned());
    Ok(snapshot)
}

pub fn toolchain_for(command: &str, cwd: &str, extra: &[String], root: &str, deps: &dyn Deps, memo: &Memo) -> String {
    let mut probes = default_toolchain(command);
    probes.extend_from_slice(extra);
    probes.sort_by(|a, b| utf16_cmp(a, b));
    probes.dedup();
    let path_key = sha(deps.env().get("PATH").map_or("", String::as_str), 8);
    let parts: Vec<String> = probes
        .iter()
        .map(|probe| {
            let key = format!("{root}|{cwd}|{probe}|{path_key}");
            let hit = memo.toolchain.lock().unwrap_or_else(PoisonError::into_inner).get(&key).cloned();
            let value = match hit {
                Some((at, value)) if deps.now() - at < TOOLCHAIN_TTL_MS => value,
                _ => {
                    // Only plain `<tool> --version` probes run.
                    let value = match parse_probe(probe) {
                        Some(_) => deps.probe(probe, &join(&[root, cwd])).unwrap_or_else(|| "unavailable".into()),
                        None => "not-allowed".into(),
                    };
                    memo.toolchain.lock().unwrap_or_else(PoisonError::into_inner).insert(key, (deps.now(), value.clone()));
                    value
                }
            };
            format!("{probe}={value}")
        })
        .collect();
    sha(&parts.join("\n"), 16)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Declared,
    Conservative,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputSelection {
    pub files: BTreeMap<String, String>,
    pub mode: Mode,
}

/// Files that configure how code is built, tested or resolved.
fn config_file(base: &str) -> bool {
    static CONFIG: LazyLock<Option<Regex>> = LazyLock::new(|| {
        Regex::new(r"^(?:package\.json|tsconfig[A-Za-z0-9_.-]*\.json|jsconfig\.json|\.env\.example|\.env\.[A-Za-z0-9_-]+\.example|pyproject\.toml|setup\.cfg|setup\.py|pytest\.ini|tox\.ini|conftest\.py|go\.mod|Cargo\.toml|\.nvmrc|\.node-version|\.python-version|\.tool-versions|\.npmrc|\.yarnrc(?:\.yml)?|\.babelrc[A-Za-z0-9_.-]*|\.eslintrc[A-Za-z0-9_.-]*|\.prettierrc[A-Za-z0-9_.-]*|[A-Za-z0-9_.-]+\.config\.[cm]?[jt]s(?:on)?|Makefile)$").ok()
    });
    CONFIG.as_ref().is_some_and(|re| re.is_match(base))
}

fn ancestor_or_self(dir: &str, cwd: &str) -> bool {
    dir == "." || dir.is_empty() || cwd == dir || cwd.strip_prefix(dir).is_some_and(|rest| rest.starts_with('/'))
}

/// The input files of a check: its globs plus the config and lock files up its folder chain, or (no globs) the
/// whole repository.
pub fn select_inputs(snapshot: &TreeSnapshot, inputs: &[String], cwd: &str) -> InputSelection {
    let cwd = if cwd == "." { "" } else { cwd.trim_end_matches('/') };
    let declared = !inputs.is_empty();
    let never = GlobSet::new(NEVER);
    let ignored = GlobSet::new(ALWAYS_IGNORED);
    let wanted = GlobSet::new(inputs);
    let mut files = BTreeMap::new();
    for (path, id) in &snapshot.blobs {
        if never.matches(path) || (snapshot.untracked.contains(path) && ignored.matches(path)) {
            continue;
        }
        let selected = !declared || wanted.matches(path) || {
            let base = basename(path);
            (LOCKFILES.contains(&base) || config_file(base)) && ancestor_or_self(&posix_dirname(path), cwd)
        };
        if selected {
            files.insert(path.clone(), id.clone());
        }
    }
    InputSelection { files, mode: if declared { Mode::Declared } else { Mode::Conservative } }
}

const AMBIENT: &[&str] = &[
    ".env", ".env.local", ".env.test", ".env.development", ".env.production", ".env.test.local", ".env.development.local",
    ".env.production.local", "node_modules/.package-lock.json", "node_modules/.yarn-state.yml", "node_modules/.modules.yaml",
    "node_modules/.pnpm/lock.yaml", "node_modules/.prisma/client/schema.prisma",
];
const AMBIENT_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Git-ignored files that still decide a result: their content hash is an input.
pub fn ambient_files(root: &str, cwd: &str, deps: &dyn Deps, tracked: &BTreeMap<String, String>) -> Vec<(String, String)> {
    let mut dirs = vec![String::new()];
    if !cwd.is_empty() && cwd != "." {
        let parts: Vec<&str> = cwd.split('/').collect();
        dirs.extend((1..=parts.len()).map(|i| parts[..i].join("/")));
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for dir in &dirs {
        for name in AMBIENT {
            let rel = if dir.is_empty() { (*name).to_owned() } else { format!("{dir}/{name}") };
            if tracked.contains_key(&rel) {
                continue;
            }
            let Ok(data) = deps.read_file(&PathBuf::from(join(&[root, &rel]))) else { continue };
            if data.len() <= AMBIENT_MAX_BYTES {
                out.push((rel, format!("ignored:{}", hex(&Sha1::digest(&data)))));
            }
        }
    }
    out
}

#[derive(Debug, Clone, Default)]
pub struct FingerprintRequest {
    pub command: String,
    pub inputs: Vec<String>,
    pub env: Vec<String>,
    pub images: Vec<String>,
    /// Working folder relative to the root, "." for the root.
    pub cwd: String,
    /// Values of ad-hoc prefix assignments: hashed, never kept.
    pub extra_env: Vec<(String, String)>,
    pub toolchain: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Parts {
    pub command: String,
    pub cwd: String,
    pub env: String,
    pub toolchain: String,
    pub images: String,
    pub inputs: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintResult {
    pub fingerprint: String,
    pub parts: Parts,
    pub env_names: Vec<String>,
    pub files: BTreeMap<String, String>,
    pub mode: Mode,
    /// Set when the result cannot be trusted as a cache key.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uncacheable: Option<String>,
    pub command: String,
    pub cwd: String,
}

/// Narrows the selected inputs (the import graph).
pub type InputFilter<'a> = &'a dyn Fn(BTreeMap<String, String>) -> BTreeMap<String, String>;

pub fn compute_fingerprint(
    snapshot: &TreeSnapshot,
    request: &FingerprintRequest,
    filter: Option<InputFilter<'_>>,
    deps: &dyn Deps,
    memo: &Memo,
) -> Result<FingerprintResult> {
    let parsed = parse_command(&request.command, Some(&snapshot.root));
    let cwd = request.cwd.clone();
    let selection = select_inputs(snapshot, &request.inputs, &cwd);
    let mut files = match filter {
        Some(filter) => filter(selection.files),
        None => selection.files,
    };
    files.extend(ambient_files(&snapshot.root, &cwd, deps, &snapshot.blobs));
    let mut env_source = deps.env().clone();
    env_source.extend(parsed.env.iter().cloned());
    env_source.extend(request.extra_env.iter().cloned());
    let mut names = request.env.clone();
    names.extend(parsed.env.iter().map(|(k, _)| k.clone()));
    names.extend(request.extra_env.iter().map(|(k, _)| k.clone()));
    let (env_hash, env_names) = hash_env(&names, &env_source);
    let mut uncacheable = None;
    let mut images = request.images.clone();
    images.sort_by(|a, b| utf16_cmp(a, b));
    images.dedup();
    let mut ids = Vec::new();
    for image in &images {
        let hit = memo.images.lock().unwrap_or_else(PoisonError::into_inner).get(image).cloned();
        let id = match hit {
            Some((at, id)) if deps.now() - at < IMAGE_TTL_MS => id,
            _ => {
                let id = deps.docker_image_id(image);
                memo.images.lock().unwrap_or_else(PoisonError::into_inner).insert(image.clone(), (deps.now(), id.clone()));
                id
            }
        };
        if id.is_none() {
            uncacheable = Some(format!("docker image {image} is unknown"));
        }
        ids.push(format!("{image}@{}", id.as_deref().unwrap_or("unknown")));
    }
    let ids = ids.join("|");
    let toolchain = toolchain_for(&parsed.command, &cwd, &request.toolchain, &snapshot.root, deps, memo);
    let mut ordered: Vec<(&String, &String)> = files.iter().collect();
    ordered.sort_by(|a, b| utf16_cmp(a.0, b.0));
    let input_list = ordered.iter().map(|(p, id)| format!("{p}\0{id}")).collect::<Vec<_>>().join("\n");
    let parts = Parts {
        command: sha(&parsed.command, 12),
        cwd: sha(&cwd, 8),
        env: env_hash.chars().take(12).collect(),
        toolchain: toolchain.clone(),
        images: sha(&ids, 12),
        inputs: sha(&input_list, 16),
    };
    let whole = [FINGERPRINT_VERSION, &parsed.command, &cwd, &env_hash, &toolchain, &ids, &input_list].join("\u{1}");
    let fingerprint = sha(&whole, 0);
    Ok(FingerprintResult { fingerprint, parts, env_names, files, mode: selection.mode, uncacheable, command: parsed.command, cwd })
}
