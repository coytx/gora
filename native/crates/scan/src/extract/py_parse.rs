//! `extract/py-parse.ts`: line and regex based Python reading shared by the Flask, FastAPI and SQLAlchemy adapters.
use super::ordered::Ordered;
use crate::js;
use crate::jsre;
use std::collections::HashMap;
use std::sync::OnceLock;

pub struct PyFunc {
    pub name: String,
    /// 1-based line of the `def`.
    pub line: usize,
    pub indent: usize,
    /// 0-based inclusive range of body lines.
    pub body_from: usize,
    pub body_to: usize,
    /// First line of the docstring, when there is one.
    pub doc: Option<String>,
}

pub struct PyClass {
    pub name: String,
    pub line: usize,
    pub body_from: usize,
    pub body_to: usize,
}

pub struct PyDecorator {
    /// Everything before the last dot (`bp`), empty for a plain name.
    pub target: String,
    pub name: String,
    /// The raw argument text between the parentheses.
    pub args: String,
    pub line: usize,
    pub end_line: usize,
    pub indent: usize,
}

pub struct PyVar {
    pub name: String,
    pub ctor: String,
    pub prefix: Option<String>,
}

pub struct PyReg {
    pub parent: String,
    pub child: String,
    pub prefix: Option<String>,
    pub include: bool,
}

pub struct PyCall {
    pub target: String,
    pub args: String,
    pub line: usize,
}

pub struct PyImport {
    pub module: String,
    pub name: Option<String>,
}

pub struct PyFile {
    pub rel: String,
    pub text: String,
    /// Byte offset of the start of every line.
    starts: Vec<usize>,
    pub consts: HashMap<String, String>,
    pub vars: Ordered<PyVar>,
    pub regs: Vec<PyReg>,
    pub rules: Vec<PyCall>,
    pub imports: HashMap<String, PyImport>,
    pub decorators: Vec<PyDecorator>,
    funcs: OnceLock<Vec<PyFunc>>,
    classes: OnceLock<Vec<PyClass>>,
}

/// UTF-16 units a bracket search looks at, as the TypeScript code counts them.
const MAX_SCAN: usize = 40_000;

/// Index of the bracket that closes the one at `open`. Strings, triple quotes and comments are skipped.
pub fn match_bracket(text: &str, open: usize) -> Option<usize> {
    let b = text.as_bytes();
    let mut depth = 0i64;
    let mut i = open;
    let mut units = 0usize;
    // the next character: its width in bytes and in UTF-16 units
    let step = |i: usize, units: &mut usize| -> usize {
        let c = b[i];
        if c < 0x80 {
            *units += 1;
            return i + 1;
        }
        let width = if c >= 0xf0 { 4 } else if c >= 0xe0 { 3 } else { 2 };
        *units += if width == 4 { 2 } else { 1 };
        i + width
    };
    let live = |i: usize, units: usize| i < b.len() && units < MAX_SCAN;
    while live(i, units) {
        let c = b[i];
        if c == b'#' {
            while live(i, units) && b[i] != b'\n' {
                i = step(i, &mut units);
            }
            if i < b.len() {
                i = step(i, &mut units);
            }
            continue;
        }
        if c == b'\'' || c == b'"' {
            let triple = b[i..].starts_with(&[c, c, c]);
            let n = if triple { 3 } else { 1 };
            let q: &[u8] = &[c, c, c][..n];
            i += n;
            units += n;
            while live(i, units) && !b[i..].starts_with(q) {
                if b[i] == b'\\' {
                    i = step(i, &mut units);
                    if i >= b.len() {
                        break;
                    }
                } else if !triple && b[i] == b'\n' {
                    break;
                }
                i = step(i, &mut units);
            }
            // past the closing quote (or what stood in its place)
            for _ in 0..n {
                if i < b.len() {
                    i = step(i, &mut units);
                }
            }
            continue;
        }
        if matches!(c, b'(' | b'[' | b'{') {
            depth += 1;
        } else if matches!(c, b')' | b']' | b'}') {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i = step(i, &mut units);
    }
    None
}

/// Splits at `sep` (ASCII) outside brackets and strings; parts are trimmed and empty ones dropped.
pub fn split_top(s: &str, sep: char) -> Vec<&str> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let (mut depth, mut start, mut i) = (0i64, 0, 0);
    while i < b.len() {
        let c = b[i];
        if c == b'\'' || c == b'"' {
            let n = if b[i..].starts_with(&[c, c, c]) { 3 } else { 1 };
            let q: &[u8] = &[c, c, c][..n];
            i += n;
            while i < b.len() && !b[i..].starts_with(q) {
                if b[i] == b'\\' {
                    i += 1;
                }
                i += 1;
            }
            i += n;
            continue;
        }
        if matches!(c, b'(' | b'[' | b'{') {
            depth += 1;
        } else if matches!(c, b')' | b']' | b'}') {
            depth -= 1;
        } else if c == sep as u8 && depth == 0 {
            out.push(&s[start..i]);
            start = i + 1;
        }
        i += 1;
    }
    out.push(&s[start.min(s.len())..]);
    out.into_iter().map(js::trim).filter(|p| !p.is_empty()).collect()
}

