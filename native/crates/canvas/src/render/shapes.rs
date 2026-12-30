//! Vectors as SVG, and masks.
use super::layout::{Parent, radii_of, radius_css};
use super::paint::{def_nodes, parent_of, svg_root, visible};
use super::svg::{self, Hex, num, px};
use super::tree::{Child, Props, RNode, Tag, svg_data_url};
use crate::js;
use crate::model::*;
use crate::transform::{inv_lin, is_identity, lin_of};
use std::f64::consts::PI;

pub(super) fn is_vector_like(t: NodeType) -> bool {
    matches!(t, NodeType::Vector | NodeType::BooleanOperation | NodeType::Line | NodeType::Star | NodeType::RegularPolygon)
}

fn rule_of(r: Option<WindingRule>) -> &'static str {
    if r == Some(WindingRule::Evenodd) { "evenodd" } else { "nonzero" }
}

fn path(attrs: Props) -> Child {
    let mut n = RNode::new(Tag::Path);
    n.attrs = attrs;
    Child::Node(n)
}

fn id_chars(id: &str) -> String {
    id.chars().filter(char::is_ascii_alphanumeric).collect()
}

pub(super) fn svg_of(n: &Node, hex: &Hex<'_>) -> Option<RNode> {
    let id_base = format!("v{}", id_chars(&n.id));
    let (w, h) = (n.w.unwrap_or(0.0), n.h.unwrap_or(0.0));
    let mut fills: Vec<(std::borrow::Cow<'_, str>, &'static str)> = n.fill_geometry.iter().flatten().map(|g| (g.path.as_str().into(), rule_of(g.winding_rule))).collect();
    if fills.is_empty() && matches!(n.node_type, NodeType::Star | NodeType::RegularPolygon) {
        let star = n.node_type == NodeType::Star;
        let points = n.point_count.unwrap_or(if star { 5.0 } else { 3.0 });
        fills = vec![(svg::polygon_path(w, h, points, star.then(|| n.star_inner_radius.unwrap_or(0.382))).into(), "nonzero")];
    }
    let stroke_paints = visible(n.strokes.as_deref());
    let weight = n.stroke_weight.unwrap_or(if stroke_paints.is_empty() { 0.0 } else { 1.0 });
    let mut defs = Vec::new();
    let mut kids: Vec<Child> = Vec::new();
    let mut k = 0;
    let filled = |d: &str, fill: &str, rule: &str| path(Props::from([("d", d.to_string()), ("fill", fill.to_string()), ("fill-rule", rule.to_string())]));
    for p in visible(n.fills.as_deref()) {
        let f = svg::svg_fill(p, &format!("{id_base}f{k}"), w, h, hex, &mut defs);
        k += 1;
        if f == "none" {
            continue;
        }
        for (d, rule) in &fills {
            if let Some(d) = svg::safe_path(d) {
                kids.push(filled(d, &f, rule));
            }
        }
    }
    let stroke_geo = n.stroke_geometry.as_deref();
    for p in stroke_paints {
        if weight <= 0.0 && stroke_geo.is_none() {
            continue;
        }
        let f = svg::svg_fill(p, &format!("{id_base}s{k}"), w, h, hex, &mut defs);
        k += 1;
        if f == "none" {
            continue;
        }
        if let Some(geo) = stroke_geo.filter(|g| !g.is_empty()) {
            for g in geo {
                if let Some(d) = svg::safe_path(&g.path) {
                    kids.push(filled(d, &f, rule_of(g.winding_rule)));
                }
            }
        } else {
            let line = [(std::borrow::Cow::from(format!("M0 0 L{} 0", num(w))), "nonzero")];
            let paths: &[_] = if n.node_type == NodeType::Line && fills.is_empty() { &line } else { &fills };
            for (d, _) in paths {
                let Some(d) = svg::safe_path(d) else { continue };
                let mut a = Props::from([("d", d.to_string()), ("fill", "none".into()), ("stroke", f.clone()), ("stroke-width", num(weight))]);
                match n.stroke_cap {
                    Some(StrokeCap::Round) => a.set("stroke-linecap", "round"),
                    Some(StrokeCap::Square) => a.set("stroke-linecap", "square"),
                    _ => {}
                }
                match n.stroke_join {
                    Some(StrokeJoin::Round) => a.set("stroke-linejoin", "round"),
                    Some(StrokeJoin::Bevel) => a.set("stroke-linejoin", "bevel"),
                    _ => {}
                }
                if let Some(dashes) = n.stroke_dashes.as_ref().filter(|d| !d.is_empty()) {
                    a.set("stroke-dasharray", dashes.iter().map(|&v| num(v)).collect::<Vec<_>>().join(" "));
                }
                kids.push(path(a));
            }
        }
    }
    if kids.is_empty() {
        return None;
    }
    let (vw, vh) = (num(js::max(w, 1.0)), num(js::max(h, 1.0)));
    let mut root = svg_root(&vw, &vh, vw.clone(), vh.clone());
    root.attrs.set("data-vector", "1");
    root.style = Props::from([("position", "absolute".into()), ("left", "0".into()), ("top", "0".into()), ("overflow", "visible".into()), ("display", "block".into()), ("pointer-events", "none".into())]);
    if !defs.is_empty() {
        kids.insert(0, Child::Node(parent_of(Tag::Defs, def_nodes(defs))));
    }
    root.children = Some(kids);
    Some(root)
}

