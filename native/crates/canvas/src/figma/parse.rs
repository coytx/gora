//! `JSON.parse` for Figma files. Their node trees nest far deeper than serde's default limit of 128 levels, and their texts may
//! hold half of a surrogate pair (carried as `crate::json` does).
use serde::Deserialize;
use serde_json::Value;

/// Levels of objects and arrays ([`crate::json::MAX_JSON_DEPTH`]). Deeper input is refused: reading, copying and dropping a
/// JSON tree all recurse.
pub const MAX_JSON_DEPTH: usize = crate::json::MAX_JSON_DEPTH;

/// A `children` list opened deeper than this is left out. The importer reads 200 levels of nodes (about 400 of JSON) and says
/// that it cut the rest, so a file of any depth of frames gives what it gives TypeScript.
const CHILDREN_DEPTH: usize = MAX_JSON_DEPTH / 5;

/// Past the bracket that closes the list opened at `from`.
fn skip_list(b: &[u8], from: usize) -> Option<usize> {
    let (mut i, mut depth, mut in_string) = (from, 0usize, false);
    while i < b.len() {
        match b[i] {
            b'\\' if in_string => i += 1,
            b'"' => in_string = !in_string,
            b'{' | b'[' if !in_string => depth += 1,
            b'}' | b']' if !in_string => {
                depth -= 1;
                if depth == 0 {
                    return Some(i + 1);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// The text with what serde refuses and JavaScript takes rewritten: lone surrogates carried, numbers beyond a double as `null`.
/// `Ok(None)` when nothing has to change.
fn prepare(text: &str) -> Result<Option<String>, String> {
    let b = text.as_bytes();
    let hex = |at: usize| -> Option<u32> {
        let s = b.get(at..at + 4)?;
        if !s.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        u32::from_str_radix(std::str::from_utf8(s).ok()?, 16).ok()
    };
    let mut out = String::new();
    let (mut i, mut copied, mut depth, mut in_string) = (0, 0, 0usize, false);
    while i < b.len() {
        let c = b[i];
        if in_string {
            if c == b'\\' {
                if b.get(i + 1) == Some(&b'u')
                    && let Some(unit) = hex(i + 2)
                    && (0xD800..0xE000).contains(&unit)
                {
                    let paired = unit < 0xDC00 && b.get(i + 6..i + 8) == Some(b"\\u") && hex(i + 8).is_some_and(|l| (0xDC00..0xE000).contains(&l));
                    if paired {
                        i += 12;
                        continue;
                    }
                    out.push_str(&text[copied..i]);
                    out.extend(char::from_u32(0xF0000 + unit - 0xD800));
                    i += 6;
                    copied = i;
                    continue;
                }
                i += 2;
                continue;
            }
            in_string = c != b'"';
        } else {
            match c {
                b'"' => in_string = true,
                b'[' if depth >= CHILDREN_DEPTH && text[..i].trim_end().strip_suffix(':').is_some_and(|t| t.trim_end().ends_with("\"children\"")) => {
                    // a list that never closes is left for the parser to name
                    if let Some(end) = skip_list(b, i) {
                        out.push_str(&text[copied..i]);
                        out.push_str("[]");
                        copied = end;
                        i = end;
                        continue;
                    }
                }
                b'{' | b'[' => {
                    depth += 1;
                    if depth > MAX_JSON_DEPTH {
                        return Err(format!("The file is nested deeper than {MAX_JSON_DEPTH} levels"));
                    }
                }
                b'}' | b']' => depth = depth.saturating_sub(1),
                b'-' | b'0'..=b'9' => {
                    let end = i + b[i..].iter().position(|c| !matches!(c, b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')).unwrap_or(b.len() - i);
                    // only a long literal or one with an exponent can leave the range of a double
                    let lit = &text[i..end];
                    if (lit.len() > 300 || lit.contains(['e', 'E'])) && lit.parse::<f64>().is_ok_and(f64::is_infinite) {
                        out.push_str(&text[copied..i]);
                        out.push_str("null");
                        copied = end;
                    }
                    i = end;
                    continue;
                }
                _ => {}
            }
        }
        i += 1;
    }
    Ok((copied > 0).then(|| {
        out.push_str(text.get(copied..).unwrap_or(""));
        out
    }))
}

/// `JSON.parse(text)`, with the message V8 would give.
pub fn parse_json(text: &str) -> Result<Value, String> {
    super::deep(|| parse_here(text))
}

fn parse_here(text: &str) -> Result<Value, String> {
    let prepared = prepare(text)?;
    let source = prepared.as_deref().unwrap_or(text);
    let mut de = serde_json::Deserializer::from_str(source);
    de.disable_recursion_limit();
    Value::deserialize(&mut de)
        .and_then(|v| de.end().map(|()| v))
        .map_err(|e| crate::v8_error::json_error(text).unwrap_or_else(|| e.to_string()))
}
