//! `context.ts`: the budgeted file listing, the read texts, the parsed sources, the module resolver over them and the
//! detected apps. Read-only: nothing here writes, spawns or runs project code.
use super::detect::{AppRoot, detect_apps};
use super::files::{FileKind, ScanFile, fingerprint_of, list_scan_files};
use super::js;
use super::model::ManifestApp;
use crate::ast::{ScriptKind, SourceFile, parse};
use crate::extract::resolve::Project;
use crate::fs::ExtractorFs;
use crate::jsre;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::time::Instant;

#[derive(Clone, Copy, Debug)]
pub struct ScanBudget {
    /// Source and style files read.
    pub max_files: usize,
    /// A larger file is listed but not read.
    pub max_file_bytes: u64,
    pub max_total_bytes: u64,
    /// Wall time of the whole scan.
    pub budget_ms: u64,
}

impl Default for ScanBudget {
    fn default() -> ScanBudget {
        ScanBudget { max_files: 6000, max_file_bytes: 400_000, max_total_bytes: 48_000_000, budget_ms: 20_000 }
    }
}

#[derive(Default, Clone)]
pub struct ScanOptions {
    pub budget: ScanBudget,
    /// Apps of design.json: an app whose `dir` matches a scanned app gives its id.
    pub manifest_apps: Vec<ManifestApp>,
    /// Root-relative dirs the scan does not enter.
    pub exclude_dirs: Vec<String>,
}

pub struct ScanContext {
    pub root: String,
    pub budget: ScanBudget,
    pub files: Vec<ScanFile>,
    pub apps: Vec<AppRoot>,
    pub project: Project,
    /// Root-relative path -> the parsed file in `project`.
    ids: HashMap<String, u32>,
    /// Texts of files that were read and not parsed (a parsed file keeps its own).
    texts: HashMap<String, String>,
    pub files_scanned: u32,
    pub files_skipped: u32,
    pub fingerprint: String,
    truncated: Cell<bool>,
    reasons: RefCell<Vec<String>>,
    started: Instant,
}

pub(super) fn read_lossy(path: &str) -> std::io::Result<String> {
    let bytes = std::fs::read(path)?;
    Ok(String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

/// Configs as already read, else from disk.
struct ReadFs<'a> {
    root: &'a str,
    texts: &'a HashMap<String, String>,
}

impl ExtractorFs for ReadFs<'_> {
    fn list_files(&self, _root: &str, _skip_dirs: &[String], _only_dirs: Option<&[String]>) -> Vec<String> {
        Vec::new()
    }
    fn read_file(&self, abs: &str) -> Result<String, String> {
        match self.texts.get(&crate::js::relative(self.root, abs)) {
            Some(t) => Ok(t.clone()),
            None => read_lossy(abs).map_err(|e| e.to_string()),
        }
    }
}

fn script_kind(rel: &str) -> ScriptKind {
    if jsre!(r"\.(js|mjs|cjs)$").is_match(rel) {
        ScriptKind::Js
    } else if rel.ends_with(".jsx") {
        ScriptKind::Jsx
    } else if rel.ends_with('x') {
        ScriptKind::Tsx
    } else {
        ScriptKind::Ts
    }
}

const READ_CHUNK: usize = 64;
const PARSE_CHUNK: usize = 64;

impl ScanContext {
    /// Must run on a deep stack (see `crate::with_deep_stack`): the trees of generated files nest deep.
    pub fn create(root: &str, options: &ScanOptions) -> ScanContext {
        let started = Instant::now();
        let budget = options.budget;
        let mut ctx = ScanContext {
            root: root.to_owned(),
            budget,
            files: Vec::new(),
            apps: Vec::new(),
            project: Project::new(root),
            ids: HashMap::new(),
            texts: HashMap::new(),
            files_scanned: 0,
            files_skipped: 0,
            fingerprint: String::new(),
            truncated: Cell::new(false),
            reasons: RefCell::new(Vec::new()),
            started,
        };
        let listing = list_scan_files(root, budget.max_files, &|| ctx.expired(), &options.exclude_dirs);
        if listing.expired {
            ctx.truncate(&format!("The time budget ({} ms) ran out while listing files", budget.budget_ms));
        }
        if listing.list_capped {
            ctx.truncate("More than 60000 files: only the first 60000 were listed");
        }
        if listing.skipped > 0 {
            ctx.truncate(&format!("{} source or style files beyond the limit of {} were not read (shallowest files first)", listing.skipped, budget.max_files));
        }
        ctx.files = listing.files;
        let skipped_by_size = ctx.read_texts();
        if skipped_by_size > 0 {
            let plural = if skipped_by_size == 1 { "" } else { "s" };
            let kb = js::round(budget.max_file_bytes as f64 / 1000.0);
            ctx.truncate(&format!("{skipped_by_size} file{plural} larger than {kb} KB were not read"));
        }
        ctx.files_skipped = listing.skipped + skipped_by_size;
        ctx.parse_sources();
        let abs_of = |kind: FileKind| ctx.files.iter().filter(|f| f.kind == kind).map(|f| f.abs.clone()).collect::<Vec<_>>();
        let (packages, tsconfigs) = (abs_of(FileKind::Package), abs_of(FileKind::Tsconfig));
        let fs = ReadFs { root: &ctx.root, texts: &ctx.texts };
        ctx.project.load_configs(&fs, &packages, &tsconfigs);
        ctx.apps = detect_apps(&ctx.files, |rel| ctx.text(rel), &options.manifest_apps);
        ctx.fingerprint = fingerprint_of(&ctx.files);
        ctx
    }