fn matrix(v: [f64; 4]) -> String {
    format!("matrix({},0,0)", v.iter().map(|&x| num(x)).collect::<Vec<_>>().join(","))
}

fn group(kind: Option<&str>, style: Props, children: Vec<Child>) -> RNode {
    let mut n = parent_of(Tag::Div, children);
    if let Some(kind) = kind {
        n.attrs.set("data-mask-group", kind);
    }
    n.style = style;
    n
}

fn joined_geometry(mask: &Node, f: impl Fn(&str) -> Option<String>) -> Option<String> {
    let d = mask.fill_geometry.as_ref()?.iter().filter_map(|g| f(&g.path)).filter(|v| !v.is_empty()).collect::<Vec<_>>().join(" ");
    (!d.is_empty()).then_some(d)
}

fn origin_box(parent: &Parent<'_>) -> Props {
    Props::from([("position", "absolute".into()), ("left", "0".into()), ("top", "0".into()), ("width", px(parent.w)), ("height", px(parent.h))])
}

/// The box that hides `rest` (the siblings after the mask) outside the mask's shape.
pub(super) fn mask_wrapper(mask: &Node, rest: Vec<Child>, parent: &Parent<'_>, hex: &Hex<'_>) -> RNode {
    let (w, h, x, y) = (mask.w.unwrap_or(0.0), mask.h.unwrap_or(0.0), mask.x.unwrap_or(0.0), mask.y.unwrap_or(0.0));
    let mut style = origin_box(parent);
    let fills_opaque = visible(mask.fills.as_deref()).iter().all(|p| p.paint_type == PaintType::Solid && p.opacity.unwrap_or(1.0) == 1.0);
    let clip = mask.mask_type != Some(MaskType::Luminance) && (fills_opaque || mask.mask_type == Some(MaskType::Vector));
    let lin = lin_of(mask.rotation, mask.flip);
    let is_box = mask.node_type == NodeType::Rectangle || (mask.node_type == NodeType::Frame && mask.fill_geometry.as_ref().is_none_or(Vec::is_empty));
    let is_ellipse = mask.node_type == NodeType::Ellipse && mask.arc_data.is_none();
    let ellipse = |cx: f64, cy: f64| format!("ellipse({} {} at {} {})", px(w / 2.0), px(h / 2.0), px(cx), px(cy));
    if clip && !is_identity(lin) {
        // a turned or flipped mask: its own clip in its own frame, the content counter-turned back into the parent's space
        let clip_path = if is_box {
            format!("inset(0 round {})", radius_css(radii_of(mask), 0.0))
        } else if is_ellipse {
            ellipse(w / 2.0, h / 2.0)
        } else {
            let Some(d) = joined_geometry(mask, |p| svg::safe_path(p).map(str::to_string)) else { return group(Some("empty"), style, rest) };
            format!("path(\"{d}\")")
        };
        let mut outer = Props::from([("position", "absolute".into()), ("left", px(x)), ("top", px(y)), ("width", px(w)), ("height", px(h)), ("transform", matrix(lin)), ("transform-origin", "0 0".into())]);
        outer.set("clip-path", clip_path);
        let mut counter = origin_box(parent);
        counter.set("transform", format!("{} translate({},{})", matrix(inv_lin(lin)), px(-x), px(-y)));
        counter.set("transform-origin", "0 0");
        let inner = group(None, counter, rest);
        let turned = group(None, outer, vec![Child::Node(inner)]);
        return group(Some("clip"), origin_box(parent), vec![Child::Node(turned)]);
    }
    if clip {
        let clip_path = if is_box {
            format!("inset({} {} {} {} round {})", px(y), px(parent.w - x - w), px(parent.h - y - h), px(x), radius_css(radii_of(mask), 0.0))
        } else if is_ellipse {
            ellipse(x + w / 2.0, y + h / 2.0)
        } else {
            let Some(d) = joined_geometry(mask, |p| svg::translate_path(p, x, y)) else { return group(Some("empty"), style, rest) };
            format!("path(\"{d}\")")
        };
        style.set("clip-path", clip_path);
        return group(Some("clip"), style, rest);
    }
    let mut defs = Vec::new();
    let mut shapes: Vec<Child> = Vec::new();
    let gid = format!("m{}", id_chars(&mask.id));
    for (k, p) in visible(mask.fills.as_deref()).into_iter().enumerate() {
        let f = svg::svg_fill(p, &format!("{gid}f{k}"), w, h, hex, &mut defs);
        if f == "none" {
            continue;
        }
        let d = if mask.node_type == NodeType::Ellipse {
            svg::arc_path(w, h, 0.0, PI * 2.0, 0.0)
        } else if let Some(d) = joined_geometry(mask, |p| svg::translate_path(p, 0.0, 0.0)) {
            d
        } else {
            let rr = radii_of(mask).map_or(0.0, |r| r[0]);
            let (r, wr, hr, w, h) = (num(rr), num(w - rr), num(h - rr), num(w), num(h));
            format!("M{r} 0 H{wr} Q{w} 0 {w} {r} V{hr} Q{w} {h} {wr} {h} H{r} Q0 {h} 0 {hr} V{r} Q0 0 {r} 0 Z")
        };
        shapes.push(path(Props::from([("d", d), ("fill", f)])));
    }
    let mut g = parent_of(Tag::G, shapes);
    let m: Vec<String> = [lin[0], lin[1], lin[2], lin[3], x, y].iter().map(|&v| num(v)).collect();
    g.attrs.set("transform", format!("matrix({})", m.join(" ")));
    let (pw, ph) = (num(parent.w), num(parent.h));
    let mut picture = svg_root(&pw, &ph, pw.clone(), ph.clone());
    let mut content = Vec::new();
    if !defs.is_empty() {
        content.push(Child::Node(parent_of(Tag::Defs, def_nodes(defs))));
    }
    content.push(Child::Node(g));
    picture.children = Some(content);
    let url = format!("url(\"{}\")", svg_data_url(&picture));
    style.set("-webkit-mask-image", url.clone());
    style.set("mask-image", url);
    style.set("mask-mode", if mask.mask_type == Some(MaskType::Luminance) { "luminance" } else { "alpha" });
    group(Some("alpha"), style, rest)
}
