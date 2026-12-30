//! Checks of a board for the `canvas` tool (`check.ts`): overflow, overlap, text overflow, touch size, contrast, broken references.
use super::lint::{LintInput, is_pressable, is_scenery, lint_board};
use super::load::load_issues;
use super::srgb;
use super::{Boxes, Fix, Issue, Rule, Severity, TextMetrics, Tree, goes, r0, role, s};
use crate::edit::set_fields;
use crate::geometry::Rect;
use crate::js;
use crate::jsmath;
use crate::model::*;
use crate::render::{DocRef, Library, icon_markup};
use crate::tokens::{CanvasTheme, suggest_token};
use crate::uikit::is_ui_kit_board;
use crate::variables::{ColorResolver, default_variables, token_base};
use crate::write::{to_json, to_value};
use serde_json::{Map, Value, json};
use std::cell::OnceCell;
use std::collections::HashSet;

pub struct CheckInput<'a> {
    pub board: &'a Board,
    pub doc: DocRef<'a>,
    pub boxes: Option<&'a Boxes>,
    pub text: Option<&'a TextMetrics>,
    /// Both when `None`.
    pub themes: Option<&'a [CanvasTheme]>,
    /// Families the page carries besides PT Sans and Geist.
    pub fonts: &'a [String],
    /// `Library::new(doc.boards)` of this very document: build it once and use it again for every board (without it each call
    /// indexes the whole document).
    pub library: Option<&'a Library<'a>>,
}

impl<'a> CheckInput<'a> {
    pub fn new(board: &'a Board, doc: DocRef<'a>) -> Self {
        CheckInput { board, doc, boxes: None, text: None, themes: None, fonts: &[], library: None }
    }
}

const TOL: f64 = 1.5;
/// The least size of something pressed with a finger, and with a mouse (boards of 900 px and wider).
const TOUCH_FINGER: f64 = 44.0;
const TOUCH_MOUSE: f64 = 32.0;
const WEB_FROM: f64 = 900.0;

// ---- colour maths ----
type Rgba = [f64; 4];
type Rgb = [f64; 3];

/// `^#([0-9a-f]{6})([0-9a-f]{2})?$`
fn rgb_of(hex: &str) -> Option<Rgba> {
    if !is_hex_color(hex) {
        return None;
    }
    let channel = |at: usize| hex.get(at..at + 2).and_then(|h| u8::from_str_radix(h, 16).ok()).map(f64::from);
    let alpha = if hex.len() == 9 { channel(7)? / 255.0 } else { 1.0 };
    Some([channel(1)?, channel(3)?, channel(5)?, alpha])
}

fn lin(c: f64) -> f64 {
    // channels are whole numbers; anything else (only a caller of `contrast_ratio` can pass it) is computed
    if (0.0..=255.0).contains(&c) && c.fract() == 0.0 {
        return f64::from_bits(srgb::LINEAR[c as usize]);
    }
    let s = c / 255.0;
    if s <= 0.03928 { s / 12.92 } else { jsmath::pow((s + 0.055) / 1.055, 2.4) }
}

fn luminance(c: Rgb) -> f64 {
    0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2])
}

pub fn contrast_ratio(fg: Rgb, bg: Rgb) -> f64 {
    let (a, b) = (luminance(fg), luminance(bg));
    (js::max(a, b) + 0.05) / (js::min(a, b) + 0.05)
}

fn over(fg: Rgba, bg: Rgb) -> Rgb {
    [0, 1, 2].map(|i| js::round(fg[i] * fg[3] + bg[i] * (1.0 - fg[3])))
}

fn top_solid(fills: Option<&[Paint]>) -> Option<&Paint> {
    fills?.iter().rev().find(|p| p.visible != Some(false))
}

fn page_bg(theme: CanvasTheme) -> Rgb {
    match theme {
        CanvasTheme::Light => [255.0, 255.0, 255.0],
        CanvasTheme::Dark => [20.0, 21.0, 24.0],
    }
}

struct Ctx<'a> {
    tree: Tree<'a>,
    light: ColorResolver<'a>,
    dark: ColorResolver<'a>,
    known: Vec<String>,
}

