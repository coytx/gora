//! `shared/design-lint.ts`: anti-slop lint over the code of one screen. Offsets are bytes; only line numbers and the
//! length caps (UTF-16 units) come out of them.
use super::css::{self, CssDecl, MAX_ITEMS, Range};
use super::js;
use super::model::effective_severity;
use crate::jsre;
use regex::{Regex, RegexSet};
use serde::Serialize;
use serde_json::{Map, Value};
use std::cell::OnceCell;
use std::collections::HashMap;
use std::sync::LazyLock;

pub const RULES: [(&str, &str); 8] = [
    ("lint.emoji-icon", "P0"),
    ("lint.raw-hex", "P1"),
    ("lint.external-image", "P1"),
    ("lint.caps-tracking", "P1"),
    ("lint.invented-metric", "P1"),
    ("lint.placeholder-text", "P1"),
    ("lint.accent-overuse", "P1"),
    ("lint.img-alt", "P2"),
];

pub struct LintFile<'a> {
    pub path: &'a str,
    pub content: &'a str,
}

#[derive(Default)]
pub struct LintOptions<'a> {
    pub checks: Option<&'a Map<String, Value>>,
    /// Names of the accent token as used in code; `["accent"]` when empty.
    pub accent_names: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct LintResult {
    pub rule: String,
    pub severity: String,
    pub priority: &'static str,
    #[serde(rename = "where")]
    pub at: String,
    pub message: String,
    pub fix: String,
    pub line: u32,
    pub snippet: String,
}

const RULE_CAP: usize = 5;
const LINE_CAP: usize = 2000;
const ACCENT_MAX: usize = 2;
const MAX_HITS: usize = 50;

struct Hit {
    path: String,
    line: u32,
    message: String,
    fix: String,
    snippet: String,
}

/// `s.slice(a, b)` that never panics: clamped to the text and to character boundaries.
fn slice(s: &str, a: usize, b: usize) -> &str {
    let a = s.floor_char_boundary(a.min(s.len()));
    let b = s.floor_char_boundary(b.min(s.len()));
    if a < b { &s[a..b] } else { "" }
}

/// The offset `units` UTF-16 units after `from`, and before it.
fn forward(s: &str, from: usize, units: usize) -> usize {
    let mut n = 0;
    for (i, c) in s[from..].char_indices() {
        if n >= units {
            return from + i;
        }
        n += c.len_utf16();
    }
    s.len()
}
fn backward(s: &str, from: usize, units: usize) -> usize {
    let mut n = 0;
    let mut at = from;
    for c in s[..from].chars().rev() {
        if n >= units {
            break;
        }
        n += c.len_utf16();
        at -= c.len_utf8();
    }
    at
}

// ---- markup tokenizer ----
enum Tok<'a> {
    Open { name: &'a str, attrs: &'a str, self_closing: bool, start: usize },
    Close { name: &'a str },
    Text { start: usize, end: usize },
}

const VOID: [&str; 14] = ["img", "br", "hr", "input", "meta", "link", "source", "area", "base", "col", "embed", "wbr", "track", "param"];

fn find_tag_end(text: &str, from: usize) -> Option<usize> {
    let mut quote = None;
    let mut brace = 0i32;
    let mut units = 1;
    for (i, c) in text[from + 1..].char_indices() {
        if units >= 3000 {
            break;
        }
        units += c.len_utf16();
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
        } else if c == '"' || c == '\'' {
            quote = Some(c);
        } else if c == '{' {
            brace += 1;
        } else if c == '}' {
            brace -= 1;
        } else if c == '>' && brace <= 0 {
            return Some(from + 1 + i);
        }
    }
    None
}

fn tokenize(text: &str) -> Vec<Tok<'_>> {
    let b = text.as_bytes();
    let n = b.len();
    let mut toks = Vec::new();
    let (mut text_start, mut i) = (0, 0);
    while i < n && toks.len() < 50_000 {
        if b[i] == b'<' {
            let closing = b.get(i + 1) == Some(&b'/');
            let at = i + if closing { 2 } else { 1 };
            if b.get(at).is_some_and(u8::is_ascii_alphabetic)
                && let Some(end) = find_tag_end(text, i)
            {
                if i > text_start {
                    toks.push(Tok::Text { start: text_start, end: i });
                }
                let mut k = at;
                while k < end && (b[k].is_ascii_alphanumeric() || matches!(b[k], b':' | b'.' | b'_' | b'-')) {
                    k += 1;
                }
                let name = &text[at..k];
                if closing {
                    toks.push(Tok::Close { name });
                } else {
                    let attrs = &text[k..end];
                    toks.push(Tok::Open { name, attrs, self_closing: js::trim_end(attrs).ends_with('/'), start: i });
                }
                i = end + 1;
                text_start = i;
                continue;
            }
        }
        i += 1;
    }
    if n > text_start {
        toks.push(Tok::Text { start: text_start, end: n });
    }
    toks
}

