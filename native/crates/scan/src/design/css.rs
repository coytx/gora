//! `shared/design-css.ts`: the small CSS scanner (declarations, literals) and the token drift check. Offsets are bytes;
//! only line numbers and length limits (UTF-16, as in JavaScript) come out of them.
use super::js;
use super::model::{Token, effective_severity};
use super::report::Finding;
use crate::jsre;
use serde_json::{Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};

pub const MAX_FILE_CHARS: usize = 200_000;
pub const MAX_ITEMS: usize = 200;
const MAX_DECLS: usize = 20_000;
const MAX_INLINE_DECLS: usize = 40_000;

pub fn is_css_path(path: &str) -> bool {
    jsre!(r"\.(css|scss|sass|less|pcss|postcss)$", "i").is_match(path)
}

/// Spaces for every UTF-16 unit, newlines kept.
fn blank_into(out: &mut String, s: &str) {
    for c in s.chars() {
        if c == '\n' {
            out.push('\n');
        } else {
            for _ in 0..c.len_utf16() {
                out.push(' ');
            }
        }
    }
}

/// Blanks `open..close` spans (to the end when unterminated).
fn blank_spans(text: String, open: &str, close: &str) -> String {
    let mut next = text.find(open);
    if next.is_none() {
        return text;
    }
    let mut out = String::with_capacity(text.len());
    let mut pos = 0;
    while let Some(a) = next {
        let end = text[a + open.len()..].find(close).map_or(text.len(), |b| a + open.len() + b + close.len());
        out.push_str(&text[pos..a]);
        blank_into(&mut out, &text[a..end]);
        pos = end;
        next = text[end..].find(open).map(|i| end + i);
    }
    out.push_str(&text[pos..]);
    out
}

