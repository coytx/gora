//! The words for spacing, radius, shadow and type that a node line may say; the expansion writes plain numbers into the node.
/// Spacing: `pad=m`, `gap=s`.
pub const SPACE: [(&str, f64); 8] = [("none", 0.0), ("xs", 4.0), ("s", 8.0), ("m", 12.0), ("l", 16.0), ("xl", 24.0), ("2xl", 32.0), ("3xl", 48.0)];
/// Corner radius: `r=l`; `full` is a pill or a circle.
pub const RADIUS: [(&str, f64); 8] = [("none", 0.0), ("xs", 4.0), ("s", 6.0), ("m", 8.0), ("l", 12.0), ("xl", 18.0), ("2xl", 24.0), ("full", 999.0)];

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShadowSpec {
    pub y: f64,
    pub blur: f64,
    pub spread: Option<f64>,
    pub color: &'static str,
}

const fn shadow(y: f64, blur: f64, color: &'static str) -> ShadowSpec {
    ShadowSpec { y, blur, spread: None, color }
}

/// `shadow=soft` (a card at rest), `shadow=float` (a sheet or a button above the content).
pub const SHADOWS: [(&str, &[ShadowSpec]); 2] = [
    ("soft", &[shadow(1.0, 2.0, "#0000000d"), shadow(2.0, 8.0, "#00000012")]),
    ("float", &[shadow(2.0, 6.0, "#0000001a"), shadow(10.0, 28.0, "#00000029")]),
];

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TypeStyleSpec {
    pub size: f64,
    pub weight: f64,
    pub line_height: f64,
    pub letter_spacing: Option<f64>,
    pub color: Option<&'static str>,
}

const fn style(size: f64, weight: f64, line_height: f64, letter_spacing: Option<f64>, color: Option<&'static str>) -> TypeStyleSpec {
    TypeStyleSpec { size, weight, line_height, letter_spacing, color }
}

/// `t=title`: size, weight, line height and (muted styles) colour.
pub const TEXT_STYLES: [(&str, TypeStyleSpec); 11] = [
    ("mega", style(120.0, 700.0, 112.0, Some(-4.0), None)),
    ("hero", style(72.0, 700.0, 74.0, Some(-2.0), None)),
    ("h1", style(48.0, 700.0, 52.0, Some(-1.2), None)),
    ("display", style(32.0, 700.0, 38.0, Some(-0.5), None)),
    ("title", style(24.0, 600.0, 30.0, Some(-0.3), None)),
    ("h", style(17.0, 600.0, 24.0, None, None)),
    ("body", style(16.0, 400.0, 24.0, None, None)),
    ("btn", style(16.0, 600.0, 20.0, None, None)),
    ("label", style(14.0, 500.0, 20.0, None, None)),
    ("sub", style(14.0, 400.0, 20.0, None, Some("$muted"))),
    ("cap", style(13.0, 400.0, 18.0, None, Some("$muted"))),
];

pub const BUILTIN_FONT: &str = "Geist";

/// The value of a word in one of the tables above.
pub fn lookup<T: Copy>(table: &[(&str, T)], word: &str) -> Option<T> {
    table.iter().find(|e| e.0 == word).map(|e| e.1)
}
