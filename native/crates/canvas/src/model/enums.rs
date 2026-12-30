//! The closed string sets of the model (the Figma values).
use crate::schema::{Cx, type_name};
use crate::write::WriteJson;
use serde_json::Value;

/// `z.enum`: the value must be one of the strings.
macro_rules! str_enum {
    ($(#[$meta:meta])* $name:ident { $($var:ident = $s:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum $name { $($var),+ }

        impl $name {
            pub const ALL: &'static [$name] = &[$($name::$var),+];
            pub const NAMES: &'static [&'static str] = &[$($s),+];

            pub const fn as_str(self) -> &'static str {
                match self { $($name::$var => $s),+ }
            }

            #[allow(clippy::should_implement_trait)]
            pub fn from_str(s: &str) -> Option<Self> {
                match s { $($s => Some($name::$var),)+ _ => None }
            }

            #[allow(dead_code)] // the node type is read without the schema
            pub(crate) fn parse(v: &Value, cx: &mut Cx) -> Option<Self> {
                let found = v.as_str().and_then(Self::from_str);
                if found.is_none() {
                    bad_enum(v, cx, Self::NAMES);
                }
                found
            }
        }

        impl WriteJson for $name {
            fn write(&self, out: &mut String) {
                self.as_str().write(out);
            }
        }
    };
}

pub(crate) fn bad_enum(v: &Value, cx: &mut Cx, names: &[&str]) {
    let expected = names.iter().map(|n| format!("'{n}'")).collect::<Vec<_>>().join(" | ");
    match v {
        Value::String(s) if crate::json::overflow(s).is_none() => cx.add(format!("Invalid enum value. Expected {expected}, received '{s}'")),
        other => cx.add(format!("Expected {expected}, received {}", type_name(other))),
    }
}

