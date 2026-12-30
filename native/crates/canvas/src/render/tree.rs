//! The painted tree (`RNode`), its JSON form, and the one place that decides what may reach a page: the safe HTML string.
use super::units;
use crate::js;
use crate::write::{Obj, WriteJson};
use std::borrow::Cow;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tag {
    Div,
    Span,
    Img,
    Svg,
    G,
    Path,
    Defs,
    LinearGradient,
    RadialGradient,
    Stop,
}

impl Tag {
    pub const fn as_str(self) -> &'static str {
        match self {
            Tag::Div => "div",
            Tag::Span => "span",
            Tag::Img => "img",
            Tag::Svg => "svg",
            Tag::G => "g",
            Tag::Path => "path",
            Tag::Defs => "defs",
            Tag::LinearGradient => "linearGradient",
            Tag::RadialGradient => "radialGradient",
            Tag::Stop => "stop",
        }
    }
}

/// Attributes or CSS declarations in the order they were first set, as the keys of a JavaScript object.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Props(Vec<(Cow<'static, str>, String)>);

impl Props {
    pub(super) fn with_capacity(n: usize) -> Self {
        Props(Vec::with_capacity(n))
    }

    pub fn set(&mut self, key: &'static str, value: impl Into<String>) {
        match self.0.iter_mut().find(|e| e.0 == key) {
            Some(e) => e.1 = value.into(),
            None => self.0.push((Cow::Borrowed(key), value.into())),
        }
    }

