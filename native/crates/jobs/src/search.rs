//! Search inside files (`server/file-manager/content-search.ts`): ripgrep, else GNU grep, started with an
//! argument vector, with a time limit and caps on matching files and output.
use crate::control::Control;
use crate::drive::Manager;
use crate::error::{Code, Error, Result};
use gora_files::drive::{Drive, EntryKind};
use gora_files::jsutil::js_trim;
use gora_files::rules::is_ordinary_shared_path;
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

const RESERVED_DIRS: &[&str] = &[
    "vault", "vault-staging", "backup", "backups", "secret", "secrets", "profile", "data", "runtime", ".ssh", ".gnupg", ".gora", ".gora-*",
];
const RESERVED_FILES: &[&str] = &[
    "*.db", "*.db-*", "*.sqlite", "*.sqlite3", "*.sqlite-*", "*.sqlite3-*", "*.sock", "*.key", "*.pem", "*.p12", "*.pfx", ".env",
    ".env.*", ".gora-write-*",
];
const MAX_OUTPUT: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tool {
    Rg,
    Grep,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ContentMatch {
    pub line: u64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ContentHit {
    pub path: String,
    pub name: String,
    pub matches: Vec<ContentMatch>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ContentSearchResult {
    pub files: Vec<ContentHit>,
    pub truncated: bool,
    pub tool: Tool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ContentQuery {
    pub query: String,
    pub path: Option<String>,
    pub limit: Option<usize>,
    pub case_sensitive: bool,
    pub show_hidden: bool,
}

pub struct SearchOptions {
    pub ignored_directory_names: Vec<String>,
    pub timeout: Duration,
    /// Binaries to try, in order.
    pub tools: Vec<(Tool, String)>,
}

impl Default for SearchOptions {
    fn default() -> Self {
        let tools = [(Tool::Rg, "/usr/bin/rg"), (Tool::Rg, "/usr/local/bin/rg"), (Tool::Grep, "/usr/bin/grep"), (Tool::Grep, "/bin/grep")];
        Self {
            ignored_directory_names: Vec::new(),
            timeout: Duration::from_secs(20),
            tools: tools.into_iter().map(|(tool, bin)| (tool, bin.to_owned())).collect(),
        }
    }
}

fn arguments(tool: Tool, query: &str, input: &ContentQuery, excluded: &[String], starts: &[String]) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let add = |args: &mut Vec<String>, list: &[&str]| args.extend(list.iter().map(|s| (*s).to_owned()));
    match tool {
        Tool::Rg => {
            add(&mut args, &["--json", "--fixed-strings", "--no-follow", "--max-count", "5", "--max-filesize", "20M", "--max-columns", "400", "--no-config"]);
            add(&mut args, &[if input.case_sensitive { "--case-sensitive" } else { "--ignore-case" }]);
            if input.show_hidden {
                add(&mut args, &["--hidden"]);
            }
            add(&mut args, &["--no-ignore"]);
            for name in excluded.iter().map(String::as_str).chain(RESERVED_FILES.iter().copied()) {
                args.push("--glob".into());
                args.push(format!("!{name}"));
            }
            add(&mut args, &["--regexp", query, "--"]);
        }
        Tool::Grep => {
            add(&mut args, &["-r", "-I", "-n", "-F", "-Z", "--max-count=5", "--binary-files=without-match"]);
            if !input.case_sensitive {
                add(&mut args, &["-i"]);
            }
            args.extend(excluded.iter().map(|name| format!("--exclude-dir={name}")));
            args.extend(RESERVED_FILES.iter().map(|name| format!("--exclude={name}")));
            if !input.show_hidden {
                add(&mut args, &["--exclude-dir=.*", "--exclude=.*"]);
            }
            add(&mut args, &["-e", query, "--"]);
        }
    }
    args.extend_from_slice(starts);
    args
}

struct Found<'a> {
    roots: Vec<(String, String)>,
    show_hidden: bool,
    limit: usize,
    files: Vec<ContentHit>,
    truncated: &'a mut bool,
    full: bool,
}

impl Found<'_> {
    fn drive_path(&self, abs: &str) -> Option<(String, String)> {
        for (id, root) in &self.roots {
            let Some(rel) = abs.strip_prefix(root.as_str()).and_then(|rest| rest.strip_prefix('/')) else { continue };
            if rel.is_empty() || rel.starts_with("..") {
                continue;
            }
            if !is_ordinary_shared_path(rel) || rel.split('/').any(|part| !Drive::visible(part, self.show_hidden)) {
                return None;
            }
            let name = rel.rsplit('/').next().unwrap_or(rel).to_owned();
            return Some((format!("{id}/{rel}"), name));
        }
        None
    }

    fn add(&mut self, abs: &str, line: u64, text: &str) {
        let Some((path, name)) = self.drive_path(abs) else { return };
        let at = match self.files.iter().position(|hit| hit.path == path) {
            Some(at) => at,
            None => {
                if self.files.len() >= self.limit {
                    *self.truncated = true;
                    self.full = true;
                    return;
                }
                self.files.push(ContentHit { path, name, matches: Vec::new() });
                self.files.len() - 1
            }
        };
        let hit = &mut self.files[at];
        if hit.matches.len() < 5 {
            let trimmed = text.trim_end_matches(is_space);
            hit.matches.push(ContentMatch { line, text: gora_jsval::js_take(trimmed, 300).to_owned() });
        }
    }

    fn record(&mut self, tool: Tool, record: &[u8]) {
        match tool {
            Tool::Rg => {
                let Ok(event) = serde_json::from_slice::<serde_json::Value>(record) else { return };
                if event["type"] != "match" {
                    return;
                }
                let data = &event["data"];
                if let Some(path) = data["path"]["text"].as_str().filter(|p| !p.is_empty()) {
                    self.add(path, data["line_number"].as_u64().unwrap_or(0), data["lines"]["text"].as_str().unwrap_or(""));
                }
            }
            Tool::Grep => {
                // grep -Z: "<file>\0<line>:<text>"
                let Some(zero) = record.iter().position(|b| *b == 0) else { return };
                let rest = String::from_utf8_lossy(&record[zero + 1..]);
                let Some((line, text)) = rest.split_once(':') else { return };
                self.add(&String::from_utf8_lossy(&record[..zero]), line.parse().unwrap_or(0), text);
            }
        }
    }
}

fn is_space(c: char) -> bool {
    js_trim(c.encode_utf8(&mut [0; 4])).is_empty()
}

pub fn search_content(manager: &Manager, options: &SearchOptions, input: &ContentQuery, control: &Control) -> Result<ContentSearchResult> {
    let query = js_trim(&input.query);
    if query.chars().count() < 2 {
        return Err(Error::refused(Code::InvalidName, "srvFiles.search.tooShort"));
    }
    if query.contains(['\r', '\n', '\0']) {
        return Err(Error::refused(Code::InvalidName, "srvFiles.search.oneLine"));
    }
    let (tool, bin) = options
        .tools
        .iter()
        .find(|(_, bin)| std::fs::metadata(bin).is_ok_and(|info| info.is_file()))
        .ok_or_else(|| Error::refused(Code::NotFound, "srvFiles.search.unavailable"))?;
    let tool = *tool;
    let limit = input.limit.unwrap_or(100).clamp(1, 500);
    let roots = manager.drive().root_paths()?;
    let starts: Vec<String> = match input.path.as_deref().filter(|p| !p.is_empty()) {
        Some(path) => {
            let (located, kind) = manager.drive().locate(path)?;
            if kind != EntryKind::Dir {
                return Err(Error::refused(Code::NotADirectory, "srvFiles.notFolder"));
            }
            vec![located.abs]
        }
        None => roots.iter().map(|(_, abs)| abs.clone()).collect(),
    };
    let mut excluded: Vec<String> = Vec::new();
    for name in options.ignored_directory_names.iter().map(String::as_str).chain(RESERVED_DIRS.iter().copied()) {
        if !excluded.iter().any(|known| known == name) {
            excluded.push(name.to_owned());
        }
    }
    let _turn = control.turn()?;
    let mut child = Command::new(bin)
        .args(arguments(tool, query, input, &excluded, &starts))
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LC_ALL", "C.UTF-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let pipe = child.stdout.take();
    let child = Arc::new(Mutex::new(child));
    let (done, timed_out) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
    let watchdog = {
        let (child, done, timed_out, control) = (child.clone(), done.clone(), timed_out.clone(), control.clone());
        let deadline = Instant::now() + options.timeout;
        std::thread::spawn(move || {
            while !done.load(Ordering::Acquire) {
                let late = Instant::now() >= deadline;
                if late || control.is_cancelled() {
                    timed_out.store(late, Ordering::Release);
                    let _ = child.lock().unwrap_or_else(PoisonError::into_inner).kill();
                    return;
                }
                std::thread::park_timeout(Duration::from_millis(20));
            }
        })
    };
    let mut truncated = false;
    let mut found = Found { roots, show_hidden: input.show_hidden, limit, files: Vec::new(), truncated: &mut truncated, full: false };
    if let Some(mut pipe) = pipe {
        let mut buffered = Vec::new();
        let mut chunk = vec![0u8; 64 * 1024];
        let mut total = 0;
        loop {
            let read = match pipe.read(&mut chunk) {
                Ok(0) => break,
                Ok(read) => read,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            total += read;
            if total > MAX_OUTPUT {
                *found.truncated = true;
                found.full = true;
                break;
            }
            buffered.extend_from_slice(&chunk[..read]);
            let mut start = 0;
            while let Some(newline) = buffered[start..].iter().position(|b| *b == b'\n') {
                found.record(tool, &buffered[start..start + newline]);
                start += newline + 1;
            }
            buffered.drain(..start);
            if found.full {
                break;
            }
        }
        if !buffered.is_empty() && !found.full {
            found.record(tool, &buffered);
        }
    }
    let files = std::mem::take(&mut found.files);
    done.store(true, Ordering::Release);
    watchdog.thread().unpark();
    let _ = watchdog.join();
    let mut child = child.lock().unwrap_or_else(PoisonError::into_inner);
    if truncated {
        let _ = child.kill();
    }
    let _ = child.wait();
    control.check()?;
    Ok(ContentSearchResult { files, truncated: truncated || timed_out.load(Ordering::Acquire), tool })
}
