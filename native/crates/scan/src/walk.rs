//! `extract/walk.ts` and `extract/walk-python.ts`: which files are read.
use crate::fs::ExtractorFs;
use crate::{js, jsre};

pub const PY_SKIPPED_DIRS: [&str; 11] = ["venv", ".venv", "site-packages", "__pycache__", ".local", ".tox", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".eggs", ".ipynb_checkpoints"];
/// Skipped only for Python and SQL files (a TypeScript folder with these names is fine).
const PY_ONLY_SKIPPED: [&str; 5] = ["env", "tests", "test", "testing", "alembic_versions"];
const IGNORED: [&str; 28] = [
    "node_modules", "dist", "build", ".git", ".gora", ".next", "coverage", ".claude", "__tests__", "__fixtures__", ".turbo",
    "tmp", "temp", "__mocks__", "mocks", "output", "outputs", "artifacts", "out", "target", "vendor", ".output", ".nuxt", ".svelte-kit", ".vercel", ".cache", ".parcel-cache", "storybook-static",
];

pub fn is_ignored_dir(name: &str) -> bool {
    IGNORED.contains(&name) || PY_SKIPPED_DIRS.contains(&name)
}

/// True when any directory segment of a root-relative path is ignored.
pub fn is_ignored_rel(rel: &str) -> bool {
    let mut segs: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
    segs.pop();
    segs.into_iter().any(is_ignored_dir)
}

/// Plain JavaScript.
pub fn is_js_file(name: &str) -> bool {
    jsre!(r"\.(js|jsx|mjs|cjs)$").is_match(name)
}

pub fn is_source_file(rel: &str) -> bool {
    let base = rel.rsplit('/').next().unwrap_or(rel);
    if !jsre!(r"\.(ts|tsx|mts|js|jsx|mjs|cjs)$").is_match(base) || jsre!(r"\.d\.(ts|mts)$").is_match(base) {
        return false;
    }
    if jsre!(r"\.(test|spec)\.(ts|tsx|mts|js|jsx|mjs|cjs)$").is_match(base) {
        return false;
    }
    if is_js_file(base) {
        if jsre!(r"(\.(min|bundle|chunk|umd|esm|prod)\.[mc]?js|-min\.js|\.config\.[mc]?js|(^|\/)(\.?eslintrc|\.?prettierrc|babel\.config|jest\.setup|setupTests)\.[mc]?js)$").is_match(base) {
            return false;
        }
        let mut dirs: Vec<&str> = rel.split('/').collect();
        dirs.pop();
        if dirs.iter().any(|s| matches!(*s, "public" | "static" | "assets" | "bundles" | "bundle" | "min" | "third_party" | "generated" | "dist-electron")) {
            return false;
        }
    }
    true
}

/// Minified or bundled output by what is inside: a very long line or a bundler runtime.
pub fn looks_bundled(text: &str) -> bool {
    // a string has at least as many bytes as UTF-16 units
    if text.len() < 4000 || js::js_len(text) < 4000 {
        return false;
    }
    if text.split('\n').any(|line| line.len() > 1500 && js::js_len(line) > 1500) {
        return true;
    }
    let head = js::js_take(text, 20_000);
    jsre!(r"__webpack_require__|webpackChunk|webpackJsonp|parcelRequire|System\.register\(|define\.amd\b.*\bfactory\b").is_match(head) && js::js_len(text) > 40_000
}

pub fn is_package_json(rel: &str) -> bool {
    rel.ends_with("/package.json") || rel == "package.json"
}
pub fn is_tsconfig(rel: &str) -> bool {
    jsre!(r"(^|\/)tsconfig[^/]*\.json$").is_match(rel)
}
pub fn is_python_file(rel: &str) -> bool {
    rel.ends_with(".py") && !jsre!(r"(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$").is_match(rel)
}
pub fn is_sql_file(rel: &str) -> bool {
    rel.ends_with(".sql")
}
pub fn is_prisma_file(rel: &str) -> bool {
    crate::extract::prisma::is_prisma_file(rel)
}

pub fn is_listed(rel: &str) -> bool {
    is_source_file(rel) || is_package_json(rel) || is_tsconfig(rel) || is_python_file(rel) || is_sql_file(rel) || is_prisma_file(rel)
}

/// True when a .py/.sql file lies under a directory that is not project code.
pub fn is_py_ignored_rel(rel: &str) -> bool {
    let mut dirs: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
    dirs.pop();
    dirs.iter().any(|s| PY_SKIPPED_DIRS.contains(s) || PY_ONLY_SKIPPED.contains(s) || s.ends_with(".egg-info") || s.ends_with(".dist-info"))
        || dirs.windows(2).any(|w| w[0] == "migrations" && w[1] == "versions")
}

#[derive(Default, Debug)]
pub struct Listing {
    /// Absolute paths.
    pub sources: Vec<String>,
    pub packages: Vec<String>,
    pub tsconfigs: Vec<String>,
    pub py_sources: Vec<String>,
    pub sql_files: Vec<String>,
    pub prisma_files: Vec<String>,
}

/// Lists the files and applies the ignore rules to the path relative to the root.
pub fn walk_root(root: &str, fs: &dyn ExtractorFs, skip_dirs: &[String], only_dirs: Option<&[String]>) -> Listing {
    let mut listing = Listing::default();
    let mut seen = std::collections::HashSet::new();
    for entry in fs.list_files(root, skip_dirs, only_dirs) {
        let abs = if entry.starts_with('/') { entry } else { js::join(&[root, &entry]) };
        if !seen.insert(abs.clone()) {
            continue;
        }
        let rel = js::relative(root, &abs);
        if rel.starts_with("..") || is_ignored_rel(&rel) {
            continue;
        }
        if is_prisma_file(&rel) {
            listing.prisma_files.push(abs);
        } else if is_python_file(&rel) || is_sql_file(&rel) {
            if !is_py_ignored_rel(&rel) {
                if is_sql_file(&rel) { listing.sql_files.push(abs) } else { listing.py_sources.push(abs) }
            }
        } else if is_source_file(&rel) {
            listing.sources.push(abs);
        } else if is_package_json(&rel) && rel.split('/').count() <= 5 {
            listing.packages.push(abs);
        } else if is_tsconfig(&rel) {
            listing.tsconfigs.push(abs);
        }
    }
    js::sort_strings(&mut listing.sources);
    js::sort_strings(&mut listing.py_sources);
    js::sort_strings(&mut listing.sql_files);
    js::sort_strings(&mut listing.prisma_files);
    listing
}
