//! The part of zod 3 the stored shapes use. `parse` accepts what `safeParse` accepts and returns what it returns:
//! keys in the order the schema declares them, strings declared with `.trim()` trimmed, unknown keys refused.
use crate::js;
use serde_json::{Map, Value};

pub enum Schema {
    /// `z.string().trim().min(min).max(max)`; lengths are UTF-16 units.
    Str { min: usize, max: usize },
    /// `z.string().min(min).max(max)` without trimming, with an optional character test (`.regex`).
    Raw { min: usize, max: usize, test: Option<fn(&str) -> bool> },
    Int { min: f64, max: f64 },
    Num { min: f64, max: f64 },
    Bool,
    Enum(&'static [&'static str]),
    /// `z.literal(1)`
    One,
    Nullable(&'static Schema),
    Array { item: &'static Schema, max: usize, min: usize },
    /// `z.object(..).strict()`
    Object(&'static [Field]),
    /// The same with a `.refine` over the parsed object.
    Refined(&'static [Field], fn(&Map<String, Value>) -> bool),
    /// `z.record(key, value)`: the key schema applies to the keys (a trimmed key comes out trimmed).
    Record { key: &'static Schema, value: &'static Schema },
    Union { tag: &'static str, variants: &'static [(&'static [&'static str], &'static [Field])] },
    Ref(&'static Schema),
}

pub struct Field {
    pub name: &'static str,
    pub schema: Schema,
    pub optional: bool,
}

pub const fn req(name: &'static str, schema: Schema) -> Field {
    Field { name, schema, optional: false }
}
pub const fn opt(name: &'static str, schema: Schema) -> Field {
    Field { name, schema, optional: true }
}
/// `z.string().trim().min(1).max(max)`
pub const fn str_(max: usize) -> Schema {
    Schema::Str { min: 1, max }
}
/// `z.string().trim().max(max)`
pub const fn text_(max: usize) -> Schema {
    Schema::Str { min: 0, max }
}
pub const fn int_() -> Schema {
    Schema::Int { min: f64::NEG_INFINITY, max: f64::INFINITY }
}
pub const fn num_() -> Schema {
    Schema::Num { min: f64::NEG_INFINITY, max: f64::INFINITY }
}
pub const fn array(item: &'static Schema, max: usize) -> Schema {
    Schema::Array { item, max, min: 0 }
}

pub fn parse(schema: &Schema, value: Value) -> Option<Value> {
    match schema {
        Schema::Str { min, max } => {
            let Value::String(mut s) = value else { return None };
            let t = js::trim(&s);
            if !(*min..=*max).contains(&units_capped(t, *max)) {
                return None;
            }
            if t.len() != s.len() {
                s = t.to_owned();
            }
            Some(Value::String(s))
        }
        Schema::Raw { min, max, test } => {
            let s = value.as_str()?;
            ((*min..=*max).contains(&units_capped(s, *max)) && test.is_none_or(|f| f(s))).then_some(value)
        }
        Schema::Int { min, max } => value.as_f64().filter(|n| n.fract() == 0.0 && n >= min && n <= max).map(|_| value),
        Schema::Num { min, max } => value.as_f64().filter(|n| n >= min && n <= max).map(|_| value),
        Schema::Bool => value.is_boolean().then_some(value),
        Schema::Enum(options) => value.as_str().is_some_and(|s| options.contains(&s)).then_some(value),
        Schema::One => (value.as_f64() == Some(1.0)).then_some(value),
        Schema::Nullable(inner) => {
            if value.is_null() {
                Some(value)
            } else {
                parse(inner, value)
            }
        }
        Schema::Array { item, max, min } => {
            let Value::Array(mut items) = value else { return None };
            if items.len() > *max || items.len() < *min {
                return None;
            }
            for x in &mut items {
                *x = parse(item, x.take())?;
            }
            Some(Value::Array(items))
        }
        Schema::Object(fields) => parse_object(fields, value).map(Value::Object),
        Schema::Refined(fields, ok) => parse_object(fields, value).filter(ok).map(Value::Object),
        Schema::Record { key, value: item } => {
            let Value::Object(mut map) = value else { return None };
            let keys: Vec<String> = js::js_entries(&map).into_iter().map(|(k, _)| k.clone()).collect();
            let mut out = Map::with_capacity(keys.len());
            for k in keys {
                let v = map.remove(&k)?;
                let Value::String(name) = parse(key, Value::String(k))? else { return None };
                let v = parse(item, v)?;
                if name != "__proto__" {
                    out.insert(name, v);
                }
            }
            Some(Value::Object(out))
        }
        Schema::Union { tag, variants } => {
            let name = value.as_object()?.get(*tag)?.as_str()?;
            let (_, fields) = variants.iter().find(|(names, _)| names.contains(&name))?;
            parse_object(fields, value).map(Value::Object)
        }
        Schema::Ref(inner) => parse(inner, value),
    }
}

/// The UTF-16 length, not counted past what the limit needs.
fn units_capped(s: &str, max: usize) -> usize {
    if s.len() <= max { js::js_len(s) } else { s.chars().map(char::len_utf16).try_fold(0usize, |n, u| (n <= max).then_some(n + u)).unwrap_or(max.saturating_add(1)) }
}

/// The keys are exactly fields of the shape, in its order, with no required one missing.
fn in_shape_order(fields: &[Field], map: &Map<String, Value>) -> bool {
    let mut rest = fields.iter();
    map.keys().all(|key| rest.by_ref().find(|f| f.name == key || !f.optional).is_some_and(|f| f.name == key)) && rest.all(|f| f.optional)
}

fn parse_object(fields: &[Field], value: Value) -> Option<Map<String, Value>> {
    let Value::Object(mut map) = value else { return None };
    // what the server wrote is usually in order already and can be checked in place, without a second map
    if in_shape_order(fields, &map) {
        let mut rest = fields.iter();
        for (key, slot) in map.iter_mut() {
            let field = rest.by_ref().find(|f| f.name == key)?;
            *slot = parse(&field.schema, slot.take())?;
        }
        return Some(map);
    }
    let mut out = Map::with_capacity(map.len());
    for f in fields {
        match map.remove(f.name) {
            Some(v) => {
                out.insert(f.name.to_owned(), parse(&f.schema, v)?);
            }
            None if f.optional => {}
            None => return None,
        }
    }
    map.is_empty().then_some(out)
}

/// `JSON.parse` of a stored string. JavaScript writes half of a split surrogate pair as `\udXXX`, which a Rust string
/// cannot hold: each such half reads as U+FFFD.
pub fn parse_json(raw: &str) -> Option<Value> {
    serde_json::from_str(&mend_surrogates(raw)).ok()
}

fn mend_surrogates(raw: &str) -> std::borrow::Cow<'_, str> {
    let bytes = raw.as_bytes();
    let unit = |at: usize| -> Option<u32> {
        let h = bytes.get(at..at + 6)?;
        if h[0] != b'\\' || h[1] != b'u' {
            return None;
        }
        h[2..].iter().try_fold(0, |n, &b| Some(n * 16 + char::from(b).to_digit(16)?))
    };
    let mut lone = Vec::new();
    let mut at = 0;
    while let Some(found) = bytes.get(at..).and_then(|rest| rest.iter().position(|&b| b == b'\\')) {
        at += found;
        match unit(at) {
            Some(0xD800..=0xDBFF) if matches!(unit(at + 6), Some(0xDC00..=0xDFFF)) => at += 12,
            Some(0xD800..=0xDFFF) => {
                lone.push(at);
                at += 6;
            }
            // any other escape, `\\` included: skip both bytes
            _ => at += 2,
        }
    }
    if lone.is_empty() {
        return raw.into();
    }
    let mut out = raw.to_owned();
    for at in lone {
        out.replace_range(at..at + 6, "\\ufffd");
    }
    out.into()
}
