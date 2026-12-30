//! The drawing of a map (or of a schema): its boxes and lines stay here, JavaScript sends them once per drawing and then asks
//! for layouts and routes by node number. Nodes are numbered as a walk of the tree meets them: a node, then its members.
//! Answers are flat `f64` arrays (see `js/index.mjs`, which turns them back into the maps the TypeScript returned).
use std::collections::{HashMap, HashSet};

use gora_graph::flow::{self, FlowOptions, Step, Templates};
use gora_graph::geom::{LayoutResult, Rect, SpecEdge, SpecNode};
use gora_graph::grid::{self, GridNode};
use gora_graph::layout;
use gora_graph::route::{self, RouteOptions, RouteRequest};
use gora_graph::sequence::{self, Actor, SeqItem};
use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

use crate::js_error;

#[derive(Deserialize, Default)]
struct Lines {
    nodes: Vec<SpecNode>,
    edges: Vec<SpecEdge>,
}

#[derive(Deserialize)]
struct Grid {
    nodes: Vec<GridNode>,
}

/// The last layout, as routing needs it.
#[derive(Default)]
struct Laid {
    /// Node ids by number.
    ids: Vec<String>,
    rects: IndexMap<String, Rect>,
    containers: IndexSet<String>,
}

#[derive(Default)]
#[wasm_bindgen]
pub struct Graph {
    lines: Lines,
    grid: Vec<GridNode>,
    laid: Laid,
    flow: (Vec<Step>, Templates),
    sequence: (Vec<Actor>, Vec<SeqItem>),
}

/// What [`Laid`] is made of: the two kinds of spec node.
trait Tree: Sized {
    fn id(&self) -> &str;
    fn members(&self) -> &[Self];
}

impl Tree for SpecNode {
    fn id(&self) -> &str {
        &self.id
    }
    fn members(&self) -> &[Self] {
        self.kids()
    }
}

impl Tree for GridNode {
    fn id(&self) -> &str {
        &self.id
    }
    fn members(&self) -> &[Self] {
        self.children.as_deref().unwrap_or_default()
    }
}

fn number<'a, T: Tree>(nodes: &'a [T], out: &mut Vec<&'a str>) {
    for n in nodes {
        out.push(n.id());
        number(n.members(), out);
    }
}

/// `absoluteRects`: members are relative to their container in a result.
fn absolute<T: Tree>(nodes: &[T], result: &LayoutResult, origin: (f64, f64), laid: &mut Laid) {
    for n in nodes {
        let Some(r) = result.nodes.get(n.id()) else { continue };
        let abs = Rect { x: origin.0 + r.x, y: origin.1 + r.y, w: r.w, h: r.h };
        laid.rects.insert(n.id().to_owned(), abs);
        if !n.members().is_empty() {
            laid.containers.insert(n.id().to_owned());
            absolute(n.members(), result, (abs.x, abs.y), laid);
        }
    }
}

