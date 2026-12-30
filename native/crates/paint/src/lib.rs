//! Pictures of design boards without a browser: the node tree `gora_canvas::render` gives goes through our own CSS reading,
//! taffy for boxes, our line breaking and Skia on the CPU. Whatever cannot be drawn as Chromium would draw it is listed in
//! [`Measure::unsupported`], so that the caller can send such a board to Chromium.
mod cache;
mod css;
mod dom;
mod fonts;
mod layout;
mod limit;
mod paint;
mod sheet;
mod svg;
mod text;

pub use dom::Unsupported;
pub use fonts::FontLibrary;
pub use sheet::{Sheet, SheetItem};

use fonts::FontEngine;
use gora_canvas::geometry::Rect;
use gora_canvas::js;
use gora_canvas::model::Board;
use gora_canvas::render::{RNode, RenderError, RenderOptions, render_board};
use gora_canvas::review::{Boxes, TextMetric, TextMetrics};
use layout::Laid;
use limit::Deadline;
use std::ops::ControlFlow;
use std::time::Duration;
use skia_safe::{AlphaType, ColorType, ImageInfo, Surface, surfaces};
use std::sync::Arc;

/// The height a board that hugs its content is first laid out in.
const MAX_H: f64 = 6000.0;
/// The most device pixels of one picture.
const MAX_AREA: f64 = 64_000_000.0;

#[derive(Debug)]
pub enum PaintError {
    Render(RenderError),
    Layout(String),
    TooLarge(u32, u32),
    /// A board without nodes, or Skia would not give a surface or a picture.
    Failed(&'static str),
    /// The time limit of [`Renderer::set_time_limit`] ran out.
    Deadline,
}

impl std::fmt::Display for PaintError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PaintError::Render(e) => e.fmt(f),
            PaintError::Layout(e) => write!(f, "layout: {e}"),
            PaintError::TooLarge(w, h) => write!(f, "the picture is too large: {w}x{h}"),
            PaintError::Failed(what) => f.write_str(what),
            PaintError::Deadline => f.write_str("the picture took too long"),
        }
    }
}

impl std::error::Error for PaintError {}

impl From<RenderError> for PaintError {
    fn from(e: RenderError) -> Self {
        PaintError::Render(e)
    }
}

/// A horizontal slice of a board, in CSS px from its top.
#[derive(Clone, Copy, Debug)]
pub struct Band {
    pub top: f64,
    pub height: f64,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Options {
    /// Device pixels per CSS px.
    pub scale: f32,
    pub band: Option<Band>,
    /// Skip the picture: boxes and text figures only.
    pub no_png: bool,
}

/// What `measureBoardFull` took from the page.
#[derive(Clone, Debug)]
pub struct Measure {
    pub png: Vec<u8>,
    /// The box of every node, relative to the board's.
    pub boxes: Boxes,
    /// Overflow figures of the text blocks.
    pub text: TextMetrics,
    pub width: u32,
    pub height: u32,
    /// The height of the whole board when `height` is that of a band.
    pub total: u32,
    pub unsupported: Vec<Unsupported>,
}

/// What [`Renderer::bands`] tells its caller.
pub enum BandEvent<'a> {
    /// Before anything is drawn: with a list that is not empty a caller can turn to another renderer at once.
    Start { total: u32, count: u32, unsupported: &'a [Unsupported] },
    /// One band, top to bottom.
    Band { index: usize, png: Vec<u8>, width: u32, height: u32, total: u32 },
}

/// The end of [`Renderer::bands`].
#[derive(Clone, Debug)]
pub struct Banded {
    /// The height of the whole board in CSS px.
    pub total: u32,
    /// All of the list, with what only drawing found.
    pub unsupported: Vec<Unsupported>,
    /// The caller broke off.
    pub stopped: bool,
}

/// Fonts, decoded pictures and finished ones, kept between boards. One per thread.
pub struct Renderer {
    engine: FontEngine,
    images: paint::image::Images,
    taken: cache::Pictures,
    limit: Duration,
}

/// The device scale as `canvas-browser.ts` bounds it.
fn device_scale(scale: f32) -> f32 {
    if scale > 0.0 { scale.clamp(0.1, 4.0) } else { 1.0 }
}

impl Renderer {
    pub fn new(fonts: Arc<FontLibrary>) -> Renderer {
        Renderer { engine: FontEngine::new(fonts), images: paint::image::Images::default(), taken: cache::Pictures::default(), limit: limit::DEFAULT }
    }

