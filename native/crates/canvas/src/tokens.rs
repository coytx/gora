//! Styles of the canvas: named colours for light and dark. A value `$name` is looked up here; a raw value passes as it is.
use crate::js;
use crate::json;
use indexmap::IndexMap;
use serde_json::Value;
use std::sync::LazyLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CanvasTheme {
    Light,
    Dark,
}

impl CanvasTheme {
    pub const fn as_str(self) -> &'static str {
        match self {
            CanvasTheme::Light => "light",
            CanvasTheme::Dark => "dark",
        }
    }
}

/// Name, light, dark.
pub const DEFAULT_TOKEN_TABLE: [(&str, &str, &str); 14] = [
    ("bg", "#ffffff", "#141518"),
    ("fg", "#16181d", "#f2f3f5"),
    ("muted", "#6b7280", "#9aa0aa"),
    ("surface", "#f3f4f6", "#1f2126"),
    ("border", "#d9dce3", "#33363d"),
    ("accent", "#0034ff", "#5c7cff"),
    ("accentFg", "#ffffff", "#ffffff"),
    ("danger", "#d92d20", "#ff6b60"),
    ("raised", "#ffffff", "#3d414b"),
    ("surface2", "#e8eaee", "#2a2d34"),
    ("success", "#12805c", "#3ecf9a"),
    ("warning", "#b45309", "#f5a742"),
    ("accentSoft", "#e6ecff", "#222c52"),
    ("overlay", "#0f111799", "#000000a6"),
];

pub fn default_token(theme: CanvasTheme, name: &str) -> Option<&'static str> {
    DEFAULT_TOKEN_TABLE.iter().find(|t| t.0 == name).map(|t| if theme == CanvasTheme::Light { t.1 } else { t.2 })
}

pub fn default_token_keys() -> impl Iterator<Item = &'static str> {
    DEFAULT_TOKEN_TABLE.iter().map(|t| t.0)
}

#[derive(Clone, Debug, PartialEq)]
pub struct CanvasTokens {
    pub light: IndexMap<String, String>,
    pub dark: IndexMap<String, String>,
}

impl CanvasTokens {
    pub fn theme(&self, theme: CanvasTheme) -> &IndexMap<String, String> {
        match theme {
            CanvasTheme::Light => &self.light,
            CanvasTheme::Dark => &self.dark,
        }
    }
}

pub static DEFAULT_TOKENS: LazyLock<CanvasTokens> = LazyLock::new(|| CanvasTokens {
    light: DEFAULT_TOKEN_TABLE.iter().map(|t| (t.0.to_string(), t.1.to_string())).collect(),
    dark: DEFAULT_TOKEN_TABLE.iter().map(|t| (t.0.to_string(), t.2.to_string())).collect(),
});

/// `#hex`, `rgb()/hsl()` or a colour name.
pub(crate) fn is_safe_value(v: &str) -> bool {
    if let Some(hex) = v.strip_prefix('#') {
        return (3..=8).contains(&hex.len()) && hex.bytes().all(|b| b.is_ascii_hexdigit());
    }
    if let Some((func, args)) = v.split_once('(') {
        let Some(args) = args.strip_suffix(')') else { return false };
        let mut n = 0;
        return matches!(func, "rgb" | "rgba" | "hsl" | "hsla")
            && args.chars().all(|c| {
                n += 1;
                c.is_ascii_alphanumeric() || matches!(c, '.' | ',' | '%' | '/' | '-') || js::is_space(c)
            })
            && (1..=60).contains(&n);
    }
    (3..=24).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_alphabetic())
}

/// `_tokens.json`: `{ "light": {name: colour}, "dark": {...} }`, merged over the defaults; a bad entry is dropped.
pub fn parse_tokens(text: Option<&str>) -> CanvasTokens {
    let mut out = DEFAULT_TOKENS.clone();
    let Some(raw) = text.filter(|t| !t.is_empty()).and_then(json::parse) else { return out };
    for (theme, table) in [("light", &mut out.light), ("dark", &mut out.dark)] {
        let Some(Value::Object(part)) = raw.get(theme) else { continue };
        for (k, v) in gora_jsval::js_entries(part) {
            let key_ok = k.len() <= 24 && k.bytes().next().is_some_and(|b| b.is_ascii_alphabetic()) && k.bytes().all(|b| b.is_ascii_alphanumeric());
            if key_ok
                && let Some(v) = v.as_str()
                && is_safe_value(v)
            {
                table.insert(k.clone(), v.to_string());
            }
        }
    }
    out
}

/// A colour value to CSS. An unknown token and anything unsafe fall back to the text colour.
pub fn resolve_color(value: Option<&str>, theme: CanvasTheme, tokens: &CanvasTokens) -> String {
    let table = tokens.theme(theme);
    let fallback = || table.get("fg").map_or_else(|| default_token(theme, "fg").unwrap_or_default().to_string(), Clone::clone);
    match value {
        None | Some("") => fallback(),
        Some(v) => match v.strip_prefix('$') {
            Some(name) => table.get(name).cloned().unwrap_or_else(fallback),
            None if is_safe_value(v) => v.to_string(),
            None => fallback(),
        },
    }
}

fn distance(a: &[u16], b: &[u16]) -> usize {
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.iter().enumerate() {
        let mut prev = row[0];
        row[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let tmp = row[j + 1];
            row[j + 1] = (row[j + 1] + 1).min(row[j] + 1).min(prev + usize::from(ca != cb));
            prev = tmp;
        }
    }
    row[b.len()]
}

/// The known token a typo most likely means (`mutd` is `muted`).
pub fn suggest_token<S: AsRef<str>>(name: &str, keys: impl IntoIterator<Item = S>) -> Option<String> {
    let name: Vec<u16> = name.to_lowercase().encode_utf16().collect();
    let mut best: Option<(S, usize)> = None;
    for key in keys {
        let lower = key.as_ref().to_lowercase();
        // three or more units of length difference cannot be within distance 2
        if lower.encode_utf16().count().abs_diff(name.len()) > 2 {
            continue;
        }
        let d = distance(&name, &lower.encode_utf16().collect::<Vec<_>>());
        if d <= 2 && best.as_ref().is_none_or(|b| d < b.1) {
            best = Some((key, d));
        }
    }
    best.map(|b| b.0.as_ref().to_string())
}
