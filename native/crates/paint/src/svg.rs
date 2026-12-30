//! The inline `<svg>` of a board: vectors and icons. Shapes and paints are resolved once; painting is in `paint::svg`.
use crate::css::paint::Matrix;
use crate::css::value::{Rgba, color, number, split};
use gora_canvas::render::{Child, RNode};
use skia_safe::{Path, PathBuilder, PathFillType, RRect, Rect};
use std::collections::HashMap;
use svgtypes::{SimplePathSegment, SimplifyingPathParser, TransformListParser, TransformListToken};

const MAX_ICON_BYTES: usize = 200_000;
const MAX_NODES: usize = 50_000;

/// An element with its attributes, whether it came from the tree or from the markup of an icon.
#[derive(Debug, Default)]
pub struct Xml {
    pub tag: String,
    pub attrs: Vec<(String, String)>,
    pub kids: Vec<Xml>,
}

impl Xml {
    pub fn of(node: &RNode) -> Xml {
        fn walk(node: &RNode, depth: usize) -> Xml {
            let (attrs, _) = gora_canvas::render::safe_parts(node);
            let mut out = Xml { tag: node.tag.as_str().to_string(), attrs: attrs.into_iter().map(|(k, v)| (k.to_string(), v.into_owned())).collect(), kids: Vec::new() };
            if depth < 32 {
                if let Some(html) = node.html {
                    out.kids = markup(html);
                } else {
                    out.kids = node.children.iter().flatten().filter_map(|c| match c {
                        Child::Node(n) => Some(walk(n, depth + 1)),
                        Child::Text(_) => None,
                    }).collect();
                }
            }
            out
        }
        walk(node, 0)
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.attrs.iter().find(|a| a.0 == name).map(|a| a.1.as_str())
    }

    fn num(&self, name: &str) -> Option<f32> {
        self.get(name).and_then(|v| number(v.strip_suffix("px").unwrap_or(v)))
    }
}

fn markup(inner: &str) -> Vec<Xml> {
    if inner.len() > MAX_ICON_BYTES {
        return Vec::new();
    }
    let text = format!("<svg>{inner}</svg>");
    let Ok(doc) = roxmltree::Document::parse(&text) else { return Vec::new() };
    fn walk(n: roxmltree::Node, depth: usize) -> Xml {
        Xml {
            tag: n.tag_name().name().to_string(),
            attrs: n.attributes().map(|a| (a.name().to_string(), a.value().to_string())).collect(),
            kids: if depth < 32 { n.children().filter(roxmltree::Node::is_element).map(|c| walk(c, depth + 1)).collect() } else { Vec::new() },
        }
    }
    doc.root_element().children().filter(roxmltree::Node::is_element).map(|c| walk(c, 0)).collect()
}

#[derive(Clone, Debug, PartialEq)]
pub enum Fill {
    None,
    Color(Rgba),
    Gradient(String),
}

#[derive(Clone, Debug)]
pub struct Presentation {
    pub fill: Fill,
    pub stroke: Fill,
    pub even_odd: bool,
    pub width: f32,
    /// 0 butt, 1 round, 2 square
    pub cap: u8,
    /// 0 miter, 1 round, 2 bevel
    pub join: u8,
    pub dash: Vec<f32>,
}

#[derive(Debug)]
pub struct SvgNode {
    pub transform: Matrix,
    pub opacity: f32,
    pub presentation: Presentation,
    pub path: Option<Path>,
    pub kids: Vec<SvgNode>,
}

#[derive(Debug)]
pub struct SvgGradient {
    /// (x1, y1, x2, y2) of a linear gradient, else (cx, cy, r, 0) of a radial one.
    pub linear: bool,
    pub at: [f32; 4],
    pub transform: Matrix,
    pub stops: Vec<(f32, Rgba)>,
}

#[derive(Debug)]
pub struct Svg {
    pub view_box: Option<[f32; 4]>,
    pub width: f32,
    pub height: f32,
    pub root: SvgNode,
    pub gradients: HashMap<String, SvgGradient>,
    pub unsupported: Vec<String>,
}

struct Builder {
    gradients: HashMap<String, SvgGradient>,
    unsupported: Vec<String>,
    current: Rgba,
    nodes: usize,
}

