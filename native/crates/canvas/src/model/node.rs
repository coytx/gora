//! The node: one registry of its fields that parses, validates, orders the keys and drops the defaults.
use super::enums::*;
use super::values::*;
use crate::schema::{Cx, array, bag, boolean, num, record, text};
use crate::write::{Obj, WriteJson, to_value};
use indexmap::IndexMap;
use serde_json::{Map, Value};

/// Each line: struct field, `Field` variant, JSON name, type, schema, and (after `if`) when the value is the default that is not written.
macro_rules! node_fields {
    ($($(#[$meta:meta])* $field:ident $variant:ident $name:literal: $ty:ty = $parse:expr $(, if $skip:expr)?;)+) => {
        /// The name of a node field; the order is the order the keys are written.
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum Field { $($variant),+ }

        impl Field {
            pub const ALL: &'static [Field] = &[$(Field::$variant),+];

            pub const fn name(self) -> &'static str {
                match self { $(Field::$variant => $name),+ }
            }

            pub fn from_name(name: &str) -> Option<Field> {
                match name { $($name => Some(Field::$variant),)+ _ => None }
            }
        }

        /// A validated value of one field.
        #[derive(Clone, Debug, PartialEq)]
        pub enum FieldValue { $($variant($ty)),+ }

        impl FieldValue {
            pub fn field(&self) -> Field {
                match self { $(FieldValue::$variant(_) => Field::$variant),+ }
            }

            pub fn to_value(&self) -> Value {
                match self { $(FieldValue::$variant(v) => to_value(v)),+ }
            }

            pub(crate) fn parse(field: Field, v: &Value, cx: &mut Cx) -> Option<FieldValue> {
                match field {
                    $(Field::$variant => {
                        let parse: fn(&Value, &mut Cx) -> Option<$ty> = $parse;
                        parse(v, cx).map(FieldValue::$variant)
                    })+
                }
            }
        }

        #[derive(Clone, Debug, PartialEq)]
        pub struct Node {
            /// The Figma id verbatim (`12:34`, `I12:34;56:78`); a node made in Gora gets a short id.
            pub id: String,
            pub node_type: NodeType,
            pub name: String,
            /// Parent node id; absent on the root of a board.
            pub p: Option<String>,
            $($(#[$meta])* pub $field: Option<$ty>,)+
        }

        impl Node {
            pub fn new(id: impl Into<String>, node_type: NodeType, name: impl Into<String>) -> Node {
                Node { id: id.into(), node_type, name: name.into(), p: None, $($field: None,)+ }
            }

            pub fn get(&self, field: Field) -> Option<FieldValue> {
                match field { $(Field::$variant => self.$field.clone().map(FieldValue::$variant)),+ }
            }

            pub fn has(&self, field: Field) -> bool {
                match field { $(Field::$variant => self.$field.is_some()),+ }
            }

            pub fn set(&mut self, value: FieldValue) {
                match value { $(FieldValue::$variant(v) => self.$field = Some(v)),+ }
            }

            pub fn unset(&mut self, field: Field) {
                match field { $(Field::$variant => self.$field = None),+ }
            }

            /// The fields that are written, in order, without `ext`.
            pub(crate) fn write_fields(&self, o: &mut Obj<'_>) {
                $(if let Some(v) = &self.$field {
                    let skip: Option<fn(&$ty) -> bool> = node_fields!(@skip $($skip)?);
                    if Field::$variant != Field::Ext && !skip.is_some_and(|skip| skip(v)) {
                        v.write(o.key($name));
                    }
                })+
            }
        }
    };
    (@skip) => { None };
    (@skip $skip:expr) => { Some($skip) };
}

fn zero(v: &f64) -> bool {
    *v == 0.0
}

node_fields! {
    x X "x": f64 = num;
    y Y "y": f64 = num;
    w W "w": f64 = num;
    h H "h": f64 = num;
    rotation Rotation "rotation": f64 = num, if zero;
    /// A reflection of the node's own axes, applied before the rotation.
    flip Flip "flip": Flip = Flip::parse;
    visible Visible "visible": bool = boolean, if |v| *v;
    locked Locked "locked": bool = boolean, if |v| !*v;
    opacity Opacity "opacity": f64 = num, if |v| *v == 1.0;
    blend_mode BlendMode "blendMode": BlendMode = BlendMode::parse;
    is_mask IsMask "isMask": bool = boolean, if |v| !*v;
    mask_type MaskType "maskType": MaskType = MaskType::parse;
    clips_content ClipsContent "clipsContent": bool = boolean, if |v| !*v;
    constraints Constraints "constraints": Constraints = Constraints::parse, if |v| v.horizontal == Constraint::Min && v.vertical == Constraint::Min;
    layout_mode LayoutMode "layoutMode": LayoutMode = LayoutMode::parse, if |v| *v == LayoutMode::None;
    layout_wrap LayoutWrap "layoutWrap": LayoutWrap = LayoutWrap::parse, if |v| *v == LayoutWrap::NoWrap;
    primary_axis_sizing_mode PrimaryAxisSizingMode "primaryAxisSizingMode": AxisSizing = AxisSizing::parse, if |v| *v == AxisSizing::Fixed;
    counter_axis_sizing_mode CounterAxisSizingMode "counterAxisSizingMode": AxisSizing = AxisSizing::parse, if |v| *v == AxisSizing::Fixed;
    primary_axis_align_items PrimaryAxisAlignItems "primaryAxisAlignItems": PrimaryAlign = PrimaryAlign::parse, if |v| *v == PrimaryAlign::Min;
    counter_axis_align_items CounterAxisAlignItems "counterAxisAlignItems": CounterAlign = CounterAlign::parse, if |v| *v == CounterAlign::Min;
    counter_axis_align_content CounterAxisAlignContent "counterAxisAlignContent": AlignContent = AlignContent::parse, if |v| *v == AlignContent::Auto;
    padding_left PaddingLeft "paddingLeft": f64 = num, if zero;
    padding_right PaddingRight "paddingRight": f64 = num, if zero;
    padding_top PaddingTop "paddingTop": f64 = num, if zero;
    padding_bottom PaddingBottom "paddingBottom": f64 = num, if zero;
    item_spacing ItemSpacing "itemSpacing": f64 = num, if zero;
    counter_axis_spacing CounterAxisSpacing "counterAxisSpacing": f64 = num, if zero;
    item_reverse_z_index ItemReverseZIndex "itemReverseZIndex": bool = boolean;
    strokes_included_in_layout StrokesIncludedInLayout "strokesIncludedInLayout": bool = boolean;
    grid_column_count GridColumnCount "gridColumnCount": f64 = num;
    grid_row_count GridRowCount "gridRowCount": f64 = num;
    grid_column_gap GridColumnGap "gridColumnGap": f64 = num;
    grid_row_gap GridRowGap "gridRowGap": f64 = num;
    grid_columns_sizing GridColumnsSizing "gridColumnsSizing": String = text::<400>;
    grid_rows_sizing GridRowsSizing "gridRowsSizing": String = text::<400>;
    layout_positioning LayoutPositioning "layoutPositioning": Positioning = Positioning::parse, if |v| *v == Positioning::Auto;
    layout_align LayoutAlign "layoutAlign": LayoutAlign = LayoutAlign::parse, if |v| *v == LayoutAlign::Inherit;
    layout_grow LayoutGrow "layoutGrow": f64 = zero_or_one, if zero;
    layout_sizing_horizontal LayoutSizingHorizontal "layoutSizingHorizontal": SizingMode = SizingMode::parse;
    layout_sizing_vertical LayoutSizingVertical "layoutSizingVertical": SizingMode = SizingMode::parse;
    min_width MinWidth "minWidth": f64 = num;
    max_width MaxWidth "maxWidth": f64 = num;
    min_height MinHeight "minHeight": f64 = num;
    max_height MaxHeight "maxHeight": f64 = num;
    grid_child_horizontal_align GridChildHorizontalAlign "gridChildHorizontalAlign": GridAlign = GridAlign::parse;
    grid_child_vertical_align GridChildVerticalAlign "gridChildVerticalAlign": GridAlign = GridAlign::parse;
    grid_row_span GridRowSpan "gridRowSpan": f64 = num;
    grid_column_span GridColumnSpan "gridColumnSpan": f64 = num;
    grid_row_anchor_index GridRowAnchorIndex "gridRowAnchorIndex": f64 = num;
    grid_column_anchor_index GridColumnAnchorIndex "gridColumnAnchorIndex": f64 = num;
    fills Fills "fills": Vec<Paint> = |v, cx| array(v, cx, Paint::parse), if |v| v.is_empty();
    strokes Strokes "strokes": Vec<Paint> = |v, cx| array(v, cx, Paint::parse), if |v| v.is_empty();
    stroke_weight StrokeWeight "strokeWeight": f64 = num;
    stroke_align StrokeAlign "strokeAlign": StrokeAlign = StrokeAlign::parse;
    individual_stroke_weights IndividualStrokeWeights "individualStrokeWeights": StrokeWeights = StrokeWeights::parse;
    stroke_dashes StrokeDashes "strokeDashes": Vec<f64> = |v, cx| array(v, cx, num);
    stroke_cap StrokeCap "strokeCap": StrokeCap = StrokeCap::parse;
    stroke_join StrokeJoin "strokeJoin": StrokeJoin = StrokeJoin::parse;
    corner_radius CornerRadius "cornerRadius": f64 = num;
    /// Four numbers: top left, top right, bottom right, bottom left.
    rectangle_corner_radii RectangleCornerRadii "rectangleCornerRadii": Vec<f64> = corner_radii;
    corner_smoothing CornerSmoothing "cornerSmoothing": f64 = num;
    effects Effects "effects": Vec<Effect> = |v, cx| array(v, cx, Effect::parse), if |v| v.is_empty();
    characters Characters "characters": String = text::<100_000>;
    style Style "style": Box<TypeStyle> = |v, cx| TypeStyle::parse(v, cx).map(Box::new);
    character_style_overrides CharacterStyleOverrides "characterStyleOverrides": Vec<f64> = |v, cx| array(v, cx, num);
    style_override_table StyleOverrideTable "styleOverrideTable": IndexMap<String, TypeStyle> = |v, cx| record(v, cx, TypeStyle::parse);
    fill_geometry FillGeometry "fillGeometry": Vec<GeometryPath> = |v, cx| array(v, cx, GeometryPath::parse);
    stroke_geometry StrokeGeometry "strokeGeometry": Vec<GeometryPath> = |v, cx| array(v, cx, GeometryPath::parse);
    boolean_operation BooleanOperation "booleanOperation": BooleanOp = BooleanOp::parse;
    arc_data ArcData "arcData": ArcData = ArcData::parse;
    point_count PointCount "pointCount": f64 = num;
    star_inner_radius StarInnerRadius "starInnerRadius": f64 = num;
    component_id ComponentId "componentId": String = text::<120>;
    component_properties ComponentProperties "componentProperties": Map<String, Value> = bag;
    /// Overrides of an instance: the id of a node inside the component (`3:4`, nested `3:4;5:6`) to the fields that differ.
    overrides Overrides "overrides": IndexMap<String, Map<String, Value>> = dictionary;
    variant_properties VariantProperties "variantProperties": IndexMap<String, String> = |v, cx| record(v, cx, crate::schema::string);
    interactions Interactions "interactions": Vec<Interaction> = |v, cx| array(v, cx, Interaction::parse);
    gora Gora "gora": Box<Gora> = |v, cx| Gora::parse(v, cx).map(Box::new);
    /// Unknown fields, kept verbatim and written with sorted keys.
    ext Ext "ext": Map<String, Value> = bag;
}

impl Default for Node {
    fn default() -> Node {
        Node::new("", NodeType::Frame, "")
    }
}

/// The issues of one field value, the way `parseField` words them: the first two, `path: message`.
pub(crate) fn field_message(cx: &Cx) -> String {
    cx.issues.iter().take(2).map(|i| if i.path.is_empty() { i.message.clone() } else { format!("{}: {}", i.path, i.message) }).collect::<Vec<_>>().join("; ")
}

/// One field through its schema.
pub fn parse_field(field: Field, value: &Value) -> Result<FieldValue, String> {
    let mut cx = Cx::default();
    match FieldValue::parse(field, value, &mut cx) {
        Some(v) if cx.count == 0 => Ok(v),
        _ => Err(field_message(&cx)),
    }
}

pub fn is_container(t: NodeType) -> bool {
    matches!(t, NodeType::Frame | NodeType::Group | NodeType::Section | NodeType::Component | NodeType::ComponentSet | NodeType::Instance | NodeType::BooleanOperation)
}

/// `^[A-Za-z0-9_.:;-]{1,120}$`
pub fn is_id(s: &str) -> bool {
    (1..=120).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b';' | b'-'))
}
