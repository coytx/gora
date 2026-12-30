//! The file access of the extractors: the real disk, or an in-memory project for tests.
use crate::js;
use crate::walk::{self, is_listed};
use std::collections::HashSet;
use std::path::Path;

pub trait ExtractorFs: Sync {
    /// Source files plus package.json / tsconfig*.json under `root`. `skip_dirs` (root-relative) are not entered;
    /// with `only_dirs`, only these are (and the root's own files).
    fn list_files(&self, root: &str, skip_dirs: &[String], only_dirs: Option<&[String]>) -> Vec<String>;
    /// The file as UTF-8 text; the error is worded as Node words it.
    fn read_file(&self, abs: &str) -> Result<String, String>;
}

const MAX_LISTED: usize = 40_000;

pub struct NodeFs;

fn node_error(e: &std::io::Error, call: &str, path: &str) -> String {
    use std::io::ErrorKind as E;
    let code = match e.kind() {
        E::NotFound => "ENOENT: no such file or directory",
        E::PermissionDenied => "EACCES: permission denied",
        E::IsADirectory => return "EISDIR: illegal operation on a directory, read".into(),
        E::NotADirectory => "ENOTDIR: not a directory",
        _ => return e.to_string(),
    };
    format!("{code}, {call} '{path}'")
}

impl ExtractorFs for NodeFs {
    fn list_files(&self, root: &str, skip_dirs: &[String], only_dirs: Option<&[String]>) -> Vec<String> {
        let skip: HashSet<&str> = skip_dirs.iter().map(String::as_str).filter(|d| !d.is_empty()).collect();
        let only: Option<Vec<&str>> = match only_dirs {
            Some(d) if !d.is_empty() => Some(d.iter().map(String::as_str).filter(|d| !d.is_empty()).collect()),
            _ => None,
        };
        let mut out = Vec::new();
        visit(root, "", &skip, only.as_deref(), &mut out);
        out
    }

    fn read_file(&self, abs: &str) -> Result<String, String> {
        let bytes = std::fs::read(abs).map_err(|e| node_error(&e, "open", abs))?;
        Ok(String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
    }
}

fn visit(dir: &str, rel_dir: &str, skip: &HashSet<&str>, only: Option<&[&str]>, out: &mut Vec<String>) {
    if out.len() >= MAX_LISTED {
        return;
    }
    let inside = |rel: &str| rel.is_empty() || only.is_none_or(|o| o.iter().any(|d| rel == *d || rel.strip_prefix(d).is_some_and(|r| r.starts_with('/'))));
    let on_the_way = |rel: &str| inside(rel) || only.is_some_and(|o| o.iter().any(|d| d.strip_prefix(rel).is_some_and(|r| r.starts_with('/'))));
    let Ok(read) = std::fs::read_dir(Path::new(dir)) else { return };
    let mut entries = Vec::new();
    for e in read {
        let Ok(e) = e else { return };
        let Ok(kind) = e.file_type() else { continue };
        entries.push((e.file_name().to_string_lossy().into_owned(), kind));
    }
    // a virtualenv, whatever its name
    if entries.iter().any(|(n, _)| n == "pyvenv.cfg") {
        return;
    }
    entries.sort_by(|a, b| js::cmp_utf16(&a.0, &b.0));
    for (name, kind) in entries {
        if kind.is_symlink() {
            continue;
        }
        let abs = js::join(&[dir, &name]);
        let rel = if rel_dir.is_empty() { name.clone() } else { format!("{rel_dir}/{name}") };
        if kind.is_dir() {
            if walk::is_ignored_dir(&name) || skip.contains(rel.as_str()) || !on_the_way(&rel) {
                continue;
            }
            visit(&abs, &rel, skip, only, out);
        } else if kind.is_file() && is_listed(&rel) && inside(rel_dir) {
            out.push(abs);
        }
    }
}

/// An in-memory project: file path relative to the root -> text, listed in the given order.
pub struct MemFs {
    pub root: String,
    pub files: Vec<(String, String)>,
}

impl ExtractorFs for MemFs {
    fn list_files(&self, _root: &str, _skip_dirs: &[String], _only_dirs: Option<&[String]>) -> Vec<String> {
        self.files.iter().map(|(rel, _)| js::join(&[&self.root, rel])).collect()
    }
    fn read_file(&self, abs: &str) -> Result<String, String> {
        let rel = js::relative(&self.root, abs);
        self.files.iter().find(|(r, _)| *r == rel).map(|(_, t)| t.clone()).ok_or_else(|| format!("ENOENT: {abs}"))
    }
}
