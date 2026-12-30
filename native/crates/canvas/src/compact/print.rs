//! The short forms of a node's fields. A printer returns `None` when its fields have none (they go to `raw={...}`).
use super::text::{num_text, quote, quote_if};
use super::vocab::{self, get};
use super::{CompactCtx, SceneParent};
use crate::model::Field as F;
use crate::model::*;
use crate::scales::{BUILTIN_FONT, TEXT_STYLES};
use crate::{js, jsmath, json};
use serde_json::{Map, Value};

type Tokens = fn(&Node, &dyn CompactCtx, Option<SceneParent>) -> Option<Vec<String>>;

pub(crate) struct Printer {
    pub fields: &'static [Field],
    pub tokens: Tokens,
}

/// Two decimals, as `String` writes it.
fn nn(n: f64) -> String {
    num_text(js::round(n * 100.0) / 100.0)
}

fn num_list(a: &[f64]) -> String {
    a.iter().map(|n| nn(*n)).collect::<Vec<_>>().join(",")
}

pub(crate) const GROUPS: [Printer; 14] = [
    Printer { fields: &[F::X, F::Y], tokens: place },
    Printer {
        fields: &[F::W, F::H, F::LayoutSizingHorizontal, F::LayoutSizingVertical, F::MinWidth, F::MaxWidth, F::MinHeight, F::MaxHeight],
        tokens: size,
    },
    Printer {
        fields: &[F::LayoutMode, F::LayoutWrap, F::ItemSpacing, F::CounterAxisSpacing, F::PaddingTop, F::PaddingRight, F::PaddingBottom, F::PaddingLeft, F::PrimaryAxisAlignItems, F::CounterAxisAlignItems, F::LayoutPositioning, F::ClipsContent, F::GridColumnCount, F::GridRowCount],
        tokens: layout,
    },
    Printer { fields: &[F::Fills], tokens: fills },
    Printer { fields: &[F::Strokes, F::StrokeWeight, F::StrokeAlign, F::StrokeDashes, F::IndividualStrokeWeights], tokens: strokes },
    Printer { fields: &[F::CornerRadius, F::RectangleCornerRadii, F::CornerSmoothing], tokens: corners },
    Printer { fields: &[F::Opacity, F::BlendMode, F::Rotation, F::IsMask, F::MaskType], tokens: looks },
    Printer { fields: &[F::Effects], tokens: effects },
    Printer { fields: &[F::Style], tokens: style },
    Printer { fields: &[F::Interactions], tokens: interactions },
    Printer { fields: &[F::Gora], tokens: gora },
    Printer { fields: &[F::Visible, F::Locked], tokens: hidden },
    Printer { fields: &[F::Constraints], tokens: constraints },
    Printer { fields: &[F::PointCount, F::BooleanOperation], tokens: shape },
];

fn place(n: &Node, _: &dyn CompactCtx, parent: Option<SceneParent>) -> Option<Vec<String>> {
    if n.x.is_none() && n.y.is_none() {
        return Some(Vec::new());
    }
    let flow = parent.is_some_and(|p| p.layout.is_some()) && n.layout_positioning != Some(Positioning::Absolute);
    (!flow).then(|| vec![format!("{},{}", nn(n.x.unwrap_or(0.0)), nn(n.y.unwrap_or(0.0)))])
}

fn size(n: &Node, _: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let (sh, sv) = (n.layout_sizing_horizontal, n.layout_sizing_vertical);
    let fixed_w = n.w.filter(|_| sh.is_none_or(|s| s == SizingMode::Fixed));
    let fixed_h = n.h.filter(|_| sv.is_none_or(|s| s == SizingMode::Fixed));
    if let (Some(w), Some(h)) = (fixed_w, fixed_h) {
        out.push(format!("{}x{}", nn(w), nn(h)));
    } else {
        for (key, fixed, sizing) in [("w", fixed_w, sh), ("h", fixed_h, sv)] {
            match (fixed, sizing) {
                (Some(v), _) => out.push(format!("{key}={}", nn(v))),
                (None, Some(s @ (SizingMode::Fill | SizingMode::Hug))) => out.push(format!("{key}={}", s.as_str().to_lowercase())),
                _ => {}
            }
        }
    }
    for (key, v) in [("minw", n.min_width), ("maxw", n.max_width), ("minh", n.min_height), ("maxh", n.max_height)] {
        if let Some(v) = v {
            out.push(format!("{key}={}", nn(v)));
        }
    }
    Some(out)
}

