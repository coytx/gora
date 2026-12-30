//! Text: the font stack, line height, the style of the whole text and of its runs.
use super::paint::visible;
use super::svg::{self, Hex, px};
use super::tree::{Child, Props, RNode, Tag};
use super::units;
use crate::brand_bridge::BRAND_COLLECTION_ID;
use crate::js;
use crate::model::*;
use crate::variables::css_color;
use regex::Regex;
use std::collections::HashSet;
use std::sync::LazyLock;

/// The one font stack of boards.
pub const CANVAS_FONT: &str = "'Geist', 'PT Sans'";

/// The brand's display face from this size up, its text face below.
pub const DISPLAY_FROM: f64 = 24.0;

/// The families the page carries, and the brand's own two among them.
#[derive(Default)]
pub(super) struct Fonts<'a> {
    loaded: HashSet<&'a str>,
    display: Option<&'a str>,
    body: Option<&'a str>,
}

impl<'a> Fonts<'a> {
    pub fn new(families: &'a [String], vars: Option<&'a VariablesFile>) -> Self {
        let loaded: HashSet<&str> = families.iter().map(String::as_str).collect();
        let mut fonts = Fonts { loaded, display: None, body: None };
        let brand = vars.and_then(|v| v.collections.iter().find(|c| c.id == BRAND_COLLECTION_ID));
        if let Some(brand) = brand
            && !fonts.loaded.is_empty()
        {
            let get = |name: &str| {
                let value = brand.variables.iter().find(|x| x.name == name)?.values.get(&brand.default_mode_id)?.as_str()?;
                fonts.loaded.contains(value).then_some(value)
            };
            let body = get("font.body");
            let display = get("font.display").or(body);
            fonts.body = body;
            fonts.display = display;
        }
        fonts
    }

    /// The text is set in a font that is embedded: only then is its height trusted to follow the glyphs.
    pub fn embedded(&self, n: &Node) -> bool {
        match n.style.as_ref().and_then(|s| s.font_family.as_deref()) {
            None | Some("" | "PT Sans" | "Geist") => true,
            Some(f) => self.loaded.contains(f),
        }
    }

    fn css_of(&self, family: Option<&str>) -> String {
        static UNSAFE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"[^\p{L}\p{N} ._-]").ok());
        match family {
            Some(f) if !f.is_empty() && f != "Geist" && self.loaded.contains(f) => {
                // the pattern is a constant that compiles; without it nothing of the name is let through
                let clean = UNSAFE.as_ref().map(|r| r.replace_all(f, "")).unwrap_or_default();
                format!("'{clean}', {CANVAS_FONT}")
            }
            _ => CANVAS_FONT.to_string(),
        }
    }

    /// Only the embedded fonts are drawn, whatever family the file names.
    pub fn stack(&self, named: Option<&str>, size: Option<f64>) -> String {
        match named {
            None | Some("" | "Geist") => self.css_of(if size.unwrap_or(14.0) >= DISPLAY_FROM { self.display } else { self.body }),
            named => self.css_of(named),
        }
    }
}

fn text_align(a: Option<TextAlignHorizontal>) -> &'static str {
    match a {
        None | Some(TextAlignHorizontal::Left) => "left",
        Some(TextAlignHorizontal::Center) => "center",
        Some(TextAlignHorizontal::Right) => "right",
        Some(TextAlignHorizontal::Justified) => "justify",
    }
}

fn case_css(c: Option<TextCase>) -> Option<&'static str> {
    match c {
        Some(TextCase::Upper) => Some("uppercase"),
        Some(TextCase::Lower) => Some("lowercase"),
        Some(TextCase::Title) => Some("capitalize"),
        _ => None,
    }
}

/// The leading a text gets when nobody set one.
pub fn default_leading(size: f64) -> f64 {
    if size <= 13.0 {
        1.35
    } else if size <= 17.0 {
        1.45
    } else if size <= 19.0 {
        1.3
    } else {
        1.2
    }
}

fn line_height_of(st: &TypeStyle) -> f64 {
    let size = st.font_size.unwrap_or(14.0);
    if st.line_height_unit == Some(LineHeightUnit::FontSizePercent)
        && let Some(p) = st.line_height_percent_font_size
    {
        return (size * p) / 100.0;
    }
    st.line_height_px.unwrap_or_else(|| js::round(size * default_leading(size) * 2.0) / 2.0)
}

struct TextColor {
    color: String,
    gradient: Option<String>,
}

fn text_color(paints: Option<&[Paint]>, hex: &Hex<'_>) -> TextColor {
    let plain = |color: String| TextColor { color, gradient: None };
    let Some(paints) = paints else { return plain(css_color(&hex(Some("$fg")).unwrap_or_else(|| "#000000".into()), 1.0)) };
    let Some(&p) = visible(Some(paints)).last() else { return plain("transparent".into()) };
    if p.paint_type == PaintType::Solid {
        return plain(svg::solid_css(p, hex).unwrap_or_else(|| "transparent".into()));
    }
    TextColor { color: "transparent".into(), gradient: svg::gradient_css(p, 200.0, 40.0, hex) }
}

