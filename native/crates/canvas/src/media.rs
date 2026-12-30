//! The `media/...` refs the boards draw.
use crate::model::*;
use indexmap::IndexSet;
use serde_json::{Map, Value};
use std::borrow::Borrow;

/// Every ref once, in the order first met: fills and strokes, instance overrides included.
pub fn media_refs_of<B: Borrow<Board>>(boards: &[B]) -> Vec<String> {
    let mut out: IndexSet<&str> = IndexSet::new();
    for b in boards {
        for n in &b.borrow().nodes {
            for p in n.fills.iter().chain(&n.strokes).flatten() {
                if p.paint_type == PaintType::Image
                    && let Some(r) = p.image_ref.as_deref()
                    && r.starts_with("media/")
                {
                    out.insert(r);
                }
            }
            for o in n.overrides.iter().flat_map(|o| o.values()) {
                override_refs(o, &mut out);
            }
        }
    }
    out.into_iter().map(str::to_string).collect()
}

fn override_refs<'a>(o: &'a Map<String, Value>, out: &mut IndexSet<&'a str>) {
    for key in ["fills", "strokes"] {
        for p in o.get(key).and_then(Value::as_array).into_iter().flatten() {
            if p.get("type").and_then(Value::as_str) == Some("IMAGE")
                && let Some(r) = p.get("imageRef").and_then(Value::as_str)
                && r.starts_with("media/")
            {
                out.insert(r);
            }
        }
    }
}
