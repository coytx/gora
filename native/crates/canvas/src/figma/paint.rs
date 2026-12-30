//! Paints and text styles of a Figma node: images become `fig:` placeholders, bound variables and fill styles become `$name`.
use super::fnode::{self, Obj, get, present, spread, str_of, string_of, truthy};
use crate::model::normalize_color;
use crate::translit::translit;
use crate::js;
use serde_json::{Value, json};
use std::collections::HashMap;

/// What a paint may add to the import besides itself.
#[derive(Default)]
pub(super) struct Names {
    /// `"s" + id` for a string id of a variable, so that only string aliases find it.
    pub variables: HashMap<String, String>,
    pub styles: HashMap<String, String>,
    /// The variables of the collection "Styles".
    pub style_variables: Vec<Value>,
}

pub(super) fn strip_paint(p: &Value) -> Obj {
    let mut out = spread(p);
    if out.get("visible") == Some(&Value::Bool(true)) {
        fnode::remove(&mut out, "visible");
    }
    if out.get("opacity").and_then(Value::as_f64) == Some(1.0) {
        fnode::remove(&mut out, "opacity");
    }
    if str_of(out.get("blendMode")) == Some("NORMAL") {
        fnode::remove(&mut out, "blendMode");
    }
    out
}

/// A variable name Gora can write as `$name`: ASCII only, Cyrillic transliterated.
pub(super) fn sanitize_name(s: &str) -> String {
    let mut out = String::new();
    let mut gap = false;
    for c in translit(js::trim(s)).chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '-') {
            if gap {
                out.push('-');
                gap = false;
            }
            out.push(c);
        } else {
            gap = true;
        }
    }
    if gap {
        out.push('-');
    }
    let mut name: String = out.trim_matches('-').to_string();
    name.truncate(78);
    if name.is_empty() { "var".into() } else { name }
}

pub(super) fn hex_of(c: Option<&Value>) -> Option<String> {
    let v = normalize_color(c?);
    v.as_str().filter(|s| s.starts_with('#')).map(str::to_string)
}

pub(super) fn prepare_paint(p: &Value, names: &mut Names, image_refs: &mut Vec<String>, bound_alias: Option<&Value>, style_id: Option<&Value>, index: usize) -> Result<Value, String> {
    if !fnode::is_object(p) {
        return Err("a paint is not an object".into());
    }
    let mut out = strip_paint(p);
    if str_of(out.get("type")) == Some("IMAGE") {
        match str_of(out.get("imageRef")).map(str::to_string) {
            Some(r) => {
                out.insert("imageRef".into(), Value::String(format!("fig:{r}")));
                image_refs.push(r);
            }
            None => fnode::remove(&mut out, "imageRef"),
        }
    }
    let alias = present(fnode::get_opt(get(p, "boundVariables"), "color")).or(bound_alias);
    let variable = alias
        .filter(|a| str_of(get(a, "type")) == Some("VARIABLE_ALIAS"))
        .and_then(|a| names.variables.get(&format!("s{}", string_of(get(a, "id")))));
    let solid = str_of(out.get("type")) == Some("SOLID");
    if solid && let Some(name) = variable {
        out.insert("color".into(), Value::String(format!("${name}")));
    } else if solid && index == 0 && truthy(style_id) {
        // a fill style: its colour becomes a variable of the collection "Styles", named after the style
        let style_id = string_of(style_id);
        let hex = hex_of(out.get("color"));
        let known = names.styles.get(&style_id).cloned();
        let name = known.clone().or_else(|| hex.as_ref().map(|_| sanitize_name(&format!("style/{style_id}"))));
        if let (Some(hex), Some(name)) = (hex, name) {
            if known.is_none() {
                names.styles.insert(style_id.clone(), name.clone());
                names.style_variables.push(json!({"id": format!("figma:style:{style_id}"), "name": name, "type": "COLOR", "values": {"default": hex}}));
            }
            out.insert("color".into(), Value::String(format!("${name}")));
        }
    }
    fnode::remove(&mut out, "boundVariables");
    Ok(Value::Object(out))
}

/// `style` (one text style) or `styleOverrideTable` (several).
pub(super) fn prepare_text_styles(table: bool, v: &Value, names: &mut Names, image_refs: &mut Vec<String>) -> Result<Value, String> {
    if !v.is_object() {
        return Ok(v.clone());
    }
    let mut fix = |s: &Value| -> Result<Value, String> {
        let mut o = spread(s);
        if let Some(Value::Array(fills)) = o.get("fills") {
            let fills = fills.clone();
            let fixed = fills.iter().enumerate().map(|(i, p)| prepare_paint(p, names, image_refs, None, None, i)).collect::<Result<Vec<_>, _>>()?;
            o.insert("fills".into(), Value::Array(fixed));
        }
        fnode::remove(&mut o, "boundVariables");
        Ok(Value::Object(o))
    };
    if !table {
        return fix(v);
    }
    let mut out = Obj::new();
    for (id, s) in fnode::entries(v) {
        out.insert(id, fix(s)?);
    }
    Ok(Value::Object(out))
}
