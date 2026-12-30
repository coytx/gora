//! The layout lint of a board and of a page (`lint.ts`): errors for what an agent that draws without seeing gets wrong.
use super::{Boxes, Issue, Rule, Severity, TextMetrics, Tree, characters, component_of, font_size, goes, has_actions, in_flow_layout, quoted, r0, role, s, visible_paint};
use crate::geometry::Rect;
use crate::js;
use crate::model::*;
use crate::render::units;
use crate::scales::{RADIUS, SPACE, TEXT_STYLES};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

fn scale(base: &[f64], more: impl Iterator<Item = f64>) -> Vec<f64> {
    let mut out: Vec<f64> = base.iter().copied().chain(more).collect();
    out.sort_by(f64::total_cmp);
    out.dedup();
    out
}

static SPACE_SCALE: LazyLock<Vec<f64>> = LazyLock::new(|| {
    scale(&[0.0, 2.0, 4.0, 8.0, 12.0, 16.0, 20.0, 24.0, 32.0, 40.0, 48.0, 56.0, 64.0, 80.0, 96.0, 120.0, 128.0, 160.0, 200.0, 240.0], SPACE.iter().map(|v| v.1))
});
static RADIUS_SCALE: LazyLock<Vec<f64>> = LazyLock::new(|| scale(&[0.0, 2.0, 4.0, 6.0, 8.0, 12.0, 16.0, 18.0, 24.0, 32.0], RADIUS.iter().map(|v| v.1)));
static FONT_SCALE: LazyLock<Vec<f64>> = LazyLock::new(|| scale(&[12.0, 13.0, 14.0, 16.0, 18.0, 20.0, 22.0, 24.0, 28.0, 32.0, 36.0, 40.0, 44.0, 48.0, 56.0, 64.0], TEXT_STYLES.iter().map(|t| t.1.size)));
/// Fixed sides of a square thing (icon, avatar, tap box).
const SIZE_SCALE: [f64; 15] = [12.0, 16.0, 20.0, 24.0, 28.0, 32.0, 36.0, 40.0, 44.0, 48.0, 56.0, 64.0, 72.0, 80.0, 96.0];

pub fn space_scale() -> &'static [f64] {
    &SPACE_SCALE
}
pub fn radius_scale() -> &'static [f64] {
    &RADIUS_SCALE
}
pub fn font_scale() -> &'static [f64] {
    &FONT_SCALE
}
pub fn size_scale() -> &'static [f64] {
    &SIZE_SCALE
}

pub const MIN_FONT: f64 = 12.0;
/// Above this a size is lettering, set by eye: no scale.
const DISPLAY_FREE: f64 = 48.0;
pub const EDGE: f64 = 8.0;
const TOL: f64 = 1.5;
const TOUCH: f64 = 44.0;

pub struct LintInput<'a> {
    pub board: &'a Board,
    pub boxes: Option<&'a Boxes>,
    pub text: Option<&'a TextMetrics>,
}

fn near(v: f64, scale: &[f64]) -> f64 {
    scale.iter().fold(scale.first().copied().unwrap_or(v), |a, &b| if (b - v).abs() < (a - v).abs() { b } else { a })
}

fn has_paint(n: &Node) -> bool {
    visible_paint(&n.fills, |_| true) || visible_paint(&n.strokes, |_| true)
}

fn rounded(n: &Node) -> bool {
    n.corner_radius.unwrap_or(0.0) > 0.0 || n.rectangle_corner_radii.iter().flatten().any(|&r| r > 0.0)
}

fn label_of(n: &Node) -> &str {
    if n.node_type == NodeType::Text {
        return characters(n);
    }
    n.overrides.iter().flatten().find_map(|(_, o)| o.get("characters").and_then(|v| v.as_str())).unwrap_or_default()
}

fn kit(n: &Node, names: &[&str]) -> bool {
    component_of(n).strip_prefix("kit:").is_some_and(|rest| names.iter().any(|x| rest.starts_with(x)))
}

pub fn is_pressable(n: &Node) -> bool {
    role(n).is_some_and(|r| matches!(r, "button" | "tab" | "link" | "switch" | "checkbox" | "input"))
        || goes(n)
        || has_actions(n)
        || (n.node_type == NodeType::Instance && kit(n, &["Button", "Chip", "Input"]))
}

