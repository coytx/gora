//! The path rules of `janitor/policy.ts`. Pure: paths as text, nothing is read.
use crate::verify::command::{relative, resolve};

/// Folders no rule ever deletes in or under, however they were reached.
pub const NEVER_DELETE_ROOTS: &[&str] = &[
    "/", "/srv", "/srv/sites", "/srv/gora", "/home", "/root", "/etc", "/usr", "/var", "/opt", "/bin", "/lib", "/boot", "/proc",
    "/sys", "/dev",
];

/// Regenerable folders, directly below a worktree or one package deep.
pub const REGENERABLE_DIRS: &[&str] = &[
    "node_modules", ".next", ".nuxt", ".turbo", ".cache", ".vite", ".parcel-cache", ".svelte-kit", ".gradle", "__pycache__",
    ".pytest_cache", "dist", "build", "coverage", "playwright-report", "test-results",
];

/// Agent caches, relative to the agents' home: all regenerable, none holds a login or a setting.
pub const CACHE_DIRS: &[&str] = &[
    ".npm/_cacache", ".cache/pip", ".cache/yarn", ".cache/pnpm", ".cache/node-gyp", ".cache/electron", ".cache/go-build",
    ".cache/puppeteer", ".local/share/pnpm/store", ".gradle/caches", ".cargo/registry/cache", ".bun/install/cache",
];

/// `child` is strictly inside `root`, after normalisation; no `..` tricks, no NUL.
pub fn is_strictly_inside(root: &str, child: &str) -> bool {
    if root.contains('\0') || child.contains('\0') || !root.starts_with('/') || !child.starts_with('/') {
        return false;
    }
    let rel = relative(root, child);
    !rel.is_empty() && !rel.starts_with("..")
}

pub fn is_forbidden_target(target: &str, extra_roots: &[&str]) -> bool {
    if target.contains('\0') || !target.starts_with('/') {
        return true;
    }
    let clean = resolve("/", target);
    NEVER_DELETE_ROOTS.contains(&clean.as_str())
        || clean.starts_with("/srv/sites/")
        || extra_roots.iter().any(|root| resolve("/", root) == clean)
}

fn parts_below(root: &str, path: &str) -> Vec<String> {
    relative(root, path).split('/').map(str::to_owned).collect()
}

fn two_plain_parts(parts: &[String]) -> bool {
    parts.len() == 2 && parts.iter().all(|part| !part.is_empty() && part != "." && part != "..")
}

/// Exactly `<root>/<project>/<name>`, not a project's own folder and not a folder that contains one.
pub fn is_safe_worktree_path<P: AsRef<str>>(path: &str, worktrees_root: &str, project_paths: &[P]) -> bool {
    if !is_strictly_inside(worktrees_root, path) || !two_plain_parts(&parts_below(worktrees_root, path)) {
        return false;
    }
    let clean = resolve("/", path);
    // `resolve` of a relative project path starts at the process's folder.
    let base = std::env::current_dir().map_or_else(|_| "/".into(), |dir| dir.to_string_lossy().into_owned());
    !project_paths.iter().any(|project| {
        let project = resolve(&base, project.as_ref());
        project == clean || is_strictly_inside(&clean, &project)
    })
}

/// `<artifacts root>/<project>/<chat>`: exactly two levels below the root.
pub fn is_safe_artifact_path(path: &str, artifacts_root: &str) -> bool {
    is_strictly_inside(artifacts_root, path) && two_plain_parts(&parts_below(artifacts_root, path))
}

pub fn is_regenerable_name(name: &str) -> bool {
    REGENERABLE_DIRS.contains(&name)
}

/// One line of `git status --porcelain=v1`: does it show work? Gora's own `.gora/` folder is not work.
pub fn porcelain_counts_as_work(line: &str) -> bool {
    // `line.slice(3)`: three UTF-16 units.
    let units: Vec<u16> = line.encode_utf16().skip(3).collect();
    let rest = String::from_utf16_lossy(&units);
    let body = gora_files::jsutil::js_trim(&rest);
    let path = body.rsplit(" -> ").next().unwrap_or(body);
    let path = path.strip_prefix('"').unwrap_or(path);
    let path = path.strip_suffix('"').unwrap_or(path);
    !(path == ".gora" || path.starts_with(".gora/"))
}

/// The cache folders of an agents' home.
pub fn cache_dirs_of(home: &str) -> Vec<String> {
    CACHE_DIRS
        .iter()
        .map(|dir| gora_files::jsutil::join(&[home, dir]))
        .filter(|dir| is_strictly_inside(home, dir))
        .collect()
}
