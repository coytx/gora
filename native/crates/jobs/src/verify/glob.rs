//! `verify/glob.ts`: double star, star, ?, {a,b}, [abc] over posix paths. Characters are UTF-16 code units, as in
//! JavaScript.
pub const MAX_BRACE_OUTPUT: usize = 256;
pub const MAX_GLOB_LENGTH: usize = 200;

/// Brace expansion, iterative and capped. `None` when the cap is exceeded.
pub fn expand_braces(pattern: &str) -> Option<Vec<String>> {
    let mut queue = std::collections::VecDeque::from([pattern.to_owned()]);
    let mut done = Vec::new();
    let mut guard = 0;
    while let Some(current) = queue.pop_front() {
        guard += 1;
        if guard > 4096 {
            return None;
        }
        let Some(start) = current.find('{') else {
            done.push(current);
            if done.len() > MAX_BRACE_OUTPUT {
                return None;
            }
            continue;
        };
        let mut depth = 0i32;
        let end = current[start..].bytes().position(|b| {
            if b == b'{' {
                depth += 1;
            } else if b == b'}' {
                depth -= 1;
                return depth == 0;
            }
            false
        });
        let Some(end) = end.map(|end| end + start) else {
            done.push(current);
            continue;
        };
        let inner = &current[start + 1..end];
        let mut parts = Vec::new();
        let (mut level, mut from) = (0i32, 0);
        for (j, b) in inner.bytes().enumerate() {
            match b {
                b'{' => level += 1,
                b'}' => level -= 1,
                b',' if level == 0 => {
                    parts.push(&inner[from..j]);
                    from = j + 1;
                }
                _ => {}
            }
        }
        parts.push(&inner[from..]);
        let (head, tail) = (&current[..start], &current[end + 1..]);
        for part in parts {
            queue.push_back(format!("{head}{part}{tail}"));
            if queue.len() + done.len() > MAX_BRACE_OUTPUT * 4 {
                return None;
            }
        }
    }
    Some(done)
}

const fn u(c: char) -> u16 {
    c as u16
}

fn in_class(body: &[u16], ch: u16) -> bool {
    let negate = matches!(body.first(), Some(&c) if c == u('!') || c == u('^'));
    let mut i = usize::from(negate);
    let mut hit = false;
    while i < body.len() {
        if body.get(i + 1) == Some(&u('-')) && i + 2 < body.len() {
            hit |= ch >= body[i] && ch <= body[i + 2];
            i += 2;
        } else if body[i] == ch {
            hit = true;
        }
        i += 1;
    }
    hit != negate
}

/// One path segment against one pattern segment; greedy with one backtrack point per star.
fn match_units(pattern: &[u16], text: &[u16]) -> bool {
    let (mut p, mut t) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while t < text.len() {
        let pc = pattern.get(p).copied();
        if pc == Some(u('*')) {
            star = Some((p, t));
            p += 1;
            continue;
        }
        let mut advance = false;
        if pc == Some(u('?')) {
            advance = true;
        } else if pc == Some(u('[')) {
            let close = pattern.get(p + 2..).and_then(|rest| rest.iter().position(|&c| c == u(']'))).map(|at| at + p + 2);
            match close {
                Some(close) => {
                    if in_class(&pattern[p + 1..close], text[t]) {
                        p = close + 1;
                        t += 1;
                        continue;
                    }
                }
                None => advance = text[t] == u('['),
            }
        } else if pc == Some(u('\\')) && p + 1 < pattern.len() {
            if pattern[p + 1] == text[t] {
                p += 2;
                t += 1;
                continue;
            }
        } else if pc == Some(text[t]) {
            advance = true;
        }
        if advance {
            p += 1;
            t += 1;
            continue;
        }
        let Some((star_p, star_t)) = star else { return false };
        p = star_p + 1;
        t = star_t + 1;
        star = Some((star_p, t));
    }
    while pattern.get(p) == Some(&u('*')) {
        p += 1;
    }
    p == pattern.len()
}

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

