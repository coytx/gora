//! Names the drive accepts and makes up.
use crate::error::{Code, Error, Result};
use gora_files::jsutil::{extname, js_trim};
use gora_files::rules::is_ordinary_shared_path;
use regex::Regex;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

const MAX_NAME_BYTES: usize = 255;

/// JavaScript's `\s`.
const JS_SPACE: &str = r"\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}";

/// A single new name: printable, no separators, not reserved by the share.
pub fn validate_name(raw: &str) -> Result<String> {
    let normalized: String = raw.nfc().collect();
    let name = js_trim(&normalized);
    let invalid = |key| Error::refused(Code::InvalidName, key);
    if matches!(name, "" | "." | "..") || name.contains(['/', '\\']) || name.contains(|c: char| c <= '\u{1f}' || c == '\u{7f}') {
        return Err(invalid("srvFiles.invalidName"));
    }
    if name.len() > MAX_NAME_BYTES {
        return Err(invalid("srvFiles.nameTooLong"));
    }
    if name.starts_with(".gora-") || !is_ordinary_shared_path(name) {
        return Err(invalid("srvFiles.nameReserved"));
    }
    Ok(name.to_owned())
}

/// A relative folder path (`a/b/c`) of valid names.
pub fn validate_relative_dir(raw: &str) -> Result<Vec<String>> {
    let slashes = raw.replace('\\', "/");
    let parts: Vec<&str> = slashes.split('/').map(js_trim).filter(|part| !part.is_empty() && *part != ".").collect();
    if parts.len() > 64 {
        return Err(Error::refused(Code::InvalidName, "srvFiles.nestingTooDeep"));
    }
    parts.into_iter().map(validate_name).collect()
}

fn pattern(source: &str) -> Option<Regex> {
    Regex::new(source).ok()
}

/// A file stem from a note title: the first line without markdown markers and unsafe characters. `None`: the
/// caller uses the «untitled» text of the interface language.
pub fn note_file_stem(title: &str) -> Option<String> {
    static MARKER: LazyLock<Option<Regex>> =
        LazyLock::new(|| pattern(&format!(r"^[{JS_SPACE}]*(#{{1,6}}[{JS_SPACE}]+|[-*+][{JS_SPACE}]+(\[[ xX]\][{JS_SPACE}]+)?|>[{JS_SPACE}]*)")));
    static SPACES: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(&format!("[{JS_SPACE}]+")));
    let line = title.split('\n').next().unwrap_or("");
    let line = MARKER.as_ref().map_or_else(|| line.into(), |marker| marker.replace(line, ""));
    let cleaned: String = line
        .chars()
        .filter(|c| !matches!(c, '*' | '_' | '~' | '`'))
        .map(|c| if matches!(c, '/' | '\\' | ':' | '\u{0}'..='\u{1f}' | '\u{7f}') { ' ' } else { c })
        .collect();
    let spaced = SPACES.as_ref().map_or_else(|| cleaned.as_str().into(), |spaces| spaces.replace_all(&cleaned, " "));
    let stem = js_trim(&spaced).trim_start_matches('.');
    let short = if stem.len() > 120 {
        let cut = String::from_utf8_lossy(&stem.as_bytes()[..120]).into_owned();
        js_trim(cut.trim_end_matches('\u{FFFD}')).to_owned()
    } else {
        stem.to_owned()
    };
    (!short.is_empty() && validate_name(&format!("{short}.md")).is_ok()).then_some(short)
}

/// `name.ext` → `name (2).ext`, `name (3).ext`, …
pub fn numbered_name(name: &str, n: u32) -> String {
    let ext = extname(name);
    let ext = if ext != name { ext } else { "" };
    let stem = &name[..name.len() - ext.len()];
    format!("{stem} ({n}){ext}")
}
