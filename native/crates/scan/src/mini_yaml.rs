//! `mini-yaml.ts`: the small YAML reader for docker-compose and pnpm-workspace files. Block maps and lists, quoted and
//! plain scalars, inline lists and maps, `|`/`>` blocks; anything else reads as a string.
use crate::js;
use crate::jsre;
use serde_json::{Map, Value};

/// Deeper nesting fails the whole file, as a stack overflow does in the original.
const MAX_DEPTH: u32 = 2000;

struct TooDeep;
type Parsed = Result<Value, TooDeep>;

struct Line<'a> {
    indent: usize,
    text: &'a str,
}

fn is_item(text: &str) -> bool {
    text.starts_with("- ") || text == "-"
}

fn strip_comment(s: &str) -> &str {
    let mut quote = None;
    let mut prev: Option<char> = None;
    for (i, c) in s.char_indices() {
        let before = prev.replace(c);
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
            continue;
        }
        if c == '"' || c == '\'' {
            if before.is_none_or(|p| js::is_js_space(p) || matches!(p, ':' | '[' | '{' | ',' | '-')) {
                quote = Some(c);
            }
            continue;
        }
        if c == '#' && before.is_none_or(js::is_js_space) {
            return &s[..i];
        }
    }
    s
}

fn scalar(raw: &str, depth: u32) -> Parsed {
    let s = js::trim(raw);
    Ok(match s {
        "" | "~" | "null" => Value::Null,
        "true" => Value::Bool(true),
        "false" => Value::Bool(false),
        _ if jsre!(r"^-?\d+(\.\d+)?$").is_match(s) => {
            let n = js::js_number_str(s);
            // JSON has no infinity; as a string it reads the same everywhere the value is used
            if n.is_finite() { js::num(n) } else { Value::String(js::number_to_string(n)) }
        }
        _ if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') => Value::String(jsre!(r#"\\(["\\])"#).replace_all(&s[1..s.len() - 1], "$1").into_owned()),
        _ if s.len() >= 2 && s.starts_with('\'') && s.ends_with('\'') => Value::String(s[1..s.len() - 1].replace("''", "'")),
        _ if s.starts_with('[') || s.starts_with('{') => return flow(s, depth + 1),
        _ => Value::String(s.to_owned()),
    })
}

