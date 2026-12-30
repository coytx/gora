//! The objects inside a node: paints, effects, text style, geometry, prototype and Gora's own layer.
use super::color::color;
use super::enums::*;
use crate::schema::{Cx, Fields, array, bag, boolean, exactly, expected, num, raw_number, record, text, union};
use crate::write::{Obj, WriteJson};
use indexmap::IndexMap;
use serde_json::{Map, Value};

/// A struct that is a `z.object`: `key` is the JSON name, `req`/`opt` whether it may be left out, `parse` its schema. With
/// `passthrough` the unknown keys are kept in `extra`, otherwise they are stripped.
macro_rules! object {
    ($(#[$meta:meta])* $name:ident $(passthrough $extra:ident)? { $($(#[$fmeta:meta])* $field:ident: $key:literal $need:ident $ty:ty = $parse:expr),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Debug, PartialEq)]
        pub struct $name {
            $($(#[$fmeta])* pub $field: object!(@type $need $ty),)+
            $(
                /// Keys Gora does not know, kept as they came.
                pub $extra: Map<String, Value>,
            )?
        }

        impl $name {
            pub const KEYS: &'static [&'static str] = &[$($key),+];

            pub(crate) fn parse(v: &Value, cx: &mut Cx) -> Option<Self> {
                let mut f = Fields::new(v, cx)?;
                $(let $field = f.$need(cx, $key, $parse);)+
                if !f.ok {
                    return None;
                }
                Some($name {
                    $($field: object!(@take $need $field),)+
                    $($extra: f.rest(Self::KEYS),)?
                })
            }
        }

        impl WriteJson for $name {
            fn write(&self, out: &mut String) {
                let mut o = Obj::new(out);
                $(o.indices(&self.$extra);)?
                $(object!(@write $need o, $key, self.$field);)+
                $(o.extra(&self.$extra);)?
                o.end();
            }
        }
    };
    (@type req $ty:ty) => { $ty };
    (@type opt $ty:ty) => { Option<$ty> };
    (@take req $v:ident) => { $v? };
    (@take opt $v:ident) => { $v };
    (@write req $o:ident, $key:literal, $v:expr) => { $o.field($key, &$v) };
    (@write opt $o:ident, $key:literal, $v:expr) => { $o.opt($key, &$v) };
}

object!(#[derive(Default, Copy)] Vec2 {
    x: "x" req f64 = num,
    y: "y" req f64 = num,
});

object!(GradientStop {
    position: "position" req f64 = num,
    color: "color" req String = color,
});

fn row(v: &Value, cx: &mut Cx) -> Option<Vec<f64>> {
    exactly(v, cx, 3, num)
}

/// Two rows of three numbers (`[[a, c, tx], [b, d, ty]]`).
fn matrix(v: &Value, cx: &mut Cx) -> Option<Vec<Vec<f64>>> {
    exactly(v, cx, 2, row)
}

object!(Paint passthrough extra {
    paint_type: "type" req PaintType = PaintType::parse,
    visible: "visible" opt bool = boolean,
    opacity: "opacity" opt f64 = num,
    blend_mode: "blendMode" opt BlendMode = BlendMode::parse,
    color: "color" opt String = color,
    gradient_stops: "gradientStops" opt Vec<GradientStop> = |v, cx| array(v, cx, GradientStop::parse),
    gradient_handle_positions: "gradientHandlePositions" opt Vec<Vec2> = |v, cx| array(v, cx, Vec2::parse),
    scale_mode: "scaleMode" opt ScaleMode = ScaleMode::parse,
    /// `media/<hash>.<ext>`, or a placeholder `fig:<hash>` until the image is downloaded.
    image_ref: "imageRef" opt String = text::<1000>,
    image_transform: "imageTransform" opt Vec<Vec<f64>> = matrix,
    scaling_factor: "scalingFactor" opt f64 = num,
    rotation: "rotation" opt f64 = num,
});

impl Paint {
    pub fn new(paint_type: PaintType) -> Self {
        Paint {
            paint_type,
            visible: None,
            opacity: None,
            blend_mode: None,
            color: None,
            gradient_stops: None,
            gradient_handle_positions: None,
            scale_mode: None,
            image_ref: None,
            image_transform: None,
            scaling_factor: None,
            rotation: None,
            extra: Map::new(),
        }
    }

    pub fn solid(color: impl Into<String>) -> Self {
        Paint { color: Some(color.into()), ..Paint::new(PaintType::Solid) }
    }
}

object!(Effect passthrough extra {
    effect_type: "type" req EffectType = EffectType::parse,
    visible: "visible" opt bool = boolean,
    color: "color" opt String = color,
    offset: "offset" opt Vec2 = Vec2::parse,
    radius: "radius" opt f64 = num,
    spread: "spread" opt f64 = num,
    blend_mode: "blendMode" opt BlendMode = BlendMode::parse,
    show_shadow_behind_node: "showShadowBehindNode" opt bool = boolean,
});

object!(Hyperlink passthrough extra {
    link_type: "type" req HyperlinkType = HyperlinkType::parse,
    url: "url" opt String = text::<2000>,
    node_id: "nodeID" opt String = text::<120>,
});

/// `z.string().max(400).nullable()`: `Some(None)` is a written `null`.
fn nullable_name(v: &Value, cx: &mut Cx) -> Option<Option<String>> {
    if v.is_null() { Some(None) } else { text::<400>(v, cx).map(Some) }
}

impl WriteJson for Option<String> {
    fn write(&self, out: &mut String) {
        match self {
            Some(s) => s.write(out),
            None => out.push_str("null"),
        }
    }
}

/// `z.record(z.number())`: not rounded.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct OpentypeFlags(pub IndexMap<String, f64>);

impl OpentypeFlags {
    fn parse(v: &Value, cx: &mut Cx) -> Option<Self> {
        record(v, cx, raw_number).map(OpentypeFlags)
    }
}

impl WriteJson for OpentypeFlags {
    fn write(&self, out: &mut String) {
        let exact: Map<String, Value> = self.0.iter().map(|(k, v)| (k.clone(), Value::from(*v))).collect();
        exact.write(out);
    }
}

object!(#[derive(Default)] TypeStyle passthrough extra {
    font_family: "fontFamily" opt String = text::<400>,
    font_post_script_name: "fontPostScriptName" opt Option<String> = nullable_name,
    font_weight: "fontWeight" opt f64 = num,
    font_size: "fontSize" opt f64 = num,
    italic: "italic" opt bool = boolean,
    text_case: "textCase" opt TextCase = TextCase::parse,
    text_decoration: "textDecoration" opt TextDecoration = TextDecoration::parse,
    letter_spacing: "letterSpacing" opt f64 = num,
    line_height_px: "lineHeightPx" opt f64 = num,
    line_height_percent_font_size: "lineHeightPercentFontSize" opt f64 = num,
    line_height_unit: "lineHeightUnit" opt LineHeightUnit = LineHeightUnit::parse,
    text_align_horizontal: "textAlignHorizontal" opt TextAlignHorizontal = TextAlignHorizontal::parse,
    text_align_vertical: "textAlignVertical" opt TextAlignVertical = TextAlignVertical::parse,
    text_auto_resize: "textAutoResize" opt TextAutoResize = TextAutoResize::parse,
    text_truncation: "textTruncation" opt TextTruncation = TextTruncation::parse,
    max_lines: "maxLines" opt f64 = num,
    paragraph_spacing: "paragraphSpacing" opt f64 = num,
    paragraph_indent: "paragraphIndent" opt f64 = num,
    fills: "fills" opt Vec<Paint> = |v, cx| array(v, cx, Paint::parse),
    hyperlink: "hyperlink" opt Hyperlink = Hyperlink::parse,
    opentype_flags: "opentypeFlags" opt OpentypeFlags = OpentypeFlags::parse,
});