// ---- per-file preparation ----
struct Prep {
    path: String,
    /// Comments blanked, offsets kept.
    text: String,
    /// `<style>` and `<script>` blocks blanked (byte for byte).
    markup: String,
    blocks: Vec<Range>,
    starts: Vec<usize>,
    css: bool,
    decls: Vec<CssDecl>,
}

fn blank_bytes(s: &str, out: &mut String) {
    out.extend(s.bytes().map(|b| if b == b'\n' { '\n' } else { ' ' }));
}

fn prepare(f: &LintFile) -> Prep {
    let text = css::prepare_text(f.content, f.path);
    let is_css = css::is_css_path(f.path);
    let mut blocks = Vec::new();
    let mut markup = String::new();
    if !is_css {
        blocks = css::tag_blocks(&text, "style");
        blocks.extend(css::tag_blocks(&text, "script"));
        blocks.sort_by_key(|r| r.start);
        let mut pos = 0;
        for r in &blocks {
            markup.push_str(slice(&text, pos, r.start));
            blank_bytes(slice(&text, r.start, r.end), &mut markup);
            pos = r.end;
        }
        markup.push_str(slice(&text, pos, text.len()));
    }
    let starts = js::line_starts(&text);
    let decls = css::collect_decls(f.path, &text);
    Prep { path: f.path.to_owned(), text, markup, blocks, starts, css: is_css, decls }
}

/// Visible text only: every tag and block replaced by one space per run, newlines kept.
fn visible(p: &Prep, toks: &[Tok]) -> String {
    let mut out = String::new();
    if p.css {
        return out;
    }
    let collapse = |s: &str, out: &mut String| {
        let mut run = false;
        for c in s.chars() {
            if c == '\n' {
                out.push('\n');
                run = false;
            } else if !run {
                out.push(' ');
                run = true;
            }
        }
    };
    let mut pos = 0;
    for t in toks {
        let Tok::Text { start, end } = *t else { continue };
        collapse(slice(&p.text, pos, start), &mut out);
        // the markup of this token, with blocks blanked per UTF-16 unit as the original does
        let mut at = start;
        for r in &p.blocks {
            if r.end <= at || r.start >= end {
                continue;
            }
            out.push_str(slice(&p.markup, at, r.start.max(at)));
            let to = r.end.min(end);
            for c in slice(&p.text, r.start.max(at), to).chars() {
                if c == '\n' {
                    out.push('\n');
                } else {
                    out.extend(std::iter::repeat_n(' ', c.len_utf16()));
                }
            }
            at = to;
        }
        out.push_str(slice(&p.markup, at, end));
        pos = end;
    }
    collapse(slice(&p.text, pos, p.text.len()), &mut out);
    out
}

fn snippet_at(p: &Prep, line: u32) -> String {
    let at = (line as usize).saturating_sub(1);
    let a = p.starts.get(at).copied().unwrap_or(0);
    let b = p.starts.get(at + 1).copied().unwrap_or(p.text.len());
    js::take(js::trim(slice(&p.text, a, b)), 120)
}

fn line_hit(p: &Prep, line: u32, message: String, fix: &str) -> Hit {
    Hit { path: p.path.clone(), line, message, fix: fix.to_owned(), snippet: snippet_at(p, line) }
}
fn hit(p: &Prep, offset: usize, message: String, fix: &str) -> Hit {
    line_hit(p, js::line_at(&p.starts, offset), message, fix)
}

