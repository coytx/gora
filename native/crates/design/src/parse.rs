//! `parseDesignFile`, `serializeDesignFile` and the collection limits of `shared/design.ts`.
use crate::keys::{FileKind, design_file_of_path};
use crate::schema::{self, limits};
use crate::zod::{Issue, Schema, Seg, fmt_path};
use crate::js;
use serde_json::Value;

#[derive(Clone, Debug, PartialEq)]
pub struct DesignIssue {
    pub path: String,
    pub message: String,
    pub line: Option<usize>,
}

fn plain(message: String, line: Option<usize>) -> Vec<DesignIssue> {
    vec![DesignIssue { path: String::new(), message, line }]
}

pub fn schema_of(kind: FileKind) -> &'static Schema {
    match kind {
        FileKind::Manifest => &schema::MANIFEST,
        FileKind::Brand => &schema::BRAND,
        FileKind::BrandOption => &schema::BRAND_OPTION,
        FileKind::Component => &schema::COMPONENT,
        FileKind::Screen => &schema::SCREEN,
        FileKind::Journey => &schema::JOURNEY,
    }
}

/// The 1-based line of the first byte at `end` (lines are split on `\n`).
fn line_at(text: &str, end: usize) -> usize {
    1 + text.as_bytes().iter().take(end).filter(|&&b| b == b'\n').count()
}

/// The line a V8 `JSON.parse` message points at.
fn syntax_error_line(text: &str, message: &str) -> Option<usize> {
    if let Some(m) = gora_scan::jsre!(r"line (\d+) column (\d+)").captures(message) {
        return m[1].parse().ok();
    }
    if let Some(m) = gora_scan::jsre!(r"position (\d+)").captures(message) {
        // a position in UTF-16 units
        let pos: usize = m[1].parse().ok()?;
        return Some(line_at(text, js::take(text, pos).len()));
    }
    let m = gora_scan::jsre!(r#"^Unexpected token '.', (?:\.\.\.)?"([\s\S]*?)(?:\.\.\.)?" is not valid JSON$"#).captures(message)?;
    let snip = m.get(1).map(|s| s.as_str()).filter(|s| !s.is_empty())?;
    text.find(snip.strip_prefix('"').unwrap_or(snip)).map(|at| line_at(text, at))
}

/// The line of the last named key of an issue path.
fn issue_line(text: &str, path: &[Seg]) -> Option<usize> {
    path.iter().rev().find_map(|seg| match seg {
        Seg::Key(k) => text.find(&format!("\"{k}\"")).map(|at| line_at(text, at)),
        Seg::Index(_) => None,
    })
}

/// `JSON.parse` with the message V8 gives.
pub fn parse_json(text: &str) -> std::result::Result<Value, String> {
    gora_canvas::figma::parse_json(text)
}

/// Parse and validate one file; `path` (under `.gora/design/`), when given, is checked against the key inside.
pub fn parse_design_file(kind: FileKind, content: &str, path: Option<&str>) -> std::result::Result<Value, Vec<DesignIssue>> {
    if content.len() > limits::FILE_BYTES {
        return Err(plain(format!("file is larger than {} bytes", limits::FILE_BYTES), None));
    }
    let raw = parse_json(content).map_err(|message| {
        let line = syntax_error_line(content, &message).filter(|&l| l > 0);
        plain(format!("invalid JSON: {message}"), line)
    })?;
    let value = schema_of(kind).safe_parse(&raw).map_err(|(issues, _)| {
        issues.iter().take(20).map(|i: &Issue| DesignIssue { path: fmt_path(&i.path), message: i.message.clone(), line: issue_line(content, &i.path) }).collect::<Vec<_>>()
    })?;
    if let Some(path) = path {
        let Some((_, expected)) = design_file_of_path(path).filter(|f| f.0 == kind) else {
            return Err(plain(format!("the path {path} is not a {} file", kind.name()), None));
        };
        let key = value.get("key").and_then(Value::as_str);
        if let Some(expected) = expected
            && Some(expected.as_str()) != key
        {
            return Err(vec![DesignIssue {
                path: "key".into(),
                message: format!("key {} does not match the path {path} (expected {expected})", key.unwrap_or("undefined")),
                line: issue_line(content, &[Seg::Key("key".into())]),
            }]);
        }
    }
    Ok(value)
}

/// Every issue of a refused value (at most 60 listed) and how many there are.
#[derive(Clone, Debug)]
pub struct Refused {
    pub issues: Vec<DesignIssue>,
    pub total: Option<usize>,
}

/// Validate and write one entity in canonical form: `(text, parsed value)`.
pub fn serialize_design_file(kind: FileKind, value: &Value) -> std::result::Result<(String, Value), Refused> {
    let parsed = schema_of(kind).safe_parse(value).map_err(|(issues, total)| Refused {
        issues: issues.iter().take(60).map(|i| DesignIssue { path: fmt_path(&i.path), message: i.message.clone(), line: None }).collect(),
        total: Some(total),
    })?;
    let text = canonical_json(&parsed);
    if text.len() > limits::FILE_BYTES {
        return Err(Refused { issues: plain(format!("file would be larger than {} bytes", limits::FILE_BYTES), None), total: None });
    }
    Ok((text, parsed))
}

/// JSON with the fixed key order, two-space indent and a trailing newline.
pub fn canonical_json(value: &Value) -> String {
    gora_scan::design::serialize::canonical_json(value)
}
