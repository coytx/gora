//! Painting a laid out paragraph: glyph runs, text shadows, decorations.
use super::gradient::color;
use crate::css::paint::Shadow;
use crate::fonts::{FontEngine, InstanceId};
use crate::limit::Deadline;
use crate::text::Paragraph;
use crate::text::lines::{Broken, advance};
use skia_safe::{BlurStyle, Canvas, GlyphId, MaskFilter, Paint, Point, Rect, Shader, TextBlobBuilder};

struct GlyphRun {
    font: InstanceId,
    span: u32,
    glyphs: Vec<GlyphId>,
    at: Vec<Point>,
}

/// Where the glyphs of `run` cross the band between `top` and `bottom`.
fn intercepts(engine: &FontEngine, p: &Paragraph, run: &GlyphRun, top: f32, bottom: f32) -> Vec<(f32, f32)> {
    let size = p.shaped.spans.get(run.span as usize).map_or(p.block.size, |s| s.style.size);
    let Some(font) = engine.font(run.font, size) else { return Vec::new() };
    let mut builder = TextBlobBuilder::new();
    let (glyphs, points) = builder.alloc_run_pos(&font, run.glyphs.len(), None);
    glyphs.copy_from_slice(&run.glyphs);
    points.copy_from_slice(&run.at);
    let found = builder.make().map(|blob| blob.get_intercepts([top, bottom], None)).unwrap_or_default();
    found.as_chunks::<2>().0.iter().map(|c| (c[0], c[1])).collect()
}

struct Decoration {
    span: u32,
    from: f32,
    to: f32,
    baseline: f32,
}