fn is_word_or_dash(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

// ---- lint.raw-hex ----
fn scan_hex(p: &Prep, from: usize, to: usize, css_mode: bool, hits: &mut Vec<Hit>) {
    let t = p.text.as_str();
    let b = t.as_bytes();
    let mut at = from.min(t.len());
    while let Some(i) = b[at..to.clamp(at, b.len())].iter().position(|c| *c == b'#').map(|x| at + x) {
        let len = b[i + 1..].iter().take(9).take_while(|c| c.is_ascii_hexdigit()).count();
        let end = i + 1 + len;
        at = i + 1;
        if !(3..=8).contains(&len) || b.get(end).is_some_and(|c| is_word_or_dash(*c as char)) {
            continue;
        }
        at = end;
        if i >= to || hits.len() >= MAX_HITS {
            break;
        }
        if end > to || !matches!(len, 3 | 4 | 6 | 8) {
            continue;
        }
        if i > 0 && (b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_' || b[i - 1] == b'&') {
            continue;
        }
        let head = js::trim_end(&t[..i]);
        let prev = head.chars().next_back();
        let mut before = &head[backward(head, head.len(), 11)..];
        before = before.strip_suffix(['"', '\'']).unwrap_or(before);
        let before = before.to_lowercase();
        if before.ends_with("url(") || before.ends_with("href=") || before.ends_with("href={") {
            continue;
        }
        if js::trim_start(&t[end..]).starts_with('{') {
            continue;
        }
        if !css_mode && !prev.is_some_and(|c| matches!(c, '"' | '\'' | '`' | '(' | ':' | '=' | ',' | '[')) {
            continue;
        }
        let message = format!("Raw hex colour {} outside token declarations", &t[i..end]);
        hits.push(hit(p, i, message, "Use var(--token) or the token's utility class instead of a literal colour."));
    }
}

fn rule_raw_hex(p: &Prep) -> Vec<Hit> {
    let mut hits = Vec::new();
    for d in &p.decls {
        if d.inline || (d.in_token && d.prop.starts_with("--")) {
            continue;
        }
        scan_hex(p, d.value_start, d.end, true, &mut hits);
    }
    let regions = if p.css { vec![Range { start: 0, end: p.text.len() }] } else { css::tag_blocks(&p.text, "style") };
    let mut pos = 0;
    for r in regions {
        if r.start > pos {
            scan_hex(p, pos, r.start, false, &mut hits);
        }
        pos = pos.max(r.end);
    }
    if pos < p.text.len() {
        scan_hex(p, pos, p.text.len(), false, &mut hits);
    }
    hits.sort_by_key(|h| h.line);
    hits
}

// ---- lint.external-image ----
fn rule_external_image(p: &Prep, toks: &[Tok]) -> Vec<Hit> {
    let mut hits = Vec::new();
    let fix = "Use a local asset (a file in the project), an inline SVG or a gradient instead of a hotlinked image.";
    for t in toks {
        let Tok::Open { name, attrs, start, .. } = t else { continue };
        if !matches!(*name, "img" | "Image") {
            continue;
        }
        if let Some(m) = jsre!(r#"\bsrc\s*=\s*\{?\s*["'`]\s*((?:https?:)?//)([^/"'`\s?#]+)"#, "i").captures(attrs) {
            hits.push(hit(p, *start, format!("Image loaded from the external host {}", &m[2]), fix));
        }
    }
    let lower = p.text.to_ascii_lowercase();
    let mut from = 0;
    while hits.len() < MAX_HITS {
        let Some(a) = lower.get(from..).and_then(|s| s.find("url(")).map(|i| from + i) else { break };
        from = a + 4;
        let limit = forward(&p.text, from, 600);
        let end = lower[from..].find(')').map_or(limit, |i| (from + i).min(limit));
        let mut inner = js::trim(slice(&p.text, from, end));
        inner = inner.strip_prefix(['"', '\'']).unwrap_or(inner);
        inner = inner.strip_suffix(['"', '\'']).unwrap_or(inner);
        let Some(m) = jsre!(r"^(?:https?:)?//([^/?#\s]+)", "i").captures(inner) else { continue };
        if jsre!(r"\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)", "i").is_match(inner) || jsre!(r"^fonts\.(?:googleapis|gstatic)\.com$", "i").is_match(&m[1]) {
            continue;
        }
        hits.push(hit(p, a, format!("CSS image loaded from the external host {}", &m[1]), fix));
    }
    hits.sort_by_key(|h| h.line);
    hits
}

// ---- lint.caps-tracking ----
const MIN_TRACKING_EM: f64 = 0.06;
const CAPS_FIX: &str = "Add letter-spacing of at least 0.06em next to text-transform: uppercase (Tailwind: tracking-wide or wider), or drop the capitals.";

fn tracking_passes(raw: &str, vars: &HashMap<&str, &str>, depth: u32) -> bool {
    let v = js::trim(raw).to_lowercase();
    if v.is_empty() {
        return false;
    }
    if let Some(m) = jsre!(r"^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]*))?\)$").captures(&v) {
        if let Some(found) = vars.get(&m[1])
            && depth < 4
        {
            return tracking_passes(found, vars, depth + 1);
        }
        return m.get(2).is_some_and(|f| tracking_passes(f.as_str(), vars, depth + 1));
    }
    if ["normal", "0", "none", "initial", "unset", "inherit"].contains(&v.as_str()) {
        return false;
    }
    let number = |s: &str| s.parse::<f64>().unwrap_or(f64::NAN);
    if let Some(m) = jsre!(r"^(-?(?:\d+\.\d+|\d+|\.\d+))(em|rem|px)$").captures(&v) {
        let n = number(&m[1]);
        return if &m[2] == "px" { n >= 1.0 } else { n >= MIN_TRACKING_EM };
    }
    if jsre!(r"^-?(?:\d+\.\d+|\d+|\.\d+)$").is_match(&v) {
        return number(&v) >= 1.0; // a bare number in a JSX style object means px
    }
    true // calc(), clamp(): the benefit of the doubt
}

fn rule_caps_tracking(p: &Prep, vars: &HashMap<&str, &str>) -> Vec<Hit> {
    let mut hits = Vec::new();
    // the last letter-spacing of each block
    let mut spacing: HashMap<usize, &str> = HashMap::new();
    for d in &p.decls {
        if d.prop == "letter-spacing" {
            spacing.insert(d.block, &d.value);
        }
    }
    for d in &p.decls {
        if d.prop != "text-transform" || !d.value.to_lowercase().contains("uppercase") {
            continue;
        }
        let ls = spacing.get(&d.block);
        if ls.is_some_and(|v| tracking_passes(v, vars, 0)) {
            continue;
        }
        let message = match ls {
            Some(v) => format!("Uppercase text with letter-spacing {v} (below 0.06em)"),
            None => "Uppercase text without letter-spacing".to_owned(),
        };
        hits.push(hit(p, d.value_start, message, CAPS_FIX));
        // only the first five of the sorted list are kept, but all must be looked at before sorting
        if hits.len() >= 20_000 {
            break;
        }
    }
    if p.css {
        return hits;
    }
    for m in jsre!(r#"\b(?:class|className)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]{0,2000})\})"#).captures_iter(&p.markup) {
        if hits.len() >= MAX_HITS {
            break;
        }
        let value = m.get(1).or_else(|| m.get(2)).or_else(|| m.get(3)).map_or("", |g| g.as_str());
        let classes: Vec<&str> = value
            .split(|c: char| js::is_js_space(c) || matches!(c, '"' | '\'' | '`' | '{' | '}' | '(' | ')' | ','))
            .filter(|c| !c.is_empty())
            .map(|c| c.rsplit(':').next().unwrap_or(c))
            .collect();
        if !classes.contains(&"uppercase") {
            continue;
        }
        let ok = classes.iter().any(|c| {
            jsre!(r"^tracking-(?:wide|wider|widest)$").is_match(c) || jsre!(r"^tracking-\[(.+)\]$").captures(c).is_some_and(|am| tracking_passes(&am[1], vars, 0))
        });
        if !ok {
            let at = m.get(0).map_or(0, |g| g.start());
            hits.push(hit(p, at, "Tailwind class uppercase without tracking-wide, tracking-wider or tracking-widest".to_owned(), CAPS_FIX));
        }
    }
    for m in jsre!(r#"\btextTransform\s*:\s*["']uppercase["']"#).find_iter(&p.markup) {
        if hits.len() >= MAX_HITS {
            break;
        }
        let at = m.start();
        let around = &p.markup[backward(&p.markup, at, 300)..forward(&p.markup, at, 300)];
        let value = jsre!(r#"\bletterSpacing\s*:\s*(?:["']([^"']+)["']|(-?[\d.]+))"#).captures(around).and_then(|lm| lm.get(1).or_else(|| lm.get(2)));
        if value.is_some_and(|v| tracking_passes(v.as_str(), vars, 0)) {
            continue;
        }
        hits.push(hit(p, at, "Uppercase text without enough letter-spacing in a style object".to_owned(), CAPS_FIX));
    }
    hits.sort_by_key(|h| h.line);
    hits
}

// ---- lint.invented-metric / lint.placeholder-text ----
const NUM: &str = r"(\d{1,3}(?:[,. \x{a0}\x{202f}]\d{3})+|\d+(?:[.,]\d+)?)";
const EN_NOUNS: &str = "(?:users|customers|clients|companies|teams|businesses|developers|downloads|installs|reviews|members|people|stores|projects|brands|creators|students|countries|orders|sales)";
const RU_NOUNS: &str = "(?:клиентов|пользователей|компаний|покупателей|заказов|отзывов|команд|проектов|разработчиков|партнёров|партнеров|магазинов|человек|скачиваний|студентов)";

#[allow(clippy::expect_used)]
fn constant(src: &str, flags: &str) -> Regex {
    crate::jsre::build(src, flags).expect("constant pattern")
}

fn num_value(s: &str) -> f64 {
    static RE: LazyLock<Regex> = LazyLock::new(|| constant(NUM, ""));
    let Some(m) = RE.captures(s) else { return 0.0 };
    let raw = &m[1];
    let parse = |s: &str| s.parse::<f64>().unwrap_or(0.0);
    if jsre!(r"^\d+,\d{1,2}$").is_match(raw) {
        return parse(&raw.replacen(',', ".", 1));
    }
    parse(&raw.replace([',', '.', ' ', '\u{a0}', '\u{202f}'], ""))
}

fn big_claim(s: &str) -> bool {
    jsre!(r"\+|\d\s*(?:k|m|b|mn|bn|тыс|млн|млрд)\b", "i").is_match(s) || jsre!(r"\d\s*(?:тыс|млн|млрд)", "i").is_match(s) || num_value(s) >= 100.0
}

/// `(pattern, only a big claim counts)`
static METRICS: LazyLock<Vec<(Regex, bool)>> = LazyLock::new(|| {
    let m = |src: String, big: bool| (constant(&src, "i"), big);
    vec![
        m(format!(r"{NUM}\s*(?:k|m|b|mn|bn)?\s*\+?\s*{EN_NOUNS}"), true),
        m(format!(r"{NUM}\s*%\s*(?:uptime|of\s+(?:customers|users|clients|teams|people|businesses|developers)|satisfaction|success rate|(?:faster|cheaper|more|less|better)|accuracy)"), false),
        m(format!(r"{NUM}\s*[x×]\s+(?:faster|quicker|more|better|cheaper|less)"), false),
        m(format!(r"(?:trusted by|used by|loved by|relied on by|joined by|join)\s+(?:over\s+|more than\s+)?{NUM}"), true),
        m(format!(r"(?:более|свыше|около|больше)\s+{NUM}\s*(?:тыс\.?|млн|млрд)?\s*{RU_NOUNS}"), false),
        m(format!(r"{NUM}\s*(?:тыс\.?|млн|млрд)?\s*\+?\s*{RU_NOUNS}"), true),
        m(format!(r"в\s+{NUM}\s+раза?\s+(?:быстрее|больше|лучше|дешевле|меньше|эффективнее)"), false),
        m(format!(r"{NUM}\s*%\s*(?:аптайм|uptime|клиентов|пользователей|довольных|удовлетворённости|удовлетворенности|точности|успеха)"), false),
        m(format!(r"(?:нам доверяют|доверяют нам|нас выбрали|нас выбирают)\s+{NUM}"), false),
    ]
});

/// Which of the patterns match a line at all, found in one pass.
fn set_of<'a>(patterns: impl Iterator<Item = &'a Regex>) -> RegexSet {
    #[allow(clippy::expect_used)]
    RegexSet::new(patterns.map(Regex::as_str)).expect("constant patterns")
}

static METRIC_SET: LazyLock<RegexSet> = LazyLock::new(|| set_of(METRICS.iter().map(|m| &m.0)));
static PLACEHOLDER_SET: LazyLock<RegexSet> = LazyLock::new(|| set_of(PLACEHOLDERS.iter()));

static PLACEHOLDERS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [r"lorem\s+ipsum", "dolor sit amet", "placeholder text", "sample content", "your text here", "заглушк", "текст[- ]рыба", r"\blorem\b", "лорем", r"todo:\s*copy"]
        .iter()
        .map(|s| constant(s, "i"))
        .collect()
});