/// Splits `a, b, [c, d]` at top-level commas.
fn split_top(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let (mut depth, mut quote, mut start) = (0i64, None, 0);
    for (i, c) in s.char_indices() {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' => quote = Some(c),
            '[' | '{' => depth += 1,
            ']' | '}' => depth -= 1,
            ',' if depth == 0 => {
                out.push(&s[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    if !js::trim(&s[start..]).is_empty() {
        out.push(&s[start..]);
    }
    out
}

fn key_value(s: &str, depth: u32) -> Result<Option<(String, &str)>, TooDeep> {
    let Some(m) = jsre!(r#"^("[^"]*"|'[^']*'|[^\s"'#\[{][^:]*?)\s*:(?:\s+(.*)|$)"#).captures(s) else { return Ok(None) };
    let key = match scalar(m.get(1).map_or("", |x| x.as_str()), depth)? {
        Value::Null => String::new(),
        v => js::js_string(&v),
    };
    Ok(Some((key, js::trim(m.get(2).map_or("", |x| x.as_str())))))
}

/// `out[key] = value` on a plain object: `__proto__` does not become a property.
fn set(map: &mut Map<String, Value>, key: String, value: Value) {
    if key != "__proto__" {
        map.insert(key, value);
    }
}

fn flow(s: &str, depth: u32) -> Parsed {
    // each level re-reads its text
    if depth > 64 {
        return Err(TooDeep);
    }
    let t = js::trim(s);
    if t.len() >= 2 && t.starts_with('[') && t.ends_with(']') {
        return split_top(&t[1..t.len() - 1]).into_iter().map(|x| scalar(x, depth)).collect::<Result<Vec<_>, _>>().map(Value::Array);
    }
    if t.len() >= 2 && t.starts_with('{') && t.ends_with('}') {
        let mut out = Map::new();
        for part in split_top(&t[1..t.len() - 1]) {
            if let Some((key, rest)) = key_value(js::trim(part), depth)? {
                let value = scalar(rest, depth)?;
                set(&mut out, key, value);
            }
        }
        return Ok(Value::Object(out));
    }
    Ok(Value::String(t.to_owned()))
}

struct Reader<'a> {
    lines: Vec<Line<'a>>,
    i: usize,
}

impl Reader<'_> {
    fn block(&mut self, depth: u32) -> Parsed {
        if depth > MAX_DEPTH {
            return Err(TooDeep);
        }
        let Some(first) = self.lines.get(self.i) else { return Ok(Value::Null) };
        let indent = first.indent;
        if is_item(first.text) { self.list(indent, depth + 1) } else { self.map(indent, depth + 1) }
    }

    fn value(&mut self, rest: &str, indent: usize, depth: u32) -> Parsed {
        if rest.is_empty() {
            return match self.lines.get(self.i) {
                Some(next) if next.indent > indent || (next.indent == indent && is_item(next.text)) => self.block(depth),
                _ => Ok(Value::Null),
            };
        }
        if jsre!(r"^[|>][+-]?$").is_match(rest) {
            let mut parts = Vec::new();
            while let Some(l) = self.lines.get(self.i).filter(|l| l.indent > indent) {
                parts.push(l.text);
                self.i += 1;
            }
            return Ok(Value::String(parts.join("\n")));
        }
        scalar(rest, 0)
    }

    fn list(&mut self, indent: usize, depth: u32) -> Parsed {
        let mut out = Vec::new();
        while let Some(text) = self.lines.get(self.i).filter(|l| l.indent == indent && is_item(l.text)).map(|l| l.text) {
            let rest = js::trim_start(&text[1..]);
            if rest.is_empty() {
                self.i += 1;
                out.push(self.value("", indent, depth)?);
                continue;
            }
            let offset = 1 + text[1..].chars().count() - rest.chars().count();
            if key_value(rest, 0)?.is_some() && !rest.starts_with('[') && !rest.starts_with('{') && !jsre!(r#"^("[^"]*"|'[^']*')$"#).is_match(rest) {
                // "- key: v" opens a map whose later keys sit at the column of "key"
                self.lines[self.i] = Line { indent: indent + offset, text: rest };
                if depth > MAX_DEPTH {
                    return Err(TooDeep);
                }
                out.push(self.map(indent + offset, depth + 1)?);
            } else {
                self.i += 1;
                out.push(scalar(rest, 0)?);
            }
        }
        Ok(Value::Array(out))
    }

    fn map(&mut self, indent: usize, depth: u32) -> Parsed {
        let mut out = Map::new();
        while let Some(text) = self.lines.get(self.i).filter(|l| l.indent == indent && !is_item(l.text)).map(|l| l.text) {
            let kv = key_value(text, 0)?;
            self.i += 1;
            let Some((key, rest)) = kv else { continue };
            let value = self.value(rest, indent, depth)?;
            set(&mut out, key, value);
        }
        Ok(Value::Object(out))
    }
}

/// `None` when the file nests too deep to read.
pub fn parse_yaml(text: &str) -> Option<Value> {
    let text = text.replace('\t', "  ");
    let mut lines = Vec::new();
    for raw in text.split('\n') {
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        if jsre!(r"^(---|\.\.\.)\s*$").is_match(raw) {
            continue;
        }
        let body = js::trim_end(strip_comment(raw));
        let trimmed = js::trim_start(body);
        if trimmed.is_empty() {
            continue;
        }
        lines.push(Line { indent: js::js_len(body) - js::js_len(trimmed), text: trimmed });
    }
    if lines.is_empty() {
        return Some(Value::Null);
    }
    Reader { lines, i: 0 }.block(0).ok()
}