pub struct PyArgs<'a> {
    pub pos: Vec<&'a str>,
    pub kw: HashMap<&'a str, &'a str>,
}

pub fn split_args(args: &str) -> PyArgs<'_> {
    let mut out = PyArgs { pos: Vec::new(), kw: HashMap::new() };
    for part in split_top(args, ',') {
        let keyword = jsre!(r"^([A-Za-z_]\w*)\s*=").captures(part).and_then(|m| {
            let rest = &part[m.get(0)?.end()..];
            (!rest.starts_with('=')).then(|| (m.get(1).map_or("", |x| x.as_str()), js::trim(rest)))
        });
        match keyword {
            Some((k, v)) => {
                out.kw.insert(k, v);
            }
            None if !part.starts_with('*') => out.pos.push(part),
            None => {}
        }
    }
    out
}

/// The inside of a Python string literal; `None` for anything else.
pub fn unquote(expr: &str) -> Option<&str> {
    let e = js::trim(expr);
    let b = e.as_bytes();
    let is = |i: usize, set: &[u8]| b.get(i).is_some_and(|c| set.contains(c));
    // the prefix alternatives in the order the original pattern tries them
    let mut prefixes = Vec::new();
    if is(0, b"rRuUbB") {
        prefixes.push(1);
    }
    if is(0, b"fF") {
        if is(1, b"rR") {
            prefixes.push(2);
        }
        prefixes.push(1);
    }
    if is(0, b"rR") && is(1, b"fF") {
        prefixes.push(2);
    }
    prefixes.push(0);
    for p in prefixes {
        let rest = &e[p..];
        for q in ["\"\"\"", "'''", "\"", "'"] {
            if rest.len() >= 2 * q.len() && rest.starts_with(q) && rest.ends_with(q) {
                let inner = &rest[q.len()..rest.len() - q.len()];
                if q.len() == 1 {
                    let quote = q.as_bytes()[0];
                    let ib = inner.as_bytes();
                    if ib.iter().enumerate().any(|(i, &c)| c == quote && (i == 0 || ib[i - 1] != b'\\')) {
                        return None;
                    }
                }
                return Some(inner);
            }
        }
    }
    None
}

/// A string literal, a module constant or `+` of those; `None` when it cannot be resolved.
pub fn resolve_str(expr: Option<&str>, consts: &HashMap<String, String>) -> Option<String> {
    let parts = split_top(expr?, '+');
    if parts.is_empty() {
        return None;
    }
    let mut out = String::new();
    for p in parts {
        if let Some(lit) = unquote(p) {
            out.push_str(lit);
        } else {
            out.push_str(consts.get(p).filter(|_| jsre!(r"^[A-Za-z_]\w*$").is_match(p))?);
        }
        // constants that double each other line after line would grow without bound
        if out.len() > 100_000 {
            return None;
        }
    }
    Some(out)
}