    /// The most time one call may take (30 s unless set), past which it ends with [`PaintError::Deadline`].
    pub fn set_time_limit(&mut self, limit: Duration) {
        self.limit = limit;
    }

    /// The most bytes of finished pictures kept (48 MB unless set; 0 keeps none).
    pub fn set_picture_cache(&mut self, bytes: usize) {
        self.taken.set_limit(bytes);
    }

    /// The fonts kept for the next board (for watching memory).
    pub fn fonts_kept(&self) -> usize {
        self.engine.instances_kept()
    }

    /// Other fonts for what comes next (another working copy); decoded pictures stay.
    pub fn use_fonts(&mut self, fonts: Arc<FontLibrary>) {
        if !Arc::ptr_eq(&self.engine.library, &fonts) {
            self.engine = FontEngine::new(fonts);
            self.taken.clear();
        }
    }

    /// A call starts: its time begins to run.
    fn begin(&mut self) {
        self.engine.begin(Deadline::after(self.limit));
    }

    fn timed(&self) -> Result<(), PaintError> {
        if self.engine.deadline.over() { Err(PaintError::Deadline) } else { Ok(()) }
    }

    /// Lays `tree` out in a viewport `width` CSS px wide: the same at every device scale, as in Chromium. The list of what is not supported has all that
    /// can be known without drawing.
    fn lay(&mut self, tree: &RNode, width: u32) -> Result<(Laid, Vec<Unsupported>), PaintError> {
        let mut dom = dom::build(tree);
        let mut unsupported = std::mem::take(&mut dom.unsupported);
        let laid = deep(|| layout::layout(dom, &mut self.engine, width as f32)).map_err(PaintError::Layout)?;
        self.timed()?;
        self.check(&laid, &mut unsupported)?;
        Ok((laid, unsupported))
    }

    /// Characters no font draws, damaged fonts, pictures that would not be drawn.
    fn check(&mut self, laid: &Laid, unsupported: &mut Vec<Unsupported>) -> Result<(), PaintError> {
        use dom::Content;
        let mut report = |node: &str, what: String| {
            if unsupported.len() < 200 && !unsupported.iter().any(|u| u.what == what) {
                unsupported.push(Unsupported { node: node.to_string(), what });
            }
        };
        if self.engine.overflowed {
            report("", "more fonts than are made for one board".to_string());
        }
        let els = &laid.dom.els;
        // the node an element belongs to, and whether it is painted at all
        let mut owner: Vec<&str> = vec![""; els.len()];
        let mut unseen = laid.hidden.clone();
        for (i, el) in els.iter().enumerate() {
            if let Some(id) = &el.id {
                owner[i] = id;
            }
            unseen[i] |= el.style.opacity <= 0.0;
            for &k in &el.kids {
                owner[k] = owner[i];
                unseen[k] |= unseen[i];
            }
            if unseen[i] {
                continue;
            }
            self.timed()?;
            if let Some((paragraph, lines)) = laid.text.get(&i) {
                // a box of a few characters where words come apart letter by letter: the two engines do not break it alike
                if lines.mid_word && laid.frames[i].w < 2.0 * paragraph.block.size {
                    report(owner[i], format!("words broken apart in a box {} px wide", laid.frames[i].w));
                }
                if !paragraph.shaped.missing.is_empty() {
                    report(owner[i], format!("characters no font draws: {}", paragraph.shaped.missing.iter().collect::<String>()));
                }
                for family in paragraph.shaped.spans.iter().flat_map(|s| s.style.families.iter()) {
                    if self.engine.library.broken.contains(&family.to_lowercase()) {
                        report(owner[i], format!("the font {family} is damaged"));
                    }
                }
            }
            let images = &mut self.images;
            let mut picture = |url: &str, bad: &str| match images.verdict(url) {
                Err(()) => report(owner[i], bad.to_string()),
                Ok(Some(flaw)) => report(owner[i], flaw.to_string()),
                Ok(None) => {}
            };
            let sized = laid.frames[i].w > 0.0 && laid.frames[i].h > 0.0;
            if sized && let Content::Image(url) = &el.content {
                picture(url, paint::UNDECODABLE);
            }
            if sized {
                for layer in &el.style.layers {
                    if let css::style::Image::Url(url) = &layer.image {
                        picture(url, paint::UNDECODABLE);
                    }
                }
            }
            if sized && let Some(mask) = &el.style.mask {
                picture(&mask.url, paint::BAD_MASK);
            }
        }
        Ok(())
    }

