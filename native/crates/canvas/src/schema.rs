//! The part of zod that the canvas uses: same acceptance, same coercions, same messages, same order of issues.
//!
//! A parser returns `None` when the value is unusable (zod "aborted"). It may return a value and still record issues (zod "dirty":
//! a string too long, a refinement), which counts as a failure everywhere but changes which messages a union reports.
use crate::js;
use crate::json;
use indexmap::IndexMap;
use serde_json::{Map, Value};

#[derive(Debug, Clone)]
pub struct Issue {
    /// Keys and indices joined with dots; empty for the value itself.
    pub path: String,
    pub message: String,
}

/// Enough for every caller (the longest list shown has six).
const KEPT: usize = 16;

#[derive(Default)]
pub(crate) struct Cx {
    pub issues: Vec<Issue>,
    /// Issues raised, kept or not.
    pub count: usize,
}

impl Cx {
    pub fn add(&mut self, message: impl Into<String>) {
        self.count += 1;
        if self.issues.len() < KEPT {
            self.issues.push(Issue { path: String::new(), message: message.into() });
        }
    }

    pub fn at<T>(&mut self, key: impl std::fmt::Display, f: impl FnOnce(&mut Cx) -> T) -> T {
        let start = self.issues.len();
        let out = f(self);
        for issue in &mut self.issues[start..] {
            issue.path = if issue.path.is_empty() { key.to_string() } else { format!("{key}.{}", issue.path) };
        }
        out
    }
}

pub(crate) fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(s) if json::overflow(s).is_some() => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

pub(crate) fn expected<T>(cx: &mut Cx, what: &str, v: &Value) -> Option<T> {
    cx.add(format!("Expected {what}, received {}", type_name(v)));
    None
}

pub(crate) fn object<'a>(v: &'a Value, cx: &mut Cx) -> Option<&'a Map<String, Value>> {
    match v {
        Value::Object(m) => Some(m),
        other => expected(cx, "object", other),
    }
}

/// The fields of one object schema.
pub(crate) struct Fields<'a> {
    pub map: &'a Map<String, Value>,
    pub ok: bool,
}

impl<'a> Fields<'a> {
    pub fn new(v: &'a Value, cx: &mut Cx) -> Option<Self> {
        object(v, cx).map(|map| Fields { map, ok: true })
    }

    pub fn opt<T>(&mut self, cx: &mut Cx, key: &'static str, f: impl FnOnce(&Value, &mut Cx) -> Option<T>) -> Option<T> {
        let v = self.map.get(key)?;
        let out = cx.at(key, |cx| f(v, cx));
        self.ok &= out.is_some();
        out
    }

    pub fn req<T>(&mut self, cx: &mut Cx, key: &'static str, f: impl FnOnce(&Value, &mut Cx) -> Option<T>) -> Option<T> {
        if !self.map.contains_key(key) {
            cx.at(key, |cx| cx.add("Required"));
            self.ok = false;
            return None;
        }
        self.opt(cx, key, f)
    }

    /// The keys a passthrough object keeps beside its own, in the order they came.
    pub fn rest(&self, known: &[&str]) -> Map<String, Value> {
        gora_jsval::js_entries(self.map).into_iter().filter(|(k, _)| !known.contains(&k.as_str()) && *k != "__proto__").map(|(k, v)| (k.clone(), v.clone())).collect()
    }
}

pub(crate) fn string(v: &Value, cx: &mut Cx) -> Option<String> {
    match v {
        Value::String(s) if json::overflow(s).is_none() => Some(s.clone()),
        other => expected(cx, "string", other),
    }
}

/// `z.string().max(MAX)`, counted in UTF-16 units.
pub(crate) fn text<const MAX: usize>(v: &Value, cx: &mut Cx) -> Option<String> {
    let s = string(v, cx)?;
    // a UTF-16 unit is never more than a byte, so short strings need no counting
    // a lone surrogate is carried by one wide character and counts as the one unit it stands for
    if s.len() > MAX && crate::compact::text::units(&s) > MAX {
        cx.add(format!("String must contain at most {MAX} character(s)"));
    }
    Some(s)
}