/// `["GET", "POST"]` / `("GET",)` -> upper-case names; `None` when the expression is not a literal list.
pub fn read_string_list(expr: Option<&str>, consts: &HashMap<String, String>) -> Option<Vec<String>> {
    let m = jsre!(r"^[[(]([\s\S]*)[\])]$").captures(js::trim(expr.filter(|e| !e.is_empty())?))?;
    split_top(&m[1], ',').into_iter().map(|p| resolve_str(Some(p), consts).map(|s| s.to_uppercase())).collect()
}

fn indent_of(line: &str) -> usize {
    let mut n = 0;
    for c in line.chars() {
        match c {
            ' ' => n += 1,
            '\t' => n += 4,
            _ => break,
        }
    }
    n
}

impl PyFile {
    pub fn line_count(&self) -> usize {
        self.starts.len()
    }
    pub fn line(&self, i: usize) -> &str {
        let from = self.starts[i];
        let to = self.starts.get(i + 1).map_or(self.text.len(), |&n| n - 1);
        &self.text[from..to]
    }
    pub fn line_start(&self, i: usize) -> usize {
        self.starts.get(i).copied().unwrap_or(self.text.len())
    }
    /// `lines.slice(from, to + 1).join("\n")`
    pub fn lines_text(&self, from: usize, to: usize) -> &str {
        if from >= self.line_count() || to < from {
            return "";
        }
        let end = self.starts.get(to + 1).map_or(self.text.len(), |&n| n - 1);
        &self.text[self.starts[from]..end]
    }
    fn line_of(&self, offset: usize) -> usize {
        self.starts.partition_point(|&s| s <= offset).max(1)
    }

    fn block_end(&self, header_end: usize, indent: usize) -> usize {
        let mut last = header_end;
        for k in header_end + 1..self.line_count() {
            let l = self.line(k);
            if js::trim(l).is_empty() {
                continue;
            }
            if indent_of(l) > indent {
                last = k;
            } else {
                break;
            }
        }
        last
    }

    fn header_end_of(&self, from: usize) -> usize {
        let mut acc = String::new();
        let mut depth = 0i64;
        for j in from..self.line_count().min(from + 40) {
            let line = jsre!(r"#.*$").replace(self.line(j), "");
            depth += line.bytes().map(|c| if matches!(c, b'(' | b'[' | b'{') { 1 } else if matches!(c, b')' | b']' | b'}') { -1 } else { 0 }).sum::<i64>();
            acc.push_str(&line);
            acc.push('\n');
            // forty lines of megabyte length are not a header
            if acc.len() > 200_000 {
                break;
            }
            if depth <= 0 && jsre!(r"\)\s*(?:->[^:]*)?:|^\s*class\s+\w+\s*:").is_match(&acc) {
                return j;
            }
        }
        from
    }