    /// Picture, boxes and text figures of one board (`measureBoardFull`).
    pub fn measure(&mut self, board: &Board, render: &RenderOptions<'_>, options: Options) -> Result<Measure, PaintError> {
        self.begin();
        let tree = render_board(board, render)?;
        let root = board.nodes.first().ok_or(PaintError::Failed("a board without nodes"))?;
        let width = js::max(1.0, js::round(root.w.unwrap_or(1.0)));
        let hug = root.layout_sizing_vertical.is_some_and(|s| s.as_str() == "HUG") || !root.h.is_some_and(|h| h > 0.0);
        self.cached(&tree, width as u32, if hug { None } else { root.h }, options)
    }

    /// The same of a rendered tree: `height` is `None` for a board as tall as its content.
    pub fn measure_tree(&mut self, tree: &RNode, width: u32, height: Option<f64>, options: Options) -> Result<Measure, PaintError> {
        self.begin();
        self.cached(tree, width, height, options)
    }

    /// The same picture is not drawn twice: the UI kit is looked at again and again while one element of it changes.
    fn cached(&mut self, tree: &RNode, width: u32, height: Option<f64>, options: Options) -> Result<Measure, PaintError> {
        if !self.taken.keeps() {
            return self.draw_tree(tree, width, height, options);
        }
        let key = cache::key(tree, width, height, &options);
        if let Some(known) = self.taken.get(&key) {
            return Ok(known);
        }
        let m = self.draw_tree(tree, width, height, options)?;
        self.taken.keep(key, &m);
        Ok(m)
    }

    fn draw_tree(&mut self, tree: &RNode, width: u32, height: Option<f64>, options: Options) -> Result<Measure, PaintError> {
        let scale = device_scale(options.scale);
        let (laid, mut unsupported) = self.lay(tree, width)?;
        let own = laid.frames.first().map(|f| f64::from(f.h));
        let mut tall = js::round(own.or(height).unwrap_or(1.0));
        if height.is_none() {
            tall = js::min(MAX_H, tall);
        }
        let height = js::max(1.0, tall) as u32;
        let (top, shown) = match options.band {
            Some(b) => {
                let top = js::max(0.0, js::min(f64::from(height - 1), js::round(b.top))) as u32;
                (top, js::max(1.0, js::min(f64::from(height - top), js::round(b.height))) as u32)
            }
            None => (0, height),
        };
        let (boxes, text) = figures(&laid);
        let mut png = Vec::new();
        if !options.no_png {
            png = self.picture_of(&laid, width, shown, top, scale, &mut unsupported)?;
        }
        Ok(Measure { png, boxes, text, width, height: shown, total: height, unsupported })
    }

    /// The whole board as bands of `band_height` CSS px, top to bottom, from one layout (`boardBands`): `on_band` gets
    /// [`BandEvent::Start`] with the list of what is not supported, then each band as soon as it is drawn, and may stop the run.
    pub fn bands(&mut self, board: &Board, render: &RenderOptions<'_>, scale: f32, band_height: f64, on_band: impl FnMut(BandEvent<'_>) -> ControlFlow<()>) -> Result<Banded, PaintError> {
        let tree = render_board(board, render)?;
        let root = board.nodes.first().ok_or(PaintError::Failed("a board without nodes"))?;
        let width = js::max(1.0, js::round(root.w.unwrap_or(1.0))) as u32;
        let hug = root.layout_sizing_vertical.is_some_and(|s| s.as_str() == "HUG") || !root.h.is_some_and(|h| h > 0.0);
        self.bands_tree(&tree, width, if hug { None } else { root.h }, scale, band_height, on_band)
    }

