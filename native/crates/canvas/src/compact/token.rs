//! One line into tokens, and the lines with indentation into a tree.
use super::text::{quote, quote_if};
use crate::js;

#[derive(Clone, Debug, PartialEq)]
pub enum Tok {
    Word(String),
    Str(String),
    /// `key=value`; the value may hold quotes, brackets and spaces inside them.
    Kv(String, String),
}

impl Tok {
    /// The word, the string, or the value of a pair.
    pub fn text(&self) -> &str {
        match self {
            Tok::Word(t) | Tok::Str(t) | Tok::Kv(_, t) => t,
        }
    }

    /// The token as it is written in a line.
    pub(crate) fn written(&self) -> String {
        match self {
            Tok::Word(t) => t.clone(),
            Tok::Str(t) => quote(t),
            Tok::Kv(k, v) => format!("{k}={}", quote_if(v)),
        }
    }
}

/// The text inside the quotes starting at byte `start`, and the byte after the closing quote.
fn read_quoted(s: &str, start: usize) -> (String, usize) {
    let mut value = String::new();
    let from = start + 1;
    let mut chars = s[from..].char_indices();
    while let Some((i, c)) = chars.next() {
        if c == '\\'
            && let Some((_, e)) = chars.next()
        {
            value.push(if e == 'n' { '\n' } else { e });
            continue;
        }
        if c == '"' {
            return (value, from + i + 1);
        }
        value.push(c);
    }
    (value, s.len())
}

/// `"a b"` to `a b`; a value with a quote only inside (`"PT Sans"/700`) keeps its quotes for the key's own parser.
fn unquote(v: &str) -> String {
    if v.starts_with('"') {
        let (value, end) = read_quoted(v, 0);
        if end == v.len() {
            return value;
        }
    }
    v.to_string()
}

fn pair(run: &str) -> Option<(&str, &str)> {
    let (key, value) = run.split_once('=')?;
    let first = key.bytes().next()?;
    let ok = (first.is_ascii_alphabetic() || first == b'_') && key.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
    ok.then_some((key, value))
}

pub fn tokenize_line(s: &str) -> Vec<Tok> {
    let mut out = Vec::new();
    let b = s.as_bytes();
    let mut i = 0;
    // every byte compared below is ASCII, so `i` and `j` stay on character boundaries
    while i < b.len() {
        match b[i] {
            b' ' | b'\t' => i += 1,
            b'"' => {
                let (value, end) = read_quoted(s, i);
                out.push(Tok::Str(value));
                i = end;
            }
            _ => {
                let mut j = i;
                let mut depth = 0usize;
                while j < b.len() {
                    match b[j] {
                        b'"' => {
                            j = skip_quoted(b, j);
                            continue;
                        }
                        b'(' | b'[' | b'{' => depth += 1,
                        b')' | b']' | b'}' => depth = depth.saturating_sub(1),
                        b' ' | b'\t' if depth == 0 => break,
                        _ => {}
                    }
                    j += 1;
                }
                let run = &s[i..j];
                i = j;
                out.push(match pair(run) {
                    Some((key, value)) => Tok::Kv(key.to_string(), unquote(value)),
                    None => Tok::Word(run.to_string()),
                });
            }
        }
    }
    out
}

/// The end of `read_quoted` without building the text.
fn skip_quoted(b: &[u8], start: usize) -> usize {
    let mut i = start + 1;
    while i < b.len() {
        match b[i] {
            b'\\' if i + 1 < b.len() => i += 2,
            b'"' => return i + 1,
            _ => i += 1,
        }
    }
    b.len()
}

#[derive(Clone, Debug, PartialEq)]
pub struct SceneNode {
    /// Line number, from 1.
    pub no: usize,
    pub toks: Vec<Tok>,
    pub children: Vec<usize>,
    /// A line a component wrote.
    pub(crate) made: bool,
}

/// The lines of a scene. An arena, so that a scene nested thousands deep costs no stack.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SceneTree {
    pub nodes: Vec<SceneNode>,
    pub roots: Vec<usize>,
}

impl SceneTree {
    /// Adds the lines of `text`; returns the indices of its top lines.
    pub(crate) fn add(&mut self, text: &str) -> Vec<usize> {
        let mut roots = Vec::new();
        let mut stack: Vec<(usize, usize)> = Vec::new();
        let text = text.replace('\r', "");
        for (idx, raw) in text.split('\n').enumerate() {
            let trimmed = js::trim(raw);
            if trimmed.is_empty() || trimmed.starts_with("//") {
                continue;
            }
            // leading tabs count as two spaces each
            let tabs = raw.len() - raw.trim_start_matches('\t').len();
            let indent = tabs * 2 + raw[tabs..].chars().take_while(|c| js::is_space(*c)).count();
            let toks = tokenize_line(trimmed);
            if toks.is_empty() {
                continue;
            }
            while stack.last().is_some_and(|l| l.0 >= indent) {
                stack.pop();
            }
            let at = self.nodes.len();
            self.nodes.push(SceneNode { no: idx + 1, toks, children: Vec::new(), made: false });
            match stack.last() {
                Some(&(_, parent)) => self.nodes[parent].children.push(at),
                None => roots.push(at),
            }
            stack.push((indent, at));
        }
        roots
    }
}

/// Any deeper indentation is a child; blank lines and `//` comments are skipped.
pub fn parse_scene_tree(text: &str) -> SceneTree {
    let mut tree = SceneTree::default();
    tree.roots = tree.add(text);
    tree
}
