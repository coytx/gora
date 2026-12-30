//! The raw Figma objects as JavaScript reads them: absent and `null` under `??`, truthiness, `Number()`, `String()`.
use crate::js;
use serde_json::{Map, Value};

pub(super) type Obj = Map<String, Value>;

/// The lone half of a surrogate pair, as `crate::json` carries it.
const CARRIER: u32 = 0xF0000;

/// `value[key]`; `None` is `undefined`.
pub(super) fn get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    match v {
        Value::Object(m) => m.get(key),
        Value::Array(a) => key.parse::<usize>().ok().filter(|i| i.to_string() == key).and_then(|i| a.get(i)),
        _ => None,
    }
}

/// `value?.[key]`
pub(super) fn get_opt<'a>(v: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    v.and_then(|v| get(v, key))
}

/// The value when `??` would keep it.
pub(super) fn present(v: Option<&Value>) -> Option<&Value> {
    v.filter(|v| !v.is_null())
}

/// `typeof v === "object" && v !== null`
pub(super) fn is_object(v: &Value) -> bool {
    v.is_object() || v.is_array()
}

pub(super) fn truthy(v: Option<&Value>) -> bool {
    v.is_some_and(js::truthy)
}

pub(super) fn str_of(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str)
}

/// `String(v)`
pub(super) fn string_of(v: Option<&Value>) -> String {
    v.map_or_else(|| "undefined".into(), js::string)
}

/// `String(v ?? fallback)`
pub(super) fn string_or(v: Option<&Value>, fallback: &str) -> String {
    present(v).map_or_else(|| fallback.into(), js::string)
}

/// `Number(v)`
pub(super) fn to_num(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => js::number(s).unwrap_or(f64::NAN),
        Some(a @ Value::Array(_)) => js::number(&js::string(a)).unwrap_or(f64::NAN),
        Some(Value::Object(_)) => f64::NAN,
    }
}

/// `Array.isArray(v) ? v : []`
pub(super) fn list(v: Option<&Value>) -> &[Value] {
    v.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// `Object.entries(v)`
pub(super) fn entries(v: &Value) -> Vec<(String, &Value)> {
    match v {
        Value::Object(m) => gora_jsval::js_entries(m).into_iter().map(|(k, v)| (k.clone(), v)).collect(),
        Value::Array(a) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        _ => Vec::new(),
    }
}

/// `{ ...v }`
pub(super) fn spread(v: &Value) -> Obj {
    match v {
        Value::Object(m) => m.clone(),
        Value::Array(a) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        Value::String(s) => s.chars().enumerate().map(|(i, c)| (i.to_string(), Value::String(c.to_string()))).collect(),
        _ => Map::new(),
    }
}

/// Drops a key and keeps the order of the others.
pub(super) fn remove(m: &mut Obj, key: &str) {
    if m.contains_key(key) {
        *m = std::mem::take(m).into_iter().filter(|(k, _)| k != key).collect();
    }
}

/// The TypeError of reading a property of `null` or `undefined`.
pub(super) fn readable<'a>(v: Option<&'a Value>, property: &str) -> Result<&'a Value, String> {
    match v {
        Some(Value::Null) => Err(format!("Cannot read properties of null (reading '{property}')")),
        None => Err(format!("Cannot read properties of undefined (reading '{property}')")),
        Some(v) => Ok(v),
    }
}

/// `list.map(..)` on a value that has to be an array; `name` is what the TypeError calls it.
pub(super) fn map_list<'a>(v: Option<&'a Value>, name: &str) -> Result<&'a [Value], String> {
    match readable(v, "map")? {
        Value::Array(a) => Ok(a),
        _ => Err(format!("{name}.map is not a function")),
    }
}

/// `s.slice(0, max)` in UTF-16 units; half a pair left at the end is carried (see `crate::json`).
pub(super) fn js_slice(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut units = 0;
    for (at, c) in s.char_indices() {
        let carried = (CARRIER..CARRIER + 0x800).contains(&u32::from(c));
        let n = if carried { 1 } else { c.len_utf16() };
        if units + n > max {
            let mut out = s[..at].to_string();
            if units < max {
                let mut pair = [0u16; 2];
                if c.encode_utf16(&mut pair).len() == 2 {
                    out.extend(char::from_u32(CARRIER + u32::from(pair[0]) - 0xD800));
                }
            }
            return out;
        }
        units += n;
    }
    s.to_string()
}
