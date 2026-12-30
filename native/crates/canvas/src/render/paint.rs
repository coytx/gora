//! Fills, strokes and effects as CSS and as layers.
use super::layout::{radii_of, radius_css};
use super::svg::{self, Hex, SvgDef, px};
use super::tree::{Child, Props, RNode, Tag, svg_data_url};
use super::Env;
use crate::js;
use crate::model::*;
use crate::variables::css_color;

pub(super) fn visible(paints: Option<&[Paint]>) -> Vec<&Paint> {
    paints.unwrap_or_default().iter().filter(|p| p.visible != Some(false)).collect()
}

pub(super) fn is_gradient(t: PaintType) -> bool {
    matches!(t, PaintType::GradientLinear | PaintType::GradientRadial | PaintType::GradientAngular | PaintType::GradientDiamond)
}

/// CSS lists the top layer first; Figma lists the bottom paint first.
pub(super) fn background_of(paints: &[&Paint], w: f64, h: f64, hex: &Hex<'_>) -> Option<String> {
    let layers: Vec<String> = paints
        .iter()
        .rev()
        .filter_map(|p| if p.paint_type == PaintType::Solid { svg::solid_css(p, hex).map(|c| format!("linear-gradient({c},{c})")) } else { svg::gradient_css(p, w, h, hex) })
        .collect();
    (!layers.is_empty()).then(|| layers.join(","))
}

fn layer(data_fill: &str, style: Props) -> RNode {
    let mut n = RNode::new(Tag::Div);
    n.attrs.set("data-fill", data_fill);
    n.style = style;
    n
}

fn covering() -> Props {
    Props::from([("position", "absolute".into()), ("inset", "0".into()), ("border-radius", "inherit".into()), ("pointer-events", "none".into())])
}

pub(super) fn image_layer(p: &Paint, env: &Env<'_>) -> RNode {
    let src = p.image_ref.as_deref().filter(|r| r.starts_with("media/")).and_then(|r| env.media.and_then(|m| m(r)));
    let mut style = covering();
    if let Some(o) = p.opacity
        && o != 1.0
    {
        style.set("opacity", gora_jsval::number_to_string(o));
    }
    let Some(src) = src.filter(|s| !s.is_empty()) else {
        style.set("background", "repeating-linear-gradient(135deg,#e5e7eb 0 8px,#f3f4f6 8px 16px)");
        return layer("image-placeholder", style);
    };
    style.set("background-image", format!("url(\"{src}\")"));
    style.set("background-repeat", "no-repeat");
    style.set("background-position", "center");
    let size = match p.scale_mode.unwrap_or(ScaleMode::Fill) {
        ScaleMode::Fill => "cover",
        ScaleMode::Fit => "contain",
        ScaleMode::Stretch => "100% 100%",
        ScaleMode::Tile => "auto",
    };
    style.set("background-size", size);
    if p.scale_mode == Some(ScaleMode::Tile) {
        style.set("background-repeat", "repeat");
    }
    layer("image", style)
}

pub(super) fn def_nodes(defs: Vec<SvgDef>) -> Vec<Child> {
    defs.into_iter()
        .map(|d| {
            let mut n = RNode::new(if d.linear { Tag::LinearGradient } else { Tag::RadialGradient });
            for (k, v) in d.attrs {
                n.attrs.set(k, v);
            }
            let stops = d.stops.into_iter().map(|(offset, color)| {
                let mut stop = RNode::new(Tag::Stop);
                stop.attrs.set("offset", offset);
                stop.attrs.set("stop-color", color);
                Child::Node(stop)
            });
            n.children = Some(stops.collect());
            Child::Node(n)
        })
        .collect()
}

pub(super) fn parent_of(tag: Tag, children: Vec<Child>) -> RNode {
    let mut n = RNode::new(tag);
    n.children = Some(children);
    n
}

pub(super) fn svg_root(view_w: &str, view_h: &str, width: String, height: String) -> RNode {
    let mut n = RNode::new(Tag::Svg);
    n.attrs.set("xmlns", "http://www.w3.org/2000/svg");
    n.attrs.set("viewBox", format!("0 0 {view_w} {view_h}"));
    n.attrs.set("width", width);
    n.attrs.set("height", height);
    n
}

