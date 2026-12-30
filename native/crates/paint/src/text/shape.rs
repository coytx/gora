//! A block of text turned into shaped clusters: transform, font itemisation, HarfBuzz shaping, break opportunities.
use super::words;
use crate::css::style::{Caps, Case, TextStyle, WhiteSpace};
use crate::fonts::{FontEngine, InstanceId, Wanted};
use harfrust::{Buffer, Feature, ShapeOptions, ShaperFont, Tag};
use icu_segmenter::options::LineBreakOptions;
use icu_segmenter::{LineSegmenter};
use std::sync::Arc;

/// Longer texts are cut: far past anything a board holds.
pub const MAX_TEXT: usize = 100_000;

/// A stretch of text in one style.
#[derive(Clone, Debug)]
pub struct Span {
    pub text: String,
    pub style: Arc<TextStyle>,
    pub underline: bool,
    pub line_through: bool,
}

/// What a span gives a line box and a glyph run.
#[derive(Clone, Debug)]
pub struct SpanInfo {
    pub style: Arc<TextStyle>,
    pub underline: bool,
    pub line_through: bool,
    /// The primary font of the stack at this size.
    pub primary: Option<InstanceId>,
    /// Above and below the baseline once the leading is shared out; their sum is the line height.
    pub above: f32,
    pub below: f32,
    /// How far the glyph boxes reach below the baseline (the content area, whatever the line height).
    pub drop: f32,
    /// What is drawn where a line breaks at a soft hyphen: the font, the glyph and its width.
    pub hyphen: Option<(InstanceId, u16, f32)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Word,
    Space,
    Newline,
    Tab,
}

#[derive(Clone, Copy, Debug)]
pub struct Glyph {
    pub id: u16,
    pub dx: f32,
    pub dy: f32,
    pub advance: f32,
}

/// The smallest piece a line can be cut into.
#[derive(Clone, Debug)]
pub struct Cluster {
    pub span: u32,
    pub font: Option<InstanceId>,
    pub glyphs: (u32, u32),
    pub advance: f32,
    pub kind: Kind,
    /// `text-align: justify` widens it: a space, a non-breaking one too.
    pub stretches: bool,
    /// How much wider the cluster is at the end of a line: the kerning with what follows is gone there.
    pub unkern: f32,
    /// A line may be broken before this cluster.
    pub break_before: bool,
    /// A soft hyphen: it shows only when the line ends here.
    pub soft_hyphen: bool,
}

#[derive(Debug, Default)]
pub struct Shaped {
    pub spans: Vec<SpanInfo>,
    pub clusters: Vec<Cluster>,
    pub glyphs: Vec<Glyph>,
    /// The block's own line box (the strut).
    pub strut_above: f32,
    pub strut_below: f32,
    pub strut: Option<InstanceId>,
    pub strut_size: f32,
    /// Characters no font draws.
    pub missing: Vec<char>,
}

fn wanted(s: &TextStyle) -> Wanted {
    Wanted { weight: s.weight, italic: s.italic, size: s.size }
}

fn primary(engine: &mut FontEngine, style: &TextStyle) -> Option<InstanceId> {
    let w = wanted(style);
    for family in style.families.iter() {
        if let Some(id) = engine.in_family(family, w, ' ') {
            return Some(id);
        }
    }
    engine.system(w, ' ')
}

/// The line box of a style: the primary font centred in the line height, as LayoutNG shares out the leading.
fn line_box(engine: &mut FontEngine, style: &TextStyle) -> (Option<InstanceId>, f32, f32) {
    let font = primary(engine, style);
    let (ascent, descent) = font.map_or((style.size, 0.0), |f| engine.ascent_descent(f, style.size));
    let height = if style.line_height.is_finite() { (style.line_height * 64.0).floor() / 64.0 } else { ascent + descent };
    let above = ascent + ((height - (ascent + descent)) / 2.0).floor();
    (font, above, height - above)
}

/// `starts` are the places of `text` (from `at` on) where a word begins.
fn transform(text: &str, case: Case, starts: &[usize], at: usize) -> String {
    match case {
        Case::None => text.to_string(),
        Case::Upper => text.to_uppercase(),
        Case::Lower => text.to_lowercase(),
        Case::Capitalize => {
            let mut out = String::with_capacity(text.len());
            let mut next = starts.partition_point(|&s| s < at);
            for (i, c) in text.char_indices() {
                if starts.get(next) == Some(&(at + i)) {
                    words::title(c, &mut out);
                    next += 1;
                } else {
                    out.push(c);
                }
            }
            out
        }
    }
}

