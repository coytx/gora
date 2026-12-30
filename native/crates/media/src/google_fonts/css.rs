//! The answer of the Google Fonts css2 API.
use regex::Regex;
use std::sync::LazyLock;

#[derive(Clone, Debug, PartialEq)]
pub struct ParsedFace {
    pub subset: String,
    pub weight: String,
    /// `normal` or `italic`.
    pub style: &'static str,
    pub url: String,
    pub range: Option<String>,
}

/// `\s` of JavaScript.
const SPACE: &str = r"[\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";

fn compile(pattern: &str) -> Regex {
    // the patterns are constants of this file, tested below
    Regex::new(&pattern.replace("\\s", SPACE)).expect("a font pattern")
}

static FACE: LazyLock<Regex> = LazyLock::new(|| compile(r"(?:/\*\s*([0-9A-Za-z_-]+)\s*\*/\s*)?@font-face\s*\{([^}]*)\}"));
static URL: LazyLock<Regex> = LazyLock::new(|| compile(r#"url\(\s*["']?([^)"']+)["']?\s*\)"#));
static WEIGHT: LazyLock<Regex> = LazyLock::new(|| compile(r"font-weight\s*:\s*([^;]+)"));
static STYLE: LazyLock<Regex> = LazyLock::new(|| compile(r"font-style\s*:\s*([^;]+)"));
static RANGE: LazyLock<Regex> = LazyLock::new(|| compile(r"unicode-range\s*:\s*([^;]+)"));

/// The `@font-face` rules that have a file.
pub fn parse_google_css(css: &str) -> Vec<ParsedFace> {
    let mut out = Vec::new();
    for m in FACE.captures_iter(css) {
        let body = m.get(2).map_or("", |b| b.as_str());
        let prop = |re: &Regex| re.captures(body).and_then(|c| c.get(1)).map(|v| gora_canvas::js::trim(v.as_str()));
        let Some(url) = URL.captures(body).and_then(|c| c.get(1)) else { continue };
        let digits: String = prop(&WEIGHT).unwrap_or("400").chars().filter(|c| c.is_ascii_digit() || *c == ' ').collect();
        let weight = match digits.trim_matches(' ') {
            "" => "400",
            w => w,
        };
        out.push(ParsedFace {
            subset: m.get(1).map_or("latin", |s| s.as_str()).to_string(),
            weight: weight.to_string(),
            style: if prop(&STYLE) == Some("italic") { "italic" } else { "normal" },
            url: url.as_str().to_string(),
            range: prop(&RANGE).filter(|r| !r.is_empty()).map(str::to_string),
        });
    }
    out
}