/// Block and `//` comments in one pass, skipping strings and `url(...)` (SCSS/LESS).
fn blank_with_line_comments(text: String) -> String {
    let b = text.as_bytes();
    let n = b.len();
    let mut out = String::new();
    let (mut pos, mut i) = (0, 0);
    while i < n {
        let c = b[i];
        let mut span = None;
        if c == b'"' || c == b'\'' {
            i += 1;
            while i < n {
                let d = b[i];
                if d == b'\\' {
                    i += 2;
                    continue;
                }
                if d == c {
                    i += 1;
                    break;
                }
                if d == b'\n' {
                    break;
                }
                i += 1;
            }
        } else if c == b'/' && b.get(i + 1) == Some(&b'*') {
            let end = text[i + 2..].find("*/").map_or(n, |e| i + 2 + e + 2);
            span = Some((i, end));
        } else if c == b'/' && b.get(i + 1) == Some(&b'/') {
            let end = text[i..].find('\n').map_or(n, |e| i + e);
            span = Some((i, end));
        } else if (c == b'u' || c == b'U')
            && b.get(i..i + 4).is_some_and(|s| s.eq_ignore_ascii_case(b"url("))
            && !(i > 0 && (b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_' || b[i - 1] == b'-'))
        {
            i = text[i + 4..].find(')').map_or(n, |e| i + 4 + e + 1);
        } else {
            i += 1;
        }
        if let Some((from, to)) = span {
            out.push_str(&text[pos..from]);
            blank_into(&mut out, &text[from..to]);
            pos = to;
            i = to;
        }
    }
    if pos == 0 {
        return text;
    }
    out.push_str(&text[pos..]);
    out
}

pub fn strip_comments(text: String, line_comments: bool) -> String {
    let block = if line_comments { blank_with_line_comments(text) } else { blank_spans(text, "/*", "*/") };
    blank_spans(block, "<!--", "-->")
}

pub fn prepare_text(content: &str, path: &str) -> String {
    let cut = js::take(content, MAX_FILE_CHARS);
    strip_comments(cut, jsre!(r"\.(scss|sass|less)$", "i").is_match(path))
}

#[derive(Clone, Copy, Debug)]
pub struct Range {
    pub start: usize,
    pub end: usize,
}

/// The inner ranges of `<tag ...>…</tag>` blocks (ASCII case-insensitive).
pub fn tag_blocks(text: &str, tag: &str) -> Vec<Range> {
    let lower = text.to_ascii_lowercase();
    let (open, close) = (format!("<{tag}"), format!("</{tag}"));
    let mut out = Vec::new();
    let mut from = 0;
    while out.len() < 500 {
        let Some(a) = lower.get(from..).and_then(|s| s.find(&open)).map(|i| from + i) else { break };
        if !matches!(lower.as_bytes().get(a + open.len()), Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/')) {
            from = a + 1;
            continue;
        }
        let Some(gt) = lower[a..].find('>').map(|i| a + i) else { break };
        let end = lower[gt..].find(&close).map_or(text.len(), |i| gt + i);
        out.push(Range { start: gt + 1, end });
        from = end;
    }
    out
}

#[derive(Debug, Clone)]
pub struct CssDecl {
    pub prop: String,
    pub value: String,
    pub value_start: usize,
    pub end: usize,
    pub in_token: bool,
    pub dark: bool,
    pub block: usize,
    pub inline: bool,
    pub selector: Option<std::rc::Rc<str>>,
}

fn has_html_segment(sel: &str) -> bool {
    sel.split(|c: char| js::is_js_space(c) || matches!(c, ',' | '>' | '+' | '~'))
        .any(|seg| seg == "html" || seg.starts_with("html[") || seg.starts_with("html.") || seg.starts_with("html:"))
}

pub fn is_token_selector(selector: &str) -> bool {
    let s = selector.to_lowercase();
    [":root", "@theme", "[data-theme", "[data-mode", "[data-color-scheme", ".dark", ".light", ":host"].iter().any(|m| s.contains(m)) || has_html_segment(&s)
}

fn is_prop(p: &str) -> bool {
    let b = p.as_bytes();
    let dashes = b.iter().take(2).take_while(|c| **c == b'-').count();
    b.get(dashes).is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_') && b[dashes + 1..].iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
}

struct Block {
    token: bool,
    dark: bool,
    id: usize,
    selector: Option<std::rc::Rc<str>>,
}

/// Declarations of comment-stripped CSS; `base` is the offset of `text` inside the file.
pub fn parse_css_decls(text: &str, base: usize, inline: bool) -> Vec<CssDecl> {
    let mut decls: Vec<CssDecl> = Vec::new();
    let mut stack: Vec<Block> = if inline { vec![Block { token: false, dark: false, id: base, selector: None }] } else { Vec::new() };
    let mut dark_blocks = 0usize;
    let (mut depth, mut begin) = (0u32, 0usize);
    let bytes = text.as_bytes();
    let n = bytes.len();
    let flush = |a: usize, b: usize, stack: &[Block], dark: bool, decls: &mut Vec<CssDecl>| {
        let Some(top) = stack.last() else { return };
        if decls.len() >= MAX_DECLS {
            return;
        }
        let s = &text[a..b];
        let Some(idx) = s.find(':') else { return };
        // a UTF-16 offset is never larger than the byte offset
        if idx < 1 || (idx > 100 && js::len(&s[..idx]) > 100) {
            return;
        }
        let prop = js::trim(&s[..idx]);
        if !is_prop(prop) {
            return;
        }
        let rest = &s[idx + 1..];
        let value = js::trim(rest);
        if value.is_empty() {
            return;
        }
        decls.push(CssDecl {
            prop: if prop.starts_with("--") { prop.to_owned() } else { prop.to_lowercase() },
            value: value.to_owned(),
            value_start: base + a + idx + 1 + (rest.len() - js::trim_start(rest).len()),
            end: base + b,
            in_token: top.token,
            dark,
            block: top.id,
            inline,
            selector: top.selector.clone(),
        });
    };
    let mut i = 0;
    while i < n {
        let c = bytes[i];
        if c == b'"' || c == b'\'' {
            let mut j = i + 1;
            while j < n && bytes[j] != c && bytes[j] != b'\n' {
                if bytes[j] == b'\\' {
                    j += 1;
                }
                j += 1;
            }
            i = j;
        } else if c == b'(' {
            depth += 1;
        } else if c == b')' {
            depth = depth.saturating_sub(1);
        } else if depth == 0 {
            match c {
                b'{' => {
                    let prelude = js::trim(text.get(begin..i).unwrap_or(""));
                    if stack.len() > 60 {
                        return decls;
                    }
                    let dark = prelude.to_lowercase().contains("dark");
                    dark_blocks += usize::from(dark);
                    stack.push(Block { token: is_token_selector(prelude), dark, id: base + i, selector: Some(js::take(prelude, 120).into()) });
                    begin = i + 1;
                }
                b'}' => {
                    flush(begin.min(i), i, &stack, dark_blocks > 0, &mut decls);
                    if (!inline || stack.len() > 1)
                        && let Some(b) = stack.pop()
                    {
                        dark_blocks -= usize::from(b.dark);
                    }
                    begin = i + 1;
                }
                b';' => {
                    flush(begin.min(i), i, &stack, dark_blocks > 0, &mut decls);
                    begin = i + 1;
                }
                _ => {}
            }
        }
        i += 1;
    }
    if begin <= n {
        flush(begin, n, &stack, dark_blocks > 0, &mut decls);
    }
    decls
}

/// Every declaration of a file: stylesheet rules, `<style>` blocks and inline `style=""`. `text` must be comment-stripped.
pub fn collect_decls(path: &str, text: &str) -> Vec<CssDecl> {
    let css = is_css_path(path);
    let regions = if css { vec![Range { start: 0, end: text.len() }] } else { tag_blocks(text, "style") };
    let mut out = Vec::new();
    for r in regions {
        out.extend(parse_css_decls(text.get(r.start..r.end).unwrap_or(""), r.start, false));
    }
    if !css {
        for m in jsre!(r#"\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')"#).captures_iter(text) {
            if out.len() >= MAX_INLINE_DECLS {
                break;
            }
            if let Some(g) = m.get(1).or_else(|| m.get(2)) {
                out.extend(parse_css_decls(g.as_str(), g.start(), true));
            }
        }
    }
    out
}

// ---- literals ----
const NAMED_COLORS: [&str; 38] = [
    "red", "blue", "white", "black", "green", "yellow", "orange", "purple", "pink", "gray", "grey", "silver", "gold", "navy", "teal",
    "cyan", "magenta", "brown", "maroon", "lime", "olive", "aqua", "fuchsia", "indigo", "violet", "crimson", "coral", "tomato", "salmon",
    "khaki", "beige", "ivory", "lavender", "turquoise", "plum", "orchid", "tan", "azure",
];

fn takes_color(prop: &str) -> bool {
    prop.contains("color")
        || prop.starts_with("border")
        || prop.starts_with("outline")
        || prop.starts_with("background")
        || ["background", "fill", "stroke", "box-shadow", "text-shadow", "text-decoration", "column-rule", "filter"].contains(&prop)
}
fn is_hairline_prop(prop: &str) -> bool {
    prop.starts_with("border") || prop.starts_with("outline") || prop == "box-shadow"
}

fn strip_urls(v: &str) -> std::borrow::Cow<'_, str> {
    let lower = v.to_ascii_lowercase();
    if !lower.contains("url(") {
        return v.into();
    }
    let mut out = String::new();
    let mut pos = 0;
    while let Some(a) = lower.get(pos..).and_then(|s| s.find("url(")).map(|i| pos + i) {
        out.push_str(&v[pos..a]);
        pos = v[a..].find(')').map_or(v.len(), |b| a + b + 1);
    }
    out.push_str(&v[pos..]);
    out.into()
}

/// `#` followed by a run of hex digits that no word character or `-` follows: `(start, end of run)`.
pub fn hex_runs(v: &str) -> impl Iterator<Item = (usize, usize)> + '_ {
    let b = v.as_bytes();
    v.match_indices('#').filter_map(move |(i, _)| {
        let mut end = i + 1;
        while b.get(end).is_some_and(u8::is_ascii_hexdigit) {
            end += 1;
        }
        let bounded = !b.get(end).is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-');
        (end > i + 1 && bounded).then_some((i, end))
    })
}