str_enum!(NodeType {
    Frame = "FRAME", Group = "GROUP", Section = "SECTION", Rectangle = "RECTANGLE", Ellipse = "ELLIPSE", Line = "LINE", Star = "STAR",
    RegularPolygon = "REGULAR_POLYGON", Vector = "VECTOR", BooleanOperation = "BOOLEAN_OPERATION", Text = "TEXT", Component = "COMPONENT",
    ComponentSet = "COMPONENT_SET", Instance = "INSTANCE", Slice = "SLICE", Unsupported = "UNSUPPORTED",
});
str_enum!(BlendMode {
    PassThrough = "PASS_THROUGH", Normal = "NORMAL", Darken = "DARKEN", Multiply = "MULTIPLY", LinearBurn = "LINEAR_BURN",
    ColorBurn = "COLOR_BURN", Lighten = "LIGHTEN", Screen = "SCREEN", LinearDodge = "LINEAR_DODGE", ColorDodge = "COLOR_DODGE",
    Overlay = "OVERLAY", SoftLight = "SOFT_LIGHT", HardLight = "HARD_LIGHT", Difference = "DIFFERENCE", Exclusion = "EXCLUSION",
    Hue = "HUE", Saturation = "SATURATION", Color = "COLOR", Luminosity = "LUMINOSITY",
});
str_enum!(PaintType {
    Solid = "SOLID", GradientLinear = "GRADIENT_LINEAR", GradientRadial = "GRADIENT_RADIAL", GradientAngular = "GRADIENT_ANGULAR",
    GradientDiamond = "GRADIENT_DIAMOND", Image = "IMAGE", Emoji = "EMOJI", Video = "VIDEO",
});
str_enum!(ScaleMode { Fill = "FILL", Fit = "FIT", Tile = "TILE", Stretch = "STRETCH" });
str_enum!(EffectType { DropShadow = "DROP_SHADOW", InnerShadow = "INNER_SHADOW", LayerBlur = "LAYER_BLUR", BackgroundBlur = "BACKGROUND_BLUR" });
str_enum!(TextCase { Original = "ORIGINAL", Upper = "UPPER", Lower = "LOWER", Title = "TITLE", SmallCaps = "SMALL_CAPS", SmallCapsForced = "SMALL_CAPS_FORCED" });
str_enum!(TextDecoration { None = "NONE", Strikethrough = "STRIKETHROUGH", Underline = "UNDERLINE" });
str_enum!(LineHeightUnit { Pixels = "PIXELS", FontSizePercent = "FONT_SIZE_%", IntrinsicPercent = "INTRINSIC_%" });
str_enum!(TextAlignHorizontal { Left = "LEFT", Right = "RIGHT", Center = "CENTER", Justified = "JUSTIFIED" });
str_enum!(TextAlignVertical { Top = "TOP", Center = "CENTER", Bottom = "BOTTOM" });
str_enum!(TextAutoResize { None = "NONE", WidthAndHeight = "WIDTH_AND_HEIGHT", Height = "HEIGHT", Truncate = "TRUNCATE" });
str_enum!(TextTruncation { Disabled = "DISABLED", Ending = "ENDING" });
str_enum!(HyperlinkType { Url = "URL", Node = "NODE" });
str_enum!(WindingRule { Nonzero = "NONZERO", Evenodd = "EVENODD" });
str_enum!(Flip { X = "X", Y = "Y" });
str_enum!(MaskType { Alpha = "ALPHA", Vector = "VECTOR", Luminance = "LUMINANCE" });
str_enum!(Constraint {
    Min = "MIN", Max = "MAX", Center = "CENTER", Stretch = "STRETCH", Scale = "SCALE", Left = "LEFT", Right = "RIGHT",
    LeftRight = "LEFT_RIGHT", Top = "TOP", Bottom = "BOTTOM", TopBottom = "TOP_BOTTOM",
});
str_enum!(LayoutMode { None = "NONE", Horizontal = "HORIZONTAL", Vertical = "VERTICAL", Grid = "GRID" });
str_enum!(LayoutWrap { NoWrap = "NO_WRAP", Wrap = "WRAP" });
str_enum!(AxisSizing { Fixed = "FIXED", Auto = "AUTO" });
str_enum!(PrimaryAlign { Min = "MIN", Center = "CENTER", Max = "MAX", SpaceBetween = "SPACE_BETWEEN" });
str_enum!(CounterAlign { Min = "MIN", Center = "CENTER", Max = "MAX", Baseline = "BASELINE" });
str_enum!(AlignContent { Auto = "AUTO", SpaceBetween = "SPACE_BETWEEN" });
str_enum!(Positioning { Auto = "AUTO", Absolute = "ABSOLUTE" });
str_enum!(LayoutAlign { Inherit = "INHERIT", Stretch = "STRETCH", Min = "MIN", Center = "CENTER", Max = "MAX" });
str_enum!(SizingMode { Fixed = "FIXED", Hug = "HUG", Fill = "FILL" });
str_enum!(GridAlign { Auto = "AUTO", Min = "MIN", Center = "CENTER", Max = "MAX" });
str_enum!(StrokeAlign { Inside = "INSIDE", Outside = "OUTSIDE", Center = "CENTER" });
str_enum!(StrokeCap {
    None = "NONE", Round = "ROUND", Square = "SQUARE", LineArrow = "LINE_ARROW", TriangleArrow = "TRIANGLE_ARROW",
    DiamondFilled = "DIAMOND_FILLED", CircleFilled = "CIRCLE_FILLED", TriangleFilled = "TRIANGLE_FILLED", WashiTape1 = "WASHI_TAPE_1",
    WashiTape2 = "WASHI_TAPE_2", WashiTape3 = "WASHI_TAPE_3", WashiTape4 = "WASHI_TAPE_4", WashiTape5 = "WASHI_TAPE_5",
    WashiTape6 = "WASHI_TAPE_6",
});
str_enum!(StrokeJoin { Miter = "MITER", Bevel = "BEVEL", Round = "ROUND" });
str_enum!(BooleanOp { Union = "UNION", Intersect = "INTERSECT", Subtract = "SUBTRACT", Exclude = "EXCLUDE" });
str_enum!(BindKind { List = "list", Value = "value", Form = "form", Field = "field", Call = "call", Route = "route" });
str_enum!(BindAs { Text = "text", Src = "src", Visible = "visible", State = "state" });
str_enum!(BindOn { Click = "click", Submit = "submit" });
str_enum!(BindBy { Owner = "owner", Agent = "agent", Suggest = "suggest" });
str_enum!(BoardStatus { Draft = "draft", Review = "review", Approved = "approved" });
str_enum!(VariableType { Color = "COLOR", Float = "FLOAT", String = "STRING", Boolean = "BOOLEAN" });