pub fn match_segment(pattern: &str, text: &str) -> bool {
    match_units(&units(pattern), &units(text))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Segment {
    AnyFolders,
    Name(Vec<u16>),
}

fn segments_of(pattern: &str) -> Vec<Segment> {
    let mut out: Vec<Segment> = Vec::new();
    let any = |out: &mut Vec<Segment>| {
        if out.last() != Some(&Segment::AnyFolders) {
            out.push(Segment::AnyFolders);
        }
    };
    for raw in pattern.split('/') {
        if raw.is_empty() {
            continue;
        }
        if raw == "**" {
            any(&mut out);
            continue;
        }
        if raw.contains("**") {
            let mut collapsed = raw.to_owned();
            while collapsed.contains("**") {
                collapsed = collapsed.replace("**", "*");
            }
            if raw.starts_with("**") {
                any(&mut out);
            }
            out.push(Segment::Name(units(&collapsed)));
            if raw.ends_with("**") && !raw.starts_with("**") {
                out.push(Segment::AnyFolders);
            }
            continue;
        }
        // A segment that is exactly "**" never gets here.
        out.push(Segment::Name(units(raw)));
    }
    out
}

/// A compiled pattern: its brace alternatives.
#[derive(Debug, Clone)]
pub struct Glob(Vec<Vec<Segment>>);

/// `None` when the pattern is not acceptable (too long, unbalanced brace, too many alternatives).
pub fn compile(pattern: &str) -> Option<Glob> {
    if pattern.encode_utf16().count() > MAX_GLOB_LENGTH || pattern.contains('\0') {
        return None;
    }
    let clean = pattern.strip_prefix("./").unwrap_or(pattern);
    let clean = clean.strip_prefix('/').unwrap_or(clean);
    if clean.matches('{').count() != clean.matches('}').count() {
        return None;
    }
    Some(Glob(expand_braces(clean)?.iter().map(|p| segments_of(p)).collect()))
}

pub fn is_valid_glob(pattern: &str) -> bool {
    compile(pattern).is_some()
}

fn match_segments(pattern: &[Segment], path: &[Vec<u16>]) -> bool {
    let width = path.len() + 1;
    // row[j]: does the pattern from the current segment on match the path from j on?
    let mut next = vec![false; width];
    next[path.len()] = true;
    for segment in pattern.iter().rev() {
        let mut row = vec![false; width];
        for j in (0..width).rev() {
            row[j] = match segment {
                Segment::AnyFolders => next[j] || (j < path.len() && row[j + 1]),
                Segment::Name(name) => j < path.len() && next[j + 1] && match_units(name, &path[j]),
            };
        }
        next = row;
    }
    next[0]
}

/// Compiled patterns to test many paths against.
#[derive(Debug, Clone, Default)]
pub struct GlobSet(Vec<Glob>);

impl GlobSet {
    pub fn new<S: AsRef<str>>(patterns: &[S]) -> Self {
        Self(patterns.iter().filter_map(|p| compile(p.as_ref())).collect())
    }

    pub fn matches(&self, path: &str) -> bool {
        if self.0.is_empty() {
            return false;
        }
        let parts: Vec<Vec<u16>> = path.split('/').filter(|p| !p.is_empty()).map(units).collect();
        self.0.iter().any(|glob| glob.0.iter().any(|alternative| match_segments(alternative, &parts)))
    }
}

pub fn match_glob(pattern: &str, path: &str) -> bool {
    GlobSet::new(&[pattern]).matches(path)
}

pub fn matches_any<S: AsRef<str>>(path: &str, patterns: &[S]) -> bool {
    GlobSet::new(patterns).matches(path)
}

/// Folders that never feed a fingerprint when git does not track their files.
pub const ALWAYS_IGNORED: &[&str] = &[
    "**/node_modules/**", ".git/**", "**/.git/**", "**/dist/**", "**/.next/**", "**/__pycache__/**", "**/*.pyc", "**/*.log",
    "**/.turbo/**", "**/coverage/**", "**/.venv/**", "**/evidence/**", "**/test-results/**", "**/playwright-report/**",
];
/// Never an input, tracked or not.
pub const NEVER: &[&str] = &["**/node_modules/**", ".git/**", "**/.git/**"];
