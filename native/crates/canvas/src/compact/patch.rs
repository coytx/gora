//! The keys of the scene applied to a node that exists (the `set` action).
use super::expand::pair_of;
use super::keys::*;
use super::token::Tok;
use super::tree::Props;
use super::values::jnum;
use super::*;
use crate::model::{Node, NodeType, SizingMode};
use crate::write::to_value;
use serde_json::{Map, Value, json};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Patch {
    /// Fields to set, by name, in order; `None` removes the field.
    pub patch: IndexMap<String, Option<Value>>,
    pub name: Option<String>,
    pub errors: Vec<String>,
    pub warnings: Vec<SceneIssue>,
}

fn object(v: Option<&Value>) -> Map<String, Value> {
    match v {
        Some(Value::Object(m)) => m.clone(),
        _ => Map::new(),
    }
}

/// `key=value ...` (the scene's keys, a size `120x40`, a position `10,20`, flags, a quoted string = the text) as the fields to set on
/// `current`. No context defaults are added: only what was said changes.
pub fn expand_patch(current: &Node, input: &Props, ctx: &dyn ExpandCtx, parent: Option<SceneParent>) -> Patch {
    let mut out = Patch::default();
    let mut draft = Draft::new();
    let mut loc = Loc { scales: ctx.scales(), ..Loc::default() };
    let text_node = current.node_type == NodeType::Text;
    let mut chars: Option<String> = None;
    let vertical = parent.is_some_and(|p| p.layout == Some(LayoutMode::Vertical));
    for t in input.tokens() {
        match &t {
            Tok::Str(s) => {
                if text_node {
                    chars = Some(s.clone());
                } else {
                    out.name = Some(s.clone());
                }
            }
            Tok::Word(word) => {
                if let Some((w, h)) = pair_of(word, &['x', '×'], true) {
                    draft.insert("w".into(), jnum(w));
                    draft.insert("h".into(), jnum(h));
                    continue;
                }
                if let Some((x, y)) = pair_of(word, &[','], false) {
                    draft.insert("x".into(), jnum(x));
                    draft.insert("y".into(), jnum(y));
                    continue;
                }
                let mut set = |key: &str, value: Value| {
                    draft.insert(key.to_string(), value);
                };
                match word.to_lowercase().as_str() {
                    "row" => set("layoutMode", "HORIZONTAL".into()),
                    "col" | "column" | "stack" => set("layoutMode", "VERTICAL".into()),
                    "wrap" => set("layoutWrap", "WRAP".into()),
                    "abs" => set("layoutPositioning", "ABSOLUTE".into()),
                    "clip" => set("clipsContent", true.into()),
                    "noclip" => set("clipsContent", false.into()),
                    "hide" => set("visible", false.into()),
                    "show" => set("visible", true.into()),
                    "lock" => set("locked", true.into()),
                    "unlock" => set("locked", false.into()),
                    "mask" => {
                        set("isMask", true.into());
                        set("maskType", "ALPHA".into());
                    }
                    "u" | "underline" => set_style(&mut draft, "textDecoration", "UNDERLINE"),
                    "strike" => set_style(&mut draft, "textDecoration", "STRIKETHROUGH"),
                    "italic" | "i" => set_style(&mut draft, "italic", true),
                    "grow" => set(if vertical { "layoutSizingVertical" } else { "layoutSizingHorizontal" }, "FILL".into()),
                    _ => out.errors.push(format!("{word}: not a key=value pair")),
                }
            }
            Tok::Kv(key, value) => {
                let k = key.to_lowercase();
                let done = if k == "n" || k == "name" {
                    out.name = Some(value.clone());
                    Ok(())
                } else if k == "t" && text_node && text_style(value) {
                    apply_key(&mut draft, "ts", value, &mut loc)
                } else if matches!(k.as_str(), "t" | "text" | "characters") {
                    chars = Some(value.clone());
                    Ok(())
                } else {
                    apply_key(&mut draft, key, value, &mut loc)
                };
                if let Err(bad) = done {
                    let hint = bad.hint.filter(|h| !h.is_empty()).map(|h| format!(" ({h})")).unwrap_or_default();
                    out.errors.push(format!("{key}={value}: {}{hint}", bad.message));
                }
            }
        }
    }
    go_actions(&mut loc, ctx, &mut draft);
    let flowing = parent.is_some_and(|p| p.layout.is_some()) && current.layout_positioning != Some(crate::model::Positioning::Absolute);
    let moved = draft.contains_key("x") || draft.contains_key("y");
    out.warnings = loc.warnings.drain(..).map(|(message, hint)| SceneIssue { line: 1, message, hint: hint.filter(|h| !h.is_empty()) }).collect();
    if moved && flowing && !draft.contains_key("layoutPositioning") {
        draft.insert("layoutPositioning".into(), "ABSOLUTE".into());
        out.warnings.push(SceneIssue { line: 1, message: "x,y inside an auto-layout parent: the node is now absolute (abs)".into(), hint: Some("set abs yourself to say it on purpose".into()) });
    }
    let current_style = current.style.as_deref().map(to_value);
    let current_gora = current.gora.as_deref().map(to_value);
    for (k, v) in &draft {
        let value = match k.as_str() {
            "style" => {
                let mut style = object(current_style.as_ref());
                style.extend(object(Some(v)));
                Value::Object(style)
            }
            "gora" => {
                let mut gora = object(current_gora.as_ref());
                gora.extend(object(Some(v)));
                if let Some(said) = v.get("data").filter(|d| crate::js::truthy(d)) {
                    let mut data = object(current_gora.as_ref().and_then(|g| g.get("data")));
                    data.extend(object(Some(said)));
                    gora.insert("data".into(), Value::Object(data));
                }
                Value::Object(gora)
            }
            _ => v.clone(),
        };
        out.patch.insert(k.clone(), Some(value));
    }
    if let Some(chars) = chars {
        out.patch.insert("characters".into(), Some(chars.into()));
        out.patch.insert("characterStyleOverrides".into(), Some(json!([])));
        out.patch.insert("styleOverrideTable".into(), Some(json!({})));
    }
    let loose = |s: Option<SizingMode>| matches!(s, Some(SizingMode::Fill | SizingMode::Hug));
    if draft.contains_key("w") && !draft.contains_key("layoutSizingHorizontal") && loose(current.layout_sizing_horizontal) {
        out.patch.insert("layoutSizingHorizontal".into(), None);
    }
    if draft.contains_key("h") && !draft.contains_key("layoutSizingVertical") && loose(current.layout_sizing_vertical) {
        out.patch.insert("layoutSizingVertical".into(), None);
    }
    if text_node {
        let style = match out.patch.get("style") {
            Some(Some(s)) => object(Some(s)),
            _ => object(current_style.as_ref()),
        };
        let said = draft.get("style").and_then(|s| s.get("textAutoResize")).is_some_and(crate::js::truthy);
        let hugging = style.get("textAutoResize").and_then(Value::as_str) == Some("WIDTH_AND_HEIGHT") && !said;
        let with = |resize: &str| {
            let mut style = style.clone();
            style.insert("textAutoResize".into(), resize.into());
            Some(Value::Object(style))
        };
        if draft.contains_key("w") && hugging {
            out.patch.insert("style".into(), with(if draft.contains_key("h") { "NONE" } else { "HEIGHT" }));
        }
        if draft.get("layoutSizingHorizontal").and_then(Value::as_str) == Some("FILL") && hugging {
            out.patch.insert("style".into(), with("HEIGHT"));
        }
    }
    out
}
