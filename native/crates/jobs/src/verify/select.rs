//! `verify/select.ts`: which test files a diff touches, over the tree snapshot and the import graph.
use super::fingerprint::{Deps, TreeSnapshot, posix_dirname};
use super::glob::GlobSet;
use gora_files::jsutil::{basename, js_trim, join, utf16_cmp};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::LazyLock;

/// A JavaScript `.`: anything but a line terminator.
const DOT: &str = r"[^\n\r\u{2028}\u{2029}]";

fn built(source: &str) -> Option<Regex> {
    Regex::new(&source.replace("<.>", DOT)).ok()
}

pub fn is_test_file(path: &str) -> bool {
    static TEST: LazyLock<Option<Regex>> =
        LazyLock::new(|| built(r"(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:(?:^|/)test_[^/]+\.py$)|(?:_test\.py$)|(?:(?:^|/)__tests__/)"));
    TEST.as_ref().is_some_and(|re| re.is_match(path))
}

/// Config and setup code that no test imports: a change to it can affect any check.
pub fn is_config_code(path: &str) -> bool {
    static CONFIG: LazyLock<Option<Regex>> = LazyLock::new(|| {
        built(r"(?:^|/)(?:[A-Za-z0-9_.-]+\.config\.[cm]?[jt]s|[A-Za-z0-9_.-]*setup[A-Za-z0-9_.-]*\.[cm]?[jt]sx?|conftest\.py|__mocks__/<.>+|__fixtures__/<.>+|\.babelrc[A-Za-z0-9_.-]*|jest\.[A-Za-z0-9_.-]+|vitest\.[A-Za-z0-9_.-]+|playwright\.[A-Za-z0-9_.-]+)$")
    });
    CONFIG.as_ref().is_some_and(|re| re.is_match(path))
}

pub fn is_code_file(path: &str) -> bool {
    static CODE: LazyLock<Option<Regex>> = LazyLock::new(|| built(r"(?:\.(?:[cm]?[jt]sx?)$)|(?:\.py$)"));
    CODE.as_ref().is_some_and(|re| re.is_match(path))
}

fn unique(values: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    values.into_iter().filter(|v| seen.insert(v.clone())).collect()
}

/// `foo.test.ts` ↔ `foo.ts`, `test_foo.py` ↔ `foo.py` (same folder or a sibling __tests__).
pub fn source_of_test(test_path: &str) -> Vec<String> {
    static JS: LazyLock<Option<Regex>> = LazyLock::new(|| built(r"^(<.>*)\.(?:test|spec)(\.[cm]?[jt]sx?)$"));
    static PY_PREFIX: LazyLock<Option<Regex>> = LazyLock::new(|| built(r"^test_(<.>+\.py)$"));
    static PY_SUFFIX: LazyLock<Option<Regex>> = LazyLock::new(|| built(r"^(<.>+)_test(\.py)$"));
    let dir = posix_dirname(test_path);
    let base = basename(test_path);
    let parent = if dir.ends_with("/__tests__") { posix_dirname(&dir) } else { dir.clone() };
    let mut stems = Vec::new();
    if let Some(js) = JS.as_ref().and_then(|re| re.captures(base)) {
        let (stem, ext) = (&js[1], &js[2]);
        stems.extend([format!("{stem}{ext}"), format!("{stem}.ts"), format!("{stem}.tsx"), format!("{stem}.js")]);
    }
    if let Some(py) = PY_PREFIX.as_ref().and_then(|re| re.captures(base)) {
        stems.push(py[1].to_owned());
    } else if let Some(py) = PY_SUFFIX.as_ref().and_then(|re| re.captures(base)) {
        stems.push(format!("{}{}", &py[1], &py[2]));
    }
    unique(stems).iter().flat_map(|stem| [join(&[&parent, stem]), join(&[&dir, stem])]).collect()
}

