//! `canvas-brand-sync.ts` and `brand-colors.ts`: the brand written into the canvas's `variables.json`, and one colour of the
//! brand set by the owner's hand.
use crate::error::{DesignError, Result};
use crate::lock::with_design_lock;
use crate::parse::serialize_design_file;
use crate::store::{read_design_model, write_atomic, write_design_file};
use crate::keys::FileKind;
use gora_canvas::brand_bridge::{apply_brand_to_variables, hex_to_oklch, role_holders, token_name_of};
use gora_canvas::format::{CANVAS_DIR, limits, serialize_board, serialize_variables};
use gora_canvas::fs_store::{CanvasStore, canvas_dir};
use serde_json::{Map, Value};
use std::path::Path;
use std::sync::LazyLock;

/// Readings of canvases, shared by the whole process.
pub fn canvas_store() -> &'static CanvasStore {
    static STORE: LazyLock<CanvasStore> = LazyLock::new(CanvasStore::new);
    &STORE
}

#[derive(Debug, Clone, PartialEq)]
pub enum BrandSync {
    Synced { variables: usize },
    Not { reason: String },
}

/// Best effort: a project without a canvas is left alone.
pub fn sync_brand_to_canvas(root: &str, brand: Option<&Value>) -> BrandSync {
    let Some(brand) = brand else { return BrandSync::Not { reason: "no brand".into() } };
    match sync(root, brand) {
        Ok(Some(variables)) => BrandSync::Synced { variables },
        Ok(None) => BrandSync::Not { reason: "the project has no canvas yet".into() },
        Err(e) => BrandSync::Not { reason: e.message },
    }
}

fn sync(root: &str, brand: &Value) -> Result<Option<usize>> {
    let Some(variables) = canvas_store().read_variables(Path::new(root))? else { return Ok(None) };
    let next = apply_brand_to_variables(&variables, brand);
    let text = serialize_variables(&next).map_err(DesignError::plain)?;
    if text == serialize_variables(&variables).map_err(DesignError::plain)? {
        return Ok(Some(next.collections.first().map_or(0, |c| c.variables.len())));
    }
    with_design_lock(root, || write_atomic(root, &format!("{CANVAS_DIR}/variables.json"), text.as_bytes(), limits::META_BYTES))?;
    Ok(Some(next.collections.iter().find(|c| c.id == "gora:brand").map_or(0, |c| c.variables.len())))
}

const PALETTE: [&str; 6] = ["bg", "surface", "fg", "muted", "border", "accent"];

pub enum ColorEdit {
    Set { name: String, light: String, dark: String },
    Remove { name: String },
}

fn problem(message: impl Into<String>) -> DesignError {
    DesignError::new("INVALID", message)
}

/// How many places on the canvas are painted with `$name` (`$name/0.5` too).
fn uses_of(root: &str, name: &str) -> Result<usize> {
    if canvas_dir(Path::new(root))?.is_none() {
        return Ok(0);
    }
    let (_, canvas) = canvas_store().read_canvas_shared(Path::new(root))?;
    let (exact, faded) = (format!("\"${name}\""), format!("\"${name}/"));
    let mut n = 0;
    for board in &canvas.doc.boards {
        // the node lines of the board file hold the same strings as `JSON.stringify(nodes)`
        let file = serialize_board(board);
        let text = file.split_once('\n').map_or("", |(_, nodes)| nodes);
        n += text.matches(&exact).count() + text.matches(&faded).count();
    }
    Ok(n)
}

/// Returns the brand as it now is and the colour's name on the canvas.
pub fn edit_brand_color(root: &str, edit: &ColorEdit) -> Result<(Value, String)> {
    with_design_lock(root, || {
        let loaded = read_design_model(root)?;
        let Some(brand) = loaded.brand.as_ref() else { return Err(problem("This project has no brand yet")) };
        let raw_name = match edit {
            ColorEdit::Set { name, .. } | ColorEdit::Remove { name } => name,
        };
        let name = token_name_of(raw_name);
        let is_palette = PALETTE.contains(&name.as_str());
        let mut next = brand.as_object().cloned().unwrap_or_default();
        let mut tokens: Vec<Value> = next.get("tokens").and_then(Value::as_array).cloned().unwrap_or_default();
        let key_of = |t: &Value| token_name_of(t.get("key").and_then(Value::as_str).unwrap_or(""));
        let at = tokens.iter().position(|t| t.get("type").and_then(Value::as_str) == Some("color") && key_of(t) == name);
        match edit {
            ColorEdit::Remove { .. } => {
                if is_palette {
                    return Err(problem("A colour of the palette can be changed, not removed"));
                }
                let used = uses_of(root, &name)?;
                if used > 0 {
                    return Err(problem(format!("${name}: {used}")));
                }
                if let Some(i) = at {
                    tokens.remove(i);
                }
            }
            ColorEdit::Set { light, dark, name: given } => {
                let themes = serde_json::json!({ "light": light.to_lowercase(), "dark": dark.to_lowercase() });
                if is_palette {
                    for (field, value) in [("palette", light), ("paletteDark", dark)] {
                        if let Some(Value::Object(p)) = next.get_mut(field) {
                            p.insert(name.clone(), hex_to_oklch(&value.to_lowercase()).into());
                        }
                    }
                }
                // a token that holds this colour's role wins over the palette on the canvas: it is the one to change
                let holder = (at.is_none() && is_palette)
                    .then(|| role_holders(brand).get(name.as_str()).map(|t| (*t).clone()))
                    .flatten()
                    .and_then(|h| tokens.iter().position(|t| *t == h));
                match holder.or(at) {
                    Some(to) => {
                        let mut t: Map<String, Value> = tokens[to].as_object().cloned().unwrap_or_default();
                        t.shift_remove("value");
                        t.shift_remove("alias");
                        t.insert("themes".into(), themes);
                        tokens[to] = Value::Object(t);
                    }
                    None if !is_palette || !next.contains_key("palette") => {
                        tokens.push(serde_json::json!({ "key": format!("token:color.{given}"), "type": "color", "themes": themes }));
                    }
                    None => {}
                }
            }
        }
        next.insert("tokens".into(), Value::Array(tokens));
        let (text, _) = serialize_design_file(FileKind::Brand, &Value::Object(next))
            .map_err(|r| problem(r.issues.iter().take(2).map(|i| i.message.as_str()).collect::<Vec<_>>().join("; ")))?;
        write_design_file(root, "brand.json", &text, Some(&loaded))?;
        let after = read_design_model(root)?.brand.ok_or_else(|| problem("This project has no brand yet"))?;
        sync_brand_to_canvas(root, Some(&after));
        Ok((after, name))
    })
}

