//! Parsing with recovery. The TypeScript parser always returns a tree; oxc returns nothing after an error it cannot
//! recover from, so the text is patched around that error (the missing comma or brackets added, else the line blanked)
//! and parsed again. Line numbers never move.
use super::{SourceFile, build, line_starts};
use oxc_allocator::Allocator;
use oxc_parser::{ParseOptions, Parser};
use oxc_span::SourceType;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ScriptKind {
    Ts,
    Tsx,
    Js,
    Jsx,
}

#[derive(Debug)]
pub enum ParseError {
    /// Nesting that would overflow the parser's stack (the TypeScript parser throws there too).
    TooDeep,
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Maximum call stack size exceeded")
    }
}

const MAX_NESTING: usize = 4000;
const MAX_PATCHES: usize = 60;
/// Stands where the TypeScript parser puts a missing name; the tree reads it as the empty name.
pub(super) const MISSING: &str = "\u{2d1}";

/// The TypeScript scanner takes a line of seven `<`, `>`, `=` or `|` between tokens for a merge marker: it is trivia,
/// and so is everything from `|||||||` or `=======` to the closing marker. Inside a comment, string, template or regex
/// the same line is only text. Returns the text with that trivia blanked and the offset of the first marker.
fn blank_conflicts(source: &str) -> Option<(String, usize)> {
    let b = source.as_bytes();
    let marker = |p: usize| {
        (p == 0 || matches!(b[p - 1], b'\n' | b'\r'))
            && p + 7 < b.len()
            && matches!(b[p], b'<' | b'|' | b'=' | b'>')
            && b[p..p + 7].iter().all(|&c| c == b[p])
            && (b[p] == b'=' || b[p + 7] == b' ')
    };
    let mut out: Option<Vec<u8>> = None;
    let mut first = 0;
    brackets_with(source, |p| {
        if !marker(p) {
            return None;
        }
        let ch = b[p];
        let mut end = p;
        if ch == b'<' || ch == b'>' {
            while end < b.len() && !matches!(b[end], b'\n' | b'\r') {
                end += 1;
            }
        } else {
            while end < b.len() && !((b[end] == b'=' || b[end] == b'>') && b[end] != ch && marker(end)) {
                end += 1;
            }
        }
        let text = out.get_or_insert_with(|| {
            first = p;
            b.to_vec()
        });
        for c in &mut text[p..end] {
            if !matches!(*c, b'\n' | b'\r') {
                *c = b' ';
            }
        }
        Some(end.max(p + 1))
    });
    // whole lines and whole characters were replaced by spaces
    out.and_then(|v| String::from_utf8(v).ok()).map(|s| (s, first))
}

/// Text to insert, and where the TypeScript parser would report the error when that differs from oxc.
struct Repair {
    at: usize,
    insert: &'static str,
    report: Option<usize>,
}

/// Small repairs that keep the rest of the line, as the TypeScript parser's recovery does: a candidate is taken when
/// the parser gets further with it.
fn repairs(source: &str, at: usize, message: &str) -> Vec<Repair> {
    let b = source.as_bytes();
    let mut out: Vec<Repair> = Vec::new();
    let mut add = |at: usize, insert: &'static str| out.push(Repair { at, insert, report: None });
    if message.starts_with("Expected") {
        // the closer first: `Expected `,` or `)`` means a bracket is missing far more often than a comma
        let wanted = message.split(" but found").next().unwrap_or(message);
        for (name, token) in [("`)`", ")"), ("`]`", "]"), ("`}`", "}"), ("`,`", ",")] {
            if wanted.contains(name) {
                add(at, token);
            }
        }
    }
    // a missing expression before a closer: `{ ok: }`, `a + )`; a missing statement before a closer: `if (x) }`
    if matches!(b.get(at), Some(b'}' | b')' | b']' | b',' | b';')) {
        add(at, MISSING);
        add(at, ";");
    }
    // a call left open before the next statement: `f(\nconst x = 1`
    if let Some(last) = b[..at].iter().rposition(|c| !c.is_ascii_whitespace())
        && matches!(b[last], b'(' | b',')
    {
        add(last + 1, ")");
    }
    // `a.` at the end of a line with a statement on the next one: the name is missing there
    let dot = (at.saturating_sub(400)..at).rev().find(|&i| b[i] == b'.' && b[i + 1..].iter().find(|c| !matches!(c, b' ' | b'\t' | b'\r')) == Some(&b'\n'));
    if let Some(i) = dot {
        out.push(Repair { at: i + 1, insert: "\u{2d1};", report: Some(i + 1) });
    }
    out
}

struct Failure {
    offset: usize,
    message: String,
    too_deep: bool,
}

fn source_type(kind: ScriptKind) -> SourceType {
    match kind {
        ScriptKind::Ts => SourceType::ts(),
        ScriptKind::Tsx => SourceType::tsx(),
        // TypeScript accepts JSX in plain JavaScript files
        ScriptKind::Js | ScriptKind::Jsx => SourceType::jsx(),
    }
}

