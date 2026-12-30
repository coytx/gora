//! Small JSX/TypeScript writing helpers.
use gora_canvas::js;
use gora_canvas::translit::translit;

const RESERVED: &[&str] = &[
    "class", "default", "new", "delete", "switch", "case", "function", "return", "var", "let", "const", "if", "else", "for", "while", "do", "in", "of", "this", "null", "true", "false", "void",
    "typeof", "export", "import", "key", "ref", "children", "className", "gid", "onClick",
];

fn capitalized(word: &str, out: &mut String) {
    let mut chars = word.chars();
    if let Some(c) = chars.next() {
        out.push(c.to_ascii_uppercase());
        out.push_str(chars.as_str());
    }
}

/// `Список заказов` to `SpisokZakazov`, always a valid identifier.
pub fn pascal(name: &str, fallback: &str) -> String {
    let latin = translit(name);
    let mut s = String::with_capacity(latin.len());
    for word in latin.split(|c: char| !c.is_ascii_alphanumeric()) {
        capitalized(word, &mut s);
    }
    if s.starts_with(|c: char| c.is_ascii_alphabetic()) {
        s
    } else {
        format!("{fallback}{s}")
    }
}

pub fn camel(name: &str, fallback: &str) -> String {
    let p = pascal(name, fallback);
    let mut chars = p.chars();
    let mut s: String = chars.next().map(|c| c.to_ascii_lowercase()).into_iter().collect();
    s.push_str(chars.as_str());
    if RESERVED.contains(&s.as_str()) {
        s.push_str("Value");
    }
    s
}

pub fn kebab(name: &str) -> String {
    let mut out = String::new();
    for part in translit(name).to_lowercase().split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit())).filter(|p| !p.is_empty()) {
        if !out.is_empty() {
            out.push('-');
        }
        out.push_str(part);
    }
    if out.is_empty() { "x".into() } else { out }
}

/// `JSON.stringify(s)`
pub(crate) fn quote(s: &str) -> String {
    gora_canvas::write::to_json(s)
}

/// The text of a JSX child: plain when it is safe, a string expression otherwise.
pub(crate) fn jsx_text(s: &str) -> String {
    let special = |c: char| matches!(c, '{' | '}' | '<' | '>' | '&' | '\\');
    let edge = |c: char| !js::is_space(c) && !special(c);
    let safe = s.chars().next().is_some_and(edge) && s.chars().next_back().is_some_and(edge) && !s.chars().any(|c| special(c) || (c == '\n'));
    if safe { s.to_string() } else { format!("{{{}}}", quote(s)) }
}

/// JSX attribute strings do not unescape: a backslash or a double quote needs an expression.
pub(crate) fn class_attr(c: &str) -> String {
    if c.contains(['\\', '"']) { format!("className={{{}}}", quote(c)) } else { format!("className=\"{c}\"") }
}

/// `name="value"`, or `name={"value"}` when the value holds what an attribute string cannot.
pub(crate) fn jsx_attr(name: &str, value: &str) -> String {
    if value.contains(['\\', '"', '&', '\n', '\r', '<', '>', '{', '}']) { format!("{name}={{{}}}", quote(value)) } else { format!("{name}=\"{value}\"") }
}

pub(crate) fn jsx_attr_name(k: &str) -> String {
    match k.to_lowercase().as_str() {
        "viewbox" => return "viewBox".into(),
        "preserveaspectratio" => return "preserveAspectRatio".into(),
        "gradientunits" => return "gradientUnits".into(),
        "gradienttransform" => return "gradientTransform".into(),
        _ => {}
    }
    let mut out = String::with_capacity(k.len());
    let mut chars = k.chars().peekable();
    while let Some(c) = chars.next() {
        match chars.peek() {
            Some(&next) if c == '-' && next.is_ascii_lowercase() => {
                out.push(next.to_ascii_uppercase());
                chars.next();
            }
            _ => out.push(c),
        }
    }
    out
}

pub(crate) fn indent(n: usize) -> String {
    "  ".repeat(n)
}

/// `^[A-Za-z_][A-Za-z0-9_]*$`
pub(crate) fn is_identifier(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// `^[A-Za-z_][A-Za-z0-9_.]*$`
pub(crate) fn is_dotted_identifier(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.'))
}