fn layout(n: &Node, _: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    match n.layout_mode {
        Some(LayoutMode::Horizontal) => out.push("row".into()),
        Some(LayoutMode::Vertical) => out.push("col".into()),
        Some(LayoutMode::Grid) => out.push(format!("grid={}x{}", num_text(n.grid_column_count?), num_text(n.grid_row_count?))),
        _ => {}
    }
    if n.layout_wrap == Some(LayoutWrap::Wrap) {
        out.push("wrap".into());
    }
    if n.item_spacing.is_some() || n.counter_axis_spacing.is_some() {
        let gap = nn(n.item_spacing.unwrap_or(0.0));
        out.push(match n.counter_axis_spacing {
            Some(c) => format!("gap={gap},{}", nn(c)),
            None => format!("gap={gap}"),
        });
    }
    let (t, r, b, l) = (n.padding_top.unwrap_or(0.0), n.padding_right.unwrap_or(0.0), n.padding_bottom.unwrap_or(0.0), n.padding_left.unwrap_or(0.0));
    if [t, r, b, l].iter().any(|v| *v != 0.0 && !v.is_nan()) {
        out.push(if t == r && r == b && b == l {
            format!("pad={}", nn(t))
        } else if t == b && r == l {
            format!("pad={},{}", nn(t), nn(r))
        } else {
            format!("pad={},{},{},{}", nn(t), nn(r), nn(b), nn(l))
        });
    }
    if let Some(a) = n.primary_axis_align_items {
        out.push(format!("jc={}", match a {
            PrimaryAlign::Min => "start",
            PrimaryAlign::Center => "center",
            PrimaryAlign::Max => "end",
            PrimaryAlign::SpaceBetween => "between",
        }));
    }
    if let Some(a) = n.counter_axis_align_items {
        out.push(format!("ai={}", match a {
            CounterAlign::Min => "start",
            CounterAlign::Center => "center",
            CounterAlign::Max => "end",
            CounterAlign::Baseline => "baseline",
        }));
    }
    if n.layout_positioning == Some(Positioning::Absolute) {
        out.push("abs".into());
    }
    match n.clips_content {
        Some(true) => out.push("clip".into()),
        Some(false) => out.push("noclip".into()),
        None => {}
    }
    Some(out)
}

fn paint_text(p: &Paint) -> Option<String> {
    if p.visible == Some(false) {
        return None;
    }
    if p.paint_type == PaintType::Solid {
        let color = p.color.as_ref()?;
        return Some(match p.opacity.filter(|o| *o != 1.0) {
            Some(o) => format!("{color}/{}", nn(o)),
            None => color.clone(),
        });
    }
    if p.paint_type == PaintType::Image {
        let image = p.image_ref.as_ref().filter(|r| !r.is_empty())?;
        let mode = match p.scale_mode.unwrap_or(ScaleMode::Fill) {
            ScaleMode::Fill => "cover",
            ScaleMode::Fit => "contain",
            ScaleMode::Tile => "tile",
            ScaleMode::Stretch => "stretch",
        };
        return Some(format!("img:{image}/{mode}"));
    }
    let (stops, handles) = (p.gradient_stops.as_ref()?, p.gradient_handle_positions.as_ref()?);
    if handles.len() < 2 {
        return None;
    }
    let kind = match p.paint_type {
        PaintType::GradientLinear => "lin",
        PaintType::GradientRadial => "rad",
        PaintType::GradientAngular => "ang",
        PaintType::GradientDiamond => "dia",
        _ => return None,
    };
    let count = stops.len();
    let stops = stops
        .iter()
        .enumerate()
        .map(|(i, s)| {
            if (s.position - i as f64 / (count as f64 - 1.0)).abs() < 0.0001 { s.color.clone() } else { format!("{}@{}", s.color, nn(s.position)) }
        })
        .collect::<Vec<_>>()
        .join(",");
    if p.paint_type == PaintType::GradientLinear {
        let (s, e) = (handles[0], handles[1]);
        let angle = (jsmath::atan2(e.x - s.x, -(e.y - s.y)) * 180.0 / std::f64::consts::PI + 360.0) % 360.0;
        return Some(format!("lin({},{stops})", nn(angle)));
    }
    Some(format!("{kind}({stops})"))
}

fn paints_text(ps: &[Paint]) -> Option<String> {
    if ps.is_empty() {
        return Some("none".into());
    }
    Some(ps.iter().map(paint_text).collect::<Option<Vec<_>>>()?.join(","))
}