impl Ctx<'_> {
    fn resolver(&self, theme: CanvasTheme) -> &ColorResolver<'_> {
        match theme {
            CanvasTheme::Light => &self.light,
            CanvasTheme::Dark => &self.dark,
        }
    }

    fn rgb(&self, theme: CanvasTheme, color: Option<&str>) -> Option<Rgba> {
        self.resolver(theme).hex(color).and_then(|h| rgb_of(&h))
    }
}

/// The solid colour behind a node; `None` when that is a gradient or a picture.
fn backdrop<'a>(n: &'a Node, ctx: &Ctx<'a>, theme: CanvasTheme) -> Option<Rgb> {
    let mut stack: Vec<Rgba> = Vec::new();
    for cur in ctx.tree.ancestors(n) {
        let Some(p) = top_solid(cur.fills.as_deref()) else { continue };
        if p.paint_type != PaintType::Solid {
            return None;
        }
        let c = ctx.rgb(theme, p.color.as_deref())?;
        let a = c[3] * p.opacity.unwrap_or(1.0) * cur.opacity.unwrap_or(1.0);
        if a > 0.02 {
            stack.push([c[0], c[1], c[2], a]);
            if a >= 0.98 {
                break;
            }
        }
    }
    Some(stack.into_iter().rev().fold(page_bg(theme), |bg, c| over(c, bg)))
}

fn has_image(n: &Node) -> bool {
    n.fills.iter().flatten().any(|p| p.paint_type == PaintType::Image && p.visible != Some(false))
}

/// Whether a picture painted before the node lies under it: its colours are not known, so no contrast is claimed.
fn over_picture<'a>(n: &'a Node, ctx: &Ctx<'a>, boxes: Option<&Boxes>) -> bool {
    let mine = boxes.and_then(|b| b.get(&n.id));
    let chain = std::iter::once(n).chain(ctx.tree.ancestors(n));
    for c in chain.take(ctx.tree.count) {
        let Some(pid) = c.p.as_deref() else { break };
        if ctx.tree.by_id.get(pid).is_some_and(|p| has_image(p)) {
            return true;
        }
        for &sib in ctx.tree.kids_of(pid) {
            if std::ptr::eq(sib, c) {
                break;
            }
            if !has_image(sib) || sib.visible == Some(false) {
                continue;
            }
            match (mine, boxes.and_then(|b| b.get(&sib.id))) {
                (Some(mine), Some(b)) => {
                    if intersection(mine, b) > 0.0 {
                        return true;
                    }
                }
                _ => return true,
            }
        }
    }
    false
}

fn inside(c: &Rect, p: &Rect) -> bool {
    c.x >= p.x - TOL && c.y >= p.y - TOL && c.x + c.w <= p.x + p.w + TOL && c.y + c.h <= p.y + p.h + TOL
}

fn area(b: &Rect) -> f64 {
    js::max(0.0, b.w) * js::max(0.0, b.h)
}

fn intersection(a: &Rect, b: &Rect) -> f64 {
    let w = js::min(a.x + a.w, b.x + b.w) - js::max(a.x, b.x);
    let h = js::min(a.y + a.h, b.y + b.h) - js::max(a.y, b.y);
    if w > 0.0 && h > 0.0 { w * h } else { 0.0 }
}

/// Token names a node uses in colours, with the field.
fn tokens_of(n: &Node) -> Vec<(&str, &'static str)> {
    let mut out = Vec::new();
    for (paints, field) in [(&n.fills, "fills"), (&n.strokes, "strokes")] {
        for p in paints.iter().flatten() {
            if let Some(c) = p.color.as_deref().filter(|c| c.starts_with('$')) {
                out.push((c, field));
            }
            for st in p.gradient_stops.iter().flatten().filter(|s| s.color.starts_with('$')) {
                out.push((st.color.as_str(), field));
            }
        }
    }
    for c in n.effects.iter().flatten().filter_map(|e| e.color.as_deref()).filter(|c| c.starts_with('$')) {
        out.push((c, "effects"));
    }
    out
}