    /// The same of a rendered tree: `height` is `None` for a board as tall as its content.
    pub fn bands_tree(&mut self, tree: &RNode, width: u32, height: Option<f64>, scale: f32, band_height: f64, mut on_band: impl FnMut(BandEvent<'_>) -> ControlFlow<()>) -> Result<Banded, PaintError> {
        self.begin();
        let scale = device_scale(scale);
        let (laid, mut unsupported) = self.lay(tree, width)?;
        let own = laid.frames.first().map(|f| f64::from(f.h));
        let mut tall = js::round(own.or(height).unwrap_or(1.0));
        if height.is_none() {
            tall = js::min(MAX_H, tall);
        }
        let total = js::max(1.0, tall) as u32;
        let step = js::max(1.0, js::round(band_height)) as u32;
        if on_band(BandEvent::Start { total, count: total.div_ceil(step), unsupported: &unsupported }).is_break() {
            return Ok(Banded { total, unsupported, stopped: true });
        }
        for (index, top) in (0..total).step_by(step as usize).enumerate() {
            self.timed()?;
            let height = step.min(total - top);
            let png = self.picture_of(&laid, width, height, top, scale, &mut unsupported)?;
            if on_band(BandEvent::Band { index, png, width, height, total }).is_break() {
                return Ok(Banded { total, unsupported, stopped: true });
            }
        }
        Ok(Banded { total, unsupported, stopped: false })
    }

    /// The picture of a board at the size its root is stored with, scale 1, and the boxes (`measureBoard` of `canvas-png.ts`).
    pub fn board_png(&mut self, board: &Board, render: &RenderOptions<'_>) -> Result<Measure, PaintError> {
        let tree = render_board(board, render)?;
        let root = board.nodes.first().ok_or(PaintError::Failed("a board without nodes"))?;
        let side = |v: Option<f64>| js::max(1.0, js::round(v.unwrap_or(1.0))) as u32;
        self.picture_sized(&tree, side(root.w), side(root.h))
    }

    /// `width` x `height` of a rendered tree from its top, scale 1, whatever height its content takes.
    pub fn picture_sized(&mut self, tree: &RNode, width: u32, height: u32) -> Result<Measure, PaintError> {
        self.begin();
        let (laid, mut unsupported) = self.lay(tree, width)?;
        let (boxes, text) = figures(&laid);
        let png = self.picture_of(&laid, width, height, 0, 1.0, &mut unsupported)?;
        Ok(Measure { png, boxes, text, width, height, total: height, unsupported })
    }

    /// `width` x `height` CSS px of the board from `top` on.
    fn picture_of(&mut self, laid: &Laid, width: u32, height: u32, top: u32, scale: f32, unsupported: &mut Vec<Unsupported>) -> Result<Vec<u8>, PaintError> {
        let (w, h) = ((width as f32 * scale).round().max(1.0), (height as f32 * scale).round().max(1.0));
        if f64::from(w) * f64::from(h) > MAX_AREA {
            return Err(PaintError::TooLarge(w as u32, h as u32));
        }
        let mut surface = self.draw(laid, (w as i32, h as i32), scale, top as f32, unsupported)?;
        self.timed()?;
        encode(&mut surface)
    }

    /// The width of every line of every text block, by the block's node id, as the lines are broken (for comparisons).
    /// A block cut by a line clamp ends with -1.
    pub fn line_widths(&mut self, board: &Board, render: &RenderOptions<'_>) -> Result<indexmap::IndexMap<String, Vec<f64>>, PaintError> {
        self.begin();
        let tree = render_board(board, render)?;
        let width = board.nodes.first().and_then(|n| n.w).unwrap_or(1.0);
        let (laid, _) = self.lay(&tree, js::max(1.0, js::round(width)) as u32)?;
        let mut out = indexmap::IndexMap::new();
        for el in &laid.dom.els {
            let block = el.kids.iter().find(|&&k| laid.dom.els[k].text_mark);
            if let (Some(id), Some((_, lines))) = (&el.id, block.and_then(|k| laid.text.get(k))) {
                let cut = lines.lines.iter().position(|l| l.ellipsis);
                let shown = cut.map_or(lines.lines.len(), |at| at + 1);
                let mut widths: Vec<f64> = lines.lines[..shown].iter().map(|l| f64::from(l.full)).collect();
                if cut.is_some() {
                    widths.push(-1.0);
                }
                out.insert(id.clone(), widths);
            }
        }
        Ok(out)
    }

    fn draw(&mut self, laid: &Laid, size: (i32, i32), scale: f32, top: f32, unsupported: &mut Vec<Unsupported>) -> Result<Surface, PaintError> {
        // glyphs are blended with the contrast and gamma Chromium builds Skia with (SK_GAMMA_CONTRAST, SK_GAMMA_EXPONENT)
        let props = skia_safe::SurfaceProps::new_with_text_properties(skia_safe::SurfacePropsFlags::default(), skia_safe::PixelGeometry::Unknown, 0.2, 1.2);
        let info = ImageInfo::new_n32_premul(size, None);
        let mut surface = surfaces::raster(&info, None, Some(&props)).ok_or(PaintError::Failed("Skia gave no picture"))?;
        let canvas = surface.canvas();
        canvas.scale((scale, scale));
        canvas.translate((0.0, -top));
        let mut painter = paint::Painter { canvas, laid, engine: &self.engine, images: &mut self.images, scale, deadline: self.engine.deadline, layers: 0, unsupported: Vec::new() };
        deep(|| painter.page());
        for (at, what) in painter.unsupported {
            let node = laid.dom.els[..=at].iter().rev().find_map(|e| e.id.clone()).unwrap_or_default();
            if !unsupported.iter().any(|u| u.what == what) {
                unsupported.push(Unsupported { node, what });
            }
        }
        Ok(surface)
    }
}

/// Layout and painting follow the tree by recursion: give them room for the deepest tree [`dom`] lets through, whatever
/// thread the caller is on.
fn deep<T>(work: impl FnOnce() -> T) -> T {
    stacker::maybe_grow(8 << 20, 64 << 20, work)
}

fn encode(surface: &mut Surface) -> Result<Vec<u8>, PaintError> {
    let (w, h) = (surface.width(), surface.height());
    let info = ImageInfo::new((w, h), ColorType::RGBA8888, AlphaType::Unpremul, None);
    let mut pixels = vec![0; w as usize * h as usize * 4];
    if !surface.read_pixels(&info, &mut pixels, w as usize * 4, (0, 0)) {
        return Err(PaintError::Failed("Skia gave no picture"));
    }
    // RGB when nothing shows through, as the browser writes its screenshots
    let opaque = pixels.as_chunks::<4>().0.iter().all(|p| p[3] == 255);
    if opaque {
        for i in 0..w as usize * h as usize {
            pixels.copy_within(i * 4..i * 4 + 3, i * 3);
        }
        pixels.truncate(w as usize * h as usize * 3);
    }
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, w as u32, h as u32);
    encoder.set_color(if opaque { png::ColorType::Rgb } else { png::ColorType::Rgba });
    encoder.set_depth(png::BitDepth::Eight);
    // files about as small as the browser's, written in half the time of Skia's own encoder
    encoder.set_compression(png::Compression::Balanced);
    let failed = |_| PaintError::Failed("the PNG could not be written");
    let mut writer = encoder.write_header().map_err(failed)?;
    writer.write_image_data(&pixels).map_err(failed)?;
    writer.finish().map_err(failed)?;
    Ok(out)
}

