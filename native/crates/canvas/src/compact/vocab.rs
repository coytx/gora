//! The words of the scene and of its printing.
use crate::model::{LayoutMode, NodeType};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TypeSpec {
    Node(NodeType),
    Comp,
    Inst,
}

const fn n(t: NodeType) -> TypeSpec {
    TypeSpec::Node(t)
}

pub(crate) const TYPE_WORDS: [(&str, TypeSpec); 38] = [
    ("frame", n(NodeType::Frame)), ("f", n(NodeType::Frame)), ("row", n(NodeType::Frame)), ("col", n(NodeType::Frame)),
    ("column", n(NodeType::Frame)), ("grid", n(NodeType::Frame)), ("box", n(NodeType::Frame)), ("stack", n(NodeType::Frame)),
    ("rect", n(NodeType::Rectangle)), ("rectangle", n(NodeType::Rectangle)), ("ellipse", n(NodeType::Ellipse)),
    ("circle", n(NodeType::Ellipse)), ("oval", n(NodeType::Ellipse)), ("line", n(NodeType::Line)), ("poly", n(NodeType::RegularPolygon)),
    ("polygon", n(NodeType::RegularPolygon)), ("star", n(NodeType::Star)), ("vec", n(NodeType::Vector)), ("vector", n(NodeType::Vector)),
    ("path", n(NodeType::Vector)), ("bool", n(NodeType::BooleanOperation)), ("boolean", n(NodeType::BooleanOperation)),
    ("text", n(NodeType::Text)), ("t", n(NodeType::Text)), ("label", n(NodeType::Text)), ("img", n(NodeType::Rectangle)),
    ("image", n(NodeType::Rectangle)), ("pic", n(NodeType::Rectangle)), ("group", n(NodeType::Group)), ("g", n(NodeType::Group)),
    ("section", n(NodeType::Section)), ("component", n(NodeType::Component)), ("componentset", n(NodeType::ComponentSet)),
    ("slice", n(NodeType::Slice)), ("unsupported", n(NodeType::Unsupported)), ("comp", TypeSpec::Comp), ("inst", TypeSpec::Inst),
    ("instance", TypeSpec::Comp),
];

pub(crate) fn type_word(word: &str) -> Option<TypeSpec> {
    TYPE_WORDS.iter().find(|e| e.0 == word).map(|e| e.1)
}

pub(crate) fn type_layout(word: &str) -> Option<LayoutMode> {
    match word {
        "row" => Some(LayoutMode::Horizontal),
        "col" | "column" | "stack" => Some(LayoutMode::Vertical),
        "grid" => Some(LayoutMode::Grid),
        _ => None,
    }
}

pub(crate) const fn id_prefix(t: NodeType) -> &'static str {
    match t {
        NodeType::Frame => "f",
        NodeType::Rectangle => "r",
        NodeType::Ellipse => "e",
        NodeType::Line => "l",
        NodeType::RegularPolygon => "p",
        NodeType::Star => "s",
        NodeType::Vector => "v",
        NodeType::BooleanOperation => "o",
        NodeType::Text => "t",
        NodeType::Group => "g",
        NodeType::Section => "x",
        NodeType::Component => "c",
        NodeType::ComponentSet => "k",
        NodeType::Slice => "z",
        NodeType::Unsupported => "u",
        NodeType::Instance => "i",
    }
}

/// The name a node has when the scene gives none.
pub const fn type_label(t: NodeType) -> &'static str {
    match t {
        NodeType::Frame => "Frame",
        NodeType::Rectangle => "Rectangle",
        NodeType::Ellipse => "Ellipse",
        NodeType::Line => "Line",
        NodeType::RegularPolygon => "Polygon",
        NodeType::Star => "Star",
        NodeType::Vector => "Vector",
        NodeType::BooleanOperation => "Boolean",
        NodeType::Text => "Text",
        NodeType::Group => "Group",
        NodeType::Section => "Section",
        NodeType::Component => "Component",
        NodeType::ComponentSet => "Component set",
        NodeType::Slice => "Slice",
        NodeType::Unsupported => "Unsupported",
        NodeType::Instance => "Instance",
    }
}

