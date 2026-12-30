//! The pure half of `structure/`: stored values come in as parameters, the answers go out as the JSON the TypeScript
//! builds (same keys, same order). Extraction is in `crate::extract`.
pub mod collate;
pub mod flow_view;
pub mod gaps;
pub mod i18n;
pub mod map;
pub mod matching;
pub mod merge;
pub mod processes;
pub mod refs;
pub mod resources;
pub mod schema;
pub mod sequence;
pub mod shapes;
pub mod tim_sort;
pub mod units;
pub mod view;

use serde_json::{Map, Value};

pub(crate) fn text<'a>(o: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    o.get(key).and_then(Value::as_str)
}

pub(crate) fn number(o: &Map<String, Value>, key: &str) -> Option<f64> {
    o.get(key).and_then(Value::as_f64)
}

pub(crate) fn flag(o: &Map<String, Value>, key: &str) -> bool {
    o.get(key).and_then(Value::as_bool).unwrap_or(false)
}

pub(crate) fn list<'a>(o: &'a Map<String, Value>, key: &str) -> &'a [Value] {
    o.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

pub(crate) fn object<'a>(o: &'a Map<String, Value>, key: &str) -> Option<&'a Map<String, Value>> {
    o.get(key).and_then(Value::as_object)
}

/// The objects of an array field.
pub(crate) fn objects<'a>(o: &'a Map<String, Value>, key: &str) -> impl Iterator<Item = &'a Map<String, Value>> {
    list(o, key).iter().filter_map(Value::as_object)
}