    fn doc_of(&self, from: usize, to: usize) -> Option<String> {
        let end = (to + 1).min(from + 12).min(self.line_count());
        let chunk = if from < end { self.lines_text(from, end - 1) } else { "" };
        let chunk = js::trim_start(chunk);
        let m = jsre!(r#"^[rRuUbB]{0,2}(?:"""|''')([\s\S]*?)(?:"""|''')"#).captures(chunk).or_else(|| jsre!(r#"^[rRuUbB]{0,2}(?:"([^"\n]*)"|'([^'\n]*)')"#).captures(chunk))?;
        let inner = m.get(1).or_else(|| m.get(2)).map_or("", |x| x.as_str());
        inner.split('\n').map(js::trim).find(|s| !s.is_empty()).map(|s| js::take(s, 200))
    }

    pub fn funcs(&self) -> &[PyFunc] {
        self.funcs.get_or_init(|| {
            let mut out = Vec::new();
            // the header and body searches are linear per definition: a generated file of definitions is cut off
            for i in 0..self.line_count() {
                let Some(m) = jsre!(r"^(\s*)(?:async\s+)?def\s+(\w+)\s*\(").captures(self.line(i)) else { continue };
                if out.len() >= 5000 {
                    break;
                }
                let indent = indent_of(&m[1]);
                let header_end = self.header_end_of(i);
                let to = self.block_end(header_end, indent);
                out.push(PyFunc { name: m[2].to_owned(), line: i + 1, indent, body_from: header_end + 1, body_to: to, doc: self.doc_of(header_end + 1, to) });
            }
            out
        })
    }

    pub fn classes(&self) -> &[PyClass] {
        self.classes.get_or_init(|| {
            let mut out = Vec::new();
            for i in 0..self.line_count() {
                let Some(m) = jsre!(r"^(\s*)class\s+(\w+)\b").captures(self.line(i)) else { continue };
                if out.len() >= 5000 {
                    break;
                }
                let indent = indent_of(&m[1]);
                let header_end = self.header_end_of(i);
                out.push(PyClass { name: m[2].to_owned(), line: i + 1, body_from: header_end + 1, body_to: self.block_end(header_end, indent) });
            }
            out
        })
    }
}

pub fn parse_py(rel: &str, text: String) -> PyFile {
    let mut starts = vec![0];
    starts.extend(text.match_indices('\n').map(|(i, _)| i + 1));
    let mut file = PyFile {
        rel: rel.to_owned(),
        text: String::new(),
        starts,
        consts: HashMap::new(),
        vars: Ordered::default(),
        regs: Vec::new(),
        rules: Vec::new(),
        imports: HashMap::new(),
        decorators: Vec::new(),
        funcs: OnceLock::new(),
        classes: OnceLock::new(),
    };
    let mut consts = HashMap::new();
    for line in text.split('\n') {
        if let Some(m) = jsre!(r"^([A-Za-z_]\w*)\s*(?::\s*\w+\s*)?=\s*(.+?)\s*(?:#.*)?$").captures(line)
            && jsre!("^[A-Z_][A-Z0-9_]*$").is_match(&m[1])
            && let Some(v) = resolve_str(Some(&m[2]), &consts)
        {
            consts.insert(m[1].to_owned(), v);
        }
    }

    // unclosed brackets cost up to MAX_SCAN each: a file made of them is bounded in total
    let budget = std::cell::Cell::new(100_000_000usize);
    let call_args = |open: usize| {
        if budget.get() == 0 {
            return None;
        }
        let close = match_bracket(&text, open);
        budget.set(budget.get().saturating_sub(close.map_or(MAX_SCAN, |c| c - open)));
        close.map(|c| (&text[open + 1..c], c))
    };

    let ctors = jsre!(r"^[ \t]*([A-Za-z_]\w*)\s*(?::[^=\n]+)?=\s*(?:[A-Za-z_]\w*\.)*(Flask|Blueprint|FastAPI|APIRouter)\s*\(", "m");
    for m in ctors.captures_iter(&text) {
        let Some(whole) = m.get(0) else { continue };
        let Some((args, _)) = call_args(whole.end() - 1) else { continue };
        let a = split_args(args);
        let ctor = m[2].to_owned();
        let prefix = resolve_str(a.kw.get(if ctor == "Blueprint" { "url_prefix" } else { "prefix" }).copied(), &consts);
        file.vars.insert(&m[1], PyVar { name: m[1].to_owned(), ctor, prefix });
    }

    for m in jsre!(r"([A-Za-z_][\w.]*)\.(register_blueprint|include_router|add_url_rule)\s*\(").captures_iter(&text) {
        let Some(whole) = m.get(0) else { continue };
        let Some((args, _)) = call_args(whole.end() - 1) else { continue };
        let line = file.starts.partition_point(|&s| s <= whole.start()).max(1);
        if &m[2] == "add_url_rule" {
            file.rules.push(PyCall { target: m[1].to_owned(), args: args.to_owned(), line });
            continue;
        }
        let a = split_args(args);
        let Some(child) = a.pos.first().copied().or_else(|| a.kw.get("blueprint").copied()).or_else(|| a.kw.get("router").copied()).filter(|c| !c.is_empty()) else { continue };
        let include = &m[2] == "include_router";
        let prefix = resolve_str(a.kw.get(if include { "prefix" } else { "url_prefix" }).copied(), &consts);
        file.regs.push(PyReg { parent: m[1].to_owned(), child: child.to_owned(), prefix, include });
    }

    for m in jsre!(r"^[ \t]*from\s+(\.*[\w.]*)\s+import\s+(\([^)]*\)|[^\n]+)", "m").captures_iter(&text) {
        let flat = m[2].replace(['(', ')'], " ");
        let flat = jsre!(r"#.*$", "m").replace_all(&flat, "");
        for part in flat.split(',') {
            if let Some(im) = jsre!(r"^\s*([\w]+)(?:\s+as\s+(\w+))?\s*$").captures(part) {
                let local = im.get(2).map_or_else(|| im[1].to_owned(), |x| x.as_str().to_owned());
                file.imports.insert(local, PyImport { module: m[1].to_owned(), name: Some(im[1].to_owned()) });
            }
        }
    }
    for m in jsre!(r"^[ \t]*import\s+([\w.]+)(?:\s+as\s+(\w+))?", "m").captures_iter(&text) {
        let head = m[1].split('.').next().unwrap_or("").to_owned();
        match m.get(2) {
            Some(alias) => file.imports.insert(alias.as_str().to_owned(), PyImport { module: m[1].to_owned(), name: None }),
            None => file.imports.insert(head.clone(), PyImport { module: head, name: None }),
        };
    }

    for m in jsre!(r"^([ \t]*)@([A-Za-z_][\w.]*)([ \t]*\()?", "m").captures_iter(&text) {
        let Some(whole) = m.get(0) else { continue };
        let (start, mut end) = (whole.start(), whole.end());
        let mut args = "";
        if m.get(3).is_some() {
            let Some((inside, close)) = call_args(end - 1) else { continue };
            args = inside;
            end = close;
        }
        let full = &m[2];
        let (target, name) = full.rsplit_once('.').unwrap_or(("", full));
        let decorator = PyDecorator { target: target.to_owned(), name: name.to_owned(), args: args.to_owned(), line: file.line_of(start), end_line: file.line_of(end), indent: indent_of(&m[1]) };
        file.decorators.push(decorator);
    }

    file.consts = consts;
    file.text = text;
    file
}

/// The function a decorator decorates: the next `def` when only decorators, comments and argument continuations lie
/// between. Returned as an index into `funcs()`.
pub fn func_of_decorator(file: &PyFile, d: &PyDecorator) -> Option<usize> {
    let funcs = file.funcs();
    let index = funcs.partition_point(|f| f.line <= d.end_line);
    let next = funcs.get(index)?;
    if next.line - d.end_line > 40 {
        return None;
    }
    for i in d.end_line..next.line - 1 {
        let l = file.line(i);
        let t = js::trim(l);
        if t.is_empty() || t.starts_with('#') || t.starts_with('@') || t.starts_with(')') {
            continue;
        }
        if indent_of(l) <= d.indent {
            return None;
        }
    }
    Some(index)
}

/// Other decorators of the same function (middleware-like names), by last identifier.
pub fn sibling_decorators(file: &PyFile, func: usize, exclude: usize) -> Vec<String> {
    let f = &file.funcs()[func];
    let from = file.decorators.partition_point(|d| d.line + 40 < f.line);
    file.decorators
        .iter()
        .enumerate()
        .skip(from)
        .take_while(|(_, d)| d.line < f.line)
        .filter(|(i, d)| *i != exclude && d.indent == f.indent && func_of_decorator(file, d) == Some(func))
        .map(|(_, d)| d.name.clone())
        .collect()
}