pub(crate) const fn print_word(t: NodeType) -> &'static str {
    match t {
        NodeType::Frame => "frame",
        NodeType::Rectangle => "rect",
        NodeType::Ellipse => "ellipse",
        NodeType::Line => "line",
        NodeType::RegularPolygon => "poly",
        NodeType::Star => "star",
        NodeType::Vector => "vec",
        NodeType::BooleanOperation => "bool",
        NodeType::Text => "text",
        NodeType::Group => "group",
        NodeType::Section => "section",
        NodeType::Component => "component",
        NodeType::ComponentSet => "componentset",
        NodeType::Slice => "slice",
        NodeType::Unsupported => "unsupported",
        NodeType::Instance => "comp",
    }
}

pub(crate) const FLAGS: [&str; 32] = [
    "row", "col", "column", "wrap", "abs", "grow", "clip", "noclip", "hide", "lock", "mask", "u", "underline", "strike", "italic", "i",
    "back", "on", "stack", "wide", "switch", "chev", "dot", "disabled", "loading", "pressed", "selected", "focus", "line", "status",
    "inset", "web",
];

pub(crate) const NAMED: [(&str, &str); 12] = [
    ("white", "#ffffff"), ("black", "#000000"), ("red", "#e5484d"), ("green", "#30a46c"), ("blue", "#0034ff"), ("gray", "#8b8d98"),
    ("grey", "#8b8d98"), ("orange", "#f76b15"), ("yellow", "#ffc53d"), ("transparent", "#00000000"), ("purple", "#8e4ec6"),
    ("pink", "#d6409f"),
];

pub(crate) const WEIGHTS: [(&str, f64); 9] = [
    ("thin", 100.0), ("light", 300.0), ("regular", 400.0), ("normal", 400.0), ("medium", 500.0), ("semibold", 600.0),
    ("bold", 700.0), ("extrabold", 800.0), ("black", 900.0),
];

pub(crate) const GRADIENTS: [(&str, &str); 8] = [
    ("lin", "GRADIENT_LINEAR"), ("linear", "GRADIENT_LINEAR"), ("rad", "GRADIENT_RADIAL"), ("radial", "GRADIENT_RADIAL"),
    ("ang", "GRADIENT_ANGULAR"), ("angular", "GRADIENT_ANGULAR"), ("dia", "GRADIENT_DIAMOND"), ("diamond", "GRADIENT_DIAMOND"),
];

pub(crate) const SCALE_MODES: [(&str, &str); 6] =
    [("cover", "FILL"), ("fill", "FILL"), ("contain", "FIT"), ("fit", "FIT"), ("tile", "TILE"), ("stretch", "STRETCH")];

