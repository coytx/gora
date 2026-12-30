//! Which names and directories the index takes.
use crate::hash::sha256_hex;
use crate::jsutil::{js_trim, utf16_cmp};
use std::collections::HashSet;

/// Generated caches that are never user documents; skipped during indexing only.
pub const SHARED_FILES_IGNORED_DIRECTORIES: &[&str] = &[
    ".git", "node_modules", ".toolchain", ".gradle",
    ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".angular", ".expo", ".dart_tool",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".venv", "DerivedData",
];

/// Directories the index leaves out by path (the file manager still shows them).
pub const SHARED_FILES_INDEX_IGNORED_PATHS: &[&str] = &["**/chromium-src", "**/.claude/worktrees", "**/.worktrees"];

/// The built-in path rules plus `GORA_SHARED_FILES_IGNORE_PATHS` (its raw value).
pub fn shared_files_ignored_paths(extra: Option<&str>) -> Vec<String> {
    let extra = extra.unwrap_or("").split(',').map(js_trim).filter(|part| !part.is_empty());
    SHARED_FILES_INDEX_IGNORED_PATHS.iter().copied().chain(extra).map(str::to_owned).collect()
}

/// `.` in a JavaScript regex does not match line terminators, so such a tail leaves the name ordinary.
fn one_line(text: &str) -> bool {
    !text.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
}

const RESERVED_SUFFIXES: &[&str] = &[
    ".db", ".db-wal", ".db-shm", ".db-journal",
    ".sqlite", ".sqlite-wal", ".sqlite-shm", ".sqlite-journal",
    ".sqlite3", ".sqlite3-wal", ".sqlite3-shm", ".sqlite3-journal",
    ".sock", ".key", ".pem", ".p12", ".pfx",
];

fn reserved(part: &str) -> bool {
    // The TypeScript regexes are case-insensitive over ASCII only.
    let lower = part.as_bytes().to_ascii_lowercase();
    let Ok(lower) = std::str::from_utf8(&lower) else { return true };
    matches!(
        lower,
        "vault" | "vault-staging" | "backup" | "backups" | "secret" | "secrets" | "profile" | "data" | "runtime" | ".ssh" | ".gnupg" | ".gora" | ".env"
    ) || lower.strip_prefix(".env.").is_some_and(one_line)
        || lower.strip_prefix(".gora-write-").is_some_and(one_line)
        || RESERVED_SUFFIXES.iter().any(|suffix| lower.ends_with(suffix))
}

/// One path segment the share may hold.
pub fn is_ordinary_name(part: &str) -> bool {
    !part.is_empty() && part != "." && part != ".." && !part.contains(['\\', '\0']) && !reserved(part)
}

/// Both the API and the Samba veto rules reserve the other names.
pub fn is_ordinary_shared_path(path: &str) -> bool {
    path.split('/').all(is_ordinary_name)
}

/// Path rules: `"rootId/dir/sub"` is that directory; `"**/name/sub"` any directory whose path is or ends so.
#[derive(Debug, Clone, Default)]
pub struct PathIgnore {
    exact: HashSet<String>,
    suffixes: Vec<String>,
}

impl PathIgnore {
    pub fn new<S: AsRef<str>>(patterns: &[S]) -> Self {
        let mut ignore = Self::default();
        for raw in patterns {
            let pattern = js_trim(raw.as_ref()).trim_end_matches('/');
            if pattern.is_empty() {
                continue;
            }
            match pattern.strip_prefix("**/") {
                Some("") => {}
                Some(rest) => ignore.suffixes.push(rest.to_owned()),
                None => {
                    ignore.exact.insert(pattern.to_owned());
                }
            }
        }
        ignore
    }

    pub fn active(&self) -> bool {
        !self.exact.is_empty() || !self.suffixes.is_empty()
    }

    /// This directory itself is ignored.
    pub fn directory(&self, root_id: &str, relative_path: &str) -> bool {
        if !self.exact.is_empty() && self.exact.contains(&format!("{root_id}/{relative_path}")) {
            return true;
        }
        self.suffixes.iter().any(|suffix| {
            relative_path == suffix || relative_path.strip_suffix(suffix.as_str()).is_some_and(|head| head.ends_with('/'))
        })
    }

    /// Some directory above this path is ignored.
    pub fn file(&self, root_id: &str, relative_path: &str) -> bool {
        relative_path
            .rmatch_indices('/')
            .any(|(end, _)| end > 0 && self.directory(root_id, &relative_path[..end]))
    }
}

/// A stable text for a rule set (the store re-purges its rows when it changes).
pub fn path_ignore_signature<A: AsRef<str>, B: AsRef<str>>(names: &[A], patterns: &[B]) -> String {
    fn sorted<S: AsRef<str>>(list: &[S]) -> Vec<String> {
        let mut out: Vec<String> = list.iter().map(|s| s.as_ref().to_owned()).collect();
        out.sort_by(|a, b| utf16_cmp(a, b));
        out
    }
    sha256_hex(gora_jsval::stringify(&serde_json::json!([sorted(names), sorted(patterns)])).as_bytes())
}

/// True when a file path lies below an ignored directory (by name or by path).
pub fn is_ignored_index_path(root_id: &str, relative_path: &str, names: &HashSet<String>, ignore: &PathIgnore) -> bool {
    if !names.is_empty() {
        let mut parts = relative_path.split('/');
        parts.next_back();
        if parts.any(|part| names.contains(part)) {
            return true;
        }
    }
    ignore.active() && ignore.file(root_id, relative_path)
}

/// True when this directory, or one above it, is ignored.
pub fn is_ignored_index_directory(root_id: &str, relative_path: &str, names: &HashSet<String>, ignore: &PathIgnore) -> bool {
    is_ignored_index_path(root_id, &format!("{relative_path}/x"), names, ignore)
}