pub(crate) fn boolean(v: &Value, cx: &mut Cx) -> Option<bool> {
    match v {
        Value::Bool(b) => Some(*b),
        other => expected(cx, "boolean", other),
    }
}

/// `z.number()`
pub(crate) fn raw_number(v: &Value, cx: &mut Cx) -> Option<f64> {
    match v.as_f64().or_else(|| v.as_str().and_then(json::overflow)) {
        Some(n) => Some(n),
        None => expected(cx, "number", v),
    }
}

/// The canvas `Num`: a finite number or a numeric string, rounded to four decimals.
pub(crate) fn num(v: &Value, cx: &mut Cx) -> Option<f64> {
    let n = match v {
        // `Infinity` is a number that fails `.finite()`
        Value::String(s) if json::overflow(s).is_some() => {
            cx.add("Number must be finite");
            return json::overflow(s);
        }
        Value::String(s) if !js::trim(s).is_empty() => match js::number(s) {
            Some(n) if n.is_finite() => n,
            _ => return expected(cx, "number", v),
        },
        other => raw_number(other, cx)?,
    };
    Some(js::round4(n))
}

pub(crate) fn array<T>(v: &Value, cx: &mut Cx, mut item: impl FnMut(&Value, &mut Cx) -> Option<T>) -> Option<Vec<T>> {
    let Value::Array(items) = v else { return expected(cx, "array", v) };
    let mut out = Vec::with_capacity(items.len());
    let mut ok = true;
    for (i, v) in items.iter().enumerate() {
        match cx.at(i, |cx| item(v, cx)) {
            Some(x) => out.push(x),
            None => ok = false,
        }
    }
    ok.then_some(out)
}

/// `z.array(..).length(n)`: the length issue comes first, the items are still checked.
pub(crate) fn exactly<T>(v: &Value, cx: &mut Cx, n: usize, item: impl FnMut(&Value, &mut Cx) -> Option<T>) -> Option<Vec<T>> {
    if let Value::Array(items) = v
        && items.len() != n
    {
        cx.add(format!("Array must contain exactly {n} element(s)"));
    }
    array(v, cx, item)
}

pub(crate) fn record<T>(v: &Value, cx: &mut Cx, mut item: impl FnMut(&Value, &mut Cx) -> Option<T>) -> Option<IndexMap<String, T>> {
    let map = object(v, cx)?;
    let mut out = IndexMap::with_capacity(map.len());
    let mut ok = true;
    for (k, v) in gora_jsval::js_entries(map) {
        if k == "__proto__" {
            continue;
        }
        match cx.at(k, |cx| item(v, cx)) {
            Some(x) => {
                out.insert(k.clone(), x);
            }
            None => ok = false,
        }
    }
    ok.then_some(out)
}

/// `z.record(z.unknown())`
pub(crate) fn bag(v: &Value, cx: &mut Cx) -> Option<Map<String, Value>> {
    let map = object(v, cx)?;
    Some(gora_jsval::js_entries(map).into_iter().filter(|(k, _)| *k != "__proto__").map(|(k, v)| (k.clone(), v.clone())).collect())
}

pub(crate) fn union<T>(v: &Value, cx: &mut Cx, options: &[fn(&Value, &mut Cx) -> Option<T>]) -> Option<T> {
    let mut dirty: Option<(T, Cx)> = None;
    for option in options {
        let mut child = Cx::default();
        match option(v, &mut child) {
            Some(out) if child.count == 0 => return Some(out),
            Some(out) if dirty.is_none() => dirty = Some((out, child)),
            _ => {}
        }
    }
    match dirty {
        Some((out, child)) => {
            cx.count += child.count;
            cx.issues.extend(child.issues);
            Some(out)
        }
        None => {
            cx.add("Invalid input");
            None
        }
    }
}