/// Stays with the character before it, whatever font that took.
pub(crate) fn attaches(c: char) -> bool {
    matches!(c, '\u{300}'..='\u{36f}' | '\u{483}'..='\u{489}' | '\u{1ab0}'..='\u{1aff}' | '\u{1dc0}'..='\u{1dff}' | '\u{200c}' | '\u{200d}' | '\u{20d0}'..='\u{20ff}' | '\u{fe00}'..='\u{fe0f}' | '\u{fe20}'..='\u{fe2f}' | '\u{1f3fb}'..='\u{1f3ff}' | '\u{e0100}'..='\u{e01ef}')
}

/// Takes no room at all: Blink gives it no letter spacing either.
fn zero_width(c: char) -> bool {
    matches!(c, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
}

/// Draws nothing of its own, so a font without it is no loss.
fn invisible(c: char) -> bool {
    attaches(c) || matches!(c, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}')
}

/// Runs are cut where the script changes; `0` is shared by all scripts.
fn script(c: char) -> u8 {
    match c {
        'A'..='Z' | 'a'..='z' | '\u{c0}'..='\u{24f}' | '\u{1e00}'..='\u{1eff}' => 1,
        '\u{370}'..='\u{3ff}' | '\u{1f00}'..='\u{1fff}' => 2,
        '\u{400}'..='\u{52f}' | '\u{2de0}'..='\u{2dff}' | '\u{a640}'..='\u{a69f}' => 3,
        '\u{531}'..='\u{58f}' => 4,
        '\u{10a0}'..='\u{10ff}' => 5,
        '\u{3040}'..='\u{30ff}' => 6,
        '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' => 7,
        '\u{ac00}'..='\u{d7af}' => 8,
        _ => 0,
    }
}

/// Right-to-left text needs the bidirectional algorithm, which is not done here.
pub fn is_rtl(c: char) -> bool {
    matches!(c, '\u{590}'..='\u{8ff}' | '\u{fb1d}'..='\u{fdff}' | '\u{fe70}'..='\u{feff}' | '\u{10800}'..='\u{10fff}' | '\u{1e800}'..='\u{1efff}' if c != '\u{feff}')
}

/// Where Blink's table for ASCII differs from UAX #14.
fn tailor(text: &str, breaks: &mut [bool]) {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    for i in 1..chars.len() {
        let (at, c) = chars[i];
        let prev = chars[i - 1].1;
        // a hyphen after a letter or a digit breaks before a digit too ("COVID-|19"), "-1" after a space does not
        if prev == '-' && c.is_ascii_digit() && i >= 2 && chars[i - 2].1.is_ascii_alphanumeric() {
            breaks[at] = true;
        }
        // no break after a slash or before an opening bracket inside a word
        if prev == '/' && c.is_ascii_alphanumeric() {
            breaks[at] = false;
        }
    }
}

/// Collapses white space as `white-space: normal` does.
fn collapse(spans: &[Span]) -> Vec<Span> {
    let mut out: Vec<Span> = Vec::with_capacity(spans.len());
    let mut space = true;
    for s in spans {
        let mut text = String::with_capacity(s.text.len());
        for c in s.text.chars() {
            if matches!(c, ' ' | '\t' | '\n' | '\r') {
                if !space {
                    text.push(' ');
                }
                space = true;
            } else {
                text.push(c);
                space = false;
            }
        }
        out.push(Span { text, ..s.clone() });
    }
    if let Some(last) = out.iter_mut().rev().find(|s| !s.text.is_empty())
        && last.text.ends_with(' ')
    {
        last.text.pop();
    }
    out
}

struct Run<'a> {
    text: &'a str,
    at: usize,
    span: usize,
    font: Option<InstanceId>,
    script: u8,
}