/// `getBoundingClientRect` of every element with a `data-id` relative to the root, and the text blocks' scroll sizes.
fn figures(laid: &Laid) -> (Boxes, TextMetrics) {
    use css::paint::Matrix;
    let n = laid.dom.els.len();
    let mut world = vec![Matrix::IDENTITY; n];
    let mut boxes = Boxes::default();
    let mut text = TextMetrics::default();
    let mut origin = (0.0, 0.0);
    for i in 0..n {
        world[i] = world[i].then(laid.local(i));
        let el = &laid.dom.els[i];
        for &k in &el.kids {
            world[k] = world[i];
        }
        let f = laid.frames[i];
        let rect = if laid.hidden[i] {
            None
        } else {
            let corners = [(0.0, 0.0), (f.w, 0.0), (f.w, f.h), (0.0, f.h)].map(|(x, y)| world[i].map(x, y));
            let min = corners.iter().fold((f32::MAX, f32::MAX), |a, c| (a.0.min(c.0), a.1.min(c.1)));
            let max = corners.iter().fold((f32::MIN, f32::MIN), |a, c| (a.0.max(c.0), a.1.max(c.1)));
            Some((min.0, min.1, max.0 - min.0, max.1 - min.1))
        };
        if i == 0 {
            origin = rect.map_or((0.0, 0.0), |r| (r.0, r.1));
        }
        if let Some(id) = &el.id
            && i > 0
        {
            let r = rect.map_or(Rect { x: 0.0, y: 0.0, w: 0.0, h: 0.0 }, |r| Rect { x: f64::from(r.0 - origin.0), y: f64::from(r.1 - origin.1), w: f64::from(r.2), h: f64::from(r.3) });
            boxes.insert(id.clone(), r);
        }
        if let Some(id) = &el.id
            && i > 0
            && let Some(&t) = el.kids.iter().find(|&&k| laid.dom.els[k].text_mark)
        {
            // a hidden element has no size at all
            let ((sw, sh), (cw, ch)) = if laid.hidden[i] { ((0.0, 0.0), (0.0, 0.0)) } else { (scroll_size(laid, t), client(laid, i)) };
            text.insert(id.clone(), TextMetric { sw, sh, cw, ch });
        }
    }
    let root_id = laid.dom.els.first().and_then(|e| e.id.clone()).unwrap_or_default();
    // `root.getBoundingClientRect()`: its own size, which a `max-content` board does not share with the viewport
    let own = laid.frames.first().map_or((0.0, 0.0), |f| (f64::from(f.w), f64::from(f.h)));
    boxes.insert(root_id, Rect { x: 0.0, y: 0.0, w: own.0, h: own.1 });
    js_order(&mut boxes);
    js_order(&mut text);
    (boxes, text)
}