/// `Ok` with the tree (and the first recoverable error), `Err` when nothing could be built.
fn attempt(source: &str, kind: ScriptKind) -> Result<(Vec<super::Node>, Option<usize>), Failure> {
    let alloc = Allocator::default();
    let options = ParseOptions { allow_return_outside_function: true, ..ParseOptions::default() };
    let ret = Parser::new(&alloc, source, source_type(kind)).with_options(options).parse();
    let first = ret.diagnostics.iter().next().map(|d| (d.labels.first().map_or(0, |l| l.offset() as usize), d.message.to_string()));
    if ret.fatal_error {
        let (offset, message) = first.unwrap_or_default();
        return Err(Failure { offset, message, too_deep: false });
    }
    let nodes = build::build(&ret.program, source).ok_or_else(|| Failure { offset: 0, message: String::new(), too_deep: true })?;
    Ok((nodes, first.map(|(o, _)| o)))
}

/// Open brackets left at the end of the text, skipping strings, templates and comments; also the deepest nesting.
fn brackets(source: &str) -> (Vec<u8>, usize) {
    brackets_with(source, |_| None)
}

/// `brackets`, showing `code` every offset outside strings, templates, regexes and comments; an offset it returns is
/// where the reading goes on.
fn brackets_with(source: &str, mut code: impl FnMut(usize) -> Option<usize>) -> (Vec<u8>, usize) {
    let b = source.as_bytes();
    let mut stack: Vec<u8> = Vec::new();
    let mut deepest = 0;
    let mut i = 0;
    let mut last_significant = b'(';
    while i < b.len() {
        if let Some(next) = code(i) {
            i = next;
            continue;
        }
        let c = b[i];
        match c {
            b'/' if b.get(i + 1) == Some(&b'/') => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                i += 2;
                while i < b.len() && !(b[i] == b'*' && b.get(i + 1) == Some(&b'/')) {
                    i += 1;
                }
                i += 2;
                continue;
            }
            // a regex literal, by what precedes it
            b'/' if b"(,=:[!&|?{};+-*%<>~^".contains(&last_significant) => {
                let mut j = i + 1;
                let mut class = false;
                while j < b.len() && b[j] != b'\n' {
                    match b[j] {
                        b'\\' => j += 1,
                        b'[' => class = true,
                        b']' => class = false,
                        b'/' if !class => break,
                        _ => {}
                    }
                    j += 1;
                }
                if j < b.len() && b[j] == b'/' {
                    i = j + 1;
                    last_significant = b'a';
                    continue;
                }
            }
            b'"' | b'\'' => {
                i += 1;
                while i < b.len() && b[i] != c && b[i] != b'\n' {
                    if b[i] == b'\\' {
                        i += 1;
                    }
                    i += 1;
                }
            }
            b'`' => {
                i += 1;
                while i < b.len() && b[i] != b'`' {
                    if b[i] == b'\\' {
                        i += 1;
                    } else if b[i] == b'$' && b.get(i + 1) == Some(&b'{') {
                        stack.push(b'`');
                        deepest = deepest.max(stack.len());
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            b'(' | b'[' | b'{' => {
                stack.push(c);
                deepest = deepest.max(stack.len());
            }
            b')' | b']' => {
                stack.pop();
            }
            b'}' => {
                // the brace pairs are counted here, not in a match guard: the guard would hide the pop
                #[allow(clippy::collapsible_match)]
                if stack.pop() == Some(b'`') {
                    // back inside the template
                    i += 1;
                    while i < b.len() && b[i] != b'`' {
                        if b[i] == b'\\' {
                            i += 1;
                        } else if b[i] == b'$' && b.get(i + 1) == Some(&b'{') {
                            stack.push(b'`');
                            i += 1;
                            break;
                        }
                        i += 1;
                    }
                }
            }
            _ => {}
        }
        if !c.is_ascii_whitespace() {
            last_significant = c;
        }
        i += 1;
    }
    (stack, deepest)
}

/// The longest run of prefix operators: the parser recurses once per operator.
fn longest_prefix_chain(source: &str) -> usize {
    let (mut longest, mut run) = (0, 0);
    for b in source.bytes() {
        match b {
            b'!' | b'~' | b'+' | b'-' => run += 1,
            b if b.is_ascii_whitespace() => {}
            _ => run = 0,
        }
        longest = longest.max(run);
    }
    longest
}

/// Replaces the line that holds `offset` with spaces; false when there was nothing left to blank up to there.
fn blank_line(source: &mut String, offset: usize) -> bool {
    let mut at = offset.min(source.len());
    loop {
        let bytes = source.as_bytes();
        let start = bytes[..at].iter().rposition(|&b| b == b'\n').map_or(0, |p| p + 1);
        let end = bytes[at..].iter().position(|&b| b == b'\n').map_or(source.len(), |p| at + p);
        if bytes[start..end].iter().any(|b| !b.is_ascii_whitespace()) {
            let spaces = " ".repeat(end - start);
            source.replace_range(start..end, &spaces);
            return true;
        }
        if start == 0 {
            return false;
        }
        at = start - 1;
    }
}

pub fn parse(text: String, kind: ScriptKind) -> Result<SourceFile, ParseError> {
    let (_, deepest) = brackets(&text);
    if deepest > MAX_NESTING || longest_prefix_chain(&text) > MAX_NESTING * 10 {
        return Err(ParseError::TooDeep);
    }
    let starts = line_starts(&text);
    let line = |offset: usize| starts.partition_point(|&s| s as usize <= offset) as u32;
    let mut first_error: Option<u32> = None;
    let mut patched: Option<String> = None;
    let mut parsed = attempt(&text, kind);
    // a marker between tokens always breaks the parse, so a text that parses holds none
    if parsed.is_err()
        && let Some((blanked, at)) = blank_conflicts(&text)
    {
        first_error = Some(line(at));
        parsed = attempt(&blanked, kind);
        patched = Some(blanked);
    }
    let input = patched.as_deref().unwrap_or(&text);
    let nodes = match parsed {
        Ok((nodes, error)) => {
            first_error = [first_error, error.map(line)].into_iter().flatten().min();
            nodes
        }
        Err(failure) if failure.too_deep => return Err(ParseError::TooDeep),
        Err(failure) => {
            let failed_at = failure.offset;
            let recovered = recover(input, kind, failure)?;
            let report = recovered.as_ref().and_then(|r| r.report);
            first_error = [first_error, Some(line(report.map_or(failed_at, |r| r.min(failed_at))))].into_iter().flatten().min();
            match recovered {
                Some(r) => {
                    patched = Some(r.source);
                    r.nodes
                }
                None => attempt("", kind).map(|(n, _)| n).unwrap_or_default(),
            }
        }
    };
    let line_starts = match &patched {
        Some(p) => line_starts(p),
        None => starts,
    };
    Ok(SourceFile { text, patched, nodes, line_starts, error_line: first_error })
}

struct Recovered {
    source: String,
    nodes: Vec<super::Node>,
    report: Option<usize>,
}

fn recover(input: &str, kind: ScriptKind, mut failure: Failure) -> Result<Option<Recovered>, ParseError> {
    let mut source = input.to_owned();
    let first_at = failure.offset.min(input.len());
    // where the first repair would be reported
    let mut report: Option<usize> = None;
    for round in 0..MAX_PATCHES {
        let at = (0..=failure.offset.min(source.len())).rev().find(|&i| source.is_char_boundary(i)).unwrap_or(0);
        let at_end = failure.message.contains("`EOF`") || at >= source.trim_end().len();
        let (open, _) = brackets(&source);
        let mut candidates: Vec<(String, Option<usize>)> = Vec::new();
        if round < MAX_PATCHES / 2 {
            if at_end && !open.is_empty() {
                let mut c = source.clone();
                c.push('\n');
                c.extend(open.iter().rev().map(|&c| match c {
                    b'(' => ')',
                    b'[' => ']',
                    _ => '}',
                }));
                candidates.push((c, None));
            }
            for r in repairs(&source, at, &failure.message) {
                if source.is_char_boundary(r.at) {
                    let mut c = source.clone();
                    c.insert_str(r.at, r.insert);
                    candidates.push((c, r.report));
                }
            }
        }
        // the candidate with which the parser gets furthest
        let mut best: Option<(usize, String, Failure, Option<usize>)> = None;
        for (candidate, reported) in candidates {
            let grown = candidate.len() - source.len();
            match attempt(&candidate, kind) {
                Ok((nodes, _)) => return Ok(Some(Recovered { source: candidate, nodes, report: report.or(reported) })),
                Err(next) if next.too_deep => return Err(ParseError::TooDeep),
                Err(next) if next.offset > failure.offset + grown || (next.offset == failure.offset + grown && next.message != failure.message) => {
                    let reach = next.offset - grown;
                    if best.as_ref().is_none_or(|b| reach > b.0) {
                        best = Some((reach, candidate, next, reported));
                    }
                }
                Err(_) => {}
            }
        }
        if let Some((_, candidate, next, reported)) = best {
            (source, failure) = (candidate, next);
            report = report.or(reported);
            continue;
        }
        if !blank_line(&mut source, at) {
            break;
        }
        match attempt(&source, kind) {
            Ok((nodes, _)) => return Ok(Some(Recovered { source, nodes, report })),
            Err(next) if next.too_deep => return Err(ParseError::TooDeep),
            Err(next) => failure = next,
        }
    }
    // nothing worked: keep what stands before the first error and close what is open there
    let cut = input.get(..first_at).map_or(0, |head| head.rfind('\n').map_or(0, |p| p + 1));
    let mut head = input[..cut].to_owned();
    let (open, _) = brackets(&head);
    head.extend(open.iter().rev().map(|&c| match c {
        b'(' => ')',
        b'[' => ']',
        _ => '}',
    }));
    match attempt(&head, kind) {
        Ok((nodes, _)) => Ok(Some(Recovered { source: head, nodes, report })),
        Err(_) => Ok(None),
    }
}