fn is_picture(n: &Node) -> bool {
    visible_paint(&n.fills, |p| p.paint_type == PaintType::Image || p.paint_type.as_str().starts_with("GRADIENT"))
        || n.effects.iter().flatten().any(|e| e.effect_type == EffectType::LayerBlur && e.visible != Some(false))
}

/// Scenery: a picture, a glow, a blurred shape or giant lettering put at a place of its own, with nothing to read or press in it.
/// `count` bounds the walk on a board whose parents form a ring.
pub fn is_scenery<'a>(n: &Node, kids_of: impl Fn(&str) -> &'a [&'a Node], parent: Option<&Node>, count: usize) -> bool {
    if parent.is_some_and(in_flow_layout) && n.layout_positioning != Some(Positioning::Absolute) {
        return false;
    }
    if n.node_type == NodeType::Text {
        return font_size(n).unwrap_or(0.0) >= 96.0 && !is_pressable(n);
    }
    let mut picture = false;
    let mut stack: Vec<&Node> = vec![n];
    let mut left = count.saturating_mul(4) + 16;
    while let Some(c) = stack.pop() {
        if left == 0 || c.node_type == NodeType::Text || c.node_type == NodeType::Instance || is_pressable(c) {
            return false;
        }
        left -= 1;
        picture |= is_picture(c);
        stack.extend_from_slice(kids_of(&c.id));
    }
    picture
}

/// The nodes that carry one value off a scale, in the order the values were met.
#[derive(Default)]
struct Tally<'a>(Vec<(f64, Vec<&'a str>)>, HashMap<u64, usize>);

impl<'a> Tally<'a> {
    fn add(&mut self, v: f64, id: &'a str) {
        let at = *self.1.entry((v + 0.0).to_bits()).or_insert_with(|| {
            self.0.push((v, Vec::new()));
            self.0.len() - 1
        });
        self.0[at].1.push(id);
    }
}

