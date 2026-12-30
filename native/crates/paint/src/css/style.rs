//! The declarations of one element, parsed once. A declaration that is not understood is reported, never dropped in silence.
use super::paint::{ClipShape, Filter, Gradient, Matrix, Shadow, clip_path, filters, four, gradient, shadow, transform};
use super::value::{Len, Rgba, call, color, length, number, px, split, url};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Display {
    #[default]
    Block,
    Flex,
    Grid,
    /// `-webkit-box` (line clamp).
    Box,
    None,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Position {
    #[default]
    Static,
    Relative,
    Absolute,
}

/// A value of `width`, `height` and their limits.
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub enum Dim {
    #[default]
    Auto,
    Len(Len),
    MaxContent,
    FitContent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Start,
    End,
    Center,
    Stretch,
    Baseline,
    SpaceBetween,
    SpaceAround,
    SpaceEvenly,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Track {
    Px(f32),
    Percent(f32),
    Fr(f32),
    Auto,
    MinContent,
    MaxContent,
    MinMax(TrackMin, TrackMax),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum TrackMin {
    Px(f32),
    Percent(f32),
    Auto,
    MinContent,
    MaxContent,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum TrackMax {
    Px(f32),
    Percent(f32),
    Fr(f32),
    Auto,
    MinContent,
    MaxContent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlendMode {
    Darken,
    Multiply,
    ColorBurn,
    Lighten,
    Screen,
    PlusLighter,
    ColorDodge,
    Overlay,
    SoftLight,
    HardLight,
    Difference,
    Exclusion,
    Hue,
    Saturation,
    Color,
    Luminosity,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Radius {
    Len(Len),
    Inherit,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Image {
    Gradient(Gradient),
    Url(String),
}

/// One layer of a background, the first of the list on top.
#[derive(Clone, Debug, PartialEq)]
pub struct Layer {
    pub image: Image,
    /// Sized and painted to the border box (`border-box` in the shorthand); else sized to the padding box.
    pub border_box: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum BackgroundSize {
    #[default]
    Auto,
    Cover,
    Contain,
    /// `100% 100%`
    Fill,
}

#[derive(Clone, Debug, PartialEq)]
pub struct MaskImage {
    pub url: String,
    pub luminance: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum WhiteSpace {
    #[default]
    PreWrap,
    Pre,
    NoWrap,
    Normal,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum TextAlign {
    #[default]
    Left,
    Center,
    Right,
    Justify,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Case {
    #[default]
    None,
    Upper,
    Lower,
    Capitalize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Caps {
    #[default]
    Normal,
    Small,
    AllSmall,
}

/// The inherited text properties.
#[derive(Clone, Debug, PartialEq)]
pub struct TextStyle {
    pub families: std::sync::Arc<[String]>,
    pub size: f32,
    pub weight: f32,
    pub italic: bool,
    pub line_height: f32,
    pub letter_spacing: f32,
    pub align: TextAlign,
    pub white_space: WhiteSpace,
    pub break_word: bool,
    pub color: Rgba,
    pub case: Case,
    pub caps: Caps,
    pub shadows: std::sync::Arc<[Shadow]>,
}

impl Default for TextStyle {
    fn default() -> Self {
        TextStyle { families: std::sync::Arc::from([]), size: 16.0, weight: 400.0, italic: false, line_height: f32::NAN, letter_spacing: 0.0, align: TextAlign::Left, white_space: WhiteSpace::Normal, break_word: false, color: Rgba::BLACK, case: Case::None, caps: Caps::Normal, shadows: std::sync::Arc::from([]) }
    }
}

/// The properties an element does not pass on.
#[derive(Clone, Debug, PartialEq)]
pub struct Style {
    pub display: Display,
    pub position: Position,
    pub width: Dim,
    pub height: Dim,
    pub min_width: Dim,
    pub min_height: Dim,
    pub max_width: Dim,
    pub max_height: Dim,
    /// top, right, bottom, left
    pub inset: [Option<Len>; 4],
    pub padding: [f32; 4],
    pub border: [f32; 4],
    pub border_dashed: bool,
    pub border_color: Option<Rgba>,
    pub flex_grow: f32,
    pub flex_shrink: f32,
    pub flex_basis: Option<Len>,
    pub flex_column: bool,
    pub flex_wrap: bool,
    pub justify_content: Option<Align>,
    pub align_items: Option<Align>,
    pub align_content: Option<Align>,
    pub align_self: Option<Align>,
    pub justify_self: Option<Align>,
    /// row, column
    pub gap: [f32; 2],
    pub columns: Vec<Track>,
    pub rows: Vec<Track>,
    /// (start line from 1, span)
    pub grid_column: Option<(i16, u16)>,
    pub grid_row: Option<(i16, u16)>,
    pub clip: bool,
    /// `overflow: visible` was written (an `<svg>` clips unless it was).
    pub overflow_visible: bool,
    pub transform: Matrix,
    /// `None` is the centre of the box.
    pub origin: Option<(Len, Len)>,
    pub opacity: f32,
    pub blend: Option<BlendMode>,
    pub isolate: bool,
    /// top-left, top-right, bottom-right, bottom-left
    pub radius: [Radius; 4],
    pub layers: Vec<Layer>,
    pub background_size: BackgroundSize,
    pub background_repeat: bool,
    pub box_shadow: Vec<Shadow>,
    pub filter: Vec<Filter>,
    pub backdrop: Option<f32>,
    pub clip_path: Option<ClipShape>,
    pub mask: Option<MaskImage>,
    /// The mask of a gradient stroke: only the border ring shows.
    pub ring: bool,
    pub line_clamp: Option<u32>,
    pub underline: bool,
    pub line_through: bool,
    /// The background is painted through the glyphs of the text.
    pub clip_text: bool,
    /// Only the contact sheet writes it: width and colour.
    pub outline: Option<(f32, Rgba)>,
}

impl Default for Style {
    fn default() -> Self {
        Style {
            display: Display::Block,
            position: Position::Static,
            width: Dim::Auto,
            height: Dim::Auto,
            min_width: Dim::Auto,
            min_height: Dim::Auto,
            max_width: Dim::Auto,
            max_height: Dim::Auto,
            inset: [None; 4],
            padding: [0.0; 4],
            border: [0.0; 4],
            border_dashed: false,
            border_color: None,
            flex_grow: 0.0,
            flex_shrink: 1.0,
            flex_basis: None,
            flex_column: false,
            flex_wrap: false,
            justify_content: None,
            align_items: None,
            align_content: None,
            align_self: None,
            justify_self: None,
            gap: [0.0; 2],
            columns: Vec::new(),
            rows: Vec::new(),
            grid_column: None,
            grid_row: None,
            clip: false,
            overflow_visible: false,
            transform: Matrix::IDENTITY,
            origin: None,
            opacity: 1.0,
            blend: None,
            isolate: false,
            radius: [Radius::Len(Len::px(0.0)); 4],
            layers: Vec::new(),
            background_size: BackgroundSize::Auto,
            background_repeat: true,
            box_shadow: Vec::new(),
            filter: Vec::new(),
            backdrop: None,
            clip_path: None,
            mask: None,
            ring: false,
            line_clamp: None,
            underline: false,
            line_through: false,
            clip_text: false,
            outline: None,
        }
    }
}

fn dim(v: &str) -> Option<Dim> {
    Some(match v.trim() {
        "auto" => Dim::Auto,
        "max-content" => Dim::MaxContent,
        "fit-content" => Dim::FitContent,
        v => Dim::Len(length(v)?),
    })
}

fn align(v: &str) -> Option<Option<Align>> {
    Some(match v.trim() {
        "auto" => None,
        "flex-start" | "start" => Some(Align::Start),
        "flex-end" | "end" => Some(Align::End),
        "center" => Some(Align::Center),
        "stretch" => Some(Align::Stretch),
        "baseline" => Some(Align::Baseline),
        "space-between" => Some(Align::SpaceBetween),
        "space-around" => Some(Align::SpaceAround),
        "space-evenly" => Some(Align::SpaceEvenly),
        _ => return None,
    })
}

fn blend(v: &str) -> Option<BlendMode> {
    Some(match v {
        "darken" => BlendMode::Darken,
        "multiply" => BlendMode::Multiply,
        "color-burn" => BlendMode::ColorBurn,
        "lighten" => BlendMode::Lighten,
        "screen" => BlendMode::Screen,
        "plus-lighter" => BlendMode::PlusLighter,
        "color-dodge" => BlendMode::ColorDodge,
        "overlay" => BlendMode::Overlay,
        "soft-light" => BlendMode::SoftLight,
        "hard-light" => BlendMode::HardLight,
        "difference" => BlendMode::Difference,
        "exclusion" => BlendMode::Exclusion,
        "hue" => BlendMode::Hue,
        "saturation" => BlendMode::Saturation,
        "color" => BlendMode::Color,
        "luminosity" => BlendMode::Luminosity,
        _ => return None,
    })
}

fn track_min(v: &str) -> Option<TrackMin> {
    Some(match v.trim() {
        "auto" => TrackMin::Auto,
        "min-content" => TrackMin::MinContent,
        "max-content" => TrackMin::MaxContent,
        v => match length(v)? {
            Len { px, pc: 0.0 } => TrackMin::Px(px),
            Len { pc, .. } => TrackMin::Percent(pc),
        },
    })
}

fn track_max(v: &str) -> Option<TrackMax> {
    if let Some(fr) = v.trim().strip_suffix("fr") {
        return number(fr).map(TrackMax::Fr);
    }
    Some(match track_min(v)? {
        TrackMin::Px(v) => TrackMax::Px(v),
        TrackMin::Percent(v) => TrackMax::Percent(v),
        TrackMin::Auto => TrackMax::Auto,
        TrackMin::MinContent => TrackMax::MinContent,
        TrackMin::MaxContent => TrackMax::MaxContent,
    })
}

/// A border or outline width as the page computes it: whole pixels, and at least one for any hairline.
fn border_width(w: f32) -> f32 {
    if w > 0.0 && w < 1.0 { 1.0 } else { w.max(0.0).floor() }
}

/// A track list: lengths, `fr`, keywords, `minmax()` and `repeat(n, ...)`; at most 1000 tracks.
pub fn tracks(v: &str) -> Option<Vec<Track>> {
    fn add(v: &str, depth: u8, out: &mut Vec<Track>) -> Option<()> {
        for word in split(v, ' ') {
            match call(word) {
                Some(("repeat", args)) if depth == 0 => {
                    let [n, list] = split(args, ',')[..] else { return None };
                    let n: usize = n.parse().ok()?;
                    for _ in 0..n.min(1000) {
                        add(list, 1, out)?;
                        if out.len() > 1000 {
                            return None;
                        }
                    }
                }
                Some(("minmax", args)) => {
                    let [a, b] = split(args, ',')[..] else { return None };
                    out.push(Track::MinMax(track_min(a)?, track_max(b)?));
                }
                Some(_) => return None,
                None => out.push(match track_max(word)? {
                    TrackMax::Px(v) => Track::Px(v),
                    TrackMax::Percent(v) => Track::Percent(v),
                    TrackMax::Fr(v) => Track::Fr(v),
                    TrackMax::Auto => Track::Auto,
                    TrackMax::MinContent => Track::MinContent,
                    TrackMax::MaxContent => Track::MaxContent,
                }),
            }
        }
        (out.len() <= 1000).then_some(())
    }
    let mut out = Vec::new();
    add(v, 0, &mut out)?;
    Some(out)
}

/// `3 / span 2`
fn grid_line(v: &str) -> Option<(i16, u16)> {
    let [a, b] = split(v, '/')[..] else { return None };
    Some((a.parse().ok()?, b.strip_prefix("span ")?.trim().parse().ok()?))
}

fn background(v: &str) -> Option<Vec<Layer>> {
    split(v, ',')
        .into_iter()
        .map(|item| {
            let (item, border_box) = match item.strip_suffix(" border-box") {
                Some(rest) => (rest.trim_end(), true),
                None => (item, false),
            };
            let image = match url(item) {
                Some(u) => Image::Url(u.to_string()),
                None => Image::Gradient(gradient(item)?),
            };
            Some(Layer { image, border_box })
        })
        .collect()
}

fn set<T>(slot: &mut T, v: Option<T>) -> bool {
    match v {
        Some(v) => {
            *slot = v;
            true
        }
        None => false,
    }
}

/// The two declarations of a gradient stroke that cut the middle out.
const RING_MASK: &str = "linear-gradient(#000 0 0) padding-box, linear-gradient(#000 0 0)";

fn never_negative(property: &str) -> bool {
    matches!(property, "width" | "height" | "min-width" | "min-height" | "max-width" | "max-height" | "gap" | "row-gap" | "column-gap" | "border" | "border-width" | "border-radius" | "font-size" | "line-height" | "flex" | "flex-grow" | "flex-shrink" | "flex-basis")
        || property.starts_with("padding")
        || property.starts_with("border-") && property.ends_with("-width")
}

/// Parses `decls` in order; `text` starts as the parent's. What is not understood is pushed to `unknown` as `property: value`.
pub fn parse<'a>(decls: impl Iterator<Item = (&'a str, &'a str)>, text: &mut TextStyle, unknown: &mut Vec<String>) -> Style {
    let mut s = Style::default();
    let mut mask_luminance = false;
    for (k, v) in decls {
        // a negative length here makes the declaration invalid: the browser drops it and keeps what was there
        if never_negative(k) && split(v, ' ').iter().any(|w| w.strip_prefix('-').is_some_and(|r| r.starts_with(|c: char| c.is_ascii_digit() || c == '.'))) {
            continue;
        }
        let ok = match k {
            "box-sizing" => v == "border-box",
            "position" => set(&mut s.position, match v {
                "static" => Some(Position::Static),
                "relative" => Some(Position::Relative),
                "absolute" => Some(Position::Absolute),
                _ => None,
            }),
            "display" => set(&mut s.display, match v {
                "block" => Some(Display::Block),
                "flex" => Some(Display::Flex),
                "grid" => Some(Display::Grid),
                "-webkit-box" => Some(Display::Box),
                "none" => Some(Display::None),
                _ => None,
            }),
            "width" => set(&mut s.width, dim(v)),
            "height" => set(&mut s.height, dim(v)),
            "min-width" => set(&mut s.min_width, dim(v)),
            "min-height" => set(&mut s.min_height, dim(v)),
            "max-width" => set(&mut s.max_width, dim(v)),
            "max-height" => set(&mut s.max_height, dim(v)),
            "top" => set(&mut s.inset[0], length(v).map(Some)),
            "right" => set(&mut s.inset[1], length(v).map(Some)),
            "bottom" => set(&mut s.inset[2], length(v).map(Some)),
            "left" => set(&mut s.inset[3], length(v).map(Some)),
            "inset" => set(&mut s.inset, four(&split(v, ' ')).map(|a| a.map(Some))),
            "padding" => set(&mut s.padding, four(&split(v, ' ')).filter(|a| a.iter().all(|l| l.pc == 0.0)).map(|a| a.map(|l| l.px))),
            "border-width" => set(&mut s.border, four(&split(v, ' ')).filter(|a| a.iter().all(|l| l.pc == 0.0)).map(|a| a.map(|l| border_width(l.px)))),
            "border-style" => set(&mut s.border_dashed, match v {
                "solid" => Some(false),
                "dashed" => Some(true),
                _ => None,
            }),
            "border-color" => set(&mut s.border_color, color(v).map(Some)),
            "border" => match split(v, ' ')[..] {
                [w, style, c] if style == "dashed" || style == "solid" => match (px(w), color(c)) {
                    (Some(w), Some(c)) => {
                        s.border = [border_width(w); 4];
                        s.border_dashed = style == "dashed";
                        s.border_color = Some(c);
                        true
                    }
                    _ => false,
                },
                _ => false,
            },
            "flex" => match split(v, ' ')[..] {
                [g, sh, b] => match (number(g), number(sh), if b == "auto" { Some(None) } else { length(b).map(Some) }) {
                    (Some(g), Some(sh), Some(b)) => {
                        (s.flex_grow, s.flex_shrink, s.flex_basis) = (g, sh, b);
                        true
                    }
                    _ => false,
                },
                _ => false,
            },
            "flex-direction" => set(&mut s.flex_column, match v {
                "row" => Some(false),
                "column" => Some(true),
                _ => None,
            }),
            "flex-wrap" => set(&mut s.flex_wrap, match v {
                "wrap" => Some(true),
                "nowrap" => Some(false),
                _ => None,
            }),
            "justify-content" => set(&mut s.justify_content, align(v)),
            "align-items" => set(&mut s.align_items, align(v)),
            "align-content" => set(&mut s.align_content, align(v)),
            "align-self" => set(&mut s.align_self, align(v)),
            "justify-self" => set(&mut s.justify_self, align(v)),
            "gap" => set(&mut s.gap, match split(v, ' ')[..] {
                [a] => px(a).map(|a| [a, a]),
                [a, b] => px(a).zip(px(b)).map(|(a, b)| [a, b]),
                _ => None,
            }),
            "grid-template-columns" => set(&mut s.columns, tracks(v)),
            "grid-template-rows" => set(&mut s.rows, tracks(v)),
            "grid-column" => set(&mut s.grid_column, grid_line(v).map(Some)),
            "grid-row" => set(&mut s.grid_row, grid_line(v).map(Some)),
            "overflow" => set(&mut s.clip, match v {
                "hidden" => Some(true),
                "visible" => {
                    s.overflow_visible = true;
                    Some(false)
                }
                _ => None,
            }),
            "transform" => set(&mut s.transform, transform(v)),
            "transform-origin" => set(&mut s.origin, match split(v, ' ')[..] {
                [a, b] => length(a).zip(length(b)).map(Some),
                _ => None,
            }),
            "opacity" => set(&mut s.opacity, number(v).map(|o| o.clamp(0.0, 1.0))),
            "mix-blend-mode" => set(&mut s.blend, blend(v).map(Some)),
            "isolation" => set(&mut s.isolate, (v == "isolate").then_some(true)),
            "border-radius" => {
                if v == "inherit" {
                    s.radius = [Radius::Inherit; 4];
                    true
                } else {
                    set(&mut s.radius, four(&split(v, ' ')).map(|a| a.map(Radius::Len)))
                }
            }
            "background" => set(&mut s.layers, background(v)),
            "background-image" => set(&mut s.layers, url(v).map(|u| vec![Layer { image: Image::Url(u.to_string()), border_box: false }])),
            "background-size" => set(&mut s.background_size, match v {
                "cover" => Some(BackgroundSize::Cover),
                "contain" => Some(BackgroundSize::Contain),
                "100% 100%" => Some(BackgroundSize::Fill),
                "auto" => Some(BackgroundSize::Auto),
                _ => None,
            }),
            "background-repeat" => set(&mut s.background_repeat, match v {
                "repeat" => Some(true),
                "no-repeat" => Some(false),
                _ => None,
            }),
            "background-position" => v == "center",
            "box-shadow" => set(&mut s.box_shadow, split(v, ',').into_iter().map(shadow).collect()),
            "text-shadow" => set(&mut text.shadows, match v {
                "none" => Some(std::sync::Arc::from([])),
                _ => split(v, ',').into_iter().map(shadow).collect::<Option<Vec<_>>>().map(Into::into),
            }),
            "filter" => set(&mut s.filter, filters(v)),
            "backdrop-filter" | "-webkit-backdrop-filter" => set(&mut s.backdrop, match filters(v).as_deref() {
                Some([Filter::Blur(r)]) => Some(Some(*r)),
                _ => None,
            }),
            "clip-path" => set(&mut s.clip_path, clip_path(v).map(Some)),
            "mask-image" | "-webkit-mask-image" => set(&mut s.mask, url(v).map(|u| Some(MaskImage { url: u.to_string(), luminance: false }))),
            "mask-mode" => {
                mask_luminance = v == "luminance";
                v == "alpha" || v == "luminance"
            }
            "-webkit-mask" => {
                s.ring = v == RING_MASK;
                s.ring
            }
            "-webkit-mask-composite" => v == "xor",
            "mask-composite" => v == "exclude",
            "outline" => match split(v, ' ')[..] {
                [w, "solid", c] => set(&mut s.outline, px(w).map(border_width).zip(color(c)).map(Some)),
                _ => false,
            },
            "pointer-events" | "-webkit-font-smoothing" | "text-rendering" | "text-overflow" | "-webkit-box-orient" => true,
            "-webkit-line-clamp" => set(&mut s.line_clamp, v.parse::<u32>().ok().map(|n| Some(n.max(1)))),
            "text-decoration" => match v {
                "underline" => {
                    s.underline = true;
                    true
                }
                "line-through" => {
                    s.line_through = true;
                    true
                }
                "none" => true,
                _ => false,
            },
            "-webkit-background-clip" | "background-clip" => set(&mut s.clip_text, (v == "text").then_some(true)),
            // inherited text properties
            "font-family" => {
                text.families = split(v, ',').into_iter().map(|f| f.trim_matches(['\'', '"']).to_string()).collect();
                true
            }
            "font-size" => set(&mut text.size, px(v).map(|n| n.clamp(0.0, 2000.0))),
            "font-weight" => set(&mut text.weight, number(v).map(|n| n.clamp(1.0, 1000.0))),
            "font-style" => set(&mut text.italic, match v {
                "italic" => Some(true),
                "normal" => Some(false),
                _ => None,
            }),
            "line-height" => set(&mut text.line_height, px(v).map(|n| n.clamp(0.0, 4000.0))),
            "letter-spacing" => set(&mut text.letter_spacing, px(v).map(|n| n.clamp(-1000.0, 1000.0))),
            "text-align" => set(&mut text.align, match v {
                "left" => Some(TextAlign::Left),
                "center" => Some(TextAlign::Center),
                "right" => Some(TextAlign::Right),
                "justify" => Some(TextAlign::Justify),
                _ => None,
            }),
            "white-space" => set(&mut text.white_space, match v {
                "pre-wrap" => Some(WhiteSpace::PreWrap),
                "pre" => Some(WhiteSpace::Pre),
                "nowrap" => Some(WhiteSpace::NoWrap),
                "normal" => Some(WhiteSpace::Normal),
                _ => None,
            }),
            "overflow-wrap" => set(&mut text.break_word, match v {
                "break-word" => Some(true),
                "normal" => Some(false),
                _ => None,
            }),
            "color" => set(&mut text.color, color(v)),
            "text-transform" => set(&mut text.case, match v {
                "uppercase" => Some(Case::Upper),
                "lowercase" => Some(Case::Lower),
                "capitalize" => Some(Case::Capitalize),
                "none" => Some(Case::None),
                _ => None,
            }),
            "font-variant-caps" => set(&mut text.caps, match v {
                "small-caps" => Some(Caps::Small),
                "all-small-caps" => Some(Caps::AllSmall),
                "normal" => Some(Caps::Normal),
                _ => None,
            }),
            _ => false,
        };
        if !ok {
            let mut shown: String = v.chars().take(80).collect();
            if shown.len() < v.len() {
                shown.push('…');
            }
            unknown.push(format!("{k}: {shown}"));
        }
    }
    if let Some(mask) = &mut s.mask {
        mask.luminance = mask_luminance;
    }
    s
}