#[derive(Clone, Copy, Default)]
pub struct Literals {
    pub colors: u32,
    pub pixels: u32,
}

/// The literal colours and pixel values of one declaration value.
pub fn count_literals(prop: &str, value: &str) -> Literals {
    let v = strip_urls(value);
    let mut out = Literals::default();
    out.colors += hex_runs(&v).filter(|(a, b)| matches!(b - a - 1, 3 | 4 | 6 | 8)).count() as u32;
    for m in jsre!(r"\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(([^()]*)\)", "i").captures_iter(&v) {
        if !m[1].contains("var(") && m[1].bytes().any(|c| c.is_ascii_digit()) {
            out.colors += 1;
        }
    }
    if takes_color(prop) {
        for word in v.split(|c: char| !(c.is_ascii_alphabetic() || c == '-')).filter(|w| !w.is_empty() && !w.starts_with('-')) {
            if NAMED_COLORS.iter().any(|n| word.eq_ignore_ascii_case(n)) {
                out.colors += 1;
            }
        }
    }
    let hairline = is_hairline_prop(prop);
    for m in jsre!(r"(\d+(?:\.\d+)?|\.\d+)px\b").captures_iter(&v) {
        let n: f64 = m[1].parse().unwrap_or(f64::NAN);
        if n == 0.0 || (n == 1.0 && hairline) {
            continue;
        }
        out.pixels += 1;
    }
    out
}