fn fills(n: &Node, _: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let Some(fills) = &n.fills else { return Some(Vec::new()) };
    let text = paints_text(fills)?;
    let key = if n.node_type == NodeType::Text { "c" } else { "fill" };
    Some(vec![format!("{key}={}", quote_if(&text))])
}

fn strokes(n: &Node, _: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let mut out = Vec::new();
    if let Some(strokes) = &n.strokes {
        let mut text = paints_text(strokes)?;
        let align = n.stroke_align.map(|a| match a {
            StrokeAlign::Inside => "in",
            StrokeAlign::Outside => "out",
            StrokeAlign::Center => "center",
        });
        if n.stroke_weight.is_some() || align.is_some() {
            text.push('/');
            if let Some(w) = n.stroke_weight {
                text.push_str(&nn(w));
            }
            if let Some(a) = align {
                text.push('/');
                text.push_str(a);
            }
        }
        out.push(format!("stroke={}", quote_if(&text)));
    } else if n.stroke_weight.is_some() || n.stroke_align.is_some() {
        return None;
    }
    if let Some(dashes) = &n.stroke_dashes {
        out.push(format!("dash={}", num_list(dashes)));
    }
    if let Some(s) = n.individual_stroke_weights {
        out.push(format!("sides={}", num_list(&[s.top, s.right, s.bottom, s.left])));
    }
    Some(out)
}

fn corners(n: &Node, _: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let mut out = Vec::new();
    if let Some(r) = &n.rectangle_corner_radii {
        out.push(format!("r={}", num_list(r)));
    } else if let Some(r) = n.corner_radius {
        out.push(format!("r={}", nn(r)));
    }
    if let Some(s) = n.corner_smoothing {
        out.push(format!("smooth={}", nn(s)));
    }
    Some(out)
}

fn looks(n: &Node, _: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let mut out = Vec::new();
    if let Some(o) = n.opacity {
        out.push(format!("op={}", nn(o)));
    }
    if let Some(mode) = n.blend_mode {
        let word = vocab::BLEND_WORDS.iter().find(|w| w.1 == mode.as_str())?.0;
        out.push(format!("blend={word}"));
    }
    if let Some(r) = n.rotation {
        out.push(format!("rot={}", nn(r)));
    }
    if n.is_mask == Some(true) {
        out.push(match n.mask_type {
            None | Some(MaskType::Alpha) => "mask".into(),
            Some(MaskType::Vector) => "mask=vec".into(),
            Some(MaskType::Luminance) => "mask=lum".into(),
        });
    }
    Some(out)
}

fn effects(n: &Node, _: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let mut out = Vec::new();
    for e in n.effects.iter().flatten() {
        match e.effect_type {
            EffectType::DropShadow | EffectType::InnerShadow => {
                let (offset, radius) = (e.offset?, e.radius?);
                let color = e.color.as_ref().filter(|c| !c.is_empty())?;
                let mut list = vec![offset.x, offset.y, radius];
                list.extend(e.spread.filter(|s| *s != 0.0));
                let key = if e.effect_type == EffectType::DropShadow { "shadow" } else { "ishadow" };
                out.push(format!("{key}={},{color}", num_list(&list)));
            }
            kind => {
                let key = if kind == EffectType::LayerBlur { "blur" } else { "bblur" };
                out.push(format!("{key}={}", nn(e.radius?)));
            }
        }
    }
    Some(out)
}

/// The named text style a style is exactly, or `None`.
fn style_name(s: &TypeStyle) -> Option<&'static str> {
    if s.font_family.as_deref() != Some(BUILTIN_FONT) || s.line_height_unit != Some(LineHeightUnit::Pixels) {
        return None;
    }
    TEXT_STYLES
        .iter()
        .find(|(_, sp)| s.font_weight == Some(sp.weight) && s.font_size == Some(sp.size) && s.line_height_px == Some(sp.line_height) && s.letter_spacing == sp.letter_spacing)
        .map(|t| t.0)
}

