//! The pure half of the vendor link: what is sent, what a receiver accepts, and its rate limit. The requests
//! themselves stay in TypeScript.
use super::mask::{mask_secrets, strip_signature};
use crate::js;
use crate::obj;
use crate::structure::schema::{Schema, array, parse, req};
use crate::structure::{list, number, object, objects, text};
use serde_json::{Map, Value};
use std::collections::HashMap;

type Obj = Map<String, Value>;

/// Open patterns of this install that were never sent or changed since.
pub fn pending_patterns(state: &Obj) -> Vec<&Obj> {
    objects(state, "patterns")
        .filter(|p| {
            text(p, "status") == Some("open")
                && number(p, "count").is_some_and(|c| c > 0.0)
                && object(p, "sent").is_none_or(|s| number(s, "count") != number(p, "count") || number(s, "projects") != number(p, "projects"))
        })
        .collect()
}

/// Nothing but the shape of a pattern: no path, snippet, project name or key.
pub fn wire_pattern(p: &Obj) -> Obj {
    let field = |k: &str| p.get(k).cloned().unwrap_or(Value::Null);
    obj! {
        "id": field("id"), "kind": field("kind"), "language": field("language"), "stacks": list(p, "stacks").iter().take(8).cloned().collect::<Vec<_>>(),
        "signature": strip_signature(text(p, "signature").unwrap_or("")), "count": field("count"), "projects": field("projects"),
    }
}

pub fn anonymous_payload(patterns: &[&Obj], install_id: &str, app_version: &str) -> Obj {
    obj! { "installId": install_id, "appVersion": app_version, "patterns": patterns.iter().map(|p| Value::Object(wire_pattern(p))).collect::<Vec<_>>() }
}

pub fn example_payload(p: &Obj, index: usize, install_id: &str, app_version: &str) -> Option<Obj> {
    let e = objects(p, "examples").filter(|e| text(e, "installId").is_none_or(str::is_empty)).nth(index)?;
    let wire = wire_pattern(p);
    let mut out = obj! { "installId": install_id, "appVersion": app_version };
    for key in ["id", "kind", "language", "stacks", "signature"] {
        out.insert(key.into(), wire.get(key).cloned().unwrap_or(Value::Null));
    }
    let snippet = js::take(&mask_secrets(text(e, "snippet").unwrap_or(""), "***"), 200);
    out.insert("example".into(), obj! { "snippet": snippet, "file": js::take(js::basename(text(e, "file").unwrap_or("")), 120) }.into());
    Some(out)
}

// ---- receiving ----
fn uuid(s: &str) -> bool {
    s.len() == 36 && s.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })
}
fn hex_id(s: &str) -> bool {
    s.len() == 16 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}
fn language_chars(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"+#._-".contains(&b))
}
fn stack_chars(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_alphanumeric() || b"@/._-".contains(&b))
}
fn base_name(s: &str) -> bool {
    !s.contains(['/', '\\'])
}

const fn raw(min: usize, max: usize, test: Option<fn(&str) -> bool>) -> Schema {
    Schema::Raw { min, max, test }
}

static ID: Schema = raw(16, 16, Some(hex_id));
static LANGUAGE: Schema = raw(1, 24, Some(language_chars));
static STACK: Schema = raw(1, 40, Some(stack_chars));
static STACKS: Schema = array(&STACK, 8);
static KIND: Schema = Schema::Enum(&["endpoint", "table", "service", "queue", "link"]);
static PATTERN: Schema = Schema::Object(&[
    req("id", Schema::Ref(&ID)),
    req("kind", Schema::Ref(&KIND)),
    req("language", Schema::Ref(&LANGUAGE)),
    req("stacks", Schema::Ref(&STACKS)),
    req("signature", raw(0, 200, None)),
    req("count", Schema::Int { min: 0.0, max: 1_000_000.0 }),
    req("projects", Schema::Int { min: 0.0, max: 100_000.0 }),
]);
static PAYLOAD: Schema = Schema::Object(&[req("installId", raw(36, 36, Some(uuid))), req("appVersion", raw(0, 40, None)), req("patterns", Schema::Array { item: &PATTERN, min: 1, max: 200 })]);
static EXAMPLE: Schema = Schema::Object(&[req("snippet", raw(0, 200, None)), req("file", raw(0, 120, Some(base_name)))]);
static EXAMPLE_PAYLOAD: Schema = Schema::Object(&[
    req("installId", raw(36, 36, Some(uuid))),
    req("appVersion", raw(0, 40, None)),
    req("id", Schema::Ref(&ID)),
    req("kind", Schema::Ref(&KIND)),
    req("language", Schema::Ref(&LANGUAGE)),
    req("stacks", Schema::Ref(&STACKS)),
    req("signature", raw(0, 200, None)),
    req("example", Schema::Ref(&EXAMPLE)),
]);

pub fn parse_payload(value: Value) -> Option<Value> {
    parse(&PAYLOAD, value)
}

pub fn parse_example_payload(value: Value) -> Option<Value> {
    parse(&EXAMPLE_PAYLOAD, value)
}

/// Fixed-window counter in memory, per key.
pub struct RateLimiter {
    limit: u32,
    window_ms: f64,
    max_keys: usize,
    hits: HashMap<String, (f64, u32)>,
}

impl RateLimiter {
    pub fn new(limit: u32, window_ms: f64) -> RateLimiter {
        RateLimiter { limit, window_ms, max_keys: 10_000, hits: HashMap::new() }
    }

    /// True when the call is within the limit (and counts).
    pub fn take(&mut self, key: &str, now: f64) -> bool {
        if let Some((start, n)) = self.hits.get_mut(key)
            && now - *start < self.window_ms
        {
            if *n >= self.limit {
                return false;
            }
            *n += 1;
            return true;
        }
        if self.hits.len() >= self.max_keys {
            self.hits.retain(|_, (start, _)| now - *start < self.window_ms);
            if self.hits.len() >= self.max_keys {
                self.hits.clear();
            }
        }
        self.hits.insert(key.to_owned(), (now, 1));
        true
    }

    /// Seconds until the key's window ends.
    pub fn retry_after(&self, key: &str, now: f64) -> f64 {
        self.hits.get(key).map_or(1.0, |(start, _)| ((start + self.window_ms - now) / 1000.0).ceil().max(1.0))
    }
}