    /// Reads in parallel, but the budgets apply in the order of the list. Returns the number of files over the size cap.
    fn read_texts(&mut self) -> u32 {
        let budget = self.budget;
        let todo: Vec<usize> = (0..self.files.len()).filter(|&i| self.files[i].kind != FileKind::Page).collect();
        let (mut at, mut bytes, mut read, mut too_big) = (0usize, 0u64, 0u32, 0u32);
        while at < todo.len() {
            if self.expired() {
                self.truncate(&format!("The time budget ({} ms) ran out after reading {read} files", budget.budget_ms));
                break;
            }
            let mut chunk = Vec::new();
            let mut pending = 0u64;
            while at < todo.len() && chunk.len() < READ_CHUNK {
                let size = self.files[todo[at]].size;
                if size > budget.max_file_bytes {
                    too_big += 1;
                    at += 1;
                    continue;
                }
                if bytes + pending + size > budget.max_total_bytes {
                    break;
                }
                pending += size;
                chunk.push(todo[at]);
                at += 1;
            }
            if chunk.is_empty() {
                if at < todo.len() {
                    let mb = js::round(budget.max_total_bytes as f64 / 1_000_000.0);
                    self.truncate(&format!("The size budget ({mb} MB) ran out after reading {read} files"));
                }
                break;
            }
            let texts = crate::pool::map(&chunk, |&i| read_lossy(&self.files[i].abs).ok());
            for (i, text) in chunk.into_iter().zip(texts) {
                // unreadable: skipped
                if let Some(text) = text {
                    self.texts.insert(self.files[i].path.clone(), text);
                    bytes += self.files[i].size;
                    read += 1;
                }
            }
        }
        self.files_scanned = read;
        too_big
    }

    fn parse_sources(&mut self) {
        let todo: Vec<usize> = (0..self.files.len()).filter(|&i| self.files[i].kind == FileKind::Source && self.texts.contains_key(&self.files[i].path)).collect();
        let mut parsed = 0;
        for chunk in todo.chunks(PARSE_CHUNK) {
            if self.expired() {
                self.truncate(&format!("The time budget ({} ms) ran out after parsing {parsed} files", self.budget.budget_ms));
                break;
            }
            let inputs: Vec<(String, ScriptKind)> = chunk.iter().map(|&i| (self.texts.get(&self.files[i].path).cloned().unwrap_or_default(), script_kind(&self.files[i].path))).collect();
            let trees = crate::pool::map(&inputs, |(text, kind)| parse(text.clone(), *kind));
            for (&i, tree) in chunk.iter().zip(trees) {
                let rel = self.files[i].path.clone();
                match tree {
                    Ok(sf) => {
                        let abs = crate::js::join(&[&self.root, &rel]);
                        self.project.add_file(&abs, sf);
                        if let Some(id) = self.project.file_of(&abs) {
                            self.ids.insert(rel.clone(), id);
                            self.texts.remove(&rel);
                        }
                        parsed += 1;
                    }
                    Err(e) => self.warn(&format!("{rel} could not be parsed: {e}")),
                }
            }
        }
    }

    /// Content of a file that was read; `None` when skipped or unknown.
    pub fn text(&self, rel: &str) -> Option<&str> {
        match self.ids.get(rel) {
            Some(&id) => Some(&self.project.sf(id).text),
            None => self.texts.get(rel).map(String::as_str),
        }
    }
    pub fn id_of(&self, rel: &str) -> Option<u32> {
        self.ids.get(rel).copied()
    }
    pub fn source(&self, rel: &str) -> Option<&SourceFile> {
        self.ids.get(rel).map(|&id| self.project.sf(id))
    }
    /// The root-relative path of a parsed file.
    pub fn rel_of(&self, id: u32) -> String {
        crate::js::relative(&self.root, self.project.path(id))
    }
    /// The deepest app whose dir contains the file.
    pub fn app_of(&self, rel: &str) -> Option<&AppRoot> {
        let mut best: Option<&AppRoot> = None;
        for a in &self.apps {
            let holds = a.dir.is_empty() || rel == a.dir || rel.strip_prefix(a.dir.as_str()).is_some_and(|r| r.starts_with('/'));
            if holds && best.is_none_or(|b| js::len(&a.dir) > js::len(&b.dir)) {
                best = Some(a);
            }
        }
        best
    }
    /// `spec` imported from the root-relative `from`.
    pub fn resolve_import(&self, from: &str, spec: &str) -> Option<String> {
        let to = self.project.resolve_import(self.id_of(from)?, spec)?;
        let rel = self.rel_of(to);
        (!rel.starts_with("..")).then_some(rel)
    }
    pub fn expired(&self) -> bool {
        self.started.elapsed().as_millis() >= u128::from(self.budget.budget_ms)
    }
    pub fn warn(&self, message: &str) {
        let mut reasons = self.reasons.borrow_mut();
        if reasons.len() < 8 && !reasons.iter().any(|r| r == message) {
            reasons.push(js::take(message, 280));
        }
    }
    pub fn mark_truncated(&self) {
        self.truncated.set(true);
    }
    /// Marks the scan as cut and says why.
    pub fn truncate(&self, message: &str) {
        self.mark_truncated();
        self.warn(message);
    }
    pub fn truncated(&self) -> bool {
        self.truncated.get()
    }
    pub fn reasons(&self) -> Vec<String> {
        self.reasons.borrow().clone()
    }
}
