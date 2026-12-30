//! The local variables of a file as variable collections, still as JavaScript holds them: the schema is applied when written.
use super::fnode::{self, Obj, get, present, readable, str_of, string_of};
use super::paint::{hex_of, sanitize_name};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// A unique name among `used`: two variables must never share one.
fn unique_name(base: &str, used: &mut HashSet<String>) -> String {
    let mut name = base.to_string();
    let mut k = 2;
    while used.contains(&name) {
        name = format!("{}-{k}", fnode::js_slice(base, 74));
        k += 1;
    }
    used.insert(name.clone());
    name
}

fn key_of(id: Option<&Value>) -> String {
    match id {
        Some(Value::String(s)) => format!("s{s}"),
        other => format!("o{}", string_of(other)),
    }
}

/// `a === b` for what two different parsed objects can be.
fn same(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => !fnode::is_object(a) && a == b,
        _ => false,
    }
}

fn copy(into: &mut Obj, key: &str, from: Option<&Value>) {
    if let Some(v) = from {
        into.insert(key.into(), v.clone());
    }
}

pub(super) type Converted = (Vec<Value>, HashMap<String, String>);

pub(super) fn convert_variables(meta: Option<&Value>) -> Result<Converted, String> {
    let mut names: HashMap<String, String> = HashMap::new();
    let mut collections = Vec::new();
    let Some(meta) = meta.filter(|m| fnode::truthy(Some(m))) else { return Ok((collections, names)) };
    let objects = |key: &str| -> Result<Vec<&Value>, String> {
        match get(meta, key) {
            None | Some(Value::Null) => Err("Cannot convert undefined or null to object".into()),
            Some(v) => Ok(fnode::entries(v).into_iter().map(|(_, v)| v).collect()),
        }
    };
    let variables = objects("variables")?;
    let mut used = HashSet::new();
    for v in &variables {
        let v = readable(Some(v), "id")?;
        let name = readable(get(v, "name"), "trim")?.as_str().ok_or("s.trim is not a function")?;
        names.insert(key_of(get(v, "id")), unique_name(&sanitize_name(name), &mut used));
    }
    for c in objects("variableCollections")? {
        let c = readable(Some(c), "id")?;
        let mut defs = Vec::new();
        for v in &variables {
            if !same(get(v, "variableCollectionId"), get(c, "id")) {
                continue;
            }
            let kind = get(v, "resolvedType");
            let by_mode = match present(get(v, "valuesByMode")) {
                Some(m) => m,
                None => return Err("Cannot convert undefined or null to object".into()),
            };
            let mut values = Obj::new();
            for (mode, raw) in fnode::entries(by_mode) {
                if fnode::is_object(raw) && str_of(get(raw, "type")) == Some("VARIABLE_ALIAS") {
                    if let Some(name) = names.get(&format!("s{}", string_of(get(raw, "id")))) {
                        values.insert(mode, Value::String(format!("${name}")));
                    }
                    continue;
                }
                if str_of(kind) == Some("COLOR") {
                    if let Some(hex) = hex_of(Some(raw)) {
                        values.insert(mode, Value::String(hex));
                    }
                } else if raw.is_number() || raw.is_string() || raw.is_boolean() {
                    values.insert(mode, raw.clone());
                }
            }
            let mut def = Obj::new();
            copy(&mut def, "id", get(v, "id"));
            if let Some(name) = names.get(&key_of(get(v, "id"))) {
                def.insert("name".into(), Value::String(name.clone()));
            }
            copy(&mut def, "type", kind);
            def.insert("values".into(), Value::Object(values));
            defs.push(Value::Object(def));
        }
        let mut modes = Vec::new();
        for m in fnode::map_list(get(c, "modes"), "c.modes")? {
            let m = readable(Some(m), "modeId")?;
            let mut mode = Obj::new();
            copy(&mut mode, "modeId", get(m, "modeId"));
            copy(&mut mode, "name", get(m, "name"));
            modes.push(Value::Object(mode));
        }
        let mut out = Obj::new();
        copy(&mut out, "id", get(c, "id"));
        copy(&mut out, "name", get(c, "name"));
        out.insert("modes".into(), json!(modes));
        copy(&mut out, "defaultModeId", get(c, "defaultModeId"));
        out.insert("variables".into(), Value::Array(defs));
        collections.push(Value::Object(out));
    }
    Ok((collections, names))
}