/// What a run says that the whole text does not. `run` is the entry of the override table, `base` the style of the node.
fn run_style(run: &TypeStyle, base: &TypeStyle, hex: &Hex<'_>, fonts: &Fonts<'_>) -> Props {
    let mut s = Props::default();
    // a field of the run that differs from the base: (run ?? base) !== base
    macro_rules! diff {
        ($field:ident) => {
            run.$field.as_ref().filter(|v| base.$field.as_ref() != Some(*v))
        };
    }
    if let Some(f) = diff!(font_family) {
        s.set("font-family", fonts.stack(Some(f), run.font_size.or(base.font_size)));
    }
    if let Some(&v) = diff!(font_size) {
        s.set("font-size", px(v));
    }
    if let Some(&v) = diff!(font_weight) {
        s.set("font-weight", gora_jsval::number_to_string(v));
    }
    if let Some(&v) = diff!(italic) {
        s.set("font-style", if v { "italic" } else { "normal" });
    }
    if let Some(&v) = diff!(letter_spacing) {
        s.set("letter-spacing", px(v));
    }
    if let Some(&v) = diff!(text_case) {
        s.set("text-transform", case_css(Some(v)).unwrap_or("none"));
    }
    if let Some(&v) = diff!(text_decoration) {
        let css = match v {
            TextDecoration::Underline => "underline",
            TextDecoration::Strikethrough => "line-through",
            TextDecoration::None => "none",
        };
        s.set("text-decoration", css);
    }
    if diff!(line_height_px).is_some() || diff!(line_height_percent_font_size).is_some() {
        let merged = TypeStyle {
            font_size: run.font_size.or(base.font_size),
            line_height_unit: run.line_height_unit.or(base.line_height_unit),
            line_height_percent_font_size: run.line_height_percent_font_size.or(base.line_height_percent_font_size),
            line_height_px: run.line_height_px.or(base.line_height_px),
            ..TypeStyle::default()
        };
        s.set("line-height", px(line_height_of(&merged)));
    }
    if let Some(paints) = run.fills.as_deref() {
        s.set("color", text_color(Some(paints), hex).color);
    }
    s
}

/// The characters cut into runs. Offsets are UTF-16 code units.
fn text_runs(n: &Node, hex: &Hex<'_>, fonts: &Fonts<'_>) -> Vec<Child> {
    let chars = n.characters.as_deref().unwrap_or_default();
    let ov = n.character_style_overrides.as_deref().unwrap_or_default();
    if ov.iter().all(|&v| v == 0.0) {
        return vec![Child::Text(chars.to_string())];
    }
    let empty = TypeStyle::default();
    let base = n.style.as_deref().unwrap_or(&empty);
    let text = units::units(chars);
    let at = |i: usize| ov.get(i).copied().unwrap_or(0.0);
    let mut out = Vec::new();
    let mut i = 0;
    while i < text.len() {
        let id = at(i);
        let mut j = i + 1;
        while j < text.len() && at(j) == id {
            j += 1;
        }
        let piece = units::from_units(&text[i..j]);
        let run = if id == 0.0 { None } else { n.style_override_table.as_ref().and_then(|t| t.get(&gora_jsval::number_to_string(id))) };
        let style = run.map(|r| run_style(r, base, hex, fonts)).unwrap_or_default();
        out.push(if style.is_empty() {
            Child::Text(piece)
        } else {
            let mut span = RNode::new(Tag::Span);
            span.style = style;
            span.children = Some(vec![Child::Text(piece)]);
            Child::Node(span)
        });
        i = j;
    }
    out
}

/// The inner box of a TEXT node. `h` is the node's height, `text_shadows` its drop shadows.
pub(super) fn text_box(n: &Node, h: f64, text_shadows: &[String], hex: &Hex<'_>, fonts: &Fonts<'_>) -> RNode {
    let empty = TypeStyle::default();
    let base = n.style.as_deref().unwrap_or(&empty);
    let col = text_color(n.fills.as_deref(), hex);
    let ar = base.text_auto_resize;
    let lh = line_height_of(base);
    let mut s = Props::from([
        ("font-family", fonts.stack(base.font_family.as_deref(), base.font_size)),
        ("font-size", px(base.font_size.unwrap_or(14.0))),
        ("font-weight", gora_jsval::number_to_string(base.font_weight.unwrap_or(400.0))),
        ("line-height", px(lh)),
        ("text-align", text_align(base.text_align_horizontal).into()),
        ("white-space", if ar == Some(TextAutoResize::WidthAndHeight) { "pre" } else { "pre-wrap" }.into()),
        ("overflow-wrap", "break-word".into()),
        ("color", col.color),
    ]);
    if base.italic == Some(true) {
        s.set("font-style", "italic");
    }
    if let Some(v) = base.letter_spacing.filter(|&v| v != 0.0) {
        s.set("letter-spacing", px(v));
    }
    match base.text_case {
        Some(TextCase::SmallCaps) => s.set("font-variant-caps", "small-caps"),
        Some(TextCase::SmallCapsForced) => s.set("font-variant-caps", "all-small-caps"),
        other => {
            if let Some(css) = case_css(other) {
                s.set("text-transform", css);
            }
        }
    }
    match base.text_decoration {
        Some(TextDecoration::Underline) => s.set("text-decoration", "underline"),
        Some(TextDecoration::Strikethrough) => s.set("text-decoration", "line-through"),
        _ => {}
    }
    if let Some(g) = col.gradient {
        s.set("background", g);
        s.set("-webkit-background-clip", "text");
        s.set("background-clip", "text");
    }
    if !text_shadows.is_empty() {
        s.set("text-shadow", text_shadows.join(","));
    }
    if base.text_truncation == Some(TextTruncation::Ending) || ar == Some(TextAutoResize::Truncate) {
        let lines = js::max(1.0, js::round(base.max_lines.unwrap_or_else(|| if h > 0.0 { (h / lh).floor() } else { 1.0 })));
        s.set("display", "-webkit-box");
        s.set("-webkit-box-orient", "vertical");
        s.set("-webkit-line-clamp", gora_jsval::number_to_string(lines));
        s.set("overflow", "hidden");
        s.set("text-overflow", "ellipsis");
    }
    let mut node = RNode::new(Tag::Div);
    node.attrs.set("data-text", "1");
    node.style = s;
    node.children = Some(text_runs(n, hex, fonts));
    node
}
