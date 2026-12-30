//! The tree of a resolved board.
use super::icons::icon_markup;
use super::layout::{Axis, Dir, Parent, Sizing, dir_of, layout_style, radii_of, radius_css, sizing_of};
use super::paint::{background_of, effects_of, image_layer, is_gradient, skewed_gradient_layer, stroke_of, visible};
use super::resolve::Resolved;
use super::shapes::{is_vector_like, mask_wrapper, svg_of};
use super::svg::{self, arc_path, num};
use super::text::text_box;
use super::tree::{Child, Props, RNode, Tag};
use super::Env;
use crate::js;
use crate::model::*;
use std::borrow::Cow;
use std::f64::consts::PI;

fn blend_css(b: BlendMode) -> Option<&'static str> {
    use BlendMode as B;
    Some(match b {
        B::Darken => "darken",
        B::Multiply => "multiply",
        B::LinearBurn | B::ColorBurn => "color-burn",
        B::Lighten => "lighten",
        B::Screen => "screen",
        B::LinearDodge => "plus-lighter",
        B::ColorDodge => "color-dodge",
        B::Overlay => "overlay",
        B::SoftLight => "soft-light",
        B::HardLight => "hard-light",
        B::Difference => "difference",
        B::Exclusion => "exclusion",
        B::Hue => "hue",
        B::Saturation => "saturation",
        B::Color => "color",
        B::Luminosity => "luminosity",
        B::PassThrough | B::Normal => return None,
    })
}

/// The stroke of an icon in the 24 grid: its own weight, else by size so a small glyph is not heavy.
pub fn icon_stroke(n: &Node) -> f64 {
    match n.stroke_weight {
        Some(w) if w > 0.0 => w,
        _ => {
            let w = n.w.unwrap_or(24.0);
            if w <= 18.0 {
                1.5
            } else if w <= 28.0 {
                1.75
            } else {
                2.0
            }
        }
    }
}

fn full_arc(n: &Node) -> bool {
    n.arc_data.is_none_or(|a| (a.ending_angle - a.starting_angle).abs() >= PI * 2.0 - 1e-3 && a.inner_radius == 0.0)
}

