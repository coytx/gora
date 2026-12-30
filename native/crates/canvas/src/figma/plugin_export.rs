//! What the Gora Export plugin writes (and the REST body it imitates) read into the pieces the importer needs.
use super::fnode::{Obj, to_num};
use super::parse::parse_json;
use serde_json::{Value, json};

pub const LIBRARY_PAGE_ID: &str = "gora:lib";

#[derive(Clone, Debug)]
pub struct PluginExport {
    /// The file in the REST shape.
    pub file: Value,
    pub variables: Option<Value>,
    /// `key -> {file?, mimeType?, base64?, width?, height?}`
    pub images: Obj,
    pub renders: Obj,
    pub file_key: Option<String>,
    pub exported_at: Option<String>,
    pub warnings: Vec<String>,
    pub used_components: usize,
}

fn shift_box(b: Option<&mut Value>, dx: f64, dy: f64) {
    let Some(Value::Object(b)) = b else { return };
    if let (Some(x), Some(y)) = (b.get("x").and_then(Value::as_f64), b.get("y").and_then(Value::as_f64)) {
        b.insert("x".into(), Value::from(x + dx));
        b.insert("y".into(), Value::from(y + dy));
    }
}

/// Moves a subtree by (dx, dy) in page space; the relative transform of the root follows.
fn shift_tree(n: &mut Obj, dx: f64, dy: f64, is_root: bool, depth: usize) {
    if depth > 200 {
        return;
    }
    shift_box(n.get_mut("absoluteBoundingBox"), dx, dy);
    shift_box(n.get_mut("absoluteRenderBounds"), dx, dy);
    if is_root
        && let Some(Value::Array(t)) = n.get_mut("relativeTransform")
        && t.len() >= 2
        && t[0].is_array()
        && t[1].is_array()
    {
        for (row, d) in t.iter_mut().zip([dx, dy]) {
            let Value::Array(row) = row else { continue };
            if row.len() < 3 {
                row.resize(3, Value::Null);
            }
            let at = to_num(row.get(2));
            row[2] = Value::from(if at.is_nan() { d } else { at + d });
        }
    }
    if let Some(Value::Array(children)) = n.get_mut("children") {
        for c in children {
            if let Value::Object(c) = c {
                shift_tree(c, dx, dy, false, depth + 1);
            }
        }
    }
}

fn take_object(m: &mut Obj, key: &str) -> Option<Obj> {
    match m.get_mut(key) {
        Some(Value::Object(o)) => Some(std::mem::take(o)),
        _ => None,
    }
}

/// A string is parsed first (`JSON.parse`).
pub fn parse_plugin_export_text(text: &str) -> Result<PluginExport, String> {
    parse_plugin_export(parse_json(text)?)
}

pub fn parse_plugin_export(input: Value) -> Result<PluginExport, String> {
    let not_figma = || "This is not a Figma file: there is no `document`".to_string();
    let Value::Object(mut raw) = input else { return Err(not_figma()) };
    let Some(mut document) = take_object(&mut raw, "document") else { return Err(not_figma()) };
    let mut g = take_object(&mut raw, "gora").unwrap_or_default();
    let used: Vec<Obj> = take_object(&mut g, "usedComponents")
        .map(|m| {
            let order: Vec<String> = gora_jsval::js_entries(&m).into_iter().map(|(k, _)| k.clone()).collect();
            let mut m = m;
            order.iter().filter_map(|k| take_object(&mut m, k)).collect()
        })
        .unwrap_or_default();
    let mut components = take_object(&mut raw, "components").unwrap_or_default();
    // the library components are components of this file now
    for n in &used {
        if let Some(id) = n.get("id").and_then(Value::as_str)
            && !components.contains_key(id)
            && !crate::js::is_object_prototype_key(id)
        {
            let meta: Obj = ["key", "name", "description"].iter().filter_map(|&k| Some((k.to_string(), n.get(k)?.clone()))).collect();
            components.insert(id.to_string(), Value::Object(meta));
        }
    }
    let used_components = used.len();
    if used_components > 0
        && let Some(Value::Array(pages)) = document.get_mut("children")
    {
        let mut x = 0.0;
        let clones: Vec<Value> = used
            .into_iter()
            .map(|mut n| {
                let of = |key: &str| n.get("absoluteBoundingBox").and_then(|b| b.get(key)).and_then(Value::as_f64);
                let w = of("width").unwrap_or(100.0);
                let dx = x - of("x").unwrap_or(0.0);
                let dy = -of("y").unwrap_or(0.0);
                shift_tree(&mut n, dx, dy, true, 0);
                x += w + 80.0;
                Value::Object(n)
            })
            .collect();
        // i18n-ignore: the name of a page in the imported document (data, kept in the file like any Figma page name)
        pages.push(json!({"id": LIBRARY_PAGE_ID, "name": "Из библиотек", "type": "CANVAS", "children": clones}));
    }
    let warnings = match g.get("report").and_then(|r| r.get("warnings")) {
        Some(Value::Array(w)) => w.iter().filter_map(Value::as_str).take(50).map(str::to_string).collect(),
        _ => Vec::new(),
    };
    let variables = match g.get("variables") {
        Some(v) if v.get("variableCollections").is_some_and(Value::is_object) && v.get("variables").and_then(Value::as_object).is_some_and(|m| !m.is_empty()) => Some(v.clone()),
        _ => None,
    };
    let mut file = Obj::new();
    for key in ["name", "version"] {
        if let Some(v) = raw.get(key).filter(|v| v.is_string()) {
            file.insert(key.into(), v.clone());
        }
    }
    file.insert("document".into(), Value::Object(document));
    file.insert("components".into(), Value::Object(components));
    for key in ["componentSets", "styles"] {
        file.insert(key.into(), Value::Object(take_object(&mut raw, key).unwrap_or_default()));
    }
    let text = |g: &Obj, key: &str| g.get(key).and_then(Value::as_str).map(str::to_string);
    Ok(PluginExport {
        file: Value::Object(file),
        variables,
        file_key: text(&g, "fileKey"),
        exported_at: text(&g, "exportedAt"),
        images: take_object(&mut g, "images").unwrap_or_default(),
        renders: take_object(&mut g, "renders").unwrap_or_default(),
        warnings,
        used_components,
    })
}

/// The render file key the receiver gave a frame (`1:2` becomes `1-2`).
pub fn render_key_of(node_id: &str) -> String {
    let mut out = String::with_capacity(node_id.len());
    let mut gap = false;
    for c in node_id.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
            gap = false;
        } else if !std::mem::replace(&mut gap, true) {
            out.push('-');
        }
    }
    out
}