fn visible_lines(visible: &str) -> impl Iterator<Item = (String, u32)> + '_ {
    visible.split('\n').enumerate().filter(|(_, l)| !js::trim(l).is_empty()).take(20_000).map(|(i, l)| (js::take(l, LINE_CAP), i as u32 + 1))
}

fn rule_invented_metric(p: &Prep, visible: &str, hits: &mut Vec<Hit>) {
    let mut found = 0;
    for (text, line) in visible_lines(visible) {
        // every metric pattern needs a digit
        if !text.bytes().any(|b| b.is_ascii_digit()) {
            continue;
        }
        for (re, big) in METRIC_SET.matches(&text).into_iter().filter_map(|i| METRICS.get(i)) {
            let Some(m) = re.find(&text) else { continue };
            if *big && !big_claim(m.as_str()) {
                continue;
            }
            let claim = js::take(js::trim(m.as_str()), 60);
            let message = format!("Unsourced figure presented as a claim: \"{claim}\"");
            hits.push(line_hit(p, line, message, "Remove the figure, or state its source and date; do not invent numbers for a screen."));
            found += 1;
            break;
        }
        if found >= RULE_CAP {
            break;
        }
    }
}

fn rule_placeholder(p: &Prep, visible: &str, hits: &mut Vec<Hit>) {
    let mut found = 0;
    for (text, line) in visible_lines(visible) {
        if let Some(m) = PLACEHOLDER_SET.matches(&text).into_iter().find_map(|i| PLACEHOLDERS.get(i)?.find(&text)) {
            let message = format!("Placeholder copy: \"{}\"", js::trim(m.as_str()));
            hits.push(line_hit(p, line, message, "Write the real text for this place, or remove the block."));
            found += 1;
        }
        if found >= RULE_CAP {
            break;
        }
    }
}

