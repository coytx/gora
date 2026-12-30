//! Greedy line breaking and line boxes, as Blink lays out `pre`, `pre-wrap` and `normal` text.
use super::shape::{Cluster, Kind, Shaped};
use crate::css::style::{TextAlign, TextStyle, WhiteSpace};
use crate::limit::Deadline;
use crate::fonts::InstanceId;

#[derive(Clone, Debug)]
pub struct Line {
    /// Clusters drawn on the line.
    pub from: usize,
    pub to: usize,
    /// Width without the spaces that hang at the end.
    pub width: f32,
    /// Width of everything on the line.
    pub full: f32,
    /// `width` and `full` as the line was broken: what `text-align` goes by, before a clamp cuts the line.
    pub align_width: f32,
    pub align_full: f32,
    /// What every stretched space of a justified line takes on top of its advance.
    pub stretch: f32,
    /// The clusters before this one are stretched (spaces hanging at the end are not).
    pub stretch_to: usize,
    pub top: f32,
    pub baseline: f32,
    pub height: f32,
    /// Ends with an ellipsis (line clamp).
    pub ellipsis: bool,
    /// Ends at a forced break or at the end of the text.
    pub hard: bool,
    /// Broken at a soft hyphen: the hyphen drawn after the clusters (its width is part of `width`).
    pub hyphen: Option<(InstanceId, u16, f32)>,
}

/// Blink's LayoutUnit: a width is rounded up to 1/64 before it is compared.
pub fn ceil64(v: f32) -> f32 {
    (v * 64.0 - 0.001).ceil() / 64.0
}

fn wraps(s: &TextStyle) -> bool {
    matches!(s.white_space, WhiteSpace::PreWrap | WhiteSpace::Normal)
}

/// The advance of a cluster that starts at `x`: a tab reaches the next stop of eight spaces.
pub fn advance(c: &Cluster, x: f32, tab: f32) -> f32 {
    if c.kind == Kind::Tab && tab > 0.0 { ((x / tab).floor() + 1.0) * tab - x } else { c.advance }
}

struct Unit {
    to: usize,
    content: f32,
    spaces: f32,
    newline: bool,
}

/// A justified line: what its spaces take on top, and where the hanging ones begin.
fn justify(s: &Shaped, line: &Line, available: f32) -> (f32, usize) {
    let clusters = &s.clusters[line.from..line.to];
    let hanging = clusters.iter().rev().take_while(|c| c.kind == Kind::Space).count();
    let stretched = &clusters[..clusters.len() - hanging];
    let spaces = stretched.iter().filter(|c| c.stretches).count();
    let extra = if spaces > 0 { (available - line.width).max(0.0) / spaces as f32 } else { 0.0 };
    (extra, line.from + stretched.len())
}

/// What a line ending before cluster `to` takes on top: broken inside a word, its last character is not kerned with the next.
/// Chromium shapes the end of such a line again.
fn end_unkern(s: &Shaped, from: usize, to: usize) -> f32 {
    if s.clusters.get(to).is_none_or(|c| c.kind != Kind::Word) {
        return 0.0;
    }
    // a soft hyphen takes no room: the letter before it was kerned across
    let last = s.clusters[from..to].iter().rev().find(|c| !c.soft_hyphen);
    last.filter(|c| c.kind == Kind::Word).map_or(0.0, |c| c.unkern)
}

/// The hyphen a line ending before cluster `to` would show.
fn hyphen_at(s: &Shaped, to: usize) -> Option<(InstanceId, u16, f32)> {
    let last = s.clusters.get(to.checked_sub(1)?)?;
    if to >= s.clusters.len() || !last.soft_hyphen {
        return None;
    }
    s.spans.get(last.span as usize)?.hyphen
}