/// `clientWidth`, `clientHeight`: inside the borders, rounded.
fn client(laid: &Laid, i: usize) -> (f64, f64) {
    let (f, b) = (laid.frames[i], laid.dom.els[i].style.border);
    (js::round(f64::from((f.w - b[1] - b[3]).max(0.0))), js::round(f64::from((f.h - b[0] - b[2]).max(0.0))))
}

/// `scrollWidth`, `scrollHeight` of a text block: its own box, or how far its lines reach past it.
fn scroll_size(laid: &Laid, i: usize) -> (f64, f64) {
    let (cw, ch) = client(laid, i);
    let Some((p, lines)) = laid.text.get(&i) else { return (cw, ch) };
    let style = &laid.dom.els[i].style;
    let inside = laid.frames[i].w - style.padding[1] - style.padding[3];
    // spaces hanging at the end of a wrapped line do not scroll
    let hangs = matches!(p.block.white_space, css::style::WhiteSpace::PreWrap | css::style::WhiteSpace::Normal);
    let reach = lines.lines.iter().fold(0.0f32, |m, l| m.max(p.line_start(l, inside) + if hangs { l.width } else { l.full } + p.tail(l)));
    let right = style.padding[3] + reach;
    // glyph boxes taller than a tight line reach below it
    let glyphs = lines.lines.iter().flat_map(|l| p.shaped.clusters[l.from..l.to].iter().map(move |c| l.baseline + p.shaped.spans.get(c.span as usize).map_or(0.0, |s| s.drop)));
    let bottom = style.padding[0] + glyphs.fold(lines.full_height, f32::max) + style.padding[2];
    (cw.max(js::round(f64::from(right - style.border[3]))), ch.max(js::round(f64::from(bottom))))
}

/// The order of the keys of a JS object: array indexes first, ascending.
fn js_order<V>(map: &mut indexmap::IndexMap<String, V>) {
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
    if map.keys().any(|k| index(k).is_some()) {
        map.sort_by(|a, _, b, _| match (index(a), index(b)) {
            (Some(x), Some(y)) => x.cmp(&y),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => std::cmp::Ordering::Equal,
        });
    }
}