/// Shapes `spans` inside a block of style `block`.
pub fn shape(engine: &mut FontEngine, block: &TextStyle, spans: &[Span]) -> Shaped {
    let mut out = Shaped::default();
    let (strut, above, below) = line_box(engine, block);
    (out.strut, out.strut_above, out.strut_below, out.strut_size) = (strut, above, below, block.size);
    let collapsed;
    let spans = if matches!(block.white_space, WhiteSpace::Normal | WhiteSpace::NoWrap) {
        collapsed = collapse(spans);
        &collapsed[..]
    } else {
        spans
    };

    // the text as it is drawn, and where each span lies in it
    let mut full = String::new();
    let mut bounds = Vec::with_capacity(spans.len());
    let starts = if spans.iter().any(|s| s.style.case == Case::Capitalize) {
        words::starts(&spans.iter().map(|s| s.text.as_str()).collect::<String>())
    } else {
        Vec::new()
    };
    let mut before = 0;
    for s in spans {
        let t = transform(&s.text, s.style.case, &starts, before);
        before += s.text.len();
        let room = MAX_TEXT.saturating_sub(full.len());
        let mut cut = t.len().min(room);
        while !t.is_char_boundary(cut) {
            cut -= 1;
        }
        full.push_str(&t[..cut]);
        bounds.push(full.len());
        let (font, above, below) = line_box(engine, &s.style);
        let drop = font.map_or(below, |f| engine.ascent_descent(f, s.style.size).1);
        let hyphen = if s.text.contains('\u{ad}') { font.and_then(|f| engine.glyph(f, '\u{2010}', s.style.size).or_else(|| engine.glyph(f, '-', s.style.size)).map(|(g, w)| (f, g, w))) } else { None };
        out.spans.push(SpanInfo { style: s.style.clone(), underline: s.underline, line_through: s.line_through, primary: font, above, below, drop, hyphen });
    }
    if full.is_empty() {
        return out;
    }

    let mut breaks = vec![false; full.len() + 1];
    for at in LineSegmenter::new_auto(LineBreakOptions::default()).segment_str(&full) {
        if let Some(b) = breaks.get_mut(at) {
            *b = true;
        }
    }
    tailor(&full, &mut breaks);

    // itemise: one run per span, font and script; newlines and tabs stand alone
    let mut runs: Vec<Run> = Vec::new();
    let mut from = 0;
    let mut span = 0;
    let mut current: Option<(usize, Option<InstanceId>, u8)> = None;
    let flush = |runs: &mut Vec<Run>, current: &mut Option<(usize, Option<InstanceId>, u8)>, from: usize, to: usize| {
        if let Some((span, font, script)) = current.take()
            && to > from
        {
            runs.push(Run { text: "", at: from, span, font, script });
            if let Some(r) = runs.last_mut() {
                r.text = "";
            }
        }
    };
    let mut ends: Vec<usize> = Vec::new();
    // spaces and punctuation belong to the script before them, so nothing kerns across a change of script
    let mut last_script = 0;
    for (n, (at, c)) in full.char_indices().enumerate() {
        if n % 4096 == 0 && engine.deadline.over() {
            return out;
        }
        while span + 1 < bounds.len() && at >= bounds[span] {
            span += 1;
        }
        let style = out.spans[span].style.clone();
        if matches!(c, '\n' | '\t' | '\r') {
            if current.is_some() {
                flush(&mut runs, &mut current, from, at);
                ends.push(at);
            }
            runs.push(Run { text: "", at, span, font: out.spans[span].primary, script: 255 });
            ends.push(at + c.len_utf8());
            continue;
        }
        let previous = current.and_then(|(s, f, sc)| (s == span).then_some((f, sc)));
        let w = wanted(&style);
        let font = match previous {
            Some((f, _)) if attaches(c) || c == '\u{ad}' => f,
            _ => {
                let mut font = style.families.iter().find_map(|family| engine.in_family(family, w, c));
                if font.is_none() {
                    font = engine.system(w, c);
                }
                if font.is_none() {
                    if !c.is_control() && !invisible(c) && out.missing.len() < 32 && !out.missing.contains(&c) {
                        out.missing.push(c);
                    }
                    font = out.spans[span].primary;
                }
                font
            }
        };
        let own = script(c);
        let merged = match previous {
            Some((f, sc)) if f == font && (own == 0 || sc == 0 || own == sc) => Some(if sc == 0 { own } else { sc }),
            _ => None,
        };
        match merged {
            Some(sc) => current = Some((span, font, sc)),
            None => {
                if current.is_some() {
                    flush(&mut runs, &mut current, from, at);
                    ends.push(at);
                }
                from = at;
                current = Some((span, font, if own != 0 { own } else { last_script }));
            }
        }
        if own != 0 {
            last_script = own;
        }
    }
    if current.is_some() {
        flush(&mut runs, &mut current, from, full.len());
        ends.push(full.len());
    }
    for (run, &end) in runs.iter_mut().zip(&ends) {
        run.text = &full[run.at..end];
    }

    for run in &runs {
        if engine.deadline.over() {
            break;
        }
        shape_run(engine, &mut out, run, &breaks);
    }
    out
}