fn transform_list(v: &str) -> Option<Matrix> {
    let mut m = Matrix::IDENTITY;
    for t in TransformListParser::from(v) {
        let step = match t.ok()? {
            TransformListToken::Matrix { a, b, c, d, e, f } => Matrix([a as f32, b as f32, c as f32, d as f32, e as f32, f as f32]),
            TransformListToken::Translate { tx, ty } => Matrix::translate(tx as f32, ty as f32),
            TransformListToken::Scale { sx, sy } => Matrix::scale(sx as f32, sy as f32),
            TransformListToken::Rotate { angle } => {
                let (s, c) = (angle as f32).to_radians().sin_cos();
                Matrix([c, s, -s, c, 0.0, 0.0])
            }
            TransformListToken::SkewX { angle } => Matrix([1.0, 0.0, (angle as f32).to_radians().tan(), 1.0, 0.0, 0.0]),
            TransformListToken::SkewY { angle } => Matrix([1.0, (angle as f32).to_radians().tan(), 0.0, 1.0, 0.0, 0.0]),
        };
        m = m.then(step);
    }
    Some(m)
}

/// A path drawn up to its first error, as a browser draws it.
pub fn path_data(d: &str, even_odd: bool) -> Path {
    let mut p = PathBuilder::new();
    p.set_fill_type(if even_odd { PathFillType::EvenOdd } else { PathFillType::Winding });
    for segment in SimplifyingPathParser::from(d) {
        let Ok(segment) = segment else { break };
        match segment {
            SimplePathSegment::MoveTo { x, y } => {
                p.move_to((x as f32, y as f32));
            }
            SimplePathSegment::LineTo { x, y } => {
                p.line_to((x as f32, y as f32));
            }
            SimplePathSegment::Quadratic { x1, y1, x, y } => {
                p.quad_to((x1 as f32, y1 as f32), (x as f32, y as f32));
            }
            SimplePathSegment::CurveTo { x1, y1, x2, y2, x, y } => {
                p.cubic_to((x1 as f32, y1 as f32), (x2 as f32, y2 as f32), (x as f32, y as f32));
            }
            SimplePathSegment::ClosePath => {
                p.close();
            }
        }
    }
    p.detach()
}

impl Builder {
    fn fill(&self, v: &str, fallback: Fill) -> Fill {
        match v {
            "none" => Fill::None,
            "currentColor" => Fill::Color(self.current),
            v => {
                if let Some(id) = v.strip_prefix("url(#").and_then(|r| r.strip_suffix(')')) {
                    Fill::Gradient(id.to_string())
                } else {
                    color(v).map_or(fallback, Fill::Color)
                }
            }
        }
    }

    fn gradient(&mut self, x: &Xml) {
        let Some(id) = x.get("id") else { return };
        let linear = x.tag == "linearGradient";
        let at = if linear {
            [x.num("x1").unwrap_or(0.0), x.num("y1").unwrap_or(0.0), x.num("x2").unwrap_or(1.0), x.num("y2").unwrap_or(0.0)]
        } else {
            [x.num("cx").unwrap_or(0.5), x.num("cy").unwrap_or(0.5), x.num("r").unwrap_or(0.5), 0.0]
        };
        if x.get("gradientUnits") != Some("userSpaceOnUse") {
            self.unsupported.push("svg gradient in objectBoundingBox units".into());
        }
        let stops = x
            .kids
            .iter()
            .filter(|k| k.tag == "stop")
            .filter_map(|k| Some((k.get("offset").and_then(number).unwrap_or(0.0).clamp(0.0, 1.0), k.get("stop-color").and_then(color)?)))
            .collect();
        let transform = x.get("gradientTransform").and_then(transform_list).unwrap_or(Matrix::IDENTITY);
        self.gradients.insert(id.to_string(), SvgGradient { linear, at, transform, stops });
    }

