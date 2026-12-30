//! `repo-layout.ts`: which folders are git checkouts and which of them only copy another one, read from the files git
//! leaves behind.
use crate::js;
use crate::jsre;
use crate::units::DetectFs;
use std::collections::{HashMap, HashSet};

const MAX_DEPTH: u32 = 5;
const MAX_DIRS: u32 = 3000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CheckoutKind {
    Primary,
    Worktree,
    Submodule,
    Clone,
}

#[derive(Clone, Debug)]
pub struct Checkout {
    /// Folder relative to the project root; "" is the root itself.
    pub dir: String,
    pub kind: CheckoutKind,
    pub origin: Option<String>,
    pub gitdir: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum GitFileKind {
    Worktree,
    Submodule,
    Other,
}

pub fn parse_git_file(text: &str) -> Option<(String, GitFileKind)> {
    let m = jsre!(r"^\s*gitdir:\s*(.+?)\s*$", "m").captures(text)?;
    let gitdir = m[1].replace('\\', "/");
    let kind = if jsre!(r"\/worktrees\/[^/]+\/?$").is_match(&gitdir) {
        GitFileKind::Worktree
    } else if gitdir.contains("/modules/") {
        GitFileKind::Submodule
    } else {
        GitFileKind::Other
    };
    Some((gitdir, kind))
}

pub fn origin_of_config(text: &str) -> Option<String> {
    let mut in_origin = false;
    for raw in text.split('\n') {
        let line = js::trim(raw);
        if line.starts_with('[') {
            in_origin = jsre!(r#"^\[remote\s+"origin"\]$"#).is_match(line);
            continue;
        }
        if !in_origin {
            continue;
        }
        if let Some(m) = jsre!(r"^url\s*=\s*(.+)$").captures(line) {
            return Some(normalise_remote(js::trim(&m[1])));
        }
    }
    None
}

pub fn normalise_remote(url: &str) -> String {
    let u = url.strip_prefix("git+").unwrap_or(url);
    let u = jsre!(r"^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?", "i").replace(u, "");
    let mut u = jsre!(r"^[^@/]+@").replace(&u, "").into_owned();
    // the first `:` that is not a port (`(?!\d+\/)`)
    let colon = u.match_indices(':').map(|(i, _)| i).find(|&i| {
        let rest = &u[i + 1..];
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        digits == 0 || rest.as_bytes().get(digits) != Some(&b'/')
    });
    if let Some(i) = colon {
        u.replace_range(i..=i, "/");
    }
    let u = jsre!(r"\.git\/?$").replace(&u, "");
    u.trim_end_matches('/').to_lowercase()
}

pub fn detect_checkouts(fs: &dyn DetectFs) -> Vec<Checkout> {
    let mut found = Vec::new();
    let mut visited = 0;
    visit(fs, "", 0, &mut visited, &mut found);
    found
}

fn visit(fs: &dyn DetectFs, dir: &str, depth: u32, visited: &mut u32, found: &mut Vec<Checkout>) {
    *visited += 1;
    if *visited > MAX_DIRS + 1 {
        return;
    }
    let Some(mut entries) = fs.list_dir(dir) else { return };
    let at = |name: &str| if dir.is_empty() { name.to_owned() } else { format!("{dir}/{name}") };
    if let Some(git) = entries.iter().find(|e| e.name == ".git") {
        if git.dir {
            let origin = origin_of_config(&fs.read_text(&at(".git/config")).unwrap_or_default());
            found.push(Checkout { dir: dir.to_owned(), kind: CheckoutKind::Primary, origin, gitdir: None });
        } else {
            match parse_git_file(&fs.read_text(&at(".git")).unwrap_or_default()) {
                Some((gitdir, GitFileKind::Worktree)) => {
                    found.push(Checkout { dir: dir.to_owned(), kind: CheckoutKind::Worktree, origin: None, gitdir: Some(gitdir) });
                    // a worktree holds a whole copy of its checkout: never read into it
                    if depth > 0 {
                        return;
                    }
                }
                Some((gitdir, GitFileKind::Submodule)) => found.push(Checkout { dir: dir.to_owned(), kind: CheckoutKind::Submodule, origin: None, gitdir: Some(gitdir) }),
                _ => {}
            }
        }
    }
    if depth >= MAX_DEPTH {
        return;
    }
    entries.sort_by(|a, b| js::cmp_utf16(&a.name, &b.name));
    for e in entries {
        if e.dir && !is_skipped(&e.name) {
            visit(fs, &at(&e.name), depth + 1, visited, found);
        }
    }
}

fn is_skipped(name: &str) -> bool {
    matches!(
        name,
        "node_modules" | "dist" | "build" | "out" | "target" | "vendor" | ".git" | ".venv" | "venv" | "env" | "__pycache__" | ".next" | ".turbo" | "coverage" | ".cache" | ".tox" | "site-packages" | ".gradle" | ".nuxt" | ".svelte-kit"
    )
}

fn depth_of(dir: &str) -> usize {
    if dir.is_empty() { 0 } else { dir.split('/').count() }
}

/// The folders that only duplicate another checkout: linked worktrees and second clones of one repository.
pub fn copy_dirs(checkouts: &[Checkout]) -> Vec<String> {
    let mut out: Vec<String> = checkouts.iter().filter(|c| c.kind == CheckoutKind::Worktree && !c.dir.is_empty()).map(|c| c.dir.clone()).collect();
    let mut by_origin: HashMap<&str, Vec<&Checkout>> = HashMap::new();
    for c in checkouts {
        if c.kind == CheckoutKind::Primary
            && let Some(origin) = c.origin.as_deref().filter(|o| !o.is_empty())
        {
            by_origin.entry(origin).or_default().push(c);
        }
    }
    for mut list in by_origin.into_values() {
        if list.len() < 2 {
            continue;
        }
        list.sort_by(|a, b| depth_of(&a.dir).cmp(&depth_of(&b.dir)).then_with(|| js::cmp_utf16(&a.dir, &b.dir)));
        out.extend(list.iter().skip(1).filter(|c| !c.dir.is_empty()).map(|c| c.dir.clone()));
    }
    let mut seen = HashSet::new();
    out.retain(|d| seen.insert(d.clone()));
    js::sort_strings(&mut out);
    out
}

/// True when `rel` is `dir` or lies under it.
pub fn under_dir(rel: &str, dir: &str) -> bool {
    !dir.is_empty() && rel.strip_prefix(dir).is_some_and(|r| r.is_empty() || r.starts_with('/'))
}

pub fn detect_copy_dirs(fs: &dyn DetectFs) -> Vec<String> {
    copy_dirs(&detect_checkouts(fs))
}

/// The one primary checkout below a root that is not a repository itself.
pub fn primary_below(checkouts: &[Checkout]) -> Option<String> {
    let primaries: Vec<&Checkout> = checkouts.iter().filter(|c| c.kind == CheckoutKind::Primary).collect();
    if primaries.is_empty() {
        return None;
    }
    if primaries.iter().any(|c| c.dir.is_empty()) {
        return Some(String::new());
    }
    let copies: HashSet<String> = copy_dirs(checkouts).into_iter().collect();
    let count = |c: &Checkout| {
        let tail = format!("{}/.git", js::basename(&c.dir));
        checkouts
            .iter()
            .filter(|w| w.kind == CheckoutKind::Worktree && jsre!(r"\/worktrees\/[^/]+\/?$").replace(w.gitdir.as_deref().unwrap_or(""), "").ends_with(&tail))
            .count()
    };
    let mut real: Vec<(&Checkout, usize)> = primaries.into_iter().filter(|c| !copies.contains(&c.dir)).map(|c| (c, count(c))).collect();
    real.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| depth_of(&a.0.dir).cmp(&depth_of(&b.0.dir))).then_with(|| js::cmp_utf16(&a.0.dir, &b.0.dir)));
    real.first().map(|c| c.0.dir.clone())
}