fn replace_token(n: &Node, from: &str, to: &str) -> Map<String, Value> {
    let is_from = |c: &Option<String>| c.as_deref() == Some(from);
    let uses = |p: &Paint| is_from(&p.color) || p.gradient_stops.iter().flatten().any(|s| s.color == from);
    let swap = |paints: &[Paint]| {
        let swapped: Vec<Paint> = paints
            .iter()
            .map(|p| {
                let mut p = p.clone();
                if is_from(&p.color) {
                    p.color = Some(to.to_string());
                }
                for st in p.gradient_stops.iter_mut().flatten().filter(|s| s.color == from) {
                    st.color = to.to_string();
                }
                p
            })
            .collect();
        to_value(&swapped)
    };
    let mut patch = Map::new();
    for (key, paints) in [("fills", &n.fills), ("strokes", &n.strokes)] {
        if let Some(paints) = paints.as_deref().filter(|ps| ps.iter().any(uses)) {
            patch.insert(key.into(), swap(paints));
        }
    }
    if let Some(effects) = n.effects.as_deref().filter(|es| es.iter().any(|e| is_from(&e.color))) {
        let swapped: Vec<Effect> = effects
            .iter()
            .map(|e| {
                let mut e = e.clone();
                if is_from(&e.color) {
                    e.color = Some(to.to_string());
                }
                e
            })
            .collect();
        patch.insert("effects".into(), to_value(&swapped));
    }
    patch
}

fn text_color(n: &Node, theme: CanvasTheme, ctx: &Ctx<'_>) -> Option<Rgba> {
    let p = top_solid(n.fills.as_deref()).filter(|p| p.paint_type == PaintType::Solid)?;
    let c = ctx.rgb(theme, p.color.as_deref())?;
    Some([c[0], c[1], c[2], c[3] * p.opacity.unwrap_or(1.0) * n.opacity.unwrap_or(1.0)])
}