object!(GeometryPath passthrough extra {
    path: "path" req String = text::<200_000>,
    winding_rule: "windingRule" opt WindingRule = WindingRule::parse,
    override_id: "overrideID" opt f64 = num,
});

/// A trigger or an action: an open object whose `type` is checked.
fn typed_object(v: &Value, cx: &mut Cx) -> Option<Map<String, Value>> {
    let mut f = Fields::new(v, cx)?;
    let kind = f.req(cx, "type", text::<40>)?;
    let mut out = Map::new();
    out.insert("type".into(), Value::String(kind));
    out.extend(f.rest(&["type"]));
    Some(out)
}

/// A Figma reaction, kept in its own shape: `trigger` and `actions` are open objects with `type` first.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Interaction {
    /// `None` is a written `null`.
    pub trigger: Option<Map<String, Value>>,
    pub actions: Option<Vec<Map<String, Value>>>,
    pub extra: Map<String, Value>,
}

impl Interaction {
    pub(crate) fn parse(v: &Value, cx: &mut Cx) -> Option<Self> {
        let mut f = Fields::new(v, cx)?;
        let trigger = f.req(cx, "trigger", |v, cx| if v.is_null() { Some(None) } else { typed_object(v, cx).map(Some) });
        let actions = f.opt(cx, "actions", |v, cx| array(v, cx, typed_object));
        if !f.ok {
            return None;
        }
        Some(Interaction { trigger: trigger?, actions, extra: f.rest(&["trigger", "actions"]) })
    }
}

