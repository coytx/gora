//! The difference between an expanded instance and its component: the `overrides` the instance keeps instead of its children.
use super::fnode::{self, Obj, get, list, str_of, string_of, truthy};
use super::import::MAX_IMPORT_DEPTH;
use super::paint::{Names, prepare_paint, prepare_text_styles};
use crate::json;
use crate::model::{Field, parse_field};
use crate::transform::parse_transform;
use indexmap::IndexMap;
use serde_json::Value;
use std::collections::HashMap;

/// A node's registry fields as plain parsed values (what a board file would hold), for comparing.
fn norm(f: &Value, names: &mut Names, image_refs: &mut Vec<String>) -> Obj {
    let mut o = Obj::new();
    let transform = get(f, "relativeTransform").and_then(parse_transform);
    if let Some(size) = get(f, "size").filter(|s| truthy(Some(s))) {
        for (key, from) in [("w", "x"), ("h", "y")] {
            if let Some(v) = get(size, from) {
                o.insert(key.into(), v.clone());
            }
        }
    }
    if let Some(t) = transform {
        o.insert("x".into(), Value::from(t[0][2]));
        o.insert("y".into(), Value::from(t[1][2]));
    }
    for &field in Field::ALL {
        if matches!(field, Field::X | Field::Y | Field::W | Field::H | Field::Gora | Field::Ext | Field::Interactions | Field::Overrides | Field::ComponentId) {
            continue;
        }
        let key = field.name();
        let Some(v) = get(f, key) else { continue };
        let prepared = match field {
            // paints of the comparison are not downloads of the import
            Field::Fills | Field::Strokes => fnode::map_list(Some(v), "v").and_then(|items| {
                let mut thrown_away = Vec::new();
                items.iter().enumerate().map(|(i, p)| prepare_paint(p, names, &mut thrown_away, None, None, i)).collect::<Result<Vec<_>, _>>().map(Value::Array)
            }),
            Field::Style => prepare_text_styles(false, v, names, image_refs),
            Field::StyleOverrideTable => prepare_text_styles(true, v, names, image_refs),
            _ => Ok(v.clone()),
        };
        let Ok(prepared) = prepared else { continue };
        if let Ok(parsed) = parse_field(field, &prepared) {
            o.insert(key.into(), parsed.to_value());
        }
    }
    o.insert("visible".into(), Value::Bool(get(f, "visible") != Some(&Value::Bool(false))));
    let opacity = get(f, "opacity").filter(|v| v.is_number()).cloned().unwrap_or_else(|| Value::from(1));
    o.insert("opacity".into(), opacity);
    o
}

fn field_diff(mut a: Obj, b: &Obj, parent_flow: bool) -> Obj {
    a = a.into_iter().filter(|(k, v)| !(parent_flow && matches!(k.as_str(), "x" | "y" | "w" | "h")) && b.get(k).is_none_or(|other| json::stringify(v) != json::stringify(other))).collect();
    a
}

/// The descendants of a component by id.
fn index_children<'a>(n: &'a Value, into: &mut HashMap<String, &'a Value>, depth: usize) {
    if depth > MAX_IMPORT_DEPTH {
        return;
    }
    for c in list(get(n, "children")) {
        if !fnode::is_object(c) {
            continue;
        }
        into.insert(string_of(get(c, "id")), c);
        index_children(c, into, depth + 1);
    }
}

fn has_flow(n: &Value) -> bool {
    matches!(str_of(get(n, "layoutMode")), Some("HORIZONTAL" | "VERTICAL" | "GRID"))
}

pub(super) struct Diff<'a, 'n> {
    components: &'a HashMap<String, &'a Value>,
    names: &'n mut Names,
    image_refs: &'n mut Vec<String>,
    prefix: String,
    /// The descendants of the instance's component, and of the nested components the keys lead through.
    own: HashMap<String, &'a Value>,
    nested: HashMap<String, HashMap<String, &'a Value>>,
    out: IndexMap<String, Obj>,
}

impl<'a, 'n> Diff<'a, 'n> {
    /// The node of the component that a key of the instance (`5:13`, nested `5:13;7:2`) stands for.
    fn find(&mut self, key: &str) -> Option<&'a Value> {
        let mut segments = key.split(';');
        let mut cur = *self.own.get(segments.next()?)?;
        for segment in segments {
            let id = string_of(get(cur, "componentId"));
            let sub = *self.components.get(&id)?;
            let children = self.nested.entry(id).or_insert_with(|| {
                let mut m = HashMap::new();
                index_children(sub, &mut m, 0);
                m
            });
            cur = *children.get(segment)?;
        }
        Some(cur)
    }

    fn walk(&mut self, n: &'a Value, parent_flow: bool, depth: usize) {
        if depth > MAX_IMPORT_DEPTH {
            return;
        }
        for c in list(get(n, "children")) {
            if !fnode::is_object(c) {
                continue;
            }
            let id = string_of(get(c, "id"));
            if let Some(key) = id.strip_prefix(&self.prefix)
                && let Some(original) = self.find(key)
            {
                let mine = norm(c, self.names, self.image_refs);
                let theirs = norm(original, self.names, self.image_refs);
                let d = field_diff(mine, &theirs, parent_flow);
                if !d.is_empty() && key != "__proto__" {
                    self.out.insert(key.to_string(), d);
                }
            }
            self.walk(c, has_flow(c), depth + 1);
        }
    }
}

pub(super) fn diff_instance<'a>(instance: &'a Value, component: &'a Value, components: &'a HashMap<String, &'a Value>, names: &mut Names, image_refs: &mut Vec<String>) -> IndexMap<String, Obj> {
    let mut own = HashMap::new();
    index_children(component, &mut own, 0);
    let prefix = format!("I{};", string_of(get(instance, "id")));
    let mut diff = Diff { components, names, image_refs, prefix, own, nested: HashMap::new(), out: IndexMap::new() };
    diff.walk(instance, has_flow(instance), 0);
    diff.out
}
