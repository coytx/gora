//! `states.ts`: does the code of a screen show a loading, empty or error state? Text heuristics over the route file, what
//! it imports within two hops and the Next `loading.*` / `error.*` convention files.
use super::context::ScanContext;
use super::facts::{StateEvidence, StateHints, States};
use super::files::FileKind;
use super::graph::{ImportGraph, reachable};
use super::js;
use super::types::{ScanRoute, limits};
use crate::jsre;
use std::collections::HashMap;

const MAX_TEXT: usize = 200_000;
const MAX_HOPS: u32 = 2;
const MAX_FILES_PER_ROUTE: usize = 40;

/// Blanks comments (keeps newlines) and leaves strings; `'`/`"` strings end at a newline.
pub fn strip_comments(src: &str) -> String {
    let text = js::take_str(src, MAX_TEXT);
    let b = text.as_bytes();
    let n = b.len();
    let mut out: Vec<u8> = Vec::with_capacity(n);
    let mut i = 0;
    while i < n {
        let c = b[i];
        let d = b.get(i + 1).copied();
        if c == b'/' && d == Some(b'/') {
            while i < n && b[i] != b'\n' {
                out.push(b' ');
                i += 1;
            }
        } else if c == b'/' && d == Some(b'*') {
            out.extend_from_slice(b"  ");
            i += 2;
            while i < n && !(b[i] == b'*' && b.get(i + 1) == Some(&b'/')) {
                out.push(if b[i] == b'\n' { b'\n' } else { b' ' });
                i += 1;
            }
            if i < n {
                out.extend_from_slice(b"  ");
                i += 2;
            }
        } else if c == b'"' || c == b'\'' || c == b'`' {
            out.push(c);
            i += 1;
            while i < n {
                let e = b[i];
                if e == b'\\' && i + 1 < n {
                    // the escaped character whole
                    let len = 1 + text.get(i + 1..).and_then(|s| s.chars().next()).map_or(1, char::len_utf8);
                    out.extend_from_slice(b.get(i..i + len).unwrap_or(&b[i..]));
                    i += len;
                    continue;
                }
                if e == b'\n' && c != b'`' {
                    break;
                }
                out.push(e);
                i += 1;
                if e == c {
                    break;
                }
            }
        } else {
            out.push(c);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn first(re: &regex::Regex, text: &str) -> Option<usize> {
    re.find(text).map(|m| m.start())
}

fn ident_before(text: &str, at: usize, dot: bool) -> bool {
    at > 0 && {
        let c = text.as_bytes()[at - 1];
        c.is_ascii_alphanumeric() || c == b'_' || c == b'$' || (dot && c == b'.')
    }
}

/// `(?<![\w$.])word\s*(?:&&|\?(?![.?]))`
fn condition(text: &str, word: &str) -> Option<usize> {
    text.match_indices(word).map(|(i, _)| i).find(|&i| {
        if ident_before(text, i, true) {
            return false;
        }
        let rest = js::trim_start(&text[i + word.len()..]).as_bytes();
        rest.starts_with(b"&&") || (rest.first() == Some(&b'?') && !matches!(rest.get(1), Some(b'.' | b'?')))
    })
}

/// `{error}` that is neither a destructuring nor a call argument.
fn braced_error(text: &str) -> Option<usize> {
    jsre!(r"\{\s*error\s*\}").find_iter(text).map(|m| m.start()).find(|&at| {
        let before = &text[..at];
        let trimmed = js::trim_end(before);
        let declared = trimmed.len() < before.len() && ["const", "let", "var", "import", "type"].iter().any(|w| trimmed.ends_with(w));
        !declared && !trimmed.ends_with('(') && !trimmed.ends_with(',')
    })
}

/// The earliest hit of each of loading, empty, error.
fn scan_text(text: &str) -> [Option<u32>; 3] {
    let clean = strip_comments(text);
    let t = clean.as_str();
    let loading = [
        first(jsre!(r"\b(?:isLoading|isPending|isFetching)\b"), t),
        condition(t, "loading"),
        first(jsre!(r"\bif\s*\(\s*!?\s*loading\b"), t),
        first(jsre!(r"\bloading=\{"), t),
        first(jsre!(r"<(?:Loading|Spinner|Skeleton)\w*|<Suspense\b"), t),
        first(jsre!(r"\bfallback="), t),
        first(jsre!(r"\baria-busy\b"), t),
        first(jsre!(r#"\bstatus\s*===?\s*["'`](?:loading|pending)["'`]"#), t),
        first(jsre!(r#"(?:>|["'`])\s*Loading\b"#), t),
    ];
    let empty = [
        jsre!(r"\.length\s*===?\s*0").find_iter(t).find(|m| !t.as_bytes().get(m.end()).is_some_and(|c| c.is_ascii_digit() || *c == b'.')).map(|m| m.start()),
        first(jsre!(r"!\s*[\w$.?\]\[]+\.length\b"), t),
        first(jsre!(r"\.length\s*>\s*0\s*\?"), t),
        first(jsre!(r"\bisEmpty\b|\bemptyText\b|\bEmptyState\b|<Empty\w*"), t),
        first(jsre!(r"\bNo\s+[\w-]+(?:\s+[\w-]+)?\s+(?:yet|found)\b|\bNothing to show\b"), t),
    ];
    let error = [
        first(jsre!(r"\b(?:isError|hasError)\b"), t),
        condition(t, "error"),
        braced_error(t),
        t.match_indices("error.message")
            .map(|(i, _)| i)
            .find(|&i| !ident_before(t, i, false) && !t.as_bytes().get(i + 13).is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_')),
        first(jsre!(r"<ErrorBoundary\b|\bErrorState\b|\bonError\b"), t),
        first(jsre!(r"\bcatch\s*\(|\.catch\s*\("), t),
        first(jsre!(r#"\bstatus\s*===?\s*["'`]error["'`]"#), t),
        first(jsre!(r"\bwent wrong\b"), t),
    ];
    let starts = js::line_starts(t);
    let best = |hits: &[Option<usize>]| hits.iter().flatten().min().map(|&i| js::line_at(&starts, i));
    [best(&loading), best(&empty), best(&error)]
}

fn state_of(hints: &mut StateHints, i: usize) -> &mut StateEvidence {
    match i {
        0 => &mut hints.loading,
        1 => &mut hints.empty,
        _ => &mut hints.error,
    }
}

/// `loading.*` / `error.*` in the route's directory and every ancestor up to the app dir (nearest first).
fn convention_files<'a>(ctx: &'a ScanContext, by_dir: &mut HashMap<String, HashMap<&'a str, Vec<&'a str>>>, route: &ScanRoute) -> [Option<&'a str>; 2] {
    let Some(app) = ctx.app_of(&route.file) else { return [None, None] };
    let under = |path: &str, dir: &str| path.strip_prefix(dir).is_some_and(|r| r.starts_with('/'));
    let Some(app_dir) = app.app_dirs.iter().filter(|d| under(&route.file, d)).min_by_key(|d| std::cmp::Reverse(js::len(d))) else {
        return [None, None];
    };
    let dirs = by_dir.entry(app_dir.clone()).or_insert_with(|| {
        let mut m: HashMap<&str, Vec<&str>> = HashMap::new();
        for f in &ctx.files {
            let d = js::dir_of(&f.path);
            if f.kind == FileKind::Source && (d == app_dir || under(d, app_dir)) {
                m.entry(d).or_default().push(&f.path);
            }
        }
        m
    });
    let mut found = [None, None];
    let mut dir = js::dir_of(&route.file);
    loop {
        for &file in dirs.get(dir).into_iter().flatten() {
            let base = js::base_of(file);
            if found[0].is_none() && jsre!(r"^loading\.(?:tsx|ts|jsx|js)$").is_match(base) {
                found[0] = Some(file);
            }
            if found[1].is_none() && jsre!(r"^error\.(?:tsx|ts|jsx|js)$").is_match(base) {
                found[1] = Some(file);
            }
        }
        if dir == app_dir.as_str() || dir.is_empty() {
            break;
        }
        dir = js::dir_of(dir);
    }
    found
}

/// Routes with confidence "low" are left out, which means "unknown".
pub fn detect_states<'r>(ctx: &ScanContext, graph: &ImportGraph, routes: impl IntoIterator<Item = &'r ScanRoute>) -> States {
    let mut out: States = Vec::new();
    let mut index: HashMap<&str, usize> = HashMap::new();
    let mut cache: HashMap<String, [Option<u32>; 3]> = HashMap::new();
    let mut by_dir = HashMap::new();
    let mut handled = 0;
    for route in routes {
        if route.confidence == "low" {
            continue;
        }
        if handled >= limits::ROUTES {
            ctx.truncate(&format!("State hints stopped after {} routes", limits::ROUTES));
            break;
        }
        if ctx.expired() {
            ctx.truncate("The time budget ran out while looking for loading, empty and error states");
            break;
        }
        handled += 1;
        let mut hints = StateHints::default();
        let app = ctx.app_of(&route.file).map(|a| a.id.as_str());
        if route.kind == "next-app" {
            for (i, file) in convention_files(ctx, &mut by_dir, route).into_iter().enumerate() {
                if let Some(file) = file {
                    *state_of(&mut hints, i * 2) = StateEvidence { found: true, file: Some(file.to_owned()), line: Some(1) };
                }
            }
        }
        let mut files: Vec<(String, u32)> = reachable(graph, &route.file, MAX_HOPS, MAX_FILES_PER_ROUTE)
            .into_iter()
            .filter(|(f, d)| *d == 0 || (ctx.app_of(f).map(|a| a.id.as_str()) == app && !jsre!(r"(^|\/)node_modules\/").is_match(f)))
            .collect();
        files.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| js::cmp_utf16(&a.0, &b.0)));
        for (file, _) in &files {
            if hints.loading.found && hints.empty.found && hints.error.found {
                break;
            }
            let hits = *cache.entry(file.clone()).or_insert_with(|| ctx.text(file).map_or([None; 3], scan_text));
            for (i, line) in hits.into_iter().enumerate() {
                let slot = state_of(&mut hints, i);
                if !slot.found && line.is_some() {
                    *slot = StateEvidence { found: true, file: Some(file.clone()), line };
                }
            }
        }
        match index.get(route.id.as_str()) {
            Some(&at) => out[at].1 = hints,
            None => {
                index.insert(&route.id, out.len());
                out.push((route.id.clone(), hints));
            }
        }
    }
    out
}