// ---- lint.accent-overuse ----
const PREFIXES: &str = "(?:bg|text|border|ring|fill|stroke|outline|decoration|from|to|via)";

/// An accent name and its pattern, compiled when a file first mentions the name.
type Accent<'a> = (&'a str, OnceCell<Option<Regex>>);

fn accent_uses(p: &Prep, names: &[Accent]) -> Vec<usize> {
    let mut offsets = Vec::new();
    if p.css {
        return offsets;
    }
    for (name, pattern) in names {
        // all three forms hold the name as written
        if !p.markup.contains(*name) {
            continue;
        }
        let compiled = pattern.get_or_init(|| {
            let n = regex::escape(name);
            crate::jsre::build(&format!(r"var\(\s*--(?:color-)?{n}\s*[,)]|{PREFIXES}-{n}|data-{n}"), "").ok()
        });
        let Some(re) = compiled else { continue };
        let mut at = 0;
        while offsets.len() < 1000
            && at <= p.markup.len()
            && let Some(m) = re.find_at(&p.markup, at)
        {
            // the class and attribute forms stand alone: no word character or dash on either side
            let alone = m.as_str().starts_with("var(")
                || (!p.markup[..m.start()].chars().next_back().is_some_and(is_word_or_dash) && !p.markup[m.end()..].chars().next().is_some_and(is_word_or_dash));
            if alone {
                offsets.push(m.start());
                at = m.end();
            } else {
                at = m.start() + p.markup[m.start()..].chars().next().map_or(1, char::len_utf8);
            }
        }
    }
    offsets
}

