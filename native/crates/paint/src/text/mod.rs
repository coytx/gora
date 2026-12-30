//! Text: shaped once per block, broken again for every width the layout asks about.
pub mod lines;
pub mod shape;
mod words;

use crate::css::style::{TextStyle, WhiteSpace};
use crate::fonts::FontEngine;
use crate::limit::Deadline;
use std::sync::Arc;

/// One block of text ready to be measured and painted.
pub struct Paragraph {
    pub block: Arc<TextStyle>,
    pub shaped: shape::Shaped,
    /// Eight spaces of the block font.
    pub tab: f32,
    /// The glyph of the ellipsis, its font and width.
    pub ellipsis: Option<(crate::fonts::InstanceId, u16, f32)>,
    pub clamp: Option<u32>,
    pub min_content: f32,
    pub max_content: f32,
    deadline: Deadline,
}

impl Paragraph {
    pub fn new(engine: &mut FontEngine, block: Arc<TextStyle>, spans: &[shape::Span], clamp: Option<u32>) -> Paragraph {
        let shaped = shape::shape(engine, &block, spans);
        let glyph_of = |engine: &FontEngine, c: char| {
            let id = shaped.strut?;
            engine.glyph(id, c, block.size).map(|(glyph, width)| (id, glyph, width + block.letter_spacing))
        };
        let tab = glyph_of(engine, ' ').map_or(0.0, |g| g.2 * 8.0);
        let ellipsis = if clamp.is_some() { glyph_of(engine, '…') } else { None };
        let deadline = engine.deadline;
        let min_content = lines::min_content(&shaped, &block, tab, deadline);
        let max_content = lines::break_lines(&shaped, &block, f32::INFINITY, tab, None, deadline).width;
        Paragraph { block, shaped, tab, ellipsis, clamp, min_content, max_content, deadline }
    }

    pub fn lines(&self, available: f32) -> lines::Broken {
        let clamp = self.clamp.map(|n| (n, self.ellipsis.map_or(0.0, |e| e.2)));
        lines::break_lines(&self.shaped, &self.block, available, self.tab, clamp, self.deadline)
    }

    /// What the ellipsis adds after a clamped line.
    pub fn tail(&self, line: &lines::Line) -> f32 {
        if line.ellipsis { self.ellipsis.map_or(0.0, |e| e.2) } else { 0.0 }
    }

    /// The x of the start of a line in a box `width` wide; a line that overflows starts at the start.
    pub fn line_start(&self, line: &lines::Line, width: f32) -> f32 {
        use crate::css::style::TextAlign;
        // Chromium aligns the line first and cuts it for a clamp after: the ellipsis takes no part.
        // spaces before a forced break take their room as far as there is any; at a wrap they hang
        let kept = matches!(self.block.white_space, WhiteSpace::PreWrap | WhiteSpace::Pre) && line.hard;
        let taken = if kept { line.align_full.min(width).max(line.align_width) } else { line.align_width };
        let free = (width - taken).max(0.0);
        match self.block.align {
            TextAlign::Left | TextAlign::Justify => 0.0,
            TextAlign::Center => free / 2.0,
            TextAlign::Right => free,
        }
    }
}