    fn node(&mut self, x: &Xml, inherited: &Presentation, depth: usize) -> SvgNode {
        self.nodes += 1;
        let mut p = inherited.clone();
        if let Some(v) = x.get("fill") {
            p.fill = self.fill(v, p.fill.clone());
        }
        if let Some(v) = x.get("stroke") {
            p.stroke = self.fill(v, p.stroke.clone());
        }
        if let Some(v) = x.get("fill-rule") {
            p.even_odd = v == "evenodd";
        }
        if let Some(v) = x.num("stroke-width") {
            p.width = v.max(0.0);
        }
        if let Some(v) = x.get("stroke-linecap") {
            p.cap = match v {
                "round" => 1,
                "square" => 2,
                _ => 0,
            };
        }
        if let Some(v) = x.get("stroke-linejoin") {
            p.join = match v {
                "round" => 1,
                "bevel" => 2,
                _ => 0,
            };
        }
        if let Some(v) = x.get("stroke-dasharray") {
            p.dash = split(&v.replace(',', " "), ' ').iter().filter_map(|n| number(n)).filter(|n| *n >= 0.0).collect();
        }
        let n = |name: &str| x.num(name).unwrap_or(0.0);
        let path = match x.tag.as_str() {
            "path" => x.get("d").map(|d| path_data(d, p.even_odd)),
            "circle" => (n("r") > 0.0).then(|| Path::circle((n("cx"), n("cy")), n("r"), None)),
            "ellipse" => (n("rx") > 0.0 && n("ry") > 0.0).then(|| Path::oval(Rect::from_xywh(n("cx") - n("rx"), n("cy") - n("ry"), n("rx") * 2.0, n("ry") * 2.0), None)),
            "rect" => (n("width") > 0.0 && n("height") > 0.0).then(|| {
                let r = Rect::from_xywh(n("x"), n("y"), n("width"), n("height"));
                let rx = x.num("rx").or_else(|| x.num("ry")).unwrap_or(0.0).clamp(0.0, n("width") / 2.0);
                let ry = x.num("ry").or_else(|| x.num("rx")).unwrap_or(0.0).clamp(0.0, n("height") / 2.0);
                if rx > 0.0 && ry > 0.0 { Path::rrect(RRect::new_rect_xy(r, rx, ry), None) } else { Path::rect(r, None) }
            }),
            "line" => Some(path_data(&format!("M{} {}L{} {}", n("x1"), n("y1"), n("x2"), n("y2")), false)),
            "polyline" | "polygon" => x.get("points").map(|pts| {
                let close = if x.tag == "polygon" { "Z" } else { "" };
                path_data(&format!("M{pts}{close}"), p.even_odd)
            }),
            "g" | "svg" | "defs" | "linearGradient" | "radialGradient" | "stop" => None,
            other => {
                self.unsupported.push(format!("svg <{other}>"));
                None
            }
        };
        let mut kids = Vec::new();
        if depth < 32 {
            for k in &x.kids {
                if self.nodes > MAX_NODES {
                    self.unsupported.push("svg too large".into());
                    break;
                }
                match k.tag.as_str() {
                    "linearGradient" | "radialGradient" => self.gradient(k),
                    "defs" => {
                        for d in &k.kids {
                            if matches!(d.tag.as_str(), "linearGradient" | "radialGradient") {
                                self.gradient(d);
                            }
                        }
                    }
                    _ => kids.push(self.node(k, &p, depth + 1)),
                }
            }
        }
        let transform = if depth == 0 { Matrix::IDENTITY } else { x.get("transform").and_then(transform_list).unwrap_or(Matrix::IDENTITY) };
        let opacity = x.num("opacity").map_or(1.0, |o| o.clamp(0.0, 1.0));
        SvgNode { transform, opacity, presentation: p, path, kids }
    }
}

impl Svg {
    /// `current` is the CSS `color` of the element.
    pub fn new(x: &Xml, current: Rgba) -> Svg {
        let mut b = Builder { gradients: HashMap::new(), unsupported: Vec::new(), current, nodes: 0 };
        let start = Presentation { fill: Fill::Color(Rgba::BLACK), stroke: Fill::None, even_odd: false, width: 1.0, cap: 0, join: 0, dash: Vec::new() };
        let root = b.node(x, &start, 0);
        let view_box = x.get("viewBox").and_then(|v| {
            let n: Vec<f32> = v.split([' ', ',']).filter(|s| !s.is_empty()).filter_map(number).collect();
            <[f32; 4]>::try_from(n).ok().filter(|n| n[2] > 0.0 && n[3] > 0.0)
        });
        let width = x.num("width").unwrap_or_else(|| view_box.map_or(300.0, |v| v[2])).max(0.0);
        let height = x.num("height").unwrap_or_else(|| view_box.map_or(150.0, |v| v[3])).max(0.0);
        Svg { view_box, width, height, root, gradients: b.gradients, unsupported: b.unsupported }
    }
}