/// A mask applies to all the siblings after it. The parent has no flex direction for them.
fn paint_children(kids: &[Resolved<'_>], pctx: &Parent<'_>, env: &Env<'_>) -> Vec<Child> {
    let masks: Vec<usize> = kids.iter().enumerate().filter(|(_, k)| k.node.is_mask == Some(true) && k.node.visible != Some(false)).map(|(i, _)| i).collect();
    let free = Parent { dir: None, ..*pctx };
    let paint = |from: usize, to: usize, ctx: &Parent<'_>| kids[from..to].iter().filter_map(|k| paint_node(k, Some(ctx), env, false).map(Child::Node)).collect::<Vec<_>>();
    // innermost first, so that a long chain of masks takes no stack
    let mut inner: Option<Vec<Child>> = None;
    for (m, &at) in masks.iter().enumerate().rev() {
        let ctx = if m == 0 { pctx } else { &free };
        let rest = inner.take().unwrap_or_else(|| paint(at + 1, kids.len(), &free));
        let from = if m == 0 { 0 } else { masks[m - 1] + 1 };
        let mut out = paint(from, at, ctx);
        let hex = |v: Option<&str>| env.colors.hex(v);
        // text is never a direct child of the drawn siblings
        let rest = rest.into_iter().filter(|c| matches!(c, Child::Node(_))).collect();
        out.push(Child::Node(mask_wrapper(&kids[at].node, rest, ctx, &hex)));
        inner = Some(out);
    }
    inner.unwrap_or_else(|| paint(0, kids.len(), pctx))
}

pub(super) fn paint_node(rt: &Resolved<'_>, parent: Option<&Parent<'_>>, env: &Env<'_>, is_root: bool) -> Option<RNode> {
    let stored: &Node = &rt.node;
    if stored.node_type == NodeType::Slice {
        return None;
    }
    let hex = |v: Option<&str>| env.colors.hex(v);
    let (w, h) = (stored.w.unwrap_or(0.0), stored.h.unwrap_or(0.0));
    // room for what a usual box sets, so that the lists do not grow step by step
    let mut style = Props::with_capacity(16);
    layout_style(stored, parent, &mut style, is_root, &env.fonts);
    let mut attrs = Props::from([("data-id", stored.id.clone()), ("data-t", stored.node_type.as_str().to_string())]);
    if is_root {
        attrs.set("data-board", stored.id.clone());
    }
    if stored.locked == Some(true) {
        attrs.set("data-locked", "1");
    }
    if let Some(o) = stored.opacity
        && o != 1.0
    {
        style.set("opacity", gora_jsval::number_to_string(o));
    }
    if let Some(blend) = stored.blend_mode.and_then(blend_css) {
        style.set("mix-blend-mode", blend);
    }
    let icon = stored.gora.as_ref().and_then(|g| g.icon.as_deref()).and_then(|name| icon_markup(name).map(|markup| (name, markup)));
    let is_text = stored.node_type == NodeType::Text;
    let ellipse_arc = stored.node_type == NodeType::Ellipse && !full_arc(stored);
    let n: Cow<'_, Node> = match stored.arc_data.filter(|_| ellipse_arc) {
        Some(a) => {
            let mut copy = stored.clone();
            let path = arc_path(w, h, a.starting_angle, a.ending_angle, a.inner_radius);
            copy.fill_geometry = Some(vec![GeometryPath { path, winding_rule: Some(WindingRule::Evenodd), override_id: None, extra: Default::default() }]);
            Cow::Owned(copy)
        }
        None => Cow::Borrowed(stored),
    };
    let n: &Node = &n;
    let has_geometry = n.fill_geometry.as_ref().is_some_and(|g| !g.is_empty());
    let vector = is_vector_like(n.node_type) || ellipse_arc || (n.node_type == NodeType::Instance && has_geometry && rt.kids.is_empty());
    // a box without a visible fill casts the shadow of what it holds, not of its rectangle: a filter does that
    let no_fill = !is_text && icon.is_none() && visible(n.fills.as_deref()).is_empty();
    let fx = effects_of(n, &hex, is_text, vector || no_fill);
    let mut children: Vec<Child> = Vec::new();
    let mut tail: Option<RNode> = None;
    let mut shadows: Vec<String> = Vec::new();

    if is_text {
        let v = n.style.as_ref().and_then(|s| s.text_align_vertical);
        if matches!(v, Some(TextAlignVertical::Center | TextAlignVertical::Bottom)) && sizing_of(n, Axis::V, parent, &env.fonts) == Sizing::Fixed {
            style.set("display", "flex");
            style.set("flex-direction", "column");
            style.set("justify-content", if v == Some(TextAlignVertical::Center) { "center" } else { "flex-end" });
        }
        children.push(Child::Node(text_box(n, h, &fx.text_shadows, &hex, &env.fonts)));
    } else {
        let r = radii_of(n);
        if n.node_type == NodeType::Ellipse && !ellipse_arc {
            style.set("border-radius", "50%");
        } else if r.is_some() && !vector {
            style.set("border-radius", radius_css(r, 0.0));
        }
        let boxed = !vector && icon.is_none();
        if boxed {
            let fills = visible(n.fills.as_deref());
            let plain = !fills.is_empty() && fills.iter().all(|p| p.paint_type == PaintType::Solid || (is_gradient(p.paint_type) && !svg::is_skewed_linear(p, w, h)));
            if plain {
                if let Some(bg) = background_of(&fills, w, h, &hex) {
                    style.set("background", bg);
                }
            } else {
                for p in fills {
                    if p.paint_type == PaintType::Image {
                        children.push(Child::Node(image_layer(p, env)));
                    } else if svg::is_skewed_linear(p, w, h) {
                        children.extend(skewed_gradient_layer(p, w, h, &hex).map(Child::Node));
                    } else if let Some(bg) = background_of(&[p], w, h, &hex) {
                        let mut layer = RNode::new(Tag::Div);
                        layer.attrs.set("data-fill", p.paint_type.as_str());
                        layer.style = Props::from([("position", "absolute".into()), ("inset", "0".into()), ("border-radius", "inherit".into()), ("background", bg), ("pointer-events", "none".into())]);
                        children.push(Child::Node(layer));
                    }
                }
            }
            let st = stroke_of(n, &hex, w, h, !rt.kids.is_empty() || !children.is_empty());
            shadows = st.shadows;
            tail = st.overlay;
        }
        if let Some((name, glyph)) = icon {
            let color = visible(n.strokes.as_deref()).into_iter().filter_map(|p| svg::solid_css(p, &hex)).next().unwrap_or_else(|| "#16181d".into());
            let mut g = RNode::new(Tag::Svg);
            g.attrs = Props::from([
                ("xmlns", "http://www.w3.org/2000/svg".into()),
                ("viewBox", "0 0 24 24".into()),
                ("width", num(w)),
                ("height", num(h)),
                ("fill", "none".into()),
                ("stroke", color.clone()),
                ("stroke-width", num(icon_stroke(n))),
                ("stroke-linecap", "round".into()),
                ("stroke-linejoin", "round".into()),
                ("data-icon", name.to_string()),
            ]);
            g.style = Props::from([("display", "block".into()), ("position", "absolute".into()), ("left", "0".into()), ("top", "0".into()), ("color", color)]);
            g.html = Some(glyph);
            children.push(Child::Node(g));
        } else if vector {
            children.extend(svg_of(n, &hex).map(Child::Node));
        } else if n.node_type == NodeType::Unsupported {
            let kind = match n.ext.as_ref().and_then(|e| e.get("_type")) {
                None | Some(serde_json::Value::Null) => String::new(),
                Some(v) => js::string(v),
            };
            attrs.set("data-unsupported", kind);
            style.set("border", "1px dashed #9ca3af");
            style.set("background", "repeating-linear-gradient(135deg,#f3f4f6 0 8px,#e5e7eb 8px 16px)");
        }
        if n.node_type != NodeType::BooleanOperation && !vector && !rt.kids.is_empty() {
            let dir: Option<Dir> = if n.node_type == NodeType::Group { None } else { dir_of(n) };
            children.extend(paint_children(&rt.kids, &Parent { n, dir, w, h }, env));
        } else if vector && n.node_type == NodeType::Instance && !rt.kids.is_empty() {
            children.extend(paint_children(&rt.kids, &Parent { n, dir: None, w, h }, env));
        }
    }
    shadows.extend(fx.shadows);
    if !shadows.is_empty() {
        style.set("box-shadow", shadows.join(","));
    }
    if !fx.filter.is_empty() {
        style.set("filter", fx.filter.join(" "));
    }
    if let Some(b) = fx.backdrop {
        style.set("backdrop-filter", b.clone());
        style.set("-webkit-backdrop-filter", b);
    }
    if n.visible == Some(false) {
        style.set("display", "none");
    }
    children.extend(tail.map(Child::Node));
    let mut out = RNode::new(Tag::Div);
    out.attrs = attrs;
    out.style = style;
    out.children = Some(children);
    Some(out)
}