fn style(n: &Node, _: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let Some(s) = n.style.as_deref() else { return Some(Vec::new()) };
    let mut out: Vec<String> = Vec::new();
    let named = style_name(s);
    if let Some(name) = named {
        out.push(format!("t={name}"));
        let spacing = TEXT_STYLES.iter().find(|t| t.0 == name).and_then(|t| t.1.letter_spacing);
        if let Some(ls) = s.letter_spacing
            && Some(ls) != spacing
        {
            out.push(format!("ls={}", nn(ls)));
        }
    } else if s.font_family.is_some() || s.font_weight.is_some() || s.font_size.is_some() {
        let family = s.font_family.as_deref().unwrap_or("");
        let family = if family.chars().any(|c| js::is_space(c) || matches!(c, '"' | '=' | '(' | ')' | '/')) { quote(family) } else { family.to_string() };
        let opt = |v: Option<f64>| v.map(num_text).unwrap_or_default();
        let mut f = format!("{family}/{}/{}", opt(s.font_weight), opt(s.font_size));
        if let Some(lh) = s.line_height_px {
            if s.line_height_unit != Some(LineHeightUnit::Pixels) {
                return None;
            }
            f.push('/');
            f.push_str(&nn(lh));
        }
        out.push(format!("font={f}"));
    } else if let Some(lh) = s.line_height_px {
        out.push(format!("lh={}", nn(lh)));
    }
    if named.is_none()
        && let Some(ls) = s.letter_spacing
    {
        out.push(format!("ls={}", nn(ls)));
    }
    if let Some(a) = s.text_align_horizontal {
        out.push(format!("ta={}", match a {
            TextAlignHorizontal::Left => "left",
            TextAlignHorizontal::Center => "center",
            TextAlignHorizontal::Right => "right",
            TextAlignHorizontal::Justified => "just",
        }));
    }
    if let Some(a) = s.text_align_vertical {
        out.push(format!("va={}", match a {
            TextAlignVertical::Top => "top",
            TextAlignVertical::Center => "mid",
            TextAlignVertical::Bottom => "bottom",
        }));
    }
    if let Some(c) = s.text_case {
        let word = match c {
            TextCase::Upper => "upper",
            TextCase::Lower => "lower",
            TextCase::Title => "title",
            TextCase::Original => "none",
            TextCase::SmallCaps => "smallcaps",
            TextCase::SmallCapsForced => return None,
        };
        out.push(format!("case={word}"));
    }
    match s.text_decoration {
        Some(TextDecoration::Underline) => out.push("u".into()),
        Some(TextDecoration::Strikethrough) => out.push("strike".into()),
        _ => {}
    }
    if s.italic == Some(true) {
        out.push("italic".into());
    }
    if let Some(a) = s.text_auto_resize {
        out.push(format!("auto={}", match a {
            TextAutoResize::WidthAndHeight => "wh",
            TextAutoResize::Height => "h",
            TextAutoResize::None => "none",
            TextAutoResize::Truncate => "truncate",
        }));
    }
    if s.text_truncation == Some(TextTruncation::Ending)
        && let Some(lines) = s.max_lines
    {
        out.push(format!("lines={}", num_text(lines)));
    }
    Some(out)
}

/// `value * 1000` of a JSON value, as JavaScript coerces it.
fn times_1000(v: &Value) -> f64 {
    let n = match v {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => json::overflow(s).or_else(|| js::number(s)).unwrap_or(f64::NAN),
        other => js::number(&js::string(other)).unwrap_or(f64::NAN),
    };
    n * 1000.0
}

