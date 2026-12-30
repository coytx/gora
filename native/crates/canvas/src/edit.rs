//! Edits of a board: move, resize, set a field, text, fill. A node that is not in the file (a child an instance draws from its
//! component, id `I<instance>;<id>`) is edited through `overrides` of the instance.
//!
//! Each function returns whether the board changed; an unchanged board is left untouched.
use crate::model::*;
use crate::write::to_value;
use serde_json::Value;

/// The top instance a virtual id belongs to and the key inside it: `I12:3;4:5;6:7` is instance `12:3`, key `4:5;6:7`.
pub fn split_virtual_id(id: &str) -> Option<(&str, &str)> {
    let rest = id.strip_prefix('I')?;
    rest.split_once(';')
}

/// Sets fields of a node, or of the override at its key for a virtual id. `None` removes a field; an invalid value is dropped.
pub fn set_fields(board: &mut Board, id: &str, patch: &[(Field, Option<Value>)]) -> bool {
    let values = patch
        .iter()
        .filter(|(field, _)| *field != Field::Ext)
        .filter_map(|(field, value)| match value {
            None => Some((*field, None)),
            Some(v) => parse_field(*field, v).ok().map(|v| (*field, Some(v))),
        })
        .collect();
    set_values(board, id, values)
}

/// `set_fields` for values that already passed their schema.
pub fn set_values(board: &mut Board, id: &str, values: Vec<(Field, Option<FieldValue>)>) -> bool {
    if values.is_empty() {
        return false;
    }
    let virtual_id = split_virtual_id(id);
    let target = virtual_id.map_or(id, |v| v.0);
    let mut changed = false;
    for n in board.nodes.iter_mut().filter(|n| n.id == target) {
        changed = true;
        if let Some((_, key)) = virtual_id {
            let entry = n.overrides.get_or_insert_default().entry(key.to_string()).or_default();
            for (field, value) in &values {
                if let Some(v) = value {
                    entry.insert(field.name().to_string(), v.to_value());
                }
            }
        } else {
            for (field, value) in &values {
                match value {
                    Some(v) => n.set(v.clone()),
                    None => n.unset(*field),
                }
            }
        }
    }
    changed
}

pub fn move_node(board: &mut Board, id: &str, x: f64, y: f64) -> bool {
    set_fields(board, id, &[(Field::X, Some(x.into())), (Field::Y, Some(y.into()))])
}

pub fn resize_node(board: &mut Board, id: &str, x: f64, y: f64, w: f64, h: f64) -> bool {
    set_fields(board, id, &[(Field::X, Some(x.into())), (Field::Y, Some(y.into())), (Field::W, Some(w.into())), (Field::H, Some(h.into()))])
}

/// Text of a TEXT node; runs are reset to one run of the base style.
pub fn set_text(board: &mut Board, id: &str, characters: &str) -> bool {
    set_fields(board, id, &[
        (Field::Characters, Some(characters.into())),
        (Field::CharacterStyleOverrides, Some(Value::Array(Vec::new()))),
        (Field::StyleOverrideTable, Some(Value::Object(Default::default()))),
    ])
}

/// The fill drawn on top: the last visible SOLID one (Figma lists the bottom paint first), else the last SOLID.
pub fn top_solid_index(fills: &[Paint]) -> Option<usize> {
    fills.iter().rposition(|p| p.paint_type == PaintType::Solid && p.visible != Some(false)).or_else(|| fills.iter().rposition(|p| p.paint_type == PaintType::Solid))
}

fn hex_of_length(s: &str, digits: usize) -> bool {
    s.strip_prefix('#').is_some_and(|d| d.len() == digits && d.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Replaces the colour of the top SOLID fill (or adds one). The paint keeps its opacity, blend mode and the alpha of `#rrggbbaa`.
/// `current` is the fills as they are drawn: an instance's child is not in the file.
pub fn set_solid_fill(board: &mut Board, id: &str, color: &str, current: Option<&[Paint]>) -> bool {
    let node_fills = board.node(id).and_then(|n| n.fills.as_deref());
    let base = current.or(node_fills).unwrap_or_default();
    let top = top_solid_index(base);
    let mut fills: Vec<Value> = base.iter().map(to_value).collect();
    match top {
        Some(i) => {
            let alpha = match base[i].color.as_deref() {
                Some(old) if hex_of_length(old, 8) && hex_of_length(color, 6) => &old[7..],
                _ => "",
            };
            if let Some(paint) = fills[i].as_object_mut() {
                paint.insert("color".into(), format!("{color}{alpha}").into());
            }
        }
        None => fills.push(serde_json::json!({ "type": "SOLID", "color": color })),
    }
    set_fields(board, id, &[(Field::Fills, Some(Value::Array(fills)))])
}
