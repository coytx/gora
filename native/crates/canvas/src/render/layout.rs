//! The CSS of a node's box: sizing, constraints, auto-layout as flexbox or grid, rotation.
use super::svg::{num, px};
use super::text::Fonts;
use super::tree::Props;
use crate::js;
use crate::model::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Dir {
    Row,
    Column,
    Grid,
}

impl Dir {
    const fn css(self) -> &'static str {
        match self {
            Dir::Row => "row",
            Dir::Column => "column",
            Dir::Grid => "grid",
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Parent<'a> {
    pub n: &'a Node,
    pub dir: Option<Dir>,
    pub w: f64,
    pub h: f64,
}

pub(super) fn dir_of(n: &Node) -> Option<Dir> {
    match n.layout_mode {
        Some(LayoutMode::Horizontal) => Some(Dir::Row),
        Some(LayoutMode::Vertical) => Some(Dir::Column),
        Some(LayoutMode::Grid) => Some(Dir::Grid),
        _ => None,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Sizing {
    Fixed,
    Hug,
    Fill,
}

impl From<SizingMode> for Sizing {
    fn from(m: SizingMode) -> Self {
        match m {
            SizingMode::Fixed => Sizing::Fixed,
            SizingMode::Hug => Sizing::Hug,
            SizingMode::Fill => Sizing::Fill,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Axis {
    H,
    V,
}

/// The explicit `layoutSizing*`, else what the older fields say.
pub(super) fn sizing_of(n: &Node, axis: Axis, parent: Option<&Parent<'_>>, fonts: &Fonts<'_>) -> Sizing {
    let flow_child = parent.is_some_and(|p| p.dir.is_some()) && n.layout_positioning != Some(Positioning::Absolute);
    if n.node_type == NodeType::Text {
        let ar = n.style.as_ref().and_then(|s| s.text_auto_resize);
        if axis == Axis::V && matches!(ar, Some(TextAutoResize::Height | TextAutoResize::WidthAndHeight)) {
            return if fonts.embedded(n) || !n.h.is_some_and(|h| h > 0.0) { Sizing::Hug } else { Sizing::Fixed };
        }
        // a text that hugs its content inside auto-layout is as wide as its glyphs are; elsewhere the written width is kept
        if axis == Axis::H && flow_child && (ar == Some(TextAutoResize::WidthAndHeight) || n.layout_sizing_horizontal == Some(SizingMode::Hug)) {
            return Sizing::Hug;
        }
    }
    let explicit = if axis == Axis::H { n.layout_sizing_horizontal } else { n.layout_sizing_vertical };
    if let Some(explicit) = explicit {
        return if n.node_type == NodeType::Text && axis == Axis::H && explicit == SizingMode::Hug { Sizing::Fixed } else { explicit.into() };
    }
    if flow_child && let Some(parent) = parent {
        let primary = (axis == Axis::H) == (parent.dir == Some(Dir::Row));
        if primary && n.layout_grow == Some(1.0) {
            return Sizing::Fill;
        }
        if !primary && n.layout_align == Some(LayoutAlign::Stretch) {
            return Sizing::Fill;
        }
    }
    let d = dir_of(n);
    if d.is_some() && n.node_type != NodeType::Text {
        let mode = if (axis == Axis::H) == (d == Some(Dir::Row)) { n.primary_axis_sizing_mode } else { n.counter_axis_sizing_mode };
        if d != Some(Dir::Grid) && mode == Some(AxisSizing::Auto) {
            return Sizing::Hug;
        }
    }
    Sizing::Fixed
}

pub(super) fn radii_of(n: &Node) -> Option<[f64; 4]> {
    if n.node_type == NodeType::Ellipse {
        return None;
    }
    if let Some(&[a, b, c, d]) = n.rectangle_corner_radii.as_deref() {
        return Some([a, b, c, d]);
    }
    let c = n.corner_radius.unwrap_or(0.0);
    (c > 0.0).then_some([c; 4])
}

pub(super) fn radius_css(r: Option<[f64; 4]>, grow: f64) -> String {
    match r {
        Some(r) => r.map(|v| px(if v > 0.0 { v + grow } else { 0.0 })).join(" "),
        None => "0".into(),
    }
}

struct AxisNames {
    lo: &'static str,
    hi: &'static str,
    dim: &'static str,
}

fn constrain(s: &mut Props, c: Constraint, pos: f64, size: f64, parent: f64, names: AxisNames, sz: Sizing) {
    let hug = sz == Sizing::Hug;
    let AxisNames { lo, hi, dim } = names;
    let set_size = |s: &mut Props| s.set(dim, if hug { "max-content".to_string() } else { px(size) });
    match c {
        Constraint::Max | Constraint::Right | Constraint::Bottom => {
            s.set(hi, px(parent - pos - size));
            set_size(s);
        }
        Constraint::Center => {
            s.set(lo, format!("calc(50% + {})", px(pos - parent / 2.0)));
            set_size(s);
        }
        Constraint::Stretch | Constraint::LeftRight | Constraint::TopBottom if !hug => {
            s.set(lo, px(pos));
            s.set(hi, px(parent - pos - size));
        }
        Constraint::Scale if parent > 0.0 => {
            s.set(lo, format!("{}%", num((pos / parent) * 100.0)));
            s.set(dim, if hug { "max-content".to_string() } else { format!("{}%", num((size / parent) * 100.0)) });
        }
        _ => {
            s.set(lo, px(pos));
            set_size(s);
        }
    }
}

fn constraint_style(n: &Node, pw: f64, ph: f64, s: &mut Props, hs: Sizing, vs: Sizing) {
    let (x, y, w, h) = (n.x.unwrap_or(0.0), n.y.unwrap_or(0.0), n.w.unwrap_or(0.0), n.h.unwrap_or(0.0));
    let ch = n.constraints.map_or(Constraint::Min, |c| c.horizontal);
    let cv = n.constraints.map_or(Constraint::Min, |c| c.vertical);
    constrain(s, ch, x, w, pw, AxisNames { lo: "left", hi: "right", dim: "width" }, hs);
    constrain(s, cv, y, h, ph, AxisNames { lo: "top", hi: "bottom", dim: "height" }, vs);
    if vs == Sizing::Hug {
        s.set("height", "auto");
    }
}

fn flex_align_primary(a: PrimaryAlign) -> &'static str {
    match a {
        PrimaryAlign::Min => "flex-start",
        PrimaryAlign::Center => "center",
        PrimaryAlign::Max => "flex-end",
        PrimaryAlign::SpaceBetween => "space-between",
    }
}

fn flex_align_counter(a: CounterAlign) -> &'static str {
    match a {
        CounterAlign::Min => "flex-start",
        CounterAlign::Center => "center",
        CounterAlign::Max => "flex-end",
        CounterAlign::Baseline => "baseline",
    }
}

fn grid_align(a: GridAlign) -> Option<&'static str> {
    match a {
        GridAlign::Auto => None,
        GridAlign::Min => Some("flex-start"),
        GridAlign::Center => Some("center"),
        GridAlign::Max => Some("flex-end"),
    }
}

/// `^[0-9a-z.%\s()-]{1,120}$` with `i`.
fn is_track(spec: &str) -> bool {
    let mut n = 0;
    spec.chars().all(|c| {
        n += 1;
        n <= 120 && (c.is_ascii_alphanumeric() || matches!(c, '.' | '%' | '(' | ')' | '-') || js::is_space(c))
    }) && n >= 1
}

fn padding(n: &Node) -> String {
    let p = |v: Option<f64>| px(v.unwrap_or(0.0));
    format!("{} {} {} {}", p(n.padding_top), p(n.padding_right), p(n.padding_bottom), p(n.padding_left))
}

fn flow_axis(s: &mut Props, n: &Node, parent: &Parent<'_>, axis: Axis, sz: Sizing) {
    let grid = parent.dir == Some(Dir::Grid);
    let dim = if axis == Axis::H { "width" } else { "height" };
    let primary = !grid && (axis == Axis::H) == (parent.dir == Some(Dir::Row));
    let size = if axis == Axis::H { n.w.unwrap_or(0.0) } else { n.h.unwrap_or(0.0) };
    if grid {
        match sz {
            Sizing::Fill => s.set(if axis == Axis::H { "justify-self" } else { "align-self" }, "stretch"),
            Sizing::Hug => s.set(dim, if axis == Axis::H { "fit-content" } else { "auto" }),
            Sizing::Fixed => s.set(dim, px(size)),
        }
        return;
    }
    match sz {
        Sizing::Fill => {
            if primary {
                let flex = if parent.n.layout_wrap == Some(LayoutWrap::Wrap) { format!("1 1 {}", px(size)) } else { "1 1 0px".to_string() };
                s.set("flex", flex);
                s.set(if axis == Axis::H { "min-width" } else { "min-height" }, "0");
            } else {
                s.set("align-self", "stretch");
                if !(n.layout_align == Some(LayoutAlign::Stretch) || n.layout_sizing_horizontal.is_some() || n.layout_sizing_vertical.is_some()) {
                    s.set(dim, px(size));
                }
            }
        }
        Sizing::Hug => {
            s.set(dim, if axis == Axis::H { "fit-content" } else { "auto" });
            if primary {
                s.set("flex", "0 0 auto");
            }
        }
        Sizing::Fixed => {
            s.set(dim, px(size));
            if primary {
                s.set("flex", "0 0 auto");
            }
        }
    }
}

pub(super) fn layout_style(n: &Node, parent: Option<&Parent<'_>>, s: &mut Props, is_root: bool, fonts: &Fonts<'_>) {
    let flow = parent.filter(|p| p.dir.is_some() && n.layout_positioning != Some(Positioning::Absolute));
    let hs = sizing_of(n, Axis::H, parent, fonts);
    let vs = sizing_of(n, Axis::V, parent, fonts);
    let (w, h) = (n.w.unwrap_or(0.0), n.h.unwrap_or(0.0));
    s.set("box-sizing", "border-box");
    if is_root {
        s.set("position", "relative");
        s.set("width", if hs == Sizing::Hug { "max-content".to_string() } else { px(w) });
        if vs != Sizing::Hug {
            s.set("height", px(h));
        }
    } else if let Some(parent) = flow {
        s.set("position", "relative");
        let grid = parent.dir == Some(Dir::Grid);
        flow_axis(s, n, parent, Axis::H, hs);
        flow_axis(s, n, parent, Axis::V, vs);
        if !grid
            && let Some(a) = n.layout_align
            && !matches!(a, LayoutAlign::Inherit | LayoutAlign::Stretch)
            && s.get("align-self").is_none()
        {
            let css = match a {
                LayoutAlign::Min => "flex-start",
                LayoutAlign::Center => "center",
                LayoutAlign::Max => "flex-end",
                LayoutAlign::Inherit | LayoutAlign::Stretch => "auto",
            };
            s.set("align-self", css);
        }
        if grid {
            if let Some(a) = n.grid_child_horizontal_align.and_then(grid_align)
                && s.get("justify-self").is_none()
            {
                s.set("justify-self", a);
            }
            if let Some(a) = n.grid_child_vertical_align.and_then(grid_align)
                && s.get("align-self").is_none()
            {
                s.set("align-self", a);
            }
            let col = n.grid_column_anchor_index.unwrap_or(0.0) + 1.0;
            let row = n.grid_row_anchor_index.unwrap_or(0.0) + 1.0;
            let span = |v: Option<f64>| gora_jsval::number_to_string(js::max(1.0, v.unwrap_or(1.0)));
            s.set("grid-column", format!("{} / span {}", gora_jsval::number_to_string(col), span(n.grid_column_span)));
            s.set("grid-row", format!("{} / span {}", gora_jsval::number_to_string(row), span(n.grid_row_span)));
        }
    } else {
        s.set("position", "absolute");
        match parent {
            Some(p) => constraint_style(n, p.w, p.h, s, hs, vs),
            None => {
                s.set("left", px(n.x.unwrap_or(0.0)));
                s.set("top", px(n.y.unwrap_or(0.0)));
                s.set("width", px(w));
                s.set("height", px(h));
            }
        }
    }
    for (key, v) in [("min-width", n.min_width), ("max-width", n.max_width), ("min-height", n.min_height), ("max-height", n.max_height)] {
        if let Some(v) = v {
            s.set(key, px(v));
        }
    }
    // the node as a container
    let d = dir_of(n);
    let set = |v: Option<f64>| v.is_some_and(|v| v != 0.0);
    // a text is not a container, but its padding is drawn
    if n.node_type == NodeType::Text && (set(n.padding_top) || set(n.padding_right) || set(n.padding_bottom) || set(n.padding_left)) {
        s.set("padding", padding(n));
    }
    if let Some(d) = d
        && n.node_type != NodeType::Text
    {
        s.set("padding", padding(n));
        if d == Dir::Grid {
            s.set("display", "grid");
            let cols = js::max(1.0, n.grid_column_count.unwrap_or(1.0));
            let rows = js::max(1.0, n.grid_row_count.unwrap_or(1.0));
            let track = |spec: Option<&str>, count: f64, auto: &str| match spec {
                Some(spec) if is_track(spec) => spec.to_string(),
                _ => format!("repeat({},{auto})", gora_jsval::number_to_string(count)),
            };
            s.set("grid-template-columns", track(n.grid_columns_sizing.as_deref(), cols, "minmax(0,1fr)"));
            s.set("grid-template-rows", track(n.grid_rows_sizing.as_deref(), rows, "auto"));
            s.set("gap", format!("{} {}", px(n.grid_row_gap.unwrap_or(0.0)), px(n.grid_column_gap.unwrap_or(0.0))));
        } else {
            s.set("display", "flex");
            s.set("flex-direction", d.css());
            let wrap = n.layout_wrap == Some(LayoutWrap::Wrap);
            if wrap {
                s.set("flex-wrap", "wrap");
            }
            let between = n.primary_axis_align_items == Some(PrimaryAlign::SpaceBetween);
            s.set("justify-content", flex_align_primary(n.primary_axis_align_items.unwrap_or(PrimaryAlign::Min)));
            s.set("align-items", flex_align_counter(n.counter_axis_align_items.unwrap_or(CounterAlign::Min)));
            if wrap {
                s.set("align-content", if n.counter_axis_align_content == Some(AlignContent::SpaceBetween) { "space-between" } else { "flex-start" });
            }
            // without wrap Figma ignores the spacing when items are spread; with wrap it stays the minimum gap
            let primary = if between && !wrap { 0.0 } else { n.item_spacing.unwrap_or(0.0) };
            let counter = n.counter_axis_spacing.unwrap_or(0.0);
            let gap = if d == Dir::Row { format!("{} {}", px(counter), px(primary)) } else { format!("{} {}", px(primary), px(counter)) };
            s.set("gap", gap);
        }
    }
    if n.clips_content == Some(true) {
        s.set("overflow", "hidden");
    }
    let rot = n.rotation.unwrap_or(0.0);
    if rot != 0.0 || n.flip.is_some() {
        let turn = if rot != 0.0 { format!("rotate({}deg)", num(-rot)) } else { String::new() };
        let flip = match n.flip {
            Some(Flip::X) => " scaleX(-1)",
            Some(Flip::Y) => " scaleY(-1)",
            None => "",
        };
        s.set("transform", format!("{turn}{flip}").trim().to_string());
        s.set("transform-origin", "0 0");
    }
}
