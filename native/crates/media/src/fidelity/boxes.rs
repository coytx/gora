//! Figma's boxes of a frame against the boxes the page laid out.
use crate::node::to_number;
use gora_canvas::geometry::Rect;
use gora_canvas::js;
use indexmap::IndexMap;
use serde_json::Value;

const TOLERANCE: f64 = 1.5;
const DEPTH: usize = 200;

/// A box relative to the frame; a side Figma did not give is NaN and never counts as different.
pub type FigmaBox = Rect;

#[derive(Clone, Debug, PartialEq)]
pub struct WorstBox {
    pub id: String,
    pub name: String,
    pub dx: f64,
    pub dy: f64,
    pub dw: f64,
    pub dh: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BoxDiff {
    pub compared: usize,
    pub bad: usize,
    /// Share of the compared nodes within the tolerance, 0..1.
    pub matched: f64,
    pub worst: Vec<WorstBox>,
}

fn truthy<'v>(v: &'v Value, key: &str) -> Option<&'v Value> {
    v.get(key).filter(|v| js::truthy(v))
}

/// A node that is rotated or flipped has a box of its turned shape: not comparable with the box Gora lays out.
fn turned(n: &Value) -> bool {
    let Some(tf) = truthy(n, "relativeTransform") else { return false };
    let skew = |row: usize, column: usize| tf.get(row).and_then(|r| r.get(column)).filter(|v| !v.is_null()).map_or(0.0, |v| to_number(Some(v)));
    skew(0, 1).abs() > 1e-6 || skew(1, 0).abs() > 1e-6
}

fn walk(n: &Value, origin: (f64, f64), depth: usize, out: &mut IndexMap<String, FigmaBox>) {
    if depth > DEPTH || !js::truthy(n) {
        return;
    }
    if let Some(b) = truthy(n, "absoluteBoundingBox")
        && n.get("visible") != Some(&Value::Bool(false))
        && !turned(n)
        && let Some(id) = n.get("id").and_then(Value::as_str)
        // assigning to it sets no property in JavaScript
        && id != "__proto__"
    {
        let at = |key: &str| to_number(b.get(key));
        out.insert(id.to_string(), Rect { x: at("x") - origin.0, y: at("y") - origin.1, w: at("width"), h: at("height") });
    }
    for child in n.get("children").and_then(Value::as_array).into_iter().flatten() {
        walk(child, origin, depth + 1, out);
    }
}

/// Frame-relative boxes of the nodes of a Figma frame (by node id) from the REST tree.
pub fn figma_boxes(frame: &Value) -> IndexMap<String, FigmaBox> {
    let mut out = IndexMap::new();
    let Some(root) = truthy(frame, "absoluteBoundingBox") else { return out };
    walk(frame, (to_number(root.get("x")), to_number(root.get("y"))), 0, &mut out);
    out
}

fn worst_side(d: &WorstBox) -> f64 {
    js::max_of([d.dx, d.dy, d.dw, d.dh].map(f64::abs))
}

pub fn compare_boxes(gora: &IndexMap<String, Rect>, figma: &IndexMap<String, FigmaBox>, names: &IndexMap<String, String>) -> BoxDiff {
    let (mut compared, mut bad) = (0, 0);
    let mut diffs: Vec<WorstBox> = Vec::new();
    for (id, f) in crate::node::entries(figma) {
        let Some(g) = gora.get(id) else { continue };
        compared += 1;
        let [dx, dy, dw, dh] = [g.x - f.x, g.y - f.y, g.w - f.w, g.h - f.h];
        if js::max_of([dx, dy, dw, dh].map(f64::abs)) > TOLERANCE {
            bad += 1;
            let tenth = |v: f64| js::round(v * 10.0) / 10.0;
            diffs.push(WorstBox { id: id.clone(), name: names.get(id).unwrap_or(id).clone(), dx: tenth(dx), dy: tenth(dy), dw: tenth(dw), dh: tenth(dh) });
        }
    }
    js::sort_by(&mut diffs, |a, b| js::by_number(worst_side(b), worst_side(a)));
    diffs.truncate(6);
    BoxDiff { compared, bad, matched: if compared > 0 { 1.0 - bad as f64 / compared as f64 } else { 1.0 }, worst: diffs }
}