// ---- inventory ----
#[derive(Default, Clone)]
struct TokenValue {
    light: Option<String>,
    dark: Option<String>,
    any: Option<String>,
}

struct Analysis {
    /// Referenced and declared nowhere, sorted, capped.
    undeclared_referenced: Vec<String>,
    by_file: HashMap<String, Literals>,
    token_values: HashMap<String, TokenValue>,
    first_ref: HashMap<String, String>,
    literal_lines: HashMap<String, Vec<u32>>,
}

/// One file to analyse.
pub struct CssFile<'a> {
    pub path: &'a str,
    pub content: &'a str,
}

fn analyze(files: &[CssFile]) -> Analysis {
    let mut declared: HashSet<String> = HashSet::new();
    let mut referenced: BTreeSet<String> = BTreeSet::new();
    let mut out = Analysis { undeclared_referenced: vec![], by_file: HashMap::new(), token_values: HashMap::new(), first_ref: HashMap::new(), literal_lines: HashMap::new() };
    for f in files {
        let text = prepare_text(f.content, f.path);
        let starts = js::line_starts(&text);
        let mut counts = Literals::default();
        let mut lines = Vec::new();
        for d in collect_decls(f.path, &text) {
            if d.prop.starts_with("--") {
                declared.insert(d.prop.clone());
                if d.in_token {
                    let e = out.token_values.entry(d.prop.clone()).or_default();
                    if d.dark {
                        e.dark = Some(d.value.clone());
                    } else {
                        e.light = Some(d.value.clone());
                    }
                    e.any = Some(d.value);
                    continue;
                }
            }
            let c = count_literals(&d.prop, &d.value);
            if c.colors > 0 || c.pixels > 0 {
                counts.colors += c.colors;
                counts.pixels += c.pixels;
                lines.push(js::line_at(&starts, d.value_start));
            }
        }
        for m in jsre!(r"var\(\s*(--[A-Za-z0-9_-]+)").captures_iter(&text) {
            let (Some(all), Some(name)) = (m.get(0), m.get(1)) else { continue };
            referenced.insert(name.as_str().to_owned());
            out.first_ref.entry(name.as_str().to_owned()).or_insert_with(|| format!("{}:{}", f.path, js::line_at(&starts, all.start())));
        }
        out.by_file.insert(f.path.to_owned(), counts);
        out.literal_lines.insert(f.path.to_owned(), lines);
    }
    out.undeclared_referenced = referenced.into_iter().filter(|n| !declared.contains(n)).take(MAX_ITEMS).collect();
    out
}

/// "token:color.accent" -> "--color-accent".
pub fn css_var_name_of_token(key: &str) -> String {
    format!("--{}", key.strip_prefix("token:").unwrap_or(key).replace('.', "-"))
}

fn normalize_value(v: &str) -> String {
    let mut s = js::trim(v).to_lowercase();
    if let Some(rest) = js::trim_end(&s).strip_suffix("!important") {
        s = js::trim_end(rest).to_owned();
    }
    let s = js::squash_spaces(&s);
    // #abc and #abcd written out
    let mut long = String::with_capacity(s.len());
    let mut at = 0;
    for (a, b) in hex_runs(&s).filter(|(a, b)| matches!(b - a - 1, 3 | 4)) {
        if !s[a + 1..b].bytes().all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f')) {
            continue;
        }
        long.push_str(&s[at..=a]);
        for c in s[a + 1..b].chars() {
            long.push(c);
            long.push(c);
        }
        at = b;
    }
    long.push_str(&s[at..]);
    px_values(&long)
}

/// Every `1.5rem` / `24.0px` not followed by a word character or `-`, written as pixels.
pub fn px_values(long: &str) -> String {
    let mut out = String::with_capacity(long.len());
    let mut at = 0;
    for m in jsre!(r"(-?(?:\d+\.\d+|\d+|\.\d+))(rem|px)").captures_iter(long) {
        let (Some(all), Some(n), Some(unit)) = (m.get(0), m.get(1), m.get(2)) else { continue };
        if long.as_bytes().get(all.end()).is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-') {
            continue;
        }
        let n: f64 = n.as_str().parse().unwrap_or(f64::NAN);
        let px = if unit.as_str() == "rem" { n * 16.0 } else { n };
        out.push_str(&long[at..all.start()]);
        out.push_str(&crate::js::number_to_string(js::round(px * 1000.0) / 1000.0));
        out.push_str("px");
        at = all.end();
    }
    out.push_str(&long[at..]);
    out
}