/// The clusters from `from` up to the next place a line may end.
fn unit(s: &Shaped, from: usize, x: f32, tab: f32, wrap: bool) -> Unit {
    let mut u = Unit { to: from, content: 0.0, spaces: 0.0, newline: false };
    while u.to < s.clusters.len() {
        let c = &s.clusters[u.to];
        if u.to > from && wrap && c.break_before && c.kind != Kind::Newline {
            break;
        }
        u.to += 1;
        if c.kind == Kind::Newline {
            u.newline = true;
            break;
        }
        let a = advance(c, x + u.content + u.spaces, tab);
        if matches!(c.kind, Kind::Space | Kind::Tab) && wrap {
            u.spaces += a;
        } else {
            u.content += u.spaces + a;
            u.spaces = 0.0;
        }
    }
    u
}

pub struct Broken {
    pub lines: Vec<Line>,
    /// A word did not fit on a line of its own and was broken between two of its characters.
    pub mid_word: bool,
    /// Height of the lines that are shown.
    pub height: f32,
    /// Height of every line, clamped ones included.
    pub full_height: f32,
    /// The widest line.
    pub width: f32,
}

fn close(s: &Shaped, line: &mut Line, top: f32) {
    let (mut above, mut below) = (s.strut_above, s.strut_below);
    for c in &s.clusters[line.from..line.to] {
        if let Some(span) = s.spans.get(c.span as usize) {
            above = above.max(span.above);
            below = below.max(span.below);
        }
    }
    line.top = top;
    line.height = above + below;
    line.baseline = top + above;
}

