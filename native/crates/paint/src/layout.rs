//! Boxes: the elements go into taffy, text blocks measure themselves. What taffy does not do the way Blink does is arranged
//! around it: `max-content` widths are measured first, `calc(50% + Xpx)` becomes a percentage inset plus a margin.
use crate::css::paint::Matrix;
use crate::css::style::{Align, Dim, Display, Position, Style, Track, TrackMax, TrackMin, WhiteSpace};
use crate::css::value::Len;
use crate::dom::{Content, Dom};
use crate::fonts::FontEngine;
use crate::limit::Deadline;
use crate::text::Paragraph;
use crate::text::lines::{Broken, ceil64};
use std::collections::{HashMap, HashSet};
use taffy::prelude::{TaffyGridLine, TaffyGridSpan};
use taffy::style::{AlignContent, AlignItems, Dimension, FlexDirection, FlexWrap, GridPlacement, GridTemplateComponent, LengthPercentage, LengthPercentageAuto, MaxTrackSizingFunction, MinTrackSizingFunction};
use taffy::{AvailableSpace, Baselines, Line, MinMax, NodeId, Point, Rect, Size, TaffyTree, compute_leaf_layout};

/// A border box in the coordinates of its parent's border box.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Frame {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

pub struct Laid {
    pub dom: Dom,
    pub frames: Vec<Frame>,
    /// Taken out by `display: none` on itself or above.
    pub hidden: Vec<bool>,
    /// The shaped text of the text elements and its lines at the final width.
    pub text: HashMap<usize, (Paragraph, Broken)>,
}

impl Laid {
    /// The transform of element `at` from its own coordinates to its parent's.
    pub fn local(&self, at: usize) -> Matrix {
        let (f, style) = (self.frames[at], &self.dom.els[at].style);
        let place = Matrix::translate(f.x, f.y);
        if style.transform.is_identity() {
            return place;
        }
        let (ox, oy) = style.origin.map_or((f.w / 2.0, f.h / 2.0), |(x, y)| (x.resolve(f.w), y.resolve(f.h)));
        place.then(Matrix::translate(ox, oy)).then(style.transform).then(Matrix::translate(-ox, -oy))
    }
}

/// Blink keeps lengths in 1/64 px.
fn unit(v: f32) -> f32 {
    (v * 64.0 + 0.01).floor() / 64.0
}

fn dimension(d: Dim) -> Dimension {
    match d {
        Dim::Len(Len { px, pc: 0.0 }) => Dimension::length(px.max(0.0)),
        Dim::Len(Len { pc, .. }) => Dimension::percent(pc.max(0.0)),
        _ => Dimension::auto(),
    }
}

fn limit(d: Dim) -> LengthPercentageAuto {
    match d {
        Dim::Len(Len { px, pc: 0.0 }) => LengthPercentageAuto::length(px),
        Dim::Len(Len { pc, .. }) => LengthPercentageAuto::percent(pc),
        _ => LengthPercentageAuto::auto(),
    }
}

/// An inset and the margin that carries the pixels of a `calc()`; `sign` is for the far edges.
fn inset(v: Option<Len>) -> (LengthPercentageAuto, LengthPercentageAuto) {
    let zero = LengthPercentageAuto::length(0.0);
    match v {
        None => (LengthPercentageAuto::auto(), zero),
        Some(Len { px, pc: 0.0 }) => (LengthPercentageAuto::length(px), zero),
        Some(Len { px, pc }) => (LengthPercentageAuto::percent(pc), LengthPercentageAuto::length(px)),
    }
}

fn align_items(a: Option<Align>) -> AlignItems {
    match a {
        Some(Align::Start) => AlignItems::FLEX_START,
        Some(Align::End) => AlignItems::FLEX_END,
        Some(Align::Center) => AlignItems::CENTER,
        Some(Align::Baseline) => AlignItems::BASELINE,
        Some(Align::Stretch) => AlignItems::STRETCH,
        _ => AlignItems::NORMAL,
    }
}

fn align_content(a: Option<Align>) -> AlignContent {
    match a {
        Some(Align::Start) => AlignContent::FLEX_START,
        Some(Align::End) => AlignContent::FLEX_END,
        Some(Align::Center) => AlignContent::CENTER,
        Some(Align::Stretch) => AlignContent::STRETCH,
        Some(Align::SpaceBetween) => AlignContent::SPACE_BETWEEN,
        Some(Align::SpaceAround) => AlignContent::SPACE_AROUND,
        Some(Align::SpaceEvenly) => AlignContent::SPACE_EVENLY,
        _ => AlignContent::NORMAL,
    }
}