// ---- lint.emoji-icon ----
/// `\p{Extended_Pictographic}` as of Unicode 17, the version of the server's Node (newer than the regex crate's).
#[rustfmt::skip]
const PICTOGRAPHIC: [(u32, u32); 156] = [
    (0xa9, 0xa9), (0xae, 0xae), (0x203c, 0x203c), (0x2049, 0x2049), (0x2122, 0x2122), (0x2139, 0x2139), (0x2194, 0x2199), (0x21a9, 0x21aa),
    (0x231a, 0x231b), (0x2328, 0x2328), (0x23cf, 0x23cf), (0x23e9, 0x23f3), (0x23f8, 0x23fa), (0x24c2, 0x24c2), (0x25aa, 0x25ab), (0x25b6, 0x25b6),
    (0x25c0, 0x25c0), (0x25fb, 0x25fe), (0x2600, 0x2604), (0x260e, 0x260e), (0x2611, 0x2611), (0x2614, 0x2615), (0x2618, 0x2618), (0x261d, 0x261d),
    (0x2620, 0x2620), (0x2622, 0x2623), (0x2626, 0x2626), (0x262a, 0x262a), (0x262e, 0x262f), (0x2638, 0x263a), (0x2640, 0x2640), (0x2642, 0x2642),
    (0x2648, 0x2653), (0x265f, 0x2660), (0x2663, 0x2663), (0x2665, 0x2666), (0x2668, 0x2668), (0x267b, 0x267b), (0x267e, 0x267f), (0x2692, 0x2697),
    (0x2699, 0x2699), (0x269b, 0x269c), (0x26a0, 0x26a1), (0x26a7, 0x26a7), (0x26aa, 0x26ab), (0x26b0, 0x26b1), (0x26bd, 0x26be), (0x26c4, 0x26c5),
    (0x26c8, 0x26c8), (0x26ce, 0x26cf), (0x26d1, 0x26d1), (0x26d3, 0x26d4), (0x26e9, 0x26ea), (0x26f0, 0x26f5), (0x26f7, 0x26fa), (0x26fd, 0x26fd),
    (0x2702, 0x2702), (0x2705, 0x2705), (0x2708, 0x270d), (0x270f, 0x270f), (0x2712, 0x2712), (0x2714, 0x2714), (0x2716, 0x2716), (0x271d, 0x271d),
    (0x2721, 0x2721), (0x2728, 0x2728), (0x2733, 0x2734), (0x2744, 0x2744), (0x2747, 0x2747), (0x274c, 0x274c), (0x274e, 0x274e), (0x2753, 0x2755),
    (0x2757, 0x2757), (0x2763, 0x2764), (0x2795, 0x2797), (0x27a1, 0x27a1), (0x27b0, 0x27b0), (0x27bf, 0x27bf), (0x2934, 0x2935), (0x2b05, 0x2b07),
    (0x2b1b, 0x2b1c), (0x2b50, 0x2b50), (0x2b55, 0x2b55), (0x3030, 0x3030), (0x303d, 0x303d), (0x3297, 0x3297), (0x3299, 0x3299), (0x1f004, 0x1f004),
    (0x1f02c, 0x1f02f), (0x1f094, 0x1f09f), (0x1f0af, 0x1f0b0), (0x1f0c0, 0x1f0c0), (0x1f0cf, 0x1f0d0), (0x1f0f6, 0x1f0ff), (0x1f170, 0x1f171), (0x1f17e, 0x1f17f),
    (0x1f18e, 0x1f18e), (0x1f191, 0x1f19a), (0x1f1ae, 0x1f1e5), (0x1f201, 0x1f20f), (0x1f21a, 0x1f21a), (0x1f22f, 0x1f22f), (0x1f232, 0x1f23a), (0x1f23c, 0x1f23f),
    (0x1f249, 0x1f25f), (0x1f266, 0x1f321), (0x1f324, 0x1f393), (0x1f396, 0x1f397), (0x1f399, 0x1f39b), (0x1f39e, 0x1f3f0), (0x1f3f3, 0x1f3f5), (0x1f3f7, 0x1f3fa),
    (0x1f400, 0x1f4fd), (0x1f4ff, 0x1f53d), (0x1f549, 0x1f54e), (0x1f550, 0x1f567), (0x1f56f, 0x1f570), (0x1f573, 0x1f57a), (0x1f587, 0x1f587), (0x1f58a, 0x1f58d),
    (0x1f590, 0x1f590), (0x1f595, 0x1f596), (0x1f5a4, 0x1f5a5), (0x1f5a8, 0x1f5a8), (0x1f5b1, 0x1f5b2), (0x1f5bc, 0x1f5bc), (0x1f5c2, 0x1f5c4), (0x1f5d1, 0x1f5d3),
    (0x1f5dc, 0x1f5de), (0x1f5e1, 0x1f5e1), (0x1f5e3, 0x1f5e3), (0x1f5e8, 0x1f5e8), (0x1f5ef, 0x1f5ef), (0x1f5f3, 0x1f5f3), (0x1f5fa, 0x1f64f), (0x1f680, 0x1f6c5),
    (0x1f6cb, 0x1f6d2), (0x1f6d5, 0x1f6e5), (0x1f6e9, 0x1f6e9), (0x1f6eb, 0x1f6f0), (0x1f6f3, 0x1f6ff), (0x1f7da, 0x1f7ff), (0x1f80c, 0x1f80f), (0x1f848, 0x1f84f),
    (0x1f85a, 0x1f85f), (0x1f888, 0x1f88f), (0x1f8ae, 0x1f8af), (0x1f8bc, 0x1f8bf), (0x1f8c2, 0x1f8cf), (0x1f8d9, 0x1f8ff), (0x1f90c, 0x1f93a), (0x1f93c, 0x1f945),
    (0x1f947, 0x1f9ff), (0x1fa58, 0x1fa5f), (0x1fa6e, 0x1faff), (0x1fc00, 0x1fffd),
];