fn shape_run(engine: &mut FontEngine, out: &mut Shaped, run: &Run, breaks: &[bool]) {
    let span = run.span as u32;
    let style = out.spans[run.span].style.clone();
    let brk = |at: usize| at > 0 && breaks.get(at).copied().unwrap_or(false);
    if run.script == 255 {
        let kind = if run.text == "\t" { Kind::Tab } else { Kind::Newline };
        let g = out.glyphs.len() as u32;
        out.clusters.push(Cluster { span, font: run.font, glyphs: (g, g), advance: 0.0, kind, stretches: false, unkern: 0.0, break_before: brk(run.at), soft_hyphen: false });
        return;
    }
    let Some(instance) = run.font.and_then(|f| engine.instances.get(f)) else { return };
    let scale = style.size / instance.units_per_em;
    let mut features = Vec::new();
    if style.letter_spacing != 0.0 {
        for tag in [b"liga", b"clig", b"dlig", b"hlig", b"calt"] {
            features.push(Feature::new(Tag::new(tag), 0, ..));
        }
    }
    if style.caps != Caps::Normal {
        features.push(Feature::new(Tag::new(b"smcp"), 1, ..));
        if style.caps == Caps::AllSmall {
            features.push(Feature::new(Tag::new(b"c2sc"), 1, ..));
        }
    }
    let mut buffer = Buffer::new();
    buffer.push_str(run.text);
    buffer.guess_segment_properties();
    let font = ShaperFont::new(&instance.shaping);
    if harfrust::shape(&font, &mut buffer, ShapeOptions::new().features(&features).point_size(Some(style.size))).is_err() {
        return;
    }
    let first = out.clusters.len();
    let infos = buffer.glyph_infos();
    let positions = buffer.glyph_positions();
    let mut i = 0;
    while i < infos.len() {
        let cluster = infos[i].cluster as usize;
        let start = out.glyphs.len() as u32;
        let mut advance = 0.0;
        while i < infos.len() && infos[i].cluster as usize == cluster {
            let p = &positions[i];
            let a = p.x_advance as f32 * scale;
            out.glyphs.push(Glyph { id: infos[i].glyph_id as u16, dx: p.x_offset as f32 * scale, dy: -(p.y_offset as f32) * scale, advance: a });
            advance += a;
            i += 1;
        }
        // letter spacing follows every character, the last one too
        let spacing = if run.text[cluster.min(run.text.len())..].starts_with(zero_width) { 0.0 } else { style.letter_spacing };
        advance += spacing;
        if let Some(last) = out.glyphs.last_mut() {
            last.advance += spacing;
        }
        let kind = if run.text[cluster.min(run.text.len())..].starts_with(' ') { Kind::Space } else { Kind::Word };
        let soft_hyphen = run.text[cluster.min(run.text.len())..].starts_with('\u{ad}');
        let stretches = kind == Kind::Space || run.text[cluster.min(run.text.len())..].starts_with('\u{a0}');
        out.clusters.push(Cluster { span, font: run.font, glyphs: (start, out.glyphs.len() as u32), advance, kind, stretches, unkern: 0.0, break_before: brk(run.at + cluster), soft_hyphen });
    }
    unkern(engine, out, run.font, style.size, style.letter_spacing, first);
}

/// What each cluster from `first` on would take with nothing after it: its glyphs' own widths.
fn unkern(engine: &FontEngine, out: &mut Shaped, font: Option<InstanceId>, size: f32, spacing: f32, first: usize) {
    let Some(font) = font.and_then(|f| engine.font(f, size)) else { return };
    let glyphs = &out.glyphs;
    let ids: Vec<u16> = out.clusters[first..].iter().flat_map(|c| &glyphs[c.glyphs.0 as usize..c.glyphs.1 as usize]).map(|g| g.id).collect();
    let mut widths = vec![0.0; ids.len()];
    font.get_widths(&ids, &mut widths);
    let mut at = 0;
    for c in &mut out.clusters[first..] {
        let own = &glyphs[c.glyphs.0 as usize..c.glyphs.1 as usize];
        // marks are placed, not advanced: only a single glyph says what it would take alone
        if let ([g], Some(&width)) = (own, widths.get(at)) {
            let shaped = g.advance - spacing;
            // the two shapers round a variable font's widths apart by a hair
            if shaped != 0.0 && (width - shaped).abs() > 0.03 {
                c.unkern = width - shaped;
            }
        }
        at += own.len();
    }
}