    pub fn get(&self, key: &str) -> Option<&str> {
        self.0.iter().find(|e| e.0 == key).map(|e| e.1.as_str())
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.0.iter().map(|e| (e.0.as_ref(), e.1.as_str()))
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl<const N: usize> From<[(&'static str, String); N]> for Props {
    fn from(entries: [(&'static str, String); N]) -> Self {
        let mut p = Props::default();
        for (k, v) in entries {
            p.set(k, v);
        }
        p
    }
}

impl WriteJson for Props {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        for (k, v) in self.iter() {
            v.write(o.key(k));
        }
        o.end();
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Child {
    Node(RNode),
    Text(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct RNode {
    pub tag: Tag,
    pub attrs: Props,
    pub style: Props,
    /// `None` is a node written without the key.
    pub children: Option<Vec<Child>>,
    /// Trusted inner markup of a Gora icon.
    pub html: Option<&'static str>,
}

impl RNode {
    pub fn new(tag: Tag) -> Self {
        RNode { tag, attrs: Props::default(), style: Props::default(), children: None, html: None }
    }
}

// masks nest one in another as deep as a parent has them: dropping must not recurse
impl Drop for RNode {
    fn drop(&mut self) {
        let Some(mut stack) = self.children.take() else { return };
        while let Some(child) = stack.pop() {
            if let Child::Node(mut n) = child
                && let Some(kids) = n.children.take()
            {
                stack.extend(kids);
            }
        }
    }
}

enum Step<'a> {
    Node(&'a RNode),
    Text(&'a str),
    Lit(&'static str),
    Close(Tag),
}

impl WriteJson for RNode {
    /// `JSON.stringify(node)`
    fn write(&self, out: &mut String) {
        let mut stack = vec![Step::Node(self)];
        while let Some(step) = stack.pop() {
            match step {
                Step::Lit(s) => out.push_str(s),
                Step::Close(_) => {}
                Step::Text(s) => s.write(out),
                Step::Node(n) => {
                    out.push_str("{\"tag\":\"");
                    out.push_str(n.tag.as_str());
                    out.push('"');
                    if !n.attrs.is_empty() {
                        out.push_str(",\"attrs\":");
                        n.attrs.write(out);
                    }
                    if !n.style.is_empty() {
                        out.push_str(",\"style\":");
                        n.style.write(out);
                    }
                    if let Some(html) = n.html {
                        // only icon nodes carry markup, and they have no children
                        out.push_str(",\"html\":");
                        html.write(out);
                    }
                    match &n.children {
                        Some(kids) => {
                            out.push_str(",\"children\":[");
                            stack.push(Step::Lit("]}"));
                            for (i, child) in kids.iter().enumerate().rev() {
                                stack.push(match child {
                                    Child::Node(c) => Step::Node(c),
                                    Child::Text(t) => Step::Text(t),
                                });
                                if i > 0 {
                                    stack.push(Step::Lit(","));
                                }
                            }
                        }
                        None => out.push('}'),
                    }
                }
            }
        }
    }
}

// ---- the allow-list ----

fn all_of(v: &str, max: usize, ok: impl Fn(char) -> bool) -> bool {
    let mut n = 0usize;
    v.chars().all(|c| {
        n += 1;
        n <= max && ok(c)
    }) && n >= 1
}

fn is_data_url(v: &str) -> bool {
    let Some(rest) = v.strip_prefix("data:image/") else { return false };
    let Some(body) = ["png", "jpeg", "webp", "gif", "svg+xml"].iter().find_map(|t| rest.strip_prefix(t).and_then(|r| r.strip_prefix(";base64,"))) else { return false };
    !body.is_empty() && body.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
}

/// `^url\("(data:image/...|blob:...)"\)$`
fn is_image_value(v: &str) -> bool {
    let Some(inner) = v.strip_prefix("url(\"").and_then(|r| r.strip_suffix("\")")) else { return false };
    match inner.strip_prefix("blob:") {
        Some(rest) => (1..=300).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'/' | b'.' | b'_' | b'-')),
        None => is_data_url(inner),
    }
}

/// `^-?[0-9]*\.?[0-9]+(?:e-?[0-9]+)?(?:%|px)?$`
fn is_num(v: &str) -> bool {
    let v = v.strip_suffix("px").or_else(|| v.strip_suffix('%')).unwrap_or(v);
    let v = v.strip_prefix('-').unwrap_or(v);
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let (mantissa, exp) = match v.split_once('e') {
        Some((m, e)) => (m, Some(e.strip_prefix('-').unwrap_or(e))),
        None => (v, None),
    };
    let mantissa_ok = match mantissa.split_once('.') {
        Some((int, frac)) => int.bytes().all(|b| b.is_ascii_digit()) && digits(frac),
        None => digits(mantissa),
    };
    mantissa_ok && exp.is_none_or(digits)
}

fn is_id_chars(v: &str) -> bool {
    all_of(v, 80, |c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
}

fn is_paint(v: &str) -> bool {
    if v == "none" || v == "currentColor" {
        return true;
    }
    if let Some(hex) = v.strip_prefix('#') {
        return (3..=8).contains(&hex.len()) && hex.bytes().all(|b| b.is_ascii_hexdigit());
    }
    if let Some(args) = v.strip_prefix("rgba(").or_else(|| v.strip_prefix("rgb(")).and_then(|r| r.strip_suffix(')')) {
        return all_of(args, usize::MAX, |c| c.is_ascii_digit() || matches!(c, '.' | ',' | '%') || js::is_space(c));
    }
    v.strip_prefix("url(#").and_then(|r| r.strip_suffix(')')).is_some_and(is_id_chars)
}

fn is_call(v: &str, names: &[&str]) -> bool {
    let Some((name, rest)) = v.split_once('(') else { return false };
    names.contains(&name) && rest.strip_suffix(')').is_some_and(|args| all_of(args, usize::MAX, |c| c.is_ascii_digit() || matches!(c, '-' | '.' | ',') || js::is_space(c)))
}

fn attr_ok(key: &str, v: &str) -> bool {
    // `^data-[a-z0-9-]{1,30}$`
    if key.strip_prefix("data-").is_some_and(|n| (1..=30).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')) {
        return units::len(v) <= 200;
    }
    match key {
        "id" => is_id_chars(v),
        "d" => super::svg::is_path(v),
        "src" => is_data_url(v),
        "alt" => units::len(v) <= 100 && !v.contains(['\n', '\r', '\u{2028}', '\u{2029}']),
        "width" | "height" | "x" | "y" | "x1" | "y1" | "x2" | "y2" | "cx" | "cy" | "r" | "rx" | "ry" | "offset" | "stroke-width" | "opacity" | "stop-opacity" => is_num(v),
        "viewBox" => all_of(v, 80, |c| c.is_ascii_digit() || c == '-' || c == '.' || js::is_space(c)),
        "fill" | "stroke" | "stop-color" => is_paint(v),
        "fill-rule" | "clip-rule" => matches!(v, "evenodd" | "nonzero"),
        "stroke-linecap" => matches!(v, "butt" | "round" | "square"),
        "stroke-linejoin" => matches!(v, "miter" | "round" | "bevel"),
        "stroke-dasharray" => all_of(v, 200, |c| c.is_ascii_digit() || c == '.' || c == ',' || js::is_space(c)),
        "gradientUnits" => matches!(v, "userSpaceOnUse" | "objectBoundingBox"),
        "gradientTransform" => is_call(v, &["matrix"]),
        "transform" => is_call(v, &["translate", "matrix", "rotate"]),
        "xmlns" => v == "http://www.w3.org/2000/svg",
        "preserveAspectRatio" => all_of(v, 40, |c| c.is_ascii_alphabetic() || js::is_space(c)),
        _ => false,
    }
}

/// `/url\(\s*(?!#)|expression\(|javascript:|@import/i`
fn is_active_css(v: &str) -> bool {
    let b = v.as_bytes();
    let starts = |at: usize, word: &str| b.get(at..at + word.len()).is_some_and(|s| s.eq_ignore_ascii_case(word.as_bytes()));
    (0..b.len()).any(|i| match b[i] {
        // any "url(" not followed at once by "#": the spaces in between may be given back to the lookahead
        b'u' | b'U' => starts(i, "url(") && b.get(i + 4) != Some(&b'#'),
        b'e' | b'E' => starts(i, "expression("),
        b'j' | b'J' => starts(i, "javascript:"),
        b'@' => starts(i, "@import"),
        _ => false,
    })
}

fn is_style_key(k: &str) -> bool {
    let k = k.strip_prefix('-').unwrap_or(k);
    let mut b = k.bytes();
    b.next().is_some_and(|c| c.is_ascii_lowercase()) && k.len() <= 41 && b.all(|c| c.is_ascii_lowercase() || c == b'-')
}

fn style_value<'a>(k: &str, v: &'a str) -> Option<Cow<'a, str>> {
    if !is_style_key(k) {
        return None;
    }
    if matches!(k, "background-image" | "mask-image" | "-webkit-mask-image") {
        return is_image_value(v).then_some(Cow::Borrowed(v));
    }
    if (v.len() > 210_000 && units::len(v) > 210_000) || is_active_css(v) {
        return None;
    }
    let bad = |c: char| matches!(c, ';' | '{' | '}' | '<' | '>' | '\\');
    Some(if v.contains(bad) { Cow::Owned(v.replace(bad, "")) } else { Cow::Borrowed(v) })
}

pub type SafeList<'a> = Vec<(&'a str, Cow<'a, str>)>;

fn safe_attrs(node: &RNode) -> impl Iterator<Item = (&str, Cow<'_, str>)> {
    node.attrs.iter().filter(|(k, v)| attr_ok(k, v)).map(|(k, v)| (k, Cow::Borrowed(v)))
}

fn safe_styles(node: &RNode) -> impl Iterator<Item = (&str, Cow<'_, str>)> {
    node.style.iter().filter_map(|(k, v)| style_value(k, v).map(|v| (k, v)))
}

/// The attributes and styles of a node that are allowed to reach a page: everything else is dropped quietly.
pub fn safe_parts(node: &RNode) -> (SafeList<'_>, SafeList<'_>) {
    (safe_attrs(node).collect(), safe_styles(node).collect())
}

fn esc(out: &mut String, s: &str) {
    let mut from = 0;
    for (i, b) in s.bytes().enumerate() {
        let rep = match b {
            b'&' => "&amp;",
            b'<' => "&lt;",
            b'>' => "&gt;",
            b'"' => "&quot;",
            _ => continue,
        };
        out.push_str(&s[from..i]);
        out.push_str(rep);
        from = i + 1;
    }
    out.push_str(&s[from..]);
}

fn write_html(out: &mut String, root: &RNode) {
    let mut stack = vec![Step::Node(root)];
    while let Some(step) = stack.pop() {
        match step {
            Step::Lit(s) => out.push_str(s),
            Step::Text(s) => esc(out, s),
            Step::Close(tag) => {
                out.push_str("</");
                out.push_str(tag.as_str());
                out.push('>');
            }
            Step::Node(n) => {
                out.push('<');
                out.push_str(n.tag.as_str());
                for (k, v) in safe_attrs(n) {
                    out.push(' ');
                    out.push_str(k);
                    out.push_str("=\"");
                    esc(out, &v);
                    out.push('"');
                }
                let mut styled = false;
                for (k, v) in safe_styles(n) {
                    out.push_str(if styled { ";" } else { " style=\"" });
                    styled = true;
                    out.push_str(k);
                    out.push(':');
                    esc(out, &v);
                }
                if styled {
                    out.push('"');
                }
                out.push('>');
                if n.tag == Tag::Img {
                    continue;
                }
                stack.push(Step::Close(n.tag));
                if let Some(html) = n.html {
                    out.push_str(html);
                } else {
                    for child in n.children.iter().flatten().rev() {
                        stack.push(match child {
                            Child::Node(c) => Step::Node(c),
                            Child::Text(t) => Step::Text(t),
                        });
                    }
                }
            }
        }
    }
}

/// `nodeToHtml(node)` as UTF-8 carries it.
pub fn node_to_html(node: &RNode) -> String {
    let mut out = String::new();
    write_html(&mut out, node);
    units::settle(out)
}

/// A tree of SVG nodes as a data: URL (a mask image).
pub fn svg_data_url(svg: &RNode) -> String {
    use base64::Engine as _;
    let mut out = String::from("data:image/svg+xml;base64,");
    base64::engine::general_purpose::STANDARD.encode_string(node_to_html(svg), &mut out);
    out
}

/// A style with camelCase keys, for React.
pub fn react_style(style: &Props) -> Vec<(String, String)> {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    style
        .iter()
        .map(|(k, v)| {
            let mut key = String::with_capacity(k.len());
            let mut chars = k.chars().peekable();
            while let Some(c) = chars.next() {
                match (c, chars.peek()) {
                    ('-', Some(&next)) if word(next) => {
                        key.push(next.to_ascii_uppercase());
                        chars.next();
                    }
                    _ => key.push(c),
                }
            }
            (key, v.to_string())
        })
        .collect()
}