/// Draws the lines of `p` in the block at `origin`, `width` wide. `snap` puts a y coordinate on a device pixel.
/// `fill` replaces the colour of transparent text (`background-clip: text`).
#[allow(clippy::too_many_arguments)]
pub fn draw(canvas: &Canvas, engine: &FontEngine, p: &Paragraph, lines: &Broken, origin: (f32, f32), width: f32, shadows: &[Shadow], fill: Option<Shader>, snap: &dyn Fn(f32) -> f32, deadline: Deadline) {
    let mut runs: Vec<GlyphRun> = Vec::new();
    let mut decorations: Vec<Decoration> = Vec::new();
    for line in &lines.lines {
        let start = origin.0 + p.line_start(line, width);
        let baseline = snap(origin.1 + line.baseline);
        let clusters = &p.shaped.clusters[line.from..line.to];
        let mut x = 0.0;
        for (at, c) in (line.from..).zip(clusters) {
            let a = advance(c, x, p.tab) + if c.stretches && at < line.stretch_to { line.stretch } else { 0.0 };
            if let (Some(font), true) = (c.font, c.glyphs.1 > c.glyphs.0) {
                if runs.last().is_none_or(|r| r.font != font || r.span != c.span) {
                    runs.push(GlyphRun { font, span: c.span, glyphs: Vec::new(), at: Vec::new() });
                }
                if let Some(run) = runs.last_mut() {
                    let mut pen = start + x;
                    for g in &p.shaped.glyphs[c.glyphs.0 as usize..c.glyphs.1 as usize] {
                        run.glyphs.push(g.id);
                        run.at.push(Point::new(pen + g.dx, baseline + g.dy));
                        pen += g.advance;
                    }
                }
            }
            if p.shaped.spans.get(c.span as usize).is_some_and(|s| s.underline || s.line_through) {
                match decorations.last_mut() {
                    Some(d) if d.span == c.span && d.baseline == baseline => d.to = start + x + a,
                    _ => decorations.push(Decoration { span: c.span, from: start + x, to: start + x + a, baseline }),
                }
            }
            x += a;
        }
        // what follows the last character starts where its unkerned width ends
        if line.ellipsis {
            x = line.width - line.hyphen.map_or(0.0, |h| h.2);
        }
        if let Some((font, glyph, _)) = line.hyphen {
            let span = p.shaped.clusters.get(line.to.saturating_sub(1)).map_or(0, |c| c.span);
            let width = line.hyphen.map_or(0.0, |h| h.2);
            runs.push(GlyphRun { font, span, glyphs: vec![glyph], at: vec![Point::new(start + line.width - width, baseline)] });
            // the line under a word goes on under its hyphen
            x += width;
            if let Some(d) = decorations.last_mut().filter(|d| d.span == span && d.baseline == baseline) {
                d.to = start + x;
            }
        }
        if line.ellipsis
            && let Some((font, glyph, _)) = p.ellipsis
        {
            // in the block's own style, whatever span the line was cut in
            runs.push(GlyphRun { font, span: u32::MAX, glyphs: vec![glyph], at: vec![Point::new(start + x, baseline)] });
        }
    }

    let paint_of = |span: u32| {
        let mut paint = Paint::default();
        paint.set_anti_alias(true);
        let style = p.shaped.spans.get(span as usize).map_or(&p.block, |s| &s.style);
        paint.set_color(color(style.color));
        if style.color.a == 0
            && let Some(shader) = &fill
        {
            paint.set_color(skia_safe::Color::BLACK);
            paint.set_shader(shader.clone());
        }
        paint
    };
    let glyphs = |run: &GlyphRun, offset: (f32, f32), paint: &Paint| {
        let size = p.shaped.spans.get(run.span as usize).map_or(p.block.size, |s| s.style.size);
        if let Some(font) = engine.font(run.font, size) {
            canvas.draw_glyphs_at(&run.glyphs, &run.at[..], offset, &font, paint);
        }
    };
    for s in shadows.iter().rev().filter(|s| s.color.a > 0) {
        let mut paint = Paint::default();
        paint.set_anti_alias(true);
        paint.set_color(color(s.color));
        if s.blur > 0.0 {
            paint.set_mask_filter(MaskFilter::blur(BlurStyle::Normal, s.blur * 0.5, true));
        }
        for run in runs.iter().take_while(|_| !deadline.over()) {
            glyphs(run, (s.x, s.y), &paint);
        }
    }
    for run in runs.iter().take_while(|_| !deadline.over()) {
        glyphs(run, (0.0, 0.0), &paint_of(run.span));
    }
    for d in decorations.iter().take_while(|_| !deadline.over()) {
        let Some(span) = p.shaped.spans.get(d.span as usize) else { continue };
        let Some(font_id) = span.primary else { continue };
        // Blink's `auto` thickness is a tenth of the size, drawn in whole pixels, whatever the font says
        let tenth = (span.style.size / 10.0).max(1.0);
        let thick = tenth.floor();
        let paint = paint_of(d.span);
        if span.underline {
            // Blink: a gap of half the thickness under the baseline, broken where glyphs reach through it
            let top = snap(d.baseline + (tenth / 2.0).ceil().max(1.0));
            let mut gaps: Vec<(f32, f32)> = runs.iter().filter(|r| r.span == d.span).flat_map(|r| intercepts(engine, p, r, top, top + thick)).map(|(a, b)| (a - thick, b + thick)).collect();
            gaps.sort_by(|a, b| a.0.total_cmp(&b.0));
            let mut from = d.from;
            for (a, b) in gaps.into_iter().chain([(d.to, d.to)]) {
                if a.min(d.to) > from {
                    canvas.draw_rect(Rect::new(from, top, a.min(d.to), top + thick), &paint);
                }
                from = from.max(b);
            }
        }
        if span.line_through {
            // Blink: a third of the rounded ascent above the baseline, by the thickness as drawn
            let (ascent, _) = engine.ascent_descent(font_id, span.style.size);
            let top = snap(d.baseline - ascent / 3.0 - thick / 2.0);
            canvas.draw_rect(Rect::new(d.from, top, d.to, top + thick), &paint);
        }
    }
}