fn patch(entries: impl IntoIterator<Item = (&'static str, Value)>) -> Map<String, Value> {
    entries.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

pub fn check_board(input: &CheckInput<'_>) -> Vec<Issue> {
    let (board, doc, boxes) = (input.board, input.doc, input.boxes);
    let Some(root) = board.nodes.first() else { return Vec::new() };
    let defaults = default_variables();
    let known = doc
        .variables
        .collections
        .iter()
        .chain(&defaults.collections)
        .flat_map(|c| c.variables.iter().filter(|v| v.var_type == VariableType::Color).map(|v| v.name.clone()))
        .collect();
    let ctx = Ctx {
        tree: Tree::new(board),
        light: ColorResolver::new(Some(doc.variables), CanvasTheme::Light),
        dark: ColorResolver::new(Some(doc.variables), CanvasTheme::Dark),
        known,
    };
    let mut issues = Vec::new();
    let themes = input.themes.unwrap_or(&[CanvasTheme::Light, CanvasTheme::Dark]);
    // whether any board of the document has the id: the shared library knows; without one the set is made when first asked for
    let ids: OnceCell<HashSet<&str>> = OnceCell::new();
    let exists = |id: &str| match input.library {
        Some(library) => library.by_id.contains_key(id),
        None => ids.get_or_init(|| doc.boards.iter().flat_map(|b| b.nodes.iter().map(|n| n.id.as_str())).collect()).contains(id),
    };
    let touch = if root.w.unwrap_or(0.0) >= WEB_FROM { TOUCH_MOUSE } else { TOUCH_FINGER };

    for n in &board.nodes {
        if ctx.tree.hidden(n) {
            continue;
        }
        node_rules(n, input, &ctx, &exists, themes, &mut issues);
    }
    // the layout lint: the rules that read the stored fields run without a browser, the ones on boxes with it
    let lint = lint_board(&LintInput { board, boxes, text: input.text });
    let lint_overflow: HashSet<String> = lint.iter().filter(|i| i.rule == Rule::Overflow).map(|i| i.id.clone()).collect();
    issues.extend(lint);
    if !is_ui_kit_board(board) {
        issues.extend(load_issues(board, Some(doc), boxes, input.library));
    }
    // layout rules need real boxes
    let Some(boxes) = boxes else {
        issues.push(Issue::new(Rule::Size, Severity::Hint, root, "no browser to lay the board out: overflow, overlap, text size and touch size were not checked"));
        return sorted(issues);
    };
    let scenery = |n: &Node, parent: Option<&Node>| is_scenery(n, |id| ctx.tree.kids_of(id), parent, ctx.tree.count);
    for n in &board.nodes {
        if n.id == root.id || ctx.tree.hidden(n) || n.rotation.unwrap_or(0.0) != 0.0 {
            continue;
        }
        let Some(b) = boxes.get(&n.id) else { continue };
        let parent = ctx.tree.parent(n);
        if scenery(n, parent) {
            continue;
        }
        if let Some(parent) = parent
            && let Some(pb) = boxes.get(&parent.id)
            && !inside(b, pb)
            && parent.node_type != NodeType::Group
        {
            let root_level = parent.id == root.id;
            let dx = js::max(js::max(0.0, pb.x - b.x), b.x + b.w - (pb.x + pb.w));
            let dy = js::max(js::max(0.0, pb.y - b.y), b.y + b.h - (pb.y + pb.h));
            if (dx > 0.0 || dy > 0.0) && !lint_overflow.contains(&n.id) {
                let below = b.y + b.h > pb.y + pb.h;
                let place = if root_level { "outside the screen".to_string() } else { format!("spills out of {}", parent.name) };
                let sideways = if dx > TOL { format!("{}px sideways", r0(dx)) } else { String::new() };
                let and = if dx > TOL && dy > TOL { " and " } else { "" };
                let vertical = if dy > TOL { format!("{}px {}", r0(dy), if below { "below" } else { "above" }) } else { String::new() };
                let hint = if root_level && below { "; make the screen hug its content (h=hug) or shorten it" } else { "" };
                let message = format!("{place} by {sideways}{and}{vertical} (box {},{} {}x{}, parent {}x{}){hint}", r0(b.x), r0(b.y), r0(b.w), r0(b.h), r0(pb.w), r0(pb.h));
                issues.push(Issue::new(Rule::Overflow, if root_level { Severity::Error } else { Severity::Warn }, n, message));
            }
        }
        // touch
        let pressable = role(n).is_some_and(|r| matches!(r, "button" | "input" | "link" | "tab" | "switch" | "checkbox")) || is_pressable(n);
        if pressable && (b.w < touch - 0.5 || b.h < touch - 0.5) {
            let mut fields = Vec::new();
            if b.h < touch - 0.5 {
                fields.push(("minHeight", json!(touch as i64)));
            }
            if b.w < touch - 0.5 {
                fields.push(("minWidth", json!(touch as i64)));
            }
            let mut issue = Issue::new(Rule::Touch, Severity::Error, n, format!("touch target {}x{}: at least {t}x{t}", r0(b.w), r0(b.h), t = s(touch)));
            if n.node_type != NodeType::Text {
                issue.fix = Some(Fix { note: format!("min size {}", s(touch)), patch: patch(fields) });
            }
            issues.push(issue);
        }
        // text
        let style = n.style.as_deref();
        let truncates = style.is_some_and(|s| s.text_truncation == Some(TextTruncation::Ending) || s.text_auto_resize == Some(TextAutoResize::Truncate));
        if n.node_type == NodeType::Text
            && let Some(m) = input.text.and_then(|t| t.get(&n.id))
            && !truncates
        {
            let resize = style.and_then(|s| s.text_auto_resize);
            let grows = matches!(resize, Some(TextAutoResize::Height | TextAutoResize::WidthAndHeight));
            if !grows && m.sh > m.ch + TOL {
                let mut issue = Issue::new(Rule::TextOverflow, Severity::Error, n, format!("the text needs {}px of height, the box has {}px: lines are cut", r0(m.sh), r0(m.ch)));
                if matches!(resize, None | Some(TextAutoResize::None)) {
                    // the run style as JavaScript spreads it: a key it had keeps its place, a new one goes last
                    let mut next = style.and_then(|s| crate::json::parse(&to_json(s))).and_then(|v| match v {
                        Value::Object(m) => Some(m),
                        _ => None,
                    })
                    .unwrap_or_default();
                    next.insert("textAutoResize".into(), "HEIGHT".into());
                    issue.fix = Some(Fix { note: "the box grows with the text".into(), patch: patch([("style", Value::Object(next)), ("layoutSizingVertical", "HUG".into())]) });
                }
                issues.push(issue);
            } else if m.sw > m.cw + TOL {
                issues.push(Issue::new(Rule::TextOverflow, Severity::Error, n, format!("a word is wider than the box ({}px in {}px): shorten it or widen the box", r0(m.sw), r0(m.cw))));
            }
        }
    }
    overlap_rules(&ctx, boxes, &mut issues);
    sorted(issues)
}

/// The rules that need no layout.
fn node_rules<'a>(n: &'a Node, input: &CheckInput<'a>, ctx: &Ctx<'a>, exists: &dyn Fn(&str) -> bool, themes: &[CanvasTheme], issues: &mut Vec<Issue>) {
    for (tok, field) in tokens_of(n) {
        let name = tok.get(1..).unwrap_or_default();
        if ctx.known.iter().any(|k| k == name || k == token_base(name)) {
            continue;
        }
        let near = suggest_token(name, ctx.known.iter().map(String::as_str)).filter(|n| !n.is_empty());
        let tail = match &near {
            Some(near) => format!(", did you mean ${near}?"),
            None => format!(" (known: {})", ctx.known.iter().take(10).map(|k| format!("${k}")).collect::<Vec<_>>().join(" ")),
        };
        let mut issue = Issue::new(Rule::UnknownToken, Severity::Error, n, format!("{field}: token {tok} is not defined{tail}"));
        issue.fix = near.map(|near| Fix { note: format!("{tok} -> ${near}"), patch: replace_token(n, tok, &format!("${near}")) });
        issues.push(issue);
    }
    if n.node_type == NodeType::Instance
        && let Some(c) = n.component_id.as_deref()
        && !c.is_empty()
        && !exists(c)
    {
        issues.push(Issue::new(Rule::UnknownComponent, Severity::Error, n, format!("the component {c} does not exist in the document")));
    }
    let gora = n.gora.as_deref();
    if let Some(icon) = gora.and_then(|g| g.icon.as_deref()).filter(|i| !i.is_empty())
        && icon_markup(icon).is_none()
    {
        let all = crate::render::CANVAS_ICONS.iter().map(|i| i.0).collect::<Vec<_>>().join(" ");
        issues.push(Issue::new(Rule::Icon, Severity::Warn, n, format!("icon {icon} is not in the Gora set: nothing is drawn (icons: {all})")));
    }
    // links
    let actions = || n.interactions.iter().flatten().flat_map(|i| i.actions.iter().flatten());
    let to_node = |a: &Map<String, Value>| a.get("type").and_then(Value::as_str) == Some("NODE");
    if goes(n)
        && let Some(go) = gora.and_then(|g| g.go.as_deref())
        && !actions().any(to_node)
    {
        issues.push(Issue::new(Rule::Link, Severity::Warn, n, format!("link to {go} is pending: that screen is not drawn yet (or not linked): use the link action")));
    }
    for a in actions().filter(|a| to_node(a)) {
        if let Some(dest) = a.get("destinationId").and_then(Value::as_str)
            && !exists(dest)
        {
            issues.push(Issue::new(Rule::Link, Severity::Error, n, format!("the link goes to {dest}, which does not exist")));
        }
    }
    if n.node_type != NodeType::Text {
        return;
    }
    let style = n.style.as_deref();
    if let Some(f) = style.and_then(|s| s.font_family.as_deref())
        && !matches!(f, "" | "PT Sans" | "Geist")
        && !input.fonts.iter().any(|x| x == f)
    {
        issues.push(Issue::new(Rule::Font, Severity::Hint, n, format!("font {f} is not embedded: the box is drawn with a stand-in, real sizes may differ")));
    }
    // contrast, both themes; one issue, the worst
    let fs = style.and_then(|s| s.font_size).unwrap_or(16.0);
    let large = fs >= 24.0 || (fs >= 18.66 && style.and_then(|s| s.font_weight).unwrap_or(400.0) >= 700.0);
    let need = if large { 3.0 } else { 4.5 };
    let mut worst: Option<(CanvasTheme, f64)> = None;
    if !over_picture(n, ctx, input.boxes) {
        for &theme in themes {
            let (Some(fg), Some(bg)) = (text_color(n, theme, ctx), backdrop(n, ctx, theme)) else { continue };
            let ratio = contrast_ratio(over(fg, bg), bg);
            if ratio < need && worst.is_none_or(|w| ratio < w.1) {
                worst = Some((theme, ratio));
            }
        }
    }
    let Some((theme, ratio)) = worst else { return };
    let ok = ["$fg", "$bg", "#ffffff", "#000000"].into_iter().find(|&c| {
        themes.iter().all(|&t| match (backdrop(n, ctx, t), ctx.rgb(t, Some(c))) {
            (Some(bg), Some(rgb)) => contrast_ratio([rgb[0], rgb[1], rgb[2]], bg) >= need,
            _ => true,
        })
    });
    let message = format!("text contrast {}:1 in the {} theme, needs {}:1", js::to_fixed(ratio, 1), theme.as_str(), s(need));
    let mut issue = Issue::new(Rule::Contrast, Severity::Warn, n, message);
    if let Some(ok) = ok
        && top_solid(n.fills.as_deref()).is_some()
    {
        issue.fix = Some(Fix { note: format!("text colour -> {ok}"), patch: patch([("fills", json!([{ "type": "SOLID", "color": ok }]))]) });
    }
    issues.push(issue);
}

/// Siblings of a free layout that cross each other.
fn overlap_rules(ctx: &Ctx<'_>, boxes: &Boxes, issues: &mut Vec<Issue>) {
    for (pid, list) in &ctx.tree.kids {
        let Some(&parent) = ctx.tree.by_id.get(pid) else { continue };
        if parent.layout_mode.is_some_and(|m| m != LayoutMode::None) || parent.node_type == NodeType::Instance {
            continue;
        }
        let vis: Vec<(&Node, &Rect)> = list
            .iter()
            .filter(|n| !ctx.tree.hidden(n) && n.is_mask != Some(true) && n.node_type != NodeType::Line && n.rotation.unwrap_or(0.0) == 0.0)
            .filter_map(|&n| boxes.get(&n.id).map(|b| (n, b)))
            .collect();
        let scenery: Vec<bool> = vis.iter().map(|(n, _)| is_scenery(n, |id| ctx.tree.kids_of(id), Some(parent), ctx.tree.count)).collect();
        for (i, &(na, a)) in vis.iter().enumerate() {
            for (j, &(nb, b)) in vis.iter().enumerate().skip(i + 1) {
                if scenery[i] || scenery[j] {
                    continue;
                }
                let inter = intersection(a, b);
                if inter <= 0.0 || inside(a, b) || inside(b, a) {
                    continue;
                }
                let smaller = js::min(area(a), area(b));
                if inter < 0.1 * smaller {
                    continue;
                }
                issues.push(Issue::new(Rule::Overlap, Severity::Warn, na, format!("overlaps {} ({}) by {}% of the smaller one", nb.name, nb.id, r0((inter / smaller) * 100.0))));
            }
        }
    }
}

/// Errors first, then warnings, then hints; the order of finding inside each.
fn sorted(mut issues: Vec<Issue>) -> Vec<Issue> {
    issues.sort_by_key(|i| i.severity);
    issues
}

/// Applies the `fix` of every issue that has one; returns what was fixed.
pub fn apply_safe_fixes(board: &mut Board, issues: &[Issue]) -> Vec<Issue> {
    let mut fixed = Vec::new();
    for i in issues {
        let Some(fix) = &i.fix else { continue };
        let fields: Vec<(Field, Option<Value>)> = fix.patch.iter().filter_map(|(k, v)| Field::from_name(k).map(|f| (f, Some(v.clone())))).collect();
        if set_fields(board, &i.id, &fields) {
            fixed.push(i.clone());
        }
    }
    fixed
}