#[derive(Default)]
pub struct CssTokenOptions<'a> {
    pub checks: Option<&'a Map<String, Value>>,
    pub claimed_files: Option<&'a [String]>,
}

pub struct CssCheckResult {
    pub findings: Vec<Finding>,
    pub raw_value: u32,
    pub token_drift: u32,
    pub undeclared: u32,
}

fn norm_path(p: &str) -> String {
    let p = p.replace('\\', "/");
    p.strip_prefix("./").map(str::to_owned).unwrap_or(p)
}

pub fn check_css_tokens(files: &[CssFile], tokens: &[Token], options: &CssTokenOptions) -> CssCheckResult {
    let a = analyze(files);
    let mut out = CssCheckResult { findings: vec![], raw_value: 0, token_drift: 0, undeclared: 0 };
    let raw_severity = effective_severity("code.raw-values", options.checks);
    if raw_severity != "off" {
        let claimed: Option<HashSet<String>> = options.claimed_files.map(|l| l.iter().map(|p| norm_path(p)).collect());
        for f in files {
            let Some(c) = a.by_file.get(f.path) else { continue };
            if c.colors + c.pixels == 0 {
                continue;
            }
            let mut seen = HashSet::new();
            let lines: Vec<u32> = a.literal_lines.get(f.path).map_or(&[][..], Vec::as_slice).iter().copied().filter(|l| seen.insert(*l)).take(5).collect();
            let severity = if raw_severity == "block" && claimed.as_ref().is_some_and(|c| !c.contains(&norm_path(f.path))) { "warn" } else { raw_severity };
            out.findings.push(Finding {
                rule: "code.raw-values".into(),
                severity: severity.into(),
                at: format!("{}:{}", f.path, lines.first().copied().unwrap_or(1)),
                message: format!(
                    "Сырое значение / raw value: {} colour and {} pixel literals outside token declarations (lines {})",
                    c.colors,
                    c.pixels,
                    lines.iter().map(u32::to_string).collect::<Vec<_>>().join(", ")
                ),
                fix: "Replace literal colours and pixel sizes with var(--token) from the brand tokens (colour, spacing, radius, type size).".into(),
            });
            out.raw_value += 1;
            if out.findings.len() >= MAX_ITEMS {
                break;
            }
        }
    }
    let drift_severity = effective_severity("css.token-drift", options.checks);
    if drift_severity != "off" {
        let mut brand_names = HashSet::new();
        for t in tokens {
            let name = css_var_name_of_token(&t.key);
            brand_names.insert(name.clone());
            let Some(css) = a.token_values.get(&name) else { continue };
            let mut checks: Vec<(&str, &str, Option<&String>)> = Vec::new();
            if let Some(themes) = &t.themes {
                checks.push(("light", &themes.light, css.light.as_ref()));
                checks.push(("dark", &themes.dark, css.dark.as_ref()));
            } else if let Some(value) = &t.value {
                checks.push(("", value, css.light.as_ref().or(css.any.as_ref())));
            }
            for (theme, want, have) in checks {
                let Some(have) = have.filter(|h| normalize_value(h) != normalize_value(want)) else { continue };
                let which = if theme.is_empty() { String::new() } else { format!(" ({theme})") };
                let of_dark = if theme == "dark" { " of the dark theme" } else { "" };
                out.findings.push(Finding {
                    rule: "css.token-drift".into(),
                    severity: drift_severity.into(),
                    at: t.key.clone(),
                    message: format!("Токен разошёлся с CSS / token drifted from CSS: {name}{which} is {} in CSS but {} in the brand", js::trim(have), js::trim(want)),
                    fix: format!("Set {name} to {} in the CSS token scope{of_dark}, or change the brand token if the CSS is the intended value.", js::trim(want)),
                });
                out.token_drift += 1;
            }
        }
        for name in &a.undeclared_referenced {
            if brand_names.contains(name) {
                continue;
            }
            out.findings.push(Finding {
                rule: "css.token-drift".into(),
                severity: drift_severity.into(),
                at: a.first_ref.get(name).cloned().unwrap_or_else(|| name.clone()),
                message: format!("Токен не объявлен / undeclared token: var({name}) is used but declared nowhere and is not a brand token"),
                fix: format!("Declare {name} in a token scope (:root) from a brand token, or use an existing token instead."),
            });
            out.undeclared += 1;
        }
    }
    out.findings.truncate(MAX_ITEMS);
    out
}