fn interactions(n: &Node, ctx: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let Some(list) = n.interactions.as_ref().filter(|l| !l.is_empty()) else { return Some(Vec::new()) };
    let [i] = list.as_slice() else { return None };
    let [a] = i.actions.as_deref()? else { return None };
    let text = |m: &Map<String, Value>, key: &str| m.get(key).and_then(Value::as_str).map(str::to_string);
    let mut out: Vec<String> = Vec::new();
    let trigger = i.trigger.as_ref().and_then(|t| t.get("type")).filter(|t| !t.is_null()).map(js::string).unwrap_or_default();
    let kind = text(a, "type").unwrap_or_default();
    match kind.as_str() {
        "BACK" => out.push("go=back".into()),
        "URL" => {
            let url = a.get("url").map_or_else(|| "undefined".to_string(), js::string);
            out.push(format!("go={}", quote_if(&format!("url:{url}"))));
        }
        "NODE" => {
            let destination = text(a, "destinationId")?;
            let reference = ctx.board_ref_of(&destination).filter(|r| !r.is_empty())?;
            let target = if a.get("navigation").and_then(Value::as_str) == Some("OVERLAY") { format!("overlay:{reference}") } else { reference };
            out.push(format!("go={}", quote_if(&target)));
            if let Some(tr) = a.get("transition").filter(|t| js::truthy(t)) {
                let kind = tr.get("type").and_then(Value::as_str);
                let direction = tr.get("direction");
                let anim = vocab::ANIM_PRINT.iter().find(|word| {
                    vocab::ANIMS.iter().find(|e| e.0 == **word).is_some_and(|e| {
                        kind == Some(e.1) && match e.2 {
                            Some(d) => direction.and_then(Value::as_str) == Some(d),
                            None => direction.is_none(),
                        }
                    })
                })?;
                out.push(format!("anim={anim}"));
                if let Some(duration) = tr.get("duration") {
                    out.push(format!("ms={}", nn(times_1000(duration))));
                }
                if let Some(ease) = tr.get("easing").and_then(|e| e.get("type")).and_then(Value::as_str) {
                    let word = match ease {
                        "EASE_OUT" => Some("out"),
                        "EASE_IN" => Some("in"),
                        "EASE_IN_AND_OUT" => Some("inout"),
                        "LINEAR" => Some("linear"),
                        _ => None,
                    };
                    if let Some(word) = word {
                        out.push(format!("ease={word}"));
                    }
                }
            }
        }
        _ => return None,
    }
    if trigger != "ON_CLICK" {
        let word = get(&[("ON_CLICK", "click"), ("ON_PRESS", "press"), ("ON_HOVER", "hover"), ("ON_DRAG", "drag")], &trigger)?;
        out.push(format!("on={word}"));
    }
    Some(out)
}

fn gora(n: &Node, _: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let Some(g) = n.gora.as_deref() else { return Some(Vec::new()) };
    // `kit` is gone by now; a key Gora does not know has no short form
    if g.kit.is_some() || !g.extra.is_empty() {
        return None;
    }
    let mut out = Vec::new();
    if let Some(role) = &g.role {
        out.push(format!("role={}", quote_if(role)));
    }
    if let Some(icon) = &g.icon {
        out.push(format!("icon={}", quote_if(icon)));
    }
    match &g.bind {
        Some(BindValue::Bind(_)) => return None, // an object binding is kept whole in raw=
        Some(BindValue::Key(key)) => out.push(format!("bind={}", quote_if(key))),
        None => {}
    }
    if let Some(data) = &g.data {
        if data.keys().any(|k| k != "source" && k != "repeat") {
            return None;
        }
        if let Some(source) = data.get("source").and_then(Value::as_str) {
            out.push(format!("data={}", quote_if(source)));
        }
        if let Some(repeat) = data.get("repeat").and_then(Value::as_str) {
            out.push(format!("repeat={}", quote_if(repeat)));
        }
    }
    if let Some(note) = &g.note {
        out.push(format!("note={}", quote_if(note)));
    }
    if let Some(go) = &g.go
        && n.interactions.as_ref().is_none_or(Vec::is_empty)
    {
        out.push(format!("go={}", quote_if(go)));
    }
    Some(out)
}

fn hidden(n: &Node, _: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let mut out = Vec::new();
    if n.visible == Some(false) {
        out.push("hide".into());
    }
    if n.locked == Some(true) {
        out.push("lock".into());
    }
    Some(out)
}

fn constraints(n: &Node, _: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let Some(c) = n.constraints else { return Some(Vec::new()) };
    let side = |v: Constraint, words: [&'static str; 5]| match v {
        Constraint::Min => Some(words[0]),
        Constraint::Max => Some(words[1]),
        Constraint::Center => Some(words[2]),
        Constraint::Stretch => Some(words[3]),
        Constraint::Scale => Some(words[4]),
        _ => None,
    };
    let h = side(c.horizontal, ["l", "r", "c", "lr", "scale"])?;
    let v = side(c.vertical, ["t", "b", "c", "tb", "scale"])?;
    Some(vec![format!("constraints={h},{v}")])
}

fn shape(n: &Node, _: &dyn CompactCtx, _: Option<SceneParent>) -> Option<Vec<String>> {
    let mut out = Vec::new();
    if let Some(points) = n.point_count
        && !(n.node_type == NodeType::Star && points == 5.0)
    {
        out.push(format!("pts={}", num_text(points)));
    }
    if let Some(op) = n.boolean_operation
        && !(n.node_type == NodeType::BooleanOperation && op == BooleanOp::Union)
    {
        out.push(format!("bool={}", match op {
            BooleanOp::Union => "union",
            BooleanOp::Subtract => "sub",
            BooleanOp::Intersect => "int",
            BooleanOp::Exclude => "xor",
        }));
    }
    Some(out)
}