impl WriteJson for Interaction {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.indices(&self.extra);
        match &self.trigger {
            Some(t) => o.field("trigger", t),
            None => o.field("trigger", &Value::Null),
        };
        o.opt("actions", &self.actions);
        o.extra(&self.extra);
        o.end();
    }
}

fn max120(v: &Value, cx: &mut Cx) -> Option<String> {
    text::<120>(v, cx)
}

object!(
    /// Boards that show the loading, empty and error state of a read.
    #[derive(Default)] BindStates {
    loading: "loading" opt String = max120,
    empty: "empty" opt String = max120,
    error: "error" opt String = max120,
});

object!(
    /// A backend binding of a node (`links` reads and projects it). Unknown keys are dropped.
    Bind {
    kind: "kind" req BindKind = BindKind::parse,
    endpoint: "endpoint" opt String = text::<400>,
    data: "data" opt String = text::<60>,
    path: "path" opt String = text::<400>,
    bind_as: "as" opt BindAs = BindAs::parse,
    item: "item" opt String = text::<400>,
    form: "form" opt String = text::<400>,
    field: "field" opt String = text::<400>,
    on: "on" opt BindOn = BindOn::parse,
    args: "args" opt IndexMap<String, String> = |v, cx| record(v, cx, max120),
    states: "states" opt BindStates = BindStates::parse,
    planned: "planned" opt bool = boolean,
    by: "by" opt BindBy = BindBy::parse,
});

impl Bind {
    pub fn new(kind: BindKind) -> Self {
        Bind { kind, endpoint: None, data: None, path: None, bind_as: None, item: None, form: None, field: None, on: None, args: None, states: None, planned: None, by: None }
    }

    /// Checks an already typed binding against the schema's limits (`BindSchema.safeParse`).
    pub fn validated(&self) -> Option<Bind> {
        let mut cx = Cx::default();
        Bind::parse(&crate::write::to_value(self), &mut cx).filter(|_| cx.count == 0)
    }
}

/// `gora.bind`: a binding object, or (old files) a request key.
#[derive(Clone, Debug, PartialEq)]
#[allow(clippy::large_enum_variant)]
pub enum BindValue {
    Key(String),
    Bind(Bind),
}

impl BindValue {
    fn parse(v: &Value, cx: &mut Cx) -> Option<Self> {
        union(v, cx, &[|v, cx| text::<400>(v, cx).map(BindValue::Key), |v, cx| Bind::parse(v, cx).map(BindValue::Bind)])
    }
}

impl WriteJson for BindValue {
    fn write(&self, out: &mut String) {
        match self {
            BindValue::Key(s) => s.write(out),
            BindValue::Bind(b) => b.write(out),
        }
    }
}

object!(
    /// Layer B: what makes a design an app.
    #[derive(Default)] Gora passthrough extra {
    role: "role" opt String = text::<400>,
    bind: "bind" opt BindValue = BindValue::parse,
    go: "go" opt String = text::<400>,
    data: "data" opt Map<String, Value> = bag,
    note: "note" opt String = text::<2000>,
    /// A Gora icon name: the node draws that glyph with its stroke colour.
    icon: "icon" opt String = text::<400>,
    /// The kit call that made this node.
    kit: "kit" opt String = text::<2000>,
});

object!(#[derive(Copy)] Constraints {
    horizontal: "horizontal" req Constraint = Constraint::parse,
    vertical: "vertical" req Constraint = Constraint::parse,
});

object!(#[derive(Copy, Default)] StrokeWeights {
    top: "top" req f64 = num,
    right: "right" req f64 = num,
    bottom: "bottom" req f64 = num,
    left: "left" req f64 = num,
});

object!(#[derive(Copy, Default)] ArcData {
    starting_angle: "startingAngle" req f64 = num,
    ending_angle: "endingAngle" req f64 = num,
    inner_radius: "innerRadius" req f64 = num,
});

/// `layoutGrow`: `z.union([z.literal(0), z.literal(1)])`.
pub(crate) fn zero_or_one(v: &Value, cx: &mut Cx) -> Option<f64> {
    match v.as_f64() {
        Some(n) if n == 0.0 || n == 1.0 => Some(n),
        _ => {
            cx.add("Invalid input");
            None
        }
    }
}

pub(crate) fn corner_radii(v: &Value, cx: &mut Cx) -> Option<Vec<f64>> {
    exactly(v, cx, 4, num)
}

pub(crate) fn dictionary(v: &Value, cx: &mut Cx) -> Option<IndexMap<String, Map<String, Value>>> {
    record(v, cx, |v, cx| match v {
        Value::Object(_) => bag(v, cx),
        other => expected(cx, "object", other),
    })
}