fn track(t: Track) -> GridTemplateComponent<String> {
    let min = |v| match v {
        TrackMin::Px(v) => MinTrackSizingFunction::length(v),
        TrackMin::Percent(v) => MinTrackSizingFunction::percent(v),
        TrackMin::Auto => MinTrackSizingFunction::auto(),
        TrackMin::MinContent => MinTrackSizingFunction::min_content(),
        TrackMin::MaxContent => MinTrackSizingFunction::max_content(),
    };
    let max = |v| match v {
        TrackMax::Px(v) => MaxTrackSizingFunction::length(v),
        TrackMax::Percent(v) => MaxTrackSizingFunction::percent(v),
        TrackMax::Fr(v) => MaxTrackSizingFunction::fr(v),
        TrackMax::Auto => MaxTrackSizingFunction::auto(),
        TrackMax::MinContent => MaxTrackSizingFunction::min_content(),
        TrackMax::MaxContent => MaxTrackSizingFunction::max_content(),
    };
    let both = match t {
        Track::Px(v) => (TrackMin::Px(v), TrackMax::Px(v)),
        Track::Percent(v) => (TrackMin::Percent(v), TrackMax::Percent(v)),
        Track::Fr(v) => (TrackMin::Auto, TrackMax::Fr(v)),
        Track::Auto => (TrackMin::Auto, TrackMax::Auto),
        Track::MinContent => (TrackMin::MinContent, TrackMax::MinContent),
        Track::MaxContent => (TrackMin::MaxContent, TrackMax::MaxContent),
        Track::MinMax(a, b) => (a, b),
    };
    GridTemplateComponent::Single(MinMax { min: min(both.0), max: max(both.1) })
}

fn grid_line(v: Option<(i16, u16)>) -> Line<GridPlacement<String>> {
    match v {
        None => Line { start: GridPlacement::Auto, end: GridPlacement::Auto },
        Some((start, span)) => Line { start: GridPlacement::from_line_index(start), end: GridPlacement::from_span(span.max(1)) },
    }
}

fn taffy_style(s: &Style, parent: Option<&Style>) -> taffy::Style {
    let mut t = taffy::Style {
        display: match s.display {
            Display::Flex => taffy::Display::Flex,
            Display::Grid => taffy::Display::Grid,
            Display::None => taffy::Display::None,
            Display::Block | Display::Box => taffy::Display::Block,
        },
        position: match s.position {
            Position::Static => taffy::Position::Static,
            Position::Relative => taffy::Position::Relative,
            Position::Absolute => taffy::Position::Absolute,
        },
        size: Size { width: dimension(s.width), height: dimension(s.height) },
        min_size: Size { width: limit(s.min_width), height: limit(s.min_height) },
        max_size: Size { width: limit(s.max_width), height: limit(s.max_height) },
        padding: Rect { top: LengthPercentage::length(s.padding[0]), right: LengthPercentage::length(s.padding[1]), bottom: LengthPercentage::length(s.padding[2]), left: LengthPercentage::length(s.padding[3]) },
        border: Rect { top: LengthPercentage::length(s.border[0]), right: LengthPercentage::length(s.border[1]), bottom: LengthPercentage::length(s.border[2]), left: LengthPercentage::length(s.border[3]) },
        flex_grow: s.flex_grow,
        flex_shrink: s.flex_shrink,
        flex_basis: s.flex_basis.map_or_else(Dimension::auto, |b| dimension(Dim::Len(b))),
        flex_direction: if s.flex_column { FlexDirection::Column } else { FlexDirection::Row },
        flex_wrap: if s.flex_wrap { FlexWrap::Wrap } else { FlexWrap::NoWrap },
        align_items: align_items(s.align_items),
        align_self: s.align_self.map(|a| align_items(Some(a))),
        justify_self: s.justify_self.map(|a| align_items(Some(a))),
        align_content: align_content(s.align_content),
        justify_content: align_content(s.justify_content),
        gap: Size { width: LengthPercentage::length(s.gap[1]), height: LengthPercentage::length(s.gap[0]) },
        grid_template_columns: s.columns.iter().map(|&t| track(t)).collect(),
        grid_template_rows: s.rows.iter().map(|&t| track(t)).collect(),
        grid_column: grid_line(s.grid_column),
        grid_row: grid_line(s.grid_row),
        ..taffy::Style::default()
    };
    if s.clip {
        // a clipping box is a scroll container: its automatic minimum size is zero
        t.overflow = Point { x: taffy::Overflow::Hidden, y: taffy::Overflow::Hidden };
    }
    if s.position == Position::Absolute {
        let (top, mt) = inset(s.inset[0]);
        let (right, mr) = inset(s.inset[1]);
        let (bottom, mb) = inset(s.inset[2]);
        let (left, ml) = inset(s.inset[3]);
        t.inset = Rect { top, right, bottom, left };
        t.margin = Rect { top: mt, right: mr, bottom: mb, left: ml };
    }
    // `fit-content` as a flex basis in a row is bounded by the container; `auto` would be the max-content width
    if s.width == Dim::FitContent
        && s.max_width == Dim::Auto
        && s.position != Position::Absolute
        && parent.is_some_and(|p| p.display == Display::Flex && !p.flex_column)
    {
        t.max_size.width = LengthPercentageAuto::percent(1.0);
    }
    t
}