pub fn default_base(root: &str, deps: &dyn Deps) -> String {
    let git = |args: &[&str]| deps.git(root, args, None).map(|text| js_trim(&text).to_owned()).ok();
    let attempts: [&dyn Fn() -> Option<String>; 3] = [
        &|| git(&["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]),
        &|| git(&["rev-parse", "--verify", "main"]).map(|_| "main".to_owned()),
        &|| git(&["rev-parse", "--verify", "master"]).map(|_| "master".to_owned()),
    ];
    for attempt in attempts {
        let Some(reference) = attempt().filter(|r| !r.is_empty()) else { continue };
        if let Some(base) = git(&["merge-base", "HEAD", &reference]).filter(|b| !b.is_empty()) {
            return base;
        }
    }
    "HEAD".to_owned()
}

/// Changed files since the base: committed diff plus dirty and untracked ones.
pub fn changed_files(root: &str, snapshot: &TreeSnapshot, deps: &dyn Deps, base: Option<&str>) -> Vec<String> {
    let mut out: BTreeSet<String> = snapshot.dirty.clone();
    let reference = base.map_or_else(|| default_base(root, deps), str::to_owned);
    // An unknown base: only dirty files count.
    if let Ok(text) = deps.git(root, &["diff", "--name-only", "-z", &reference, "HEAD"], None) {
        out.extend(text.split('\0').filter(|p| !p.is_empty()).map(str::to_owned));
    }
    let mut out: Vec<String> = out.into_iter().collect();
    out.sort_by(|a, b| utf16_cmp(a, b));
    out
}

/// The import graph as `verify/import-graph.ts` builds it. The order of `unresolved` decides which file a reason
/// names, so it stays a list.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ImportGraph {
    pub edges: HashMap<String, Vec<String>>,
    pub opaque: HashSet<String>,
    pub unresolved: Vec<String>,
    pub truncated: bool,
    pub code_files: HashSet<String>,
}

/// Files that import (transitively) any of the given files, those included.
pub fn dependents<'a>(graph: &'a ImportGraph, targets: impl IntoIterator<Item = &'a str>) -> HashSet<&'a str> {
    let mut reverse: HashMap<&str, Vec<&str>> = HashMap::new();
    for (from, tos) in &graph.edges {
        for to in tos {
            reverse.entry(to).or_default().push(from);
        }
    }
    let mut seen = HashSet::new();
    let mut stack: Vec<&str> = targets.into_iter().collect();
    while let Some(file) = stack.pop() {
        if seen.insert(file) {
            stack.extend(reverse.get(file).into_iter().flatten().copied());
        }
    }
    seen
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Scoped {
    /// `None`: run the whole command.
    pub files: Option<Vec<String>>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub none: bool,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<usize>,
}

fn whole(reason: String) -> Scoped {
    Scoped { files: None, none: false, reason, total: None }
}

fn nothing(reason: String) -> Scoped {
    Scoped { files: Some(Vec::new()), none: true, reason, total: None }
}

/// Narrow a `scope: tests` check to the test files a diff can affect.
pub fn scope_tests(
    covers: &[String],
    inputs: &[String],
    snapshot: &TreeSnapshot,
    graph: Option<&ImportGraph>,
    changed: Option<&[String]>,
) -> Scoped {
    let cover_set = GlobSet::new(covers);
    let input_set = GlobSet::new(inputs);
    let in_scope = |p: &str| {
        if covers.is_empty() { is_test_file(p) && (inputs.is_empty() || input_set.matches(p)) } else { cover_set.matches(p) }
    };
    let mut tests: Vec<&str> = snapshot.blobs.keys().map(String::as_str).filter(|p| in_scope(p)).collect();
    tests.sort_by(|a, b| utf16_cmp(a, b));
    let Some(changed) = changed else { return whole("no diff given: whole suite".into()) };
    if tests.is_empty() {
        return whole("no test files found by covers/inputs: whole command".into());
    }
    let relevant: Vec<&str> =
        changed.iter().map(String::as_str).filter(|p| inputs.is_empty() || input_set.matches(p) || in_scope(p)).collect();
    if relevant.is_empty() {
        return nothing("no changed file feeds this check".into());
    }
    let Some(graph) = graph.filter(|g| !g.truncated) else { return whole("no usable import graph: whole suite".into()) };
    if let Some(unknown) = relevant.iter().find(|p| !is_code_file(p)) {
        return whole(format!("non-source change ({unknown}): whole suite"));
    }
    if let Some(deleted) = relevant.iter().find(|p| !snapshot.blobs.contains_key(**p) && is_code_file(p)) {
        return whole(format!("a source file was deleted ({deleted}): whole suite"));
    }
    if let Some(config) = relevant.iter().find(|p| is_config_code(p)) {
        return whole(format!("config or setup code changed ({config}): whole suite"));
    }
    if let Some(unmapped) = relevant.iter().find(|p| !graph.code_files.contains(**p)) {
        return whole(format!("{unmapped} is not in the import graph: whole suite"));
    }
    let reach = dependents(graph, relevant.iter().copied());
    // A test (or a module a test chain goes through) with an import the graph could not place.
    let test_set: HashSet<&str> = tests.iter().copied().collect();
    let mut from_tests: Option<HashSet<&str>> = None;
    let risky = graph.unresolved.iter().find(|f| {
        let f = f.as_str();
        test_set.contains(f)
            || reach.contains(f)
            || from_tests
                .get_or_insert_with(|| {
                    // Everything any test reaches through imports.
                    let mut seen = HashSet::new();
                    let mut stack: Vec<&str> = tests.clone();
                    while let Some(file) = stack.pop() {
                        if seen.insert(file) {
                            stack.extend(graph.edges.get(file).into_iter().flatten().map(String::as_str));
                        }
                    }
                    seen
                })
                .contains(f)
    });
    if let Some(risky) = risky {
        return whole(format!("{risky} has an import the graph could not place: whole suite"));
    }
    let relevant_set: HashSet<&str> = relevant.iter().copied().collect();
    let mut affected: HashSet<&str> = tests
        .iter()
        .copied()
        .filter(|test| reach.contains(test) || source_of_test(test).iter().any(|s| relevant_set.contains(s.as_str())))
        .collect();
    // An opaque module could be loaded by anything in its folder.
    let opaque_folders: HashSet<String> = relevant.iter().filter(|f| graph.opaque.contains(**f)).map(|f| posix_dirname(f)).collect();
    affected.extend(tests.iter().copied().filter(|test| opaque_folders.contains(&posix_dirname(test))));
    if affected.is_empty() {
        return nothing(format!("{} changed source file(s), no test imports them", relevant.len()));
    }
    let count = affected.len();
    let mut files: Vec<String> = affected.into_iter().map(str::to_owned).collect();
    files.sort_by(|a, b| utf16_cmp(a, b));
    Scoped {
        files: Some(files),
        none: false,
        reason: format!("{count} of {} test file(s) import the {} changed file(s)", tests.len(), relevant.len()),
        total: Some(tests.len()),
    }
}
