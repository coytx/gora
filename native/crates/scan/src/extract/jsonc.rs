//! tsconfig.json: JSON with comments, trailing commas and single quotes, as `ts.parseConfigFileTextToJson` accepts.
use serde_json::Value;

pub fn parse(text: &str) -> Option<Value> {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.trim_start_matches('\u{feff}').chars().peekable();
    // a comma is written only when something other than a closing bracket follows it
    let mut comma = false;
    while let Some(c) = chars.next() {
        match c {
            '/' if chars.peek() == Some(&'/') => {
                for n in chars.by_ref() {
                    if matches!(n, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
                        break;
                    }
                }
            }
            '/' if chars.peek() == Some(&'*') => {
                chars.next();
                let mut prev = ' ';
                for n in chars.by_ref() {
                    if prev == '*' && n == '/' {
                        break;
                    }
                    prev = n;
                }
            }
            c if crate::js::is_js_space(c) => out.push(' '),
            ',' => comma = true,
            c => {
                if std::mem::take(&mut comma) && !matches!(c, '}' | ']') {
                    out.push(',');
                }
                if c == '"' || c == '\'' {
                    out.push('"');
                    while let Some(n) = chars.next() {
                        if n == c {
                            break;
                        }
                        match n {
                            '\\' => match chars.next() {
                                Some('\'') => out.push('\''),
                                Some(e) => {
                                    out.push('\\');
                                    out.push(e);
                                }
                                None => break,
                            },
                            '"' => out.push_str("\\\""),
                            n => out.push(n),
                        }
                    }
                    out.push('"');
                } else {
                    out.push(c);
                }
            }
        }
    }
    serde_json::from_str(&out).ok()
}