pub(crate) const ALIGN_MAIN: [(&str, &str); 14] = [
    ("start", "MIN"), ("min", "MIN"), ("left", "MIN"), ("top", "MIN"), ("center", "CENTER"), ("mid", "CENTER"), ("middle", "CENTER"),
    ("end", "MAX"), ("max", "MAX"), ("right", "MAX"), ("bottom", "MAX"), ("between", "SPACE_BETWEEN"),
    ("space-between", "SPACE_BETWEEN"), ("spread", "SPACE_BETWEEN"),
];
pub(crate) const ALIGN_CROSS: [(&str, &str); 12] = [
    ("start", "MIN"), ("min", "MIN"), ("left", "MIN"), ("top", "MIN"), ("center", "CENTER"), ("mid", "CENTER"), ("middle", "CENTER"),
    ("end", "MAX"), ("max", "MAX"), ("right", "MAX"), ("bottom", "MAX"), ("baseline", "BASELINE"),
];
pub(crate) const BLEND_WORDS: [(&str, &str); 16] = [
    ("multiply", "MULTIPLY"), ("screen", "SCREEN"), ("overlay", "OVERLAY"), ("darken", "DARKEN"), ("lighten", "LIGHTEN"),
    ("normal", "NORMAL"), ("difference", "DIFFERENCE"), ("soft-light", "SOFT_LIGHT"), ("hard-light", "HARD_LIGHT"),
    ("color-dodge", "COLOR_DODGE"), ("color-burn", "COLOR_BURN"), ("exclusion", "EXCLUSION"), ("hue", "HUE"),
    ("saturation", "SATURATION"), ("color", "COLOR"), ("luminosity", "LUMINOSITY"),
];
pub(crate) const CONSTRAINT_H: [(&str, &str); 9] = [
    ("l", "MIN"), ("left", "MIN"), ("r", "MAX"), ("right", "MAX"), ("c", "CENTER"), ("center", "CENTER"), ("lr", "STRETCH"),
    ("stretch", "STRETCH"), ("scale", "SCALE"),
];
pub(crate) const CONSTRAINT_V: [(&str, &str); 9] = [
    ("t", "MIN"), ("top", "MIN"), ("b", "MAX"), ("bottom", "MAX"), ("c", "CENTER"), ("center", "CENTER"), ("tb", "STRETCH"),
    ("stretch", "STRETCH"), ("scale", "SCALE"),
];
pub(crate) const TRIGGERS: [(&str, &str); 5] =
    [("click", "ON_CLICK"), ("tap", "ON_CLICK"), ("press", "ON_PRESS"), ("hover", "ON_HOVER"), ("drag", "ON_DRAG")];
pub(crate) const EASES: [(&str, &str); 4] = [("out", "EASE_OUT"), ("in", "EASE_IN"), ("inout", "EASE_IN_AND_OUT"), ("linear", "LINEAR")];

/// Word, transition type, direction.
pub(crate) const ANIMS: [(&str, &str, Option<&str>); 12] = [
    ("push-left", "PUSH", Some("LEFT")), ("push-right", "PUSH", Some("RIGHT")), ("push-up", "PUSH", Some("TOP")),
    ("push-down", "PUSH", Some("BOTTOM")), ("slide-left", "MOVE_IN", Some("LEFT")), ("slide-right", "MOVE_IN", Some("RIGHT")),
    ("slide-up", "MOVE_IN", Some("BOTTOM")), ("slide-down", "MOVE_IN", Some("TOP")), ("fade", "DISSOLVE", None),
    ("dissolve", "DISSOLVE", None), ("smart", "SMART_ANIMATE", None), ("instant", "DISSOLVE", None),
];
pub(crate) const ANIM_PRINT: [&str; 10] =
    ["push-left", "push-right", "push-up", "push-down", "slide-left", "slide-right", "slide-up", "slide-down", "fade", "smart"];

/// Every key the table knows (for hints).
pub const SCENE_KEYS: [&str; 66] = [
    "x", "y", "w", "h", "gap", "pad", "wrap", "jc", "ai", "abs", "grow", "clip", "noclip", "fill", "stroke", "dash", "sides", "r",
    "smooth", "op", "blend", "rot", "shadow", "ishadow", "blur", "bblur", "mask", "font", "c", "ta", "va", "ls", "lh", "case", "u",
    "strike", "italic", "auto", "lines", "go", "on", "anim", "ms", "ease", "bind", "data", "repeat", "role", "note", "icon", "hide",
    "t", "lock", "constraints", "raw", "n", "grid", "src", "d", "pts", "bool", "id", "minw", "maxw", "minh", "maxh",
];

/// The kit elements that have a desktop size (the flag `web`).
pub(crate) const WEB_SIZED: [&str; 11] =
    ["button", "iconbutton", "input", "search", "chip", "listrow", "settingrow", "sectionheader", "segmented", "tabs", "editor"];

pub(crate) fn get<T: Copy>(table: &[(&str, T)], word: &str) -> Option<T> {
    table.iter().find(|e| e.0 == word).map(|e| e.1)
}

pub(crate) fn keys<'a, T>(table: &'a [(&'a str, T)]) -> impl Iterator<Item = &'a str> {
    table.iter().map(|e| e.0)
}