/// A linear gradient whose isolines are not perpendicular to its axis: an SVG gradient transform can say it.
pub(super) fn skewed_gradient_layer(p: &Paint, w: f64, h: f64, hex: &Hex<'_>) -> Option<RNode> {
    let mut defs = Vec::new();
    let f = svg::svg_fill(p, "g", w, h, hex, &mut defs);
    if f == "none" {
        return None;
    }
    let (bw, bh) = (svg::num(js::max(w, 1.0)), svg::num(js::max(h, 1.0)));
    let mut path = RNode::new(Tag::Path);
    path.attrs.set("d", format!("M0 0H{bw}V{bh}H0Z"));
    path.attrs.set("fill", f);
    let mut picture = svg_root(&bw, &bh, bw.clone(), bh.clone());
    picture.children = Some(vec![Child::Node(parent_of(Tag::Defs, def_nodes(defs))), Child::Node(path)]);
    let mut style = covering();
    style.set("background-image", format!("url(\"{}\")", svg_data_url(&picture)));
    style.set("background-size", "100% 100%");
    style.set("background-repeat", "no-repeat");
    Some(layer("gradient-skewed", style))
}

pub(super) struct Stroke {
    pub overlay: Option<RNode>,
    pub shadows: Vec<String>,
}

/// A plain uniform stroke on a box without content is a `box-shadow`. A box with content gets an overlay for the part inside it.
/// Dashed, gradient and per-side strokes are always an overlay.
pub(super) fn stroke_of(n: &Node, hex: &Hex<'_>, w: f64, h: f64, has_content: bool) -> Stroke {
    let none = Stroke { overlay: None, shadows: Vec::new() };
    let paints = visible(n.strokes.as_deref());
    let weight = n.stroke_weight.unwrap_or(if paints.is_empty() { 0.0 } else { 1.0 });
    let ind = n.individual_stroke_weights;
    let Some(&top) = paints.last() else { return none };
    if weight <= 0.0 && ind.is_none() {
        return none;
    }
    let align = n.stroke_align.unwrap_or(StrokeAlign::Inside);
    let dashed = n.stroke_dashes.as_ref().is_some_and(|d| !d.is_empty());
    let simple = ind.is_none() && !dashed && paints.iter().all(|p| p.paint_type == PaintType::Solid);
    let radii = radii_of(n);
    let overlay_style = |t: f64, r: f64, b: f64, l: f64, k: f64, grow: f64| {
        Props::from([
            ("position", "absolute".into()),
            ("inset", format!("{} {} {} {}", px(-t * k), px(-r * k), px(-b * k), px(-l * k))),
            ("box-sizing", "border-box".into()),
            ("pointer-events", "none".into()),
            ("border-radius", if n.node_type == NodeType::Ellipse { "50%".into() } else { radius_css(radii, grow) }),
            ("border-style", if dashed { "dashed" } else { "solid" }.into()),
            ("border-width", format!("{} {} {} {}", px(t), px(r), px(b), px(l))),
        ])
    };
    let overlay = |style: Props| {
        let mut node = RNode::new(Tag::Div);
        node.attrs.set("data-stroke", "overlay");
        node.style = style;
        node
    };
    if simple {
        let mut shadows = Vec::new();
        let cols: Vec<String> = paints.iter().rev().filter_map(|p| svg::solid_css(p, hex)).collect();
        if !has_content {
            for c in &cols {
                match align {
                    StrokeAlign::Inside => shadows.push(format!("inset 0 0 0 {} {c}", px(weight))),
                    StrokeAlign::Outside => shadows.push(format!("0 0 0 {} {c}", px(weight))),
                    StrokeAlign::Center => {
                        shadows.push(format!("0 0 0 {} {c}", px(weight / 2.0)));
                        shadows.push(format!("inset 0 0 0 {} {c}", px(weight / 2.0)));
                    }
                }
            }
            return Stroke { overlay: None, shadows };
        }
        // content above: the outer part stays a shadow, the inner part is drawn over the children
        let Some(c) = svg::solid_css(top, hex) else { return none };
        let inner = match align {
            StrokeAlign::Inside => weight,
            StrokeAlign::Center => weight / 2.0,
            StrokeAlign::Outside => 0.0,
        };
        match align {
            StrokeAlign::Outside => shadows.extend(cols.iter().map(|col| format!("0 0 0 {} {col}", px(weight)))),
            StrokeAlign::Center => shadows.extend(cols.iter().map(|col| format!("0 0 0 {} {col}", px(weight / 2.0)))),
            StrokeAlign::Inside => {}
        }
        if inner <= 0.0 {
            return Stroke { overlay: None, shadows };
        }
        let mut style = overlay_style(inner, inner, inner, inner, 0.0, 0.0);
        style.set("border-color", c);
        return Stroke { overlay: Some(overlay(style)), shadows };
    }
    let (t, r, b, l) = ind.map_or((weight, weight, weight, weight), |i| (i.top, i.right, i.bottom, i.left));
    let k = match align {
        StrokeAlign::Inside => 0.0,
        StrokeAlign::Center => 0.5,
        StrokeAlign::Outside => 1.0,
    };
    let mut style = overlay_style(t, r, b, l, k, k * js::max(js::max(js::max(t, r), b), l));
    let grad = if top.paint_type == PaintType::Solid { None } else { svg::gradient_css(top, w + (l + r) * k, h + (t + b) * k, hex) };
    match grad {
        Some(grad) => {
            style.set("border-color", "transparent");
            style.set("background", format!("{grad} border-box"));
            style.set("-webkit-mask", "linear-gradient(#000 0 0) padding-box, linear-gradient(#000 0 0)");
            style.set("-webkit-mask-composite", "xor");
            style.set("mask-composite", "exclude");
        }
        None => style.set("border-color", svg::solid_css(top, hex).unwrap_or_else(|| "transparent".into())),
    }
    Stroke { overlay: Some(overlay(style)), shadows: Vec::new() }
}

