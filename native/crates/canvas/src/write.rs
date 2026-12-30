//! Writes typed values the way `JSON.stringify` writes the object a schema would have produced: known keys in schema order, the keys
//! a passthrough object keeps after them (array indices before everything), numbers of nested objects rounded to four decimals.
use crate::{js, json};
use indexmap::IndexMap;
use serde_json::{Map, Value};

pub trait WriteJson {
    fn write(&self, out: &mut String);
    /// The form inside an object or an array, where a `Num` is rounded again.
    fn write_nested(&self, out: &mut String) {
        self.write(out);
    }
}

impl WriteJson for f64 {
    fn write(&self, out: &mut String) {
        json::push_num(out, *self);
    }
    fn write_nested(&self, out: &mut String) {
        json::push_num(out, js::round4(*self));
    }
}

impl WriteJson for bool {
    fn write(&self, out: &mut String) {
        out.push_str(if *self { "true" } else { "false" });
    }
}

impl WriteJson for String {
    fn write(&self, out: &mut String) {
        json::push_str(out, self);
    }
}

impl WriteJson for str {
    fn write(&self, out: &mut String) {
        json::push_str(out, self);
    }
}

impl WriteJson for Value {
    fn write(&self, out: &mut String) {
        out.push_str(&gora_jsval::stringify(self));
    }
}

impl<T: WriteJson> WriteJson for Box<T> {
    fn write(&self, out: &mut String) {
        (**self).write(out);
    }
}

impl<T: WriteJson> WriteJson for [T] {
    fn write(&self, out: &mut String) {
        out.push('[');
        for (i, item) in self.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            item.write_nested(out);
        }
        out.push(']');
    }
}

impl<T: WriteJson> WriteJson for Vec<T> {
    fn write(&self, out: &mut String) {
        self.as_slice().write(out);
    }
}

impl<T: WriteJson, const N: usize> WriteJson for [T; N] {
    fn write(&self, out: &mut String) {
        self.as_slice().write(out);
    }
}

fn write_entries<'a, T: WriteJson + 'a>(out: &mut String, entries: impl Iterator<Item = (&'a String, &'a T)> + Clone) {
    let mut o = Obj::new(out);
    let mut indices: Vec<_> = entries.clone().filter(|(k, _)| json::is_index(k)).collect();
    indices.sort_by_key(|(k, _)| k.parse::<u32>().unwrap_or(u32::MAX));
    for (k, v) in indices {
        o.field(k, v);
    }
    for (k, v) in entries.filter(|(k, _)| !json::is_index(k)) {
        o.field(k, v);
    }
    o.end();
}

impl<T: WriteJson> WriteJson for IndexMap<String, T> {
    fn write(&self, out: &mut String) {
        write_entries(out, self.iter());
    }
}

impl WriteJson for Map<String, Value> {
    fn write(&self, out: &mut String) {
        write_entries(out, self.iter());
    }
}

/// An object being written.
pub(crate) struct Obj<'a> {
    pub out: &'a mut String,
    first: bool,
}

impl<'a> Obj<'a> {
    pub fn new(out: &'a mut String) -> Self {
        out.push('{');
        Obj { out, first: true }
    }

    pub fn key(&mut self, key: &str) -> &mut String {
        if !self.first {
            self.out.push(',');
        }
        self.first = false;
        json::push_str(self.out, key);
        self.out.push(':');
        self.out
    }

    pub fn field<T: WriteJson + ?Sized>(&mut self, key: &str, value: &T) -> &mut Self {
        value.write_nested(self.key(key));
        self
    }

    pub fn opt<T: WriteJson>(&mut self, key: &str, value: &Option<T>) -> &mut Self {
        if let Some(v) = value {
            self.field(key, v);
        }
        self
    }

    /// The array-index keys of a passthrough bag, which JavaScript lists before the schema's own.
    pub fn indices(&mut self, extra: &Map<String, Value>) {
        if extra.keys().any(|k| json::is_index(k)) {
            let mut indices: Vec<_> = extra.iter().filter(|(k, _)| json::is_index(k)).collect();
            indices.sort_by_key(|(k, _)| k.parse::<u32>().unwrap_or(u32::MAX));
            for (k, v) in indices {
                v.write(self.key(k));
            }
        }
    }

    pub fn extra(&mut self, extra: &Map<String, Value>) {
        for (k, v) in extra.iter().filter(|(k, _)| !json::is_index(k)) {
            v.write(self.key(k));
        }
    }

    pub fn end(&mut self) {
        self.out.push('}');
    }
}

/// The written form of a value.
pub fn to_json<T: WriteJson + ?Sized>(value: &T) -> String {
    let mut out = String::new();
    value.write(&mut out);
    json::restore(out)
}

/// The written form as a `Value` (for overrides, messages and callers that hold JSON).
pub fn to_value<T: WriteJson + ?Sized>(value: &T) -> Value {
    json::parse(&to_json(value)).unwrap_or(Value::Null)
}