fn is_pictographic(cp: u32) -> bool {
    let at = PICTOGRAPHIC.partition_point(|r| r.1 < cp);
    PICTOGRAPHIC.get(at).is_some_and(|r| r.0 <= cp)
}

fn is_icon_emoji(ch: char) -> bool {
    let cp = u32::from(ch);
    if matches!(cp, 0xa9 | 0xae | 0x203c | 0x2049 | 0x2122 | 0x2139) {
        return false;
    }
    if (0x2190..=0x21ff).contains(&cp) || ((0x2300..=0x23ff).contains(&cp) && !(matches!(cp, 0x231a | 0x231b) || (0x23e9..=0x23f3).contains(&cp) || (0x23f8..=0x23fa).contains(&cp))) {
        return false;
    }
    if (0x25a0..=0x25ff).contains(&cp) && cp != 0x25b6 && cp != 0x25c0 {
        return false;
    }
    if (0x2b00..=0x2bff).contains(&cp) && !matches!(cp, 0x2b50 | 0x2b55 | 0x2b1b | 0x2b1c) {
        return false;
    }
    is_pictographic(cp)
}

fn rule_emoji_icon(p: &Prep, toks: &[Tok]) -> Vec<Hit> {
    let mut hits = Vec::new();
    // (name, context when this element makes its text an icon place); `contexts` holds the indexes that do
    let mut stack: Vec<(String, Option<String>)> = Vec::new();
    let mut contexts: Vec<usize> = Vec::new();
    let mut open: HashMap<String, Vec<usize>> = HashMap::new();
    for t in toks {
        match t {
            Tok::Open { name, attrs, self_closing, .. } => {
                let lower = name.to_ascii_lowercase();
                if *self_closing || VOID.contains(&lower.as_str()) {
                    continue;
                }
                let mut ctx = ["button", "li", "h1", "h2", "h3", "h4", "h5", "h6", "label"].contains(&lower.as_str()).then(|| lower.clone());
                if ctx.is_none() {
                    let cm = jsre!(r#"\b(?:class|className)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})"#).captures(attrs);
                    let cls = cm.and_then(|c| c.get(1).or_else(|| c.get(2)).or_else(|| c.get(3))).map_or_else(String::new, |g| g.as_str().to_lowercase());
                    if cls.contains("icon") || cls.contains("badge") {
                        ctx = Some(format!("{lower}.{}", if cls.contains("icon") { "icon" } else { "badge" }));
                    }
                }
                if ctx.is_some() {
                    contexts.push(stack.len());
                }
                open.entry(lower.clone()).or_default().push(stack.len());
                stack.push((lower, ctx));
            }
            Tok::Close { name } => {
                let lower = name.to_ascii_lowercase();
                if let Some(&at) = open.get(&lower).and_then(|l| l.last()) {
                    while stack.len() > at {
                        if let Some((n, _)) = stack.pop()
                            && let Some(l) = open.get_mut(&n)
                        {
                            l.pop();
                        }
                    }
                    while contexts.last().is_some_and(|&c| c >= at) {
                        contexts.pop();
                    }
                }
            }
            Tok::Text { start, end } => {
                let Some(ctx) = contexts.last().and_then(|&i| stack[i].1.as_ref()) else { continue };
                let s = &p.markup[*start..*end];
                if let Some((idx, ch)) = s.char_indices().find(|(_, c)| is_icon_emoji(*c)) {
                    let message = format!("Emoji {ch} used as an interface icon inside <{ctx}>");
                    hits.push(hit(p, start + idx, message, "Use an icon from the project's icon set (an SVG) instead of an emoji."));
                }
            }
        }
        if hits.len() >= MAX_HITS {
            break;
        }
    }
    hits
}

// ---- lint.img-alt ----
fn has_alt(attrs: &str) -> bool {
    jsre!("alt", "i").find_iter(attrs).any(|m| {
        attrs[..m.start()].chars().next_back().is_none_or(js::is_js_space) && attrs[m.end()..].chars().next().is_none_or(|c| js::is_js_space(c) || c == '=' || c == '/')
    })
}

fn rule_img_alt(p: &Prep, toks: &[Tok]) -> Vec<Hit> {
    let mut hits = Vec::new();
    for t in toks {
        let Tok::Open { name, attrs, start, .. } = t else { continue };
        if !name.eq_ignore_ascii_case("img") || has_alt(attrs) || attrs.contains("{...") {
            continue;
        }
        hits.push(hit(p, *start, "Image without an alt attribute".to_owned(), "Add alt=\"a short description\", or alt=\"\" if the image is purely decorative."));
        if hits.len() >= RULE_CAP {
            break;
        }
    }
    hits
}

// ---- driver ----
pub fn lint_design_code(files: &[LintFile], options: &LintOptions) -> Vec<LintResult> {
    let preps: Vec<Prep> = files.iter().map(prepare).collect();
    let toks: Vec<Vec<Tok>> = preps.iter().map(|p| if p.css { Vec::new() } else { tokenize(&p.markup) }).collect();
    let visibles: Vec<String> = preps.iter().zip(&toks).map(|(p, t)| visible(p, t)).collect();
    let mut vars: HashMap<&str, &str> = HashMap::new();
    for p in &preps {
        for d in &p.decls {
            if d.prop.starts_with("--") {
                vars.insert(&d.prop, &d.value);
            }
        }
    }
    let default_accent = ["accent".to_owned()];
    let accent_names: &[String] = if options.accent_names.is_empty() { &default_accent } else { &options.accent_names };
    let accents: Vec<Accent> = accent_names.iter().map(|n| (n.as_str(), OnceCell::new())).collect();

    let mut results = Vec::new();
    for (rule, priority) in RULES {
        let severity = effective_severity(rule, options.checks);
        if severity == "off" {
            continue;
        }
        let mut hits: Vec<Hit> = Vec::new();
        if rule == "lint.accent-overuse" {
            let uses: Vec<(&Prep, u32)> = preps.iter().flat_map(|p| accent_uses(p, &accents).into_iter().map(move |off| (p, js::line_at(&p.starts, off)))).collect();
            if let Some(&(first, line)) = uses.first()
                && uses.len() > ACCENT_MAX
            {
                let list: Vec<String> = uses.iter().take(5).map(|(p, l)| format!("{}:{l}", p.path)).collect();
                let message = format!("The accent colour is used {} times on this screen (at most {ACCENT_MAX}); first uses: {}", uses.len(), list.join(", "));
                hits.push(line_hit(first, line, message, "Keep the accent for the one or two things that matter (the main action); use neutral tokens for everything else."));
            }
        } else {
            for (i, p) in preps.iter().enumerate() {
                match rule {
                    "lint.raw-hex" => hits.extend(rule_raw_hex(p)),
                    "lint.external-image" => hits.extend(rule_external_image(p, &toks[i])),
                    "lint.caps-tracking" => hits.extend(rule_caps_tracking(p, &vars)),
                    "lint.invented-metric" => rule_invented_metric(p, &visibles[i], &mut hits),
                    "lint.placeholder-text" => rule_placeholder(p, &visibles[i], &mut hits),
                    "lint.emoji-icon" => hits.extend(rule_emoji_icon(p, &toks[i])),
                    _ => hits.extend(rule_img_alt(p, &toks[i])),
                }
                if hits.len() >= RULE_CAP {
                    break;
                }
            }
        }
        for h in hits.into_iter().take(RULE_CAP) {
            results.push(LintResult {
                rule: rule.into(),
                severity: severity.into(),
                priority,
                at: format!("{}:{}", h.path, h.line),
                message: h.message,
                fix: h.fix,
                line: h.line,
                snippet: h.snippet,
            });
        }
    }
    let rank = |s: &str| match s {
        "block" => 0,
        "warn" => 1,
        _ => 2,
    };
    fn path_of(at: &str) -> &str {
        at.split(':').next().unwrap_or(at)
    }
    results.sort_by(|a, b| {
        rank(&a.severity).cmp(&rank(&b.severity)).then_with(|| js::locale_compare(path_of(&a.at), path_of(&b.at))).then_with(|| a.line.cmp(&b.line))
    });
    results.truncate(MAX_ITEMS);
    results
}