/// The size a text block takes, as shrink-to-fit works it out.
fn measure(p: &Paragraph, known: Size<Option<f32>>, available: Size<AvailableSpace>, bounded: bool, filling: bool) -> (Size<f32>, Option<f32>) {
    let width = known.width.unwrap_or_else(|| {
        let (min, max) = (ceil64(p.min_content), ceil64(p.max_content));
        match available.width {
            AvailableSpace::MinContent => min,
            AvailableSpace::MaxContent => max,
            // a width the style sets holds even where a word is wider: that word is what overflows or breaks
            AvailableSpace::Definite(a) if bounded && a < min => a,
            AvailableSpace::Definite(a) => max.min(a).max(min),
        }
    });
    if let (Some(width), Some(height)) = (known.width, known.height) {
        return (Size { width, height }, None);
    }
    let wraps = matches!(p.block.white_space, WhiteSpace::PreWrap | WhiteSpace::Normal);
    // A block in a box narrower than its word breaks its lines at the box; the word's width is still what a hugging box takes.
    let at = match available.width {
        AvailableSpace::Definite(a) if filling && known.width.is_none() => a.min(width),
        _ => width,
    };
    let lines = p.lines(if wraps { at } else { f32::INFINITY });
    let baseline = lines.lines.first().map(|l| l.baseline);
    (Size { width, height: known.height.unwrap_or(lines.height) }, baseline)
}

struct Tree {
    taffy: TaffyTree<usize>,
    nodes: Vec<NodeId>,
    paragraphs: HashMap<usize, Paragraph>,
    /// Text blocks that are block children: as wide as their container however wide their longest word is.
    filling: HashSet<usize>,
}

impl Tree {
    fn compute(&mut self, node: NodeId, available: Size<AvailableSpace>) -> Result<(), String> {
        let (paragraphs, filling) = (&self.paragraphs, &self.filling);
        self.taffy
            .compute_layout_with_measure(node, available, |inputs, _, context, style| {
                let at = context.map(|at| *at);
                let paragraph = at.and_then(|at| paragraphs.get(&at));
                let mut baseline = None;
                let mut out = compute_leaf_layout(inputs, style, |_, _| 0.0, |known, available| match paragraph {
                    Some(p) => {
                        let bounded = style.size.width != Dimension::auto() || style.max_size.width != LengthPercentageAuto::auto();
                        let (size, b) = measure(p, known, available, bounded, at.is_some_and(|at| filling.contains(&at)));
                        baseline = b;
                        size
                    }
                    None => Size { width: known.width.unwrap_or(0.0), height: known.height.unwrap_or(0.0) },
                });
                out.baselines = Baselines::from_first(baseline);
                out
            })
            .map_err(|e| e.to_string())
    }

    fn width_of(&mut self, node: NodeId, available: AvailableSpace) -> Result<f32, String> {
        self.compute(node, Size { width: available, height: AvailableSpace::MaxContent })?;
        Ok(self.taffy.layout(node).map_err(|e| e.to_string())?.size.width)
    }

    fn restyle(&mut self, node: NodeId, change: impl FnOnce(&mut taffy::Style)) -> Result<(), String> {
        let mut style = self.taffy.style(node).map_err(|e| e.to_string())?.clone();
        change(&mut style);
        self.taffy.set_style(node, style).map_err(|e| e.to_string())
    }

