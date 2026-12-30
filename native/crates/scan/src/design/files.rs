//! `files.ts`: the breadth first, budgeted file listing and its fingerprint.
use super::js;
use crate::jsre;
use crate::walk::{is_ignored_dir, is_source_file, is_tsconfig};
use sha1::{Digest, Sha1};
use std::collections::HashSet;
use std::time::UNIX_EPOCH;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FileKind {
    Source,
    Style,
    Config,
    Package,
    Tsconfig,
    /// .md / .mdx: listed only.
    Page,
}

#[derive(Clone, Debug)]
pub struct ScanFile {
    /// Root-relative, posix separators.
    pub path: String,
    pub abs: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub kind: FileKind,
}

const MAX_LISTED: usize = 60_000;
const MAX_DEPTH: u32 = 14;

pub fn kind_of_path(rel: &str) -> Option<FileKind> {
    let base = js::base_of(rel);
    if base == "package.json" {
        return (rel.split('/').count() <= 6).then_some(FileKind::Package);
    }
    if is_tsconfig(rel) {
        return Some(FileKind::Tsconfig);
    }
    if jsre!(r"(^|\/)tailwind\.config\.(ts|js|mjs|cjs|mts|cts)$").is_match(rel) {
        return Some(FileKind::Config);
    }
    if jsre!(r"\.(css|pcss|postcss|scss|sass|less)$", "i").is_match(base) && !jsre!(r"\.min\.css$", "i").is_match(base) {
        return Some(FileKind::Style);
    }
    if is_source_file(rel) {
        return Some(FileKind::Source);
    }
    jsre!(r"\.(mdx?|markdown)$", "i").is_match(base).then_some(FileKind::Page)
}

pub struct Listing {
    /// Sorted by path.
    pub files: Vec<ScanFile>,
    /// Source and style files beyond `max_files`.
    pub skipped: u32,
    pub list_capped: bool,
    pub expired: bool,
}

fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
    // `Math.round(stats.mtimeMs)`: seconds * 1000 + nanoseconds / 1e6, as doubles
    let Ok(time) = meta.modified() else { return 0 };
    let ms = match time.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_secs() as f64 * 1000.0 + f64::from(d.subsec_nanos()) / 1e6,
        Err(e) => {
            let d = e.duration();
            -(d.as_secs() as f64 * 1000.0 + f64::from(d.subsec_nanos()) / 1e6)
        }
    };
    js::round(ms) as i64
}

pub fn list_scan_files(root: &str, max_files: usize, expired: &dyn Fn() -> bool, exclude_dirs: &[String]) -> Listing {
    let skip: HashSet<&str> = exclude_dirs.iter().map(|d| d.strip_prefix("./").unwrap_or(d).trim_end_matches('/')).filter(|d| !d.is_empty()).collect();
    let mut listed: Vec<ScanFile> = Vec::new();
    let mut queue: Vec<(String, String, u32)> = vec![(root.to_owned(), String::new(), 0)];
    let (mut list_capped, mut timed_out) = (false, false);
    while !queue.is_empty() && !list_capped {
        let mut next = Vec::new();
        for (abs, rel_dir, depth) in &queue {
            if expired() {
                timed_out = true;
                break;
            }
            let Ok(read) = std::fs::read_dir(abs) else { continue };
            let mut entries = Vec::new();
            let mut failed = false;
            for e in read {
                let Ok(e) = e else {
                    failed = true;
                    break;
                };
                if let Ok(kind) = e.file_type() {
                    entries.push((e.file_name().to_string_lossy().into_owned(), kind));
                }
            }
            if failed || entries.iter().any(|(n, _)| n == "pyvenv.cfg") {
                continue;
            }
            entries.sort_by(|a, b| js::cmp_utf16(&a.0, &b.0));
            for (name, kind) in entries {
                if kind.is_symlink() {
                    continue;
                }
                let rel = if rel_dir.is_empty() { name.clone() } else { format!("{rel_dir}/{name}") };
                if kind.is_dir() {
                    if is_ignored_dir(&name) || name == "public" || name == "storybook-static" || name.starts_with('.') {
                        continue;
                    }
                    if skip.contains(rel.as_str()) || depth + 1 > MAX_DEPTH {
                        continue;
                    }
                    next.push((crate::js::join(&[abs, &name]), rel, depth + 1));
                } else if kind.is_file() {
                    let Some(file_kind) = kind_of_path(&rel) else { continue };
                    if listed.len() >= MAX_LISTED {
                        list_capped = true;
                        break;
                    }
                    listed.push(ScanFile { abs: crate::js::join(&[abs, &name]), path: rel, size: 0, mtime_ms: 0, kind: file_kind });
                }
            }
            if list_capped {
                break;
            }
        }
        if timed_out {
            break;
        }
        queue = next;
    }

    // packages, tsconfigs, configs and pages always; sources and styles up to `max_files`, the shallowest first
    let readable = |f: &ScanFile| matches!(f.kind, FileKind::Source | FileKind::Style);
    let mut ranked: Vec<(usize, usize)> = listed.iter().enumerate().filter(|(_, f)| readable(f)).map(|(i, f)| (f.path.split('/').count(), i)).collect();
    ranked.sort_unstable();
    let total = ranked.len();
    let kept: HashSet<usize> = ranked.into_iter().take(max_files).map(|r| r.1).collect();
    let skipped = total.saturating_sub(max_files) as u32;
    let mut chosen: Vec<ScanFile> = listed.into_iter().enumerate().filter(|(i, f)| !readable(f) || kept.contains(i)).map(|(_, f)| f).collect();
    chosen.sort_by(|a, b| js::cmp_utf16(&a.path, &b.path));

    let stats = crate::pool::map(&chosen, |f| std::fs::metadata(&f.abs).ok().map(|m| (m.len(), mtime_ms(&m))));
    for (f, stat) in chosen.iter_mut().zip(stats) {
        // vanished while scanning: size 0
        if let Some((size, mtime)) = stat {
            (f.size, f.mtime_ms) = (size, mtime);
        }
    }
    Listing { files: chosen, skipped, list_capped, expired: timed_out }
}

/// Same value = same files (path, size and mtime of every listed file).
pub fn fingerprint_of(files: &[ScanFile]) -> String {
    let mut h = Sha1::new();
    for f in files {
        h.update(format!("{}\u{1f}{}\u{1f}{}\u{1e}", f.path, f.size, f.mtime_ms).as_bytes());
    }
    super::hex(&h.finalize())[..20].to_owned()
}