/// Breaks into lines no wider than `available` (infinite for the max-content width).
pub fn break_lines(s: &Shaped, block: &TextStyle, available: f32, tab: f32, clamp: Option<(u32, f32)>, deadline: Deadline) -> Broken {
    let wrap = wraps(block) && available.is_finite();
    let soft = wraps(block);
    let mut lines: Vec<Line> = Vec::new();
    let mut from = 0;
    let mut top = 0.0;
    let n = s.clusters.len();
    while from < n && !deadline.over() {
        let mut line = Line { from, to: from, width: 0.0, full: 0.0, align_width: 0.0, align_full: 0.0, stretch: 0.0, stretch_to: 0, top: 0.0, baseline: 0.0, height: 0.0, ellipsis: false, hard: false, hyphen: None };
        // the last end the line could have, when the hyphen of the one after it does not fit
        let mut fits: Option<(usize, f32, f32)> = None;
        while line.to < n {
            let u = unit(s, line.to, line.full, tab, soft);
            let width = if u.content > 0.0 { line.full + u.content } else { line.width };
            let hyphen = hyphen_at(s, u.to).map_or(0.0, |h| h.2);
            let kern = if u.spaces == 0.0 { end_unkern(s, from, u.to) } else { 0.0 };
            if wrap && u.content > 0.0 && ceil64(width + kern + if line.to == line.from && block.break_word { hyphen } else { 0.0 }) > available {
                if line.to == line.from && block.break_word {
                    // nothing fits on a line of its own: as many characters as do
                    let (mut x, mut drawn) = (0.0, 0.0);
                    let mut at = line.from;
                    while at < u.to && s.clusters[at].kind != Kind::Newline {
                        let a = advance(&s.clusters[at], x, tab);
                        // spaces hang past the edge and stay with the character before them
                        if matches!(s.clusters[at].kind, Kind::Space | Kind::Tab) {
                            x += a;
                            at += 1;
                            continue;
                        }
                        // a soft hyphen goes with the character before it: the two need room for its hyphen
                        let shy = if s.clusters.get(at + 1).is_some_and(|c| c.soft_hyphen) { at + 2 } else { at + 1 };
                        let hyphen = hyphen_at(s, shy).map_or(0.0, |h| h.2);
                        if at > line.from && ceil64(x + a + end_unkern(s, line.from, at + 1) + hyphen) > available {
                            break;
                        }
                        x += a;
                        drawn = x;
                        at += 1;
                    }
                    // the line break after what was taken ends this line, not an empty one of its own
                    if at < u.to && s.clusters[at].kind == Kind::Newline {
                        at += 1;
                        line.hard = true;
                    }
                    (line.to, line.width, line.full) = (at.max(line.from + 1), drawn, x);
                    break;
                }
                if line.to > line.from {
                    break;
                }
            }
            line.width = width;
            line.full += u.content + u.spaces;
            line.to = u.to;
            if hyphen == 0.0 || !wrap || ceil64(line.width + kern + hyphen) <= available {
                fits = Some((line.to, line.width, line.full));
            }
            if u.newline {
                line.hard = true;
                break;
            }
        }
        line.hard |= line.to >= n;
        if line.to <= from {
            line.to = from + 1;
        }
        if !line.hard
            && wrap
            && let Some(h) = hyphen_at(s, line.to)
            && ceil64(line.width + end_unkern(s, from, line.to) + h.2) > available
            && let Some(back) = fits
        {
            (line.to, line.width, line.full) = back;
        }
        if !line.hard && wrap {
            let kern = end_unkern(s, line.from, line.to);
            line.width += kern;
            line.full += kern;
        }
        if let Some(h) = hyphen_at(s, line.to).filter(|_| !line.hard) {
            line.hyphen = Some(h);
            line.width += h.2;
            line.full = line.width;
        }
        (line.align_width, line.align_full) = (line.width, line.full);
        // the last line and one before a forced break are not stretched
        if block.align == TextAlign::Justify && available.is_finite() && !line.hard {
            (line.stretch, line.stretch_to) = justify(s, &line, available);
        }
        close(s, &mut line, top);
        top += line.height;
        from = line.to;
        lines.push(line);
        if lines.len() > 20_000 {
            break;
        }
    }
    let full_height = top;
    let mut height = top;
    if let Some((limit, ellipsis)) = clamp
        && lines.len() > limit.max(1) as usize
        && let Some(last) = lines.get_mut(limit.max(1) as usize - 1)
    {
        // The lines after it stay: a box taller than the clamped ones shows them.
        last.ellipsis = true;
        // a line broken at a soft hyphen keeps its hyphen when the ellipsis fits after it
        let keeps = last.hyphen.is_some() && last.stretch == 0.0 && ceil64(last.width + ellipsis) <= available;
        if !keeps {
            // take clusters off the end, stretched as they are, until the ellipsis fits
            let mut x = 0.0;
            let mut widths = Vec::new();
            for (at, c) in (last.from..).zip(&s.clusters[last.from..last.to]) {
                let stretch = if c.stretches && at < last.stretch_to { last.stretch } else { 0.0 };
                widths.push((x, advance(c, x, tab) + stretch));
                x += widths.last().map_or(0.0, |w| w.1);
            }
            let taken = |end: usize| widths[end - 1 - last.from].0 + widths[end - 1 - last.from].1 + end_unkern(s, last.from, end);
            let mut end = last.to;
            while end > last.from && (s.clusters[end - 1].kind == Kind::Newline || (end > last.from + 1 && ceil64(taken(end) + ellipsis) > available)) {
                end -= 1;
            }
            last.hyphen = None;
            last.width = if end > last.from { taken(end) } else { 0.0 };
            last.to = end;
            last.full = last.width;
        }
        height = last.top + last.height;
    }
    let width = lines.iter().map(|l| if soft { l.width.max(if l.hard { l.full } else { 0.0 }) } else { l.full }).fold(0.0, f32::max);
    let mid_word = lines.iter().any(|l| l.to > l.from && s.clusters.get(l.to).is_some_and(|c| c.kind == Kind::Word && !c.break_before));
    Broken { lines, mid_word, height, full_height, width }
}

/// The widest piece that cannot be broken.
pub fn min_content(s: &Shaped, block: &TextStyle, tab: f32, deadline: Deadline) -> f32 {
    if !wraps(block) {
        return break_lines(s, block, f32::INFINITY, tab, None, deadline).width;
    }
    let mut from = 0;
    let mut widest = 0.0f32;
    while from < s.clusters.len() {
        let u = unit(s, from, 0.0, tab, true);
        widest = widest.max(u.content + hyphen_at(s, u.to).map_or(0.0, |h| h.2));
        from = u.to.max(from + 1);
    }
    widest
}