    /// Settles the content widths taffy would get wrong before the page is laid out: `max-content`, the shrink-to-fit root, and
    /// rows of flex items with a basis of their own (Blink sums their content widths, not their bases).
    fn intrinsic(&mut self, dom: &Dom, i: usize, viewport: f32) -> Result<(), String> {
        let el = &dom.els[i];
        let row = el.style.display == Display::Flex && !el.style.flex_column;
        let based: Vec<NodeId> = if row { el.kids.iter().filter(|&&k| dom.els[k].style.flex_basis.is_some() && dom.els[k].style.position != Position::Absolute).map(|&k| self.nodes[k]).collect() } else { Vec::new() };
        let wanted = match el.style.width {
            Dim::MaxContent => true,
            Dim::FitContent => i == 0 || !based.is_empty(),
            _ => false,
        };
        if !wanted {
            return Ok(());
        }
        let node = self.nodes[i];
        let mut bases = Vec::with_capacity(based.len());
        for &kid in &based {
            bases.push(self.taffy.style(kid).map_err(|e| e.to_string())?.flex_basis);
            self.restyle(kid, |s| s.flex_basis = Dimension::auto())?;
        }
        let mut wide = self.width_of(node, AvailableSpace::MaxContent)?;
        if el.style.width == Dim::FitContent && i == 0 {
            wide = self.width_of(node, AvailableSpace::MinContent)?.max(wide.min(viewport));
        }
        for (&kid, basis) in based.iter().zip(bases) {
            self.restyle(kid, |s| s.flex_basis = basis)?;
        }
        self.restyle(node, |s| s.size.width = Dimension::length(wide))
    }

    /// The items of a wrapping column are sized across before the column is: never narrower than their longest word, while taffy
    /// takes their height at the column's width.
    fn floor_wrapped(&mut self, dom: &Dom, hidden: &[bool], deadline: Deadline) -> Result<(), String> {
        // children come after their parents, so backwards is bottom up
        for i in (0..dom.els.len()).rev() {
            let el = &dom.els[i];
            if hidden[i] || el.style.display != Display::Flex || !el.style.flex_column || !el.style.flex_wrap {
                continue;
            }
            for &k in &el.kids {
                let style = &dom.els[k].style;
                if deadline.over() || hidden[k] || style.position == Position::Absolute || !matches!(style.width, Dim::Auto | Dim::FitContent) || style.min_width != Dim::Auto {
                    continue;
                }
                let node = self.nodes[k];
                let mut least = self.width_of(node, AvailableSpace::MinContent)?;
                if let Dim::Len(Len { px, pc: 0.0 }) = style.max_width {
                    least = least.min(px);
                }
                self.taffy.mark_dirty(node).map_err(|e| e.to_string())?;
                self.restyle(node, |s| s.min_size.width = LengthPercentageAuto::length(least))?;
            }
        }
        Ok(())
    }

    /// `fit-content` is never narrower than the content's own minimum: rows where the bound of the container cut deeper are
    /// given that minimum. True when something changed.
    fn floor_fit_content(&mut self, dom: &Dom, parent: &[Option<usize>], hidden: &[bool], deadline: Deadline) -> Result<bool, String> {
        let mut changed = false;
        for i in (1..dom.els.len()).rev() {
            if deadline.over() {
                break;
            }
            let style = &dom.els[i].style;
            let Some(p) = parent[i] else { continue };
            let row = dom.els[p].style.display == Display::Flex && !dom.els[p].style.flex_column;
            if hidden[i] || !row || style.width != Dim::FitContent || style.max_width != Dim::Auto || style.min_width != Dim::Auto || style.position == Position::Absolute {
                continue;
            }
            let node = self.nodes[i];
            let outer = self.taffy.layout(self.nodes[p]).map_err(|e| e.to_string())?.size.width;
            let room = outer - dom.els[p].style.padding[1] - dom.els[p].style.padding[3] - dom.els[p].style.border[1] - dom.els[p].style.border[3];
            let got = self.taffy.layout(node).map_err(|e| e.to_string())?.size.width;
            if got < room - 0.05 {
                continue;
            }
            let least = self.width_of(node, AvailableSpace::MinContent)?;
            // the subtree now holds the narrow layout: it has to be done again either way
            self.taffy.mark_dirty(node).map_err(|e| e.to_string())?;
            changed = true;
            if least > got + 0.02 {
                self.restyle(node, |s| s.min_size.width = LengthPercentageAuto::length(least))?;
            }
        }
        Ok(changed)
    }
}