/// The rules of one board. The rules that need boxes are skipped without them.
pub fn lint_board(input: &LintInput<'_>) -> Vec<Issue> {
    let (board, boxes) = (input.board, input.boxes);
    let Some(root) = board.nodes.first() else { return Vec::new() };
    let t = Tree::new(board);
    let box_of = |id: &str| boxes.and_then(|b| b.get(id));
    let mut out: Vec<Issue> = Vec::new();
    let w = box_of(&root.id).map(|b| b.w).or(root.w).unwrap_or(390.0);
    let h = box_of(&root.id).map(|b| b.h).or(root.h).unwrap_or(844.0);
    let (mut space, mut radius, mut font, mut size) = (Tally::default(), Tally::default(), Tally::default(), Tally::default());

    for n in &board.nodes {
        if std::ptr::eq(n, root) || t.hidden(n) {
            continue;
        }
        let parent = t.parent(n);
        // ---- no layout needed ----
        if let Some(parent) = parent
            && in_flow_layout(parent)
            && n.layout_positioning != Some(Positioning::Absolute)
        {
            let fab = is_fab_name(&n.name) || role(n) == Some("fab");
            let (x, y) = (n.x.unwrap_or(0.0), n.y.unwrap_or(0.0));
            if x != 0.0 || y != 0.0 {
                let at = box_of(&n.id).map(|b| format!(" at {},{}", r0(b.x), r0(b.y))).unwrap_or_default();
                let why = if fab { " (a floating button pushes the bar above it up)" } else { "" };
                let message = format!("x,y={},{} on a child of the auto-layout {} ({}) is ignored: the node is laid out in the flow{at}{why}; add abs to the line, or move it out of the layout", s(x), s(y), parent.name, parent.id);
                out.push(Issue::new(Rule::XyInFlow, Severity::Error, n, message));
            } else if fab {
                let message = format!("the floating button sits in the flow of {} ({}): it takes a row and pushes the rest; make it absolute (abs x= y=) at the bottom right above the bar", parent.name, parent.id);
                out.push(Issue::new(Rule::FabInFlow, Severity::Error, n, message));
            }
        }
        if n.node_type == NodeType::Text {
            if [n.padding_left, n.padding_right, n.padding_top, n.padding_bottom].iter().any(|v| v.is_some_and(|v| v != 0.0)) {
                let name = parent.map_or("its parent", |p| p.name.as_str());
                out.push(Issue::new(Rule::PadOnText, Severity::Error, n, format!("padding on a text is stored but not drawn: the text stands at the edge of {name}; wrap it in a frame with the padding (or pad the parent)")));
            }
            let fs = font_size(n).unwrap_or(16.0);
            if fs < MIN_FONT {
                out.push(Issue::new(Rule::FontSize, Severity::Error, n, format!("text {}px is too small to read on a phone: {}px is the floor, 13-14 for captions, 16 for body", s(fs), s(MIN_FONT))));
            } else if fs < 13.0 {
                out.push(Issue::new(Rule::FontSize, Severity::Warn, n, format!("text {}px is at the floor: captions are 13px and up on a phone", s(fs))));
            }
            if (MIN_FONT..=DISPLAY_FREE).contains(&fs) && !FONT_SCALE.contains(&fs) {
                font.add(fs, &n.id);
            }
        }
        if n.node_type != NodeType::Text {
            for v in [n.padding_left, n.padding_right, n.padding_top, n.padding_bottom, n.item_spacing].into_iter().flatten() {
                if v > 0.0 && !SPACE_SCALE.contains(&v) {
                    space.add(v, &n.id);
                }
            }
        }
        if let Some(cr) = n.corner_radius
            && cr > 0.0
            && !RADIUS_SCALE.contains(&cr)
        {
            let nw = n.w.or_else(|| box_of(&n.id).map(|b| b.w)).unwrap_or(0.0);
            let nh = n.h.or_else(|| box_of(&n.id).map(|b| b.h)).unwrap_or(0.0);
            let pill = nw > 0.0 && nh > 0.0 && cr >= js::min(nw, nh) / 2.0 - 0.5;
            if !pill && cr < 999.0 {
                radius.add(cr, &n.id);
            }
        }
        if n.node_type != NodeType::Text
            && let (Some(nw), Some(nh)) = (n.w, n.h)
            && nw == nh
            && (16.0..=96.0).contains(&nw)
            && !SIZE_SCALE.contains(&nw)
            && n.layout_sizing_horizontal.is_none()
        {
            size.add(nw, &n.id);
        }
        // a button that goes nowhere
        let bound = n.gora.as_ref().and_then(|g| g.bind.as_ref()).is_some_and(|b| !matches!(b, BindValue::Key(k) if k.is_empty()));
        if let Some(r) = role(n).filter(|r| matches!(*r, "button" | "tab" | "link"))
            && !goes(n)
            && !bound
            && !has_actions(n)
        {
            let inside_press = parent.into_iter().chain(parent.into_iter().flat_map(|p| t.ancestors(p))).any(|c| goes(c) || c.interactions.as_ref().is_some_and(|i| !i.is_empty()));
            if !inside_press {
                let label = quoted(&units::take(label_of(n), 30));
                out.push(Issue::new(Rule::TapDead, Severity::Warn, n, format!("{r} {label} goes nowhere: give it go=screen:... (or bind=...), a dead tap is a dead end of the prototype")));
            }
        }
    }

    bare_label_rows(&t, boxes, w, &mut out);

    let families: [(&str, &[f64], &Tally<'_>); 4] = [("spacing", &SPACE_SCALE, &space), ("radius", &RADIUS_SCALE, &radius), ("font size", &FONT_SCALE, &font), ("icon or box side", &SIZE_SCALE, &size)];
    for (label, scale_of, list) in families {
        let Some(first) = list.0.first().and_then(|e| e.1.first()).and_then(|id| t.by_id.get(id)) else { continue };
        let mut entries: Vec<&(f64, Vec<&str>)> = list.0.iter().collect();
        entries.sort_by_key(|e| std::cmp::Reverse(e.1.len()));
        let parts = entries
            .iter()
            .take(6)
            .map(|(v, ids)| format!("{} ({}x, nearest {}; {})", s(*v), ids.len(), s(near(*v, scale_of)), ids.iter().take(3).copied().collect::<Vec<_>>().join(" ")))
            .collect::<Vec<_>>()
            .join("; ");
        let all = scale_of.iter().map(|&v| s(v)).collect::<Vec<_>>().join(" ");
        out.push(Issue::new(Rule::OffScale, Severity::Warn, first, format!("{label} off the scale: {parts}. Scale: {all}")));
    }

    flat_media(board, &t, boxes, root, w, &mut out);

    if let Some(boxes) = boxes {
        measured(board, &t, boxes, root, w, h, &mut out);
    }
    out
}

/// `/\bfab\b|floating/i`
fn is_fab_name(name: &str) -> bool {
    if units::contains_ci(name, &["floating"]) {
        return true;
    }
    let b = name.as_bytes();
    let word = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    b.windows(3).enumerate().any(|(i, w)| w.eq_ignore_ascii_case(b"fab") && (i == 0 || !word(b[i - 1])) && b.get(i + 3).is_none_or(|&c| !word(c)))
}

/// A row of short bare labels: tabs and filters with no role, as high as their text.
fn bare_label_rows(t: &Tree<'_>, boxes: Option<&Boxes>, w: f64, out: &mut Vec<Issue>) {
    for (pid, list) in &t.kids {
        let Some(&parent) = t.by_id.get(pid) else { continue };
        if parent.layout_mode != Some(LayoutMode::Horizontal) || t.hidden(parent) {
            continue;
        }
        let labels: Vec<&&Node> = list.iter().filter(|c| c.node_type == NodeType::Text && c.visible != Some(false)).collect();
        if labels.len() < 3 || labels.len() != list.len() {
            continue;
        }
        if labels.iter().any(|c| units::len(characters(c)) > 24 || characters(c).contains('\n') || is_pressable(c)) {
            continue;
        }
        for c in &labels {
            let h = boxes.and_then(|b| b.get(&c.id)).map_or_else(|| font_size(c).unwrap_or(16.0) * 1.3, |b| b.h);
            if h < (if w >= 900.0 { 32.0 } else { TOUCH }) - 0.5 {
                let label = quoted(&units::take(characters(c), 24));
                let message = format!("{label} is a tab or filter (one of {} bare labels in a row) {}px high with no role: a finger needs {}px; wrap each in a frame h=44 role=tab go=...", labels.len(), r0(h), s(TOUCH));
                out.push(Issue::new(Rule::Touch, Severity::Warn, c, message));
            }
        }
    }
}

/// A page of flat boxes where photos belong is unfinished, however neat it is.
fn flat_media(board: &Board, t: &Tree<'_>, boxes: Option<&Boxes>, root: &Node, root_w: f64, out: &mut Vec<Issue>) {
    if board.nodes.iter().any(|n| visible_paint(&n.fills, |p| p.paint_type == PaintType::Image)) {
        return;
    }
    let flat: Vec<&Node> = board
        .nodes
        .iter()
        .filter(|&n| {
            if std::ptr::eq(n, root) || !matches!(n.node_type, NodeType::Frame | NodeType::Rectangle) || t.hidden(n) || units::contains_ci(&n.name, &["skeleton", "chart", "map", "график", "карта"]) {
                return false;
            }
            let b = boxes.and_then(|b| b.get(&n.id));
            let w = b.map(|b| b.w).or(n.w).unwrap_or(0.0);
            let h = b.map(|b| b.h).or(n.h).unwrap_or(0.0);
            if w < 140.0
                || h < 90.0
                || h > root_w * 1.2
                || (is_pressable(n) && h < 60.0)
                || !visible_paint(&n.fills, |p| p.paint_type == PaintType::Solid)
                || n.fills.iter().flatten().any(|p| p.paint_type != PaintType::Solid)
            {
                return false;
            }
            let mut inner: Vec<&Node> = t.kids_of(&n.id).to_vec();
            let mut chars = 0;
            let mut i = 0;
            // more than eight nodes inside is already too many, whatever they are
            while i < inner.len() && inner.len() <= 8 {
                let c = inner[i];
                if c.node_type == NodeType::Instance || is_picture(c) {
                    return false;
                }
                if c.node_type == NodeType::Text {
                    chars += units::len(characters(c));
                }
                inner.extend_from_slice(t.kids_of(&c.id));
                i += 1;
            }
            chars <= 28 && inner.len() <= 8
        })
        .collect();
    if let Some(&first) = flat.first()
        && flat.len() >= 3
    {
        let ids = flat.iter().take(8).map(|n| n.id.as_str()).collect::<Vec<_>>().join(" ");
        let message = format!("{} big flat boxes stand where pictures belong ({ids}) and the page has no picture at all: generate or take real ones and set fill=img:<path>/cover", flat.len());
        out.push(Issue::new(Rule::FlatMedia, Severity::Warn, first, message));
    }
}

fn measured(board: &Board, t: &Tree<'_>, boxes: &Boxes, root: &Node, w: f64, h: f64, out: &mut Vec<Issue>) {
    let mut flagged: HashSet<&str> = HashSet::new();
    for n in &board.nodes {
        if std::ptr::eq(n, root) || n.visible == Some(false) || t.hidden(n) || n.rotation.unwrap_or(0.0) != 0.0 {
            continue;
        }
        let Some(b) = boxes.get(&n.id) else { continue };
        let parent = t.parent(n);
        if is_scenery(n, |id| t.kids_of(id), parent, t.count) {
            continue;
        }
        let under_flagged = !flagged.is_empty() && t.ancestors(n).any(|c| flagged.contains(c.id.as_str()));
        // a node that leaves the screen (the direct children of the root are the overflow rule of the check)
        if let Some(parent) = parent
            && parent.id != root.id
            && !under_flagged
            && parent.node_type != NodeType::Group
            && (b.x < -TOL || b.x + b.w > w + TOL || b.y + b.h > h + TOL)
            && b.w > 0.0
            && b.h > 0.0
        {
            let dx = js::max(js::max(0.0, -b.x), b.x + b.w - w);
            let dy = js::max(0.0, b.y + b.h - h);
            flagged.insert(&n.id);
            let sideways = if dx > TOL { format!("{}px sideways", r0(dx)) } else { String::new() };
            let and = if dx > TOL && dy > TOL { " and " } else { "" };
            let below = if dy > TOL { format!("{}px below", r0(dy)) } else { String::new() };
            let message = format!("leaves the screen by {sideways}{and}{below} (box {},{} {}x{} in {}x{}): the screen clips it", r0(b.x), r0(b.y), r0(b.w), r0(b.h), r0(w), r0(h));
            out.push(Issue::new(Rule::Overflow, Severity::Error, n, message));
            continue;
        }
        // edges: content stuck to the side of the screen
        if let Some(parent) = parent
            && !under_flagged
        {
            let left = b.x < EDGE - TOL;
            let right = b.x + b.w > w - EDGE + TOL;
            let touches_bottom = b.y + b.h >= h - 1.0;
            let bad = (left || right)
                && match n.node_type {
                    NodeType::Text => match n.style.as_ref().and_then(|s| s.text_align_horizontal).unwrap_or(TextAlignHorizontal::Left) {
                        TextAlignHorizontal::Left => left,
                        TextAlignHorizontal::Right => right,
                        TextAlignHorizontal::Justified => true,
                        TextAlignHorizontal::Center => false,
                    },
                    NodeType::Instance => !kit(n, &["Divider", "ListRow"]),
                    NodeType::Frame => rounded(n) && has_paint(n) && !touches_bottom && b.w > 24.0 && b.h > 24.0,
                    _ => false,
                };
            if bad {
                flagged.insert(&n.id);
                let what = match n.node_type {
                    NodeType::Text => "text",
                    NodeType::Instance => "component",
                    _ => "card",
                };
                let side = if left { format!("starts at x={}", r0(b.x)) } else { format!("ends {}px from the right edge", r0(w - b.x - b.w)) };
                let message = format!("{what} {side}: content keeps {}px from the screen edge, 16 is the usual margin; add pad=16 to {} ({}) (box {},{} {}x{})", s(EDGE), parent.name, parent.id, r0(b.x), r0(b.y), r0(b.w), r0(b.h));
                out.push(Issue::new(Rule::Edge, Severity::Error, n, message));
            }
        }
        // a button hugging its text in a column
        if n.node_type == NodeType::Instance
            && kit(n, &["Button"])
            && let Some(parent) = parent
            && parent.layout_mode == Some(LayoutMode::Vertical)
            && !matches!(parent.counter_axis_align_items, Some(CounterAlign::Center | CounterAlign::Max))
        {
            let inner = boxes.get(&parent.id).map_or(0.0, |pb| pb.w - parent.padding_left.unwrap_or(0.0) - parent.padding_right.unwrap_or(0.0));
            if inner >= 280.0 && b.w < inner * 0.6 && n.layout_align != Some(LayoutAlign::Center) {
                let label = quoted(&units::take(label_of(n), 24));
                let message = format!("button {label} is {}px wide in a {}px column: it hugs its text at the left; stacked buttons are w=fill", r0(b.w), r0(inner));
                out.push(Issue::new(Rule::ButtonWidth, Severity::Warn, n, message));
            }
        }
    }
    // auto-layout children lie over each other
    for (pid, list) in &t.kids {
        let Some(&parent) = t.by_id.get(pid) else { continue };
        if !in_flow_layout(parent) || t.hidden(parent) {
            continue;
        }
        let flow: Vec<(&Node, &Rect)> = list
            .iter()
            .filter(|c| c.visible != Some(false) && c.layout_positioning != Some(Positioning::Absolute) && c.rotation.unwrap_or(0.0) == 0.0 && c.is_mask != Some(true))
            .filter_map(|&c| boxes.get(&c.id).map(|b| (c, b)))
            .collect();
        for (i, &(na, a)) in flow.iter().enumerate() {
            for &(nb, b) in flow.iter().skip(i + 1) {
                let ow = js::min(a.x + a.w, b.x + b.w) - js::max(a.x, b.x);
                let oh = js::min(a.y + a.h, b.y + b.h) - js::max(a.y, b.y);
                if ow > 2.0 && oh > 2.0 && a.w > 0.0 && a.h > 0.0 && b.w > 0.0 && b.h > 0.0 {
                    let message = format!("overlaps {} ({}) by {}x{}px inside the auto-layout {} ({}): check the gap, fixed sizes and negative spacing", nb.name, nb.id, r0(ow), r0(oh), parent.name, parent.id);
                    out.push(Issue::new(Rule::AutoOverlap, Severity::Error, na, message));
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------------------
pub struct PageBoard<'a> {
    pub board: &'a Board,
    pub boxes: Option<&'a Boxes>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PageIssue {
    pub issue: Issue,
    pub board: String,
}

/// The value met most often; the first met wins a tie.
fn mode<T: PartialEq + Copy>(vals: impl IntoIterator<Item = T>) -> Option<T> {
    let mut counts: Vec<(T, usize)> = Vec::new();
    for v in vals {
        match counts.iter_mut().find(|c| c.0 == v) {
            Some(c) => c.1 += 1,
            None => counts.push((v, 1)),
        }
    }
    counts.sort_by_key(|c| std::cmp::Reverse(c.1));
    counts.first().map(|c| c.0)
}

#[derive(Clone, Copy)]
struct Bar<'a> {
    n: &'a Node,
    b: Rect,
}

/// The bars of a screen: the tab bar (low, a top rule or a tab/nav name) and the app bar (top).
fn bars_of<'a>(pb: &PageBoard<'a>) -> (Option<Bar<'a>>, Option<Bar<'a>>) {
    let (Some(root), Some(boxes)) = (pb.board.nodes.first(), pb.boxes) else { return (None, None) };
    let w = boxes.get(&root.id).map(|b| b.w).or(root.w).unwrap_or(390.0);
    let mut children: HashMap<&str, usize> = HashMap::new();
    for n in &pb.board.nodes {
        if let Some(p) = n.p.as_deref() {
            *children.entry(p).or_default() += 1;
        }
    }
    let full: Vec<Bar<'a>> = pb
        .board
        .nodes
        .iter()
        .filter(|n| n.p.as_deref() == Some(&root.id) && n.visible != Some(false))
        .filter_map(|n| boxes.get(&n.id).map(|&b| Bar { n, b }))
        .filter(|x| x.b.w >= w - 1.0)
        .collect();
    let mut tabs: Vec<Bar<'a>> = full
        .iter()
        .copied()
        .filter(|x| {
            let named = units::contains_ci(&x.n.name, &["tab", "nav", "таб"]) || role(x.n) == Some("tabbar");
            let rule = x.n.individual_stroke_weights.map_or(0.0, |s| s.top) > 0.0;
            x.b.h >= 48.0 && x.b.h <= 100.0 && children.get(x.n.id.as_str()).copied().unwrap_or(0) >= 3 && (named || rule)
        })
        .collect();
    js::sort_by(&mut tabs, |a, b| js::by_number(b.b.y, a.b.y));
    let tab = tabs.first().copied();
    let not_a_bar = |name: &str| units::contains_ci(name, &["status", "section", "banner", "segment", "search", "skeleton", "empty"]);
    let app = full.iter().copied().find(|x| x.b.y <= 1.0 && x.b.h >= 44.0 && x.b.h <= 72.0 && !tab.is_some_and(|t| std::ptr::eq(t.n, x.n)) && !not_a_bar(&x.n.name));
    (tab, app)
}

/// The consistency of the boards of one page (same device width).
pub fn lint_page(boards: &[PageBoard<'_>]) -> Vec<PageIssue> {
    let mut out = Vec::new();
    let mut add = |pb: &PageBoard<'_>, severity: Severity, n: &Node, message: String| {
        out.push(PageIssue { issue: Issue::new(Rule::Inconsistent, severity, n, message), board: pb.board.header.id.clone() });
    };
    let mut by_width: IndexMap<u64, Vec<&PageBoard<'_>>> = IndexMap::new();
    for pb in boards {
        let w = pb.board.nodes.first().and_then(|n| n.w).unwrap_or(0.0);
        by_width.entry((w + 0.0).to_bits()).or_default().push(pb);
    }
    for group in by_width.values() {
        if group.len() < 2 {
            continue;
        }
        let bars: Vec<_> = group.iter().map(|&pb| (pb, bars_of(pb))).collect();
        for tab in [true, false] {
            let have: Vec<(&PageBoard<'_>, Bar<'_>)> = bars.iter().filter_map(|&(pb, (t, a))| if tab { t } else { a }.map(|bar| (pb, bar))).collect();
            if have.len() < 2 {
                continue;
            }
            let height_of = |pb: &PageBoard<'_>| {
                let root = pb.board.nodes.first();
                root.and_then(|r| pb.boxes.and_then(|b| b.get(&r.id)).map(|b| b.h).or(r.h)).unwrap_or(0.0)
            };
            let y_of = |pb: &PageBoard<'_>, bar: &Bar<'_>| js::round(if tab { height_of(pb) - (bar.b.y + bar.b.h) } else { bar.b.y }) + 0.0;
            // the tab bar belongs at the bottom edge: when any board has it there, that is the place; otherwise the most common one
            let ys: Vec<f64> = have.iter().map(|(pb, bar)| y_of(pb, bar)).collect();
            let want_y = if tab && ys.iter().any(|&y| y <= 1.0) { 0.0 } else { mode(ys.iter().copied()).unwrap_or(0.0) };
            let want_h = mode(have.iter().map(|x| js::round(x.1.b.h))).unwrap_or(0.0);
            let label = if tab { "tab bar" } else { "app bar" };
            for (pb, bar) in &have {
                let (y, h) = (y_of(pb, bar), js::round(bar.b.h));
                if y != want_y {
                    let place = if tab { format!("{}px above the bottom", s(y)) } else { format!("at y={}", s(y)) };
                    add(pb, Severity::Error, bar.n, format!("the {label} is {place} here and {} on the other boards of the page (the bar must not move between screens): something in the flow pushes it", s(want_y)));
                } else if h != want_h {
                    add(pb, Severity::Error, bar.n, format!("the {label} is {}px high here and {}px on the other boards of the page", s(h), s(want_h)));
                }
            }
        }
        // button groups: two or more kit buttons in one parent are laid out one way on the whole page
        let mut groups: Vec<(&PageBoard<'_>, &Node, LayoutMode)> = Vec::new();
        for &pb in group {
            let mut by_parent: IndexMap<&str, usize> = IndexMap::new();
            for n in &pb.board.nodes {
                if n.node_type == NodeType::Instance
                    && kit(n, &["Button"])
                    && n.visible != Some(false)
                    && let Some(p) = n.p.as_deref()
                {
                    *by_parent.entry(p).or_default() += 1;
                }
            }
            for (pid, count) in by_parent {
                if count >= 2
                    && let Some(parent) = pb.board.node(pid)
                    && let Some(m) = parent.layout_mode.filter(|m| *m != LayoutMode::None)
                {
                    groups.push((pb, parent, m));
                }
            }
        }
        let Some(want) = mode(groups.iter().map(|g| g.2)) else { continue };
        for &(pb, parent, m) in groups.iter().filter(|g| g.2 != want) {
            let way = |m: LayoutMode| if m == LayoutMode::Vertical { "in a column" } else { "in a row" };
            add(pb, Severity::Warn, parent, format!("the buttons of this group stand {}, on the other boards of the page {}: one pattern for the same choice", way(m), way(want)));
        }
    }
    out
}