/// `[n, (node, x, y, w, h)*, m, (edge, hasLabel, lx, ly, lw, lh, points, (x, y)*)*]`
fn encode(result: &LayoutResult, ids: &[&str], edges: &[SpecEdge]) -> Vec<f64> {
    let mut node_at: HashMap<&str, usize> = HashMap::with_capacity(ids.len());
    for (i, id) in ids.iter().enumerate() {
        node_at.entry(id).or_insert(i);
    }
    let mut edge_at: HashMap<&str, usize> = HashMap::with_capacity(edges.len());
    for (i, e) in edges.iter().enumerate() {
        edge_at.entry(&e.id).or_insert(i);
    }
    let points: usize = result.edges.values().map(|e| e.points.len()).sum();
    let mut out = Vec::with_capacity(2 + result.nodes.len() * 5 + result.edges.len() * 7 + points * 2);
    out.push(0.0);
    let mut count = 0.0;
    for (id, r) in &result.nodes {
        let Some(&i) = node_at.get(id.as_str()) else { continue };
        out.extend([i as f64, r.x, r.y, r.w, r.h]);
        count += 1.0;
    }
    out[0] = count;
    let at = out.len();
    out.push(0.0);
    let mut count = 0.0;
    for (id, e) in &result.edges {
        let Some(&i) = edge_at.get(id.as_str()) else { continue };
        let l = e.label.unwrap_or(Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
        out.extend([i as f64, f64::from(u8::from(e.label.is_some())), l.x, l.y, l.w, l.h, e.points.len() as f64]);
        for p in &e.points {
            out.extend([p.x, p.y]);
        }
        count += 1.0;
    }
    out[at] = count;
    out
}

fn keep<T: Tree>(laid: &mut Laid, nodes: &[T], ids: &[&str], result: &LayoutResult) {
    laid.ids = ids.iter().map(|&s| s.to_owned()).collect();
    laid.rects.clear();
    laid.containers.clear();
    absolute(nodes, result, (0.0, 0.0), laid);
}

impl Graph {
    pub fn load_lines(&mut self, json: &str) -> Result<(), serde_json::Error> {
        self.lines = serde_json::from_str(json)?;
        Ok(())
    }

    pub fn load_grid(&mut self, json: &str) -> Result<(), serde_json::Error> {
        self.grid = serde_json::from_str::<Grid>(json)?.nodes;
        Ok(())
    }

    pub fn lay_lines(&mut self, aspect: Option<f64>) -> Result<Vec<f64>, gora_graph::Error> {
        let result = layout::layout_structure(&self.lines.nodes, &self.lines.edges, aspect)?;
        let mut ids = Vec::new();
        number(&self.lines.nodes, &mut ids);
        keep(&mut self.laid, &self.lines.nodes, &ids, &result);
        Ok(encode(&result, &ids, &self.lines.edges))
    }

    pub fn lay_grid(&mut self, width: f64, height: f64) -> Vec<f64> {
        let result = grid::layout_grid(&self.grid, width, height);
        let mut ids = Vec::new();
        number(&self.grid, &mut ids);
        keep(&mut self.laid, &self.grid, &ids, &result);
        encode(&result, &ids, &[])
    }

    /// Boxes the window holds itself, in the place of the last layout's: node `i` of them is `ids[i]` at `boxes[4i..]`.
    pub fn load_boxes(&mut self, ids: Vec<String>, boxes: &[f64], containers: &[u32]) {
        self.laid.containers = containers.iter().filter_map(|&n| ids.get(n as usize).cloned()).collect();
        self.laid.rects = ids.iter().cloned().zip(boxes.as_chunks().0.iter().map(|&[x, y, w, h]: &[f64; 4]| Rect { x, y, w, h })).collect();
        self.laid.ids = ids;
    }

    /// `requests` are (from, to) node numbers. The answer: `[routes, (request, points, (x, y)*)*]` in the order the
    /// TypeScript's `Map` has them.
    pub fn routes(&self, requests: &[u32], options: RouteOptions) -> Result<Vec<f64>, gora_graph::Error> {
        let id = |n: u32| self.laid.ids.get(n as usize).cloned();
        let wanted: Vec<RouteRequest> = requests
            .as_chunks()
            .0
            .iter()
            .enumerate()
            .filter_map(|(i, &[from, to]): (usize, &[u32; 2])| Some(RouteRequest { id: i.to_string(), from: id(from)?, to: id(to)? }))
            .collect();
        let routes = route::route_around(&self.laid.rects, &self.laid.containers, &wanted, options)?;
        let mut out = vec![routes.len() as f64];
        for (request, points) in &routes {
            // the ids are the numbers written above
            out.push(request.parse().unwrap_or(f64::NAN));
            out.push(points.len() as f64);
            for p in points {
                out.extend([p.x, p.y]);
            }
        }
        Ok(out)
    }
}

/// JSON for `JSON.parse`: how a number is spelled does not change what it reads as.
fn write<T: Serialize>(value: &T) -> Result<String, JsError> {
    serde_json::to_string(value).map_err(js_error)
}

#[wasm_bindgen]
impl Graph {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Graph {
        Graph::default()
    }

    /// `{nodes, edges}` of a drawing with lines; the labels carry the sizes JavaScript measured.
    #[wasm_bindgen(js_name = setLines)]
    pub fn set_lines(&mut self, json: &str) -> Result<(), JsError> {
        self.load_lines(json).map_err(js_error)
    }

    /// `{nodes}` of a grid: boxes with their bands.
    #[wasm_bindgen(js_name = setGrid)]
    pub fn set_grid(&mut self, json: &str) -> Result<(), JsError> {
        self.load_grid(json).map_err(js_error)
    }

    #[wasm_bindgen(js_name = layoutStructure)]
    pub fn layout_structure(&mut self, aspect: Option<f64>) -> Result<Vec<f64>, JsError> {
        self.lay_lines(aspect).map_err(js_error)
    }

    #[wasm_bindgen(js_name = layoutGrid)]
    pub fn layout_grid(&mut self, width: f64, height: f64) -> Vec<f64> {
        self.lay_grid(width, height)
    }

    /// Absolute x, y, w, h per node, for `route` over boxes that are not the last layout's.
    #[wasm_bindgen(js_name = setBoxes)]
    pub fn set_boxes(&mut self, ids: Vec<String>, boxes: &[f64], containers: &[u32]) {
        self.load_boxes(ids, boxes, containers);
    }

    /// Lines over the last layout or the boxes set since. A street width left out is the router's own.
    pub fn route(&self, requests: &[u32], street_x: Option<f64>, street_y: Option<f64>, apart: bool) -> Result<Vec<f64>, JsError> {
        self.routes(requests, RouteOptions { street_x, street_y, apart }).map_err(js_error)
    }

    /// The steps of a request flow and the translated templates its labels are made of.
    #[wasm_bindgen(js_name = setFlow)]
    pub fn set_flow(&mut self, steps: &str, strings: &str) -> Result<(), JsError> {
        self.flow = (serde_json::from_str(steps).map_err(js_error)?, serde_json::from_str(strings).map_err(js_error)?);
        Ok(())
    }

    /// The `FlowLayout` as JSON.
    #[wasm_bindgen(js_name = layoutFlow)]
    pub fn layout_flow(&self, expanded: Vec<String>, collapsed: Vec<String>) -> Result<String, JsError> {
        let set = |list: Vec<String>| list.into_iter().collect::<HashSet<String>>();
        let opts = FlowOptions { expanded: set(expanded), collapsed: set(collapsed) };
        write(&flow::layout_flow(&self.flow.0, &self.flow.1, &opts))
    }

    #[wasm_bindgen(js_name = setSequence)]
    pub fn set_sequence(&mut self, actors: &str, items: &str) -> Result<(), JsError> {
        self.sequence = (serde_json::from_str(actors).map_err(js_error)?, serde_json::from_str(items).map_err(js_error)?);
        Ok(())
    }

    /// The `SeqLayout` as JSON.
    #[wasm_bindgen(js_name = layoutSequence)]
    pub fn layout_sequence(&self, width: f64) -> Result<String, JsError> {
        write(&sequence::layout_sequence(&self.sequence.0, &self.sequence.1, width))
    }
}