#[derive(Default)]
pub(super) struct Effects {
    pub shadows: Vec<String>,
    pub text_shadows: Vec<String>,
    pub filter: Vec<String>,
    pub backdrop: Option<String>,
}

pub(super) fn effects_of(n: &Node, hex: &Hex<'_>, text: bool, svg: bool) -> Effects {
    let mut out = Effects::default();
    let (mut inner, mut drops) = (Vec::new(), Vec::new());
    for e in n.effects.iter().flatten() {
        if e.visible == Some(false) {
            continue;
        }
        let c = match e.color.as_deref().filter(|c| !c.is_empty()) {
            Some(color) => hex(Some(color)),
            None => Some("#00000040".to_string()),
        };
        let col = c.map_or_else(|| "rgba(0,0,0,.25)".to_string(), |c| css_color(&c, 1.0));
        let (ox, oy) = e.offset.map_or((0.0, 0.0), |o| (o.x, o.y));
        let (r, sp) = (e.radius.unwrap_or(0.0), e.spread.unwrap_or(0.0));
        match e.effect_type {
            EffectType::DropShadow => {
                if text {
                    out.text_shadows.push(format!("{} {} {} {col}", px(ox), px(oy), px(r)));
                } else if svg {
                    out.filter.push(format!("drop-shadow({} {} {} {col})", px(ox), px(oy), px(r / 2.0)));
                } else {
                    drops.push(format!("{} {} {} {} {col}", px(ox), px(oy), px(r), px(sp)));
                }
            }
            EffectType::InnerShadow => inner.push(format!("inset {} {} {} {} {col}", px(ox), px(oy), px(r), px(sp))),
            EffectType::LayerBlur => out.filter.push(format!("blur({})", px(r / 2.0))),
            EffectType::BackgroundBlur => out.backdrop = Some(format!("blur({})", px(r / 2.0))),
        }
    }
    out.shadows = inner.into_iter().rev().chain(drops.into_iter().rev()).collect();
    out
}