/// Lays the document out in a viewport `width` wide.
pub fn layout(dom: Dom, engine: &mut FontEngine, width: f32) -> Result<Laid, String> {
    let n = dom.els.len();
    let mut hidden = vec![false; n];
    let mut parent: Vec<Option<usize>> = vec![None; n];
    for (i, el) in dom.els.iter().enumerate() {
        hidden[i] |= el.style.display == Display::None;
        for &k in &el.kids {
            parent[k] = Some(i);
            hidden[k] |= hidden[i];
        }
    }
    let mut tree = Tree { taffy: TaffyTree::with_capacity(n), nodes: Vec::with_capacity(n), paragraphs: HashMap::new(), filling: HashSet::new() };
    tree.taffy.disable_rounding();
    for (i, el) in dom.els.iter().enumerate() {
        let mut style = taffy_style(&el.style, parent[i].map(|p| &dom.els[p].style));
        let node = match &el.content {
            Content::Text(spans) => {
                if !hidden[i] && !engine.deadline.over() {
                    let clamp = if el.style.display == Display::Box { el.style.line_clamp } else { None };
                    tree.paragraphs.insert(i, Paragraph::new(engine, el.text.clone(), spans, clamp));
                    let in_block = parent[i].is_some_and(|p| matches!(dom.els[p].style.display, Display::Block | Display::Box));
                    if in_block && el.style.width == Dim::Auto && el.style.position != Position::Absolute {
                        tree.filling.insert(i);
                    }
                }
                tree.taffy.new_leaf_with_context(style, i)
            }
            Content::Svg(svg) => {
                if style.size.width == Dimension::auto() {
                    style.size.width = Dimension::length(svg.width);
                }
                if style.size.height == Dimension::auto() {
                    style.size.height = Dimension::length(svg.height);
                }
                tree.taffy.new_leaf(style)
            }
            _ => tree.taffy.new_leaf(style),
        };
        tree.nodes.push(node.map_err(|e| e.to_string())?);
    }
    for (i, el) in dom.els.iter().enumerate() {
        if !el.kids.is_empty() {
            let kids: Vec<NodeId> = el.kids.iter().map(|&k| tree.nodes[k]).collect();
            tree.taffy.set_children(tree.nodes[i], &kids).map_err(|e| e.to_string())?;
        }
    }
    // children come after their parents, so backwards is bottom up
    for i in (0..n).rev() {
        if !hidden[i] && !engine.deadline.over() {
            tree.intrinsic(&dom, i, width)?;
        }
    }
    tree.floor_wrapped(&dom, &hidden, engine.deadline)?;
    let root = *tree.nodes.first().ok_or("an empty tree")?;
    let viewport = Size { width: AvailableSpace::Definite(width), height: AvailableSpace::MaxContent };
    tree.compute(root, viewport)?;
    if tree.floor_fit_content(&dom, &parent, &hidden, engine.deadline)? {
        tree.compute(root, viewport)?;
    }

    let mut frames = vec![Frame::default(); n];
    for i in 0..n {
        let l = tree.taffy.layout(tree.nodes[i]).map_err(|e| e.to_string())?;
        if !hidden[i] {
            frames[i] = Frame { x: unit(l.location.x), y: unit(l.location.y), w: unit(l.size.width), h: unit(l.size.height) };
        }
    }
    if let Some(f) = frames.first_mut() {
        // the body has no margin, the root sits at the origin
        (f.x, f.y) = (0.0, 0.0);
    }
    let text = tree
        .paragraphs
        .into_iter()
        .map(|(i, p)| {
            let wraps = matches!(p.block.white_space, WhiteSpace::PreWrap | WhiteSpace::Normal);
            let mut lines = p.lines(if wraps { frames[i].w - dom.els[i].style.padding[1] - dom.els[i].style.padding[3] } else { f32::INFINITY });
            // past a clamp only what the box has room for is there to see
            if let Some(cut) = lines.lines.iter().position(|l| l.ellipsis) {
                let mut at = 0;
                lines.lines.retain(|l| {
                    at += 1;
                    at <= cut + 1 || l.top.min(l.baseline - p.block.size) < frames[i].h
                });
            }
            (i, (p, lines))
        })
        .collect();
    Ok(Laid { dom, frames, hidden, text })
}
