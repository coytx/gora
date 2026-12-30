//! Painting the laid out tree in the order CSS paints it: a box's shadows, background, border, then its text, then its
//! positioned children in tree order. Opacity, blending, filters and masks are Skia layers.
pub mod boxes;
pub mod gradient;
pub mod image;
pub mod svg;
pub mod text;

use crate::css::paint::{ClipShape, Filter};
use crate::css::style::{BackgroundSize, BlendMode, Display, Image as CssImage, Layer, MaskImage, Position, Radius};
use crate::css::value::Len;
use crate::dom::Content;
use crate::fonts::FontEngine;
use crate::limit::Deadline;
use crate::layout::Laid;
use boxes::{Corners, corners, inner, rrect};
use image::Images;
use skia_safe::canvas::SaveLayerFlags;
use skia_safe::{BlendMode as SkBlend, Canvas, ClipOp, Color, CubicResampler, FilterMode, ImageFilter, MipmapMode, Paint, Point, RRect, Rect, SamplingOptions, TileMode, canvas::SaveLayerRec, image_filters};

fn blend(b: BlendMode) -> SkBlend {
    match b {
        BlendMode::Darken => SkBlend::Darken,
        BlendMode::Multiply => SkBlend::Multiply,
        BlendMode::ColorBurn => SkBlend::ColorBurn,
        BlendMode::Lighten => SkBlend::Lighten,
        BlendMode::Screen => SkBlend::Screen,
        BlendMode::PlusLighter => SkBlend::Plus,
        BlendMode::ColorDodge => SkBlend::ColorDodge,
        BlendMode::Overlay => SkBlend::Overlay,
        BlendMode::SoftLight => SkBlend::SoftLight,
        BlendMode::HardLight => SkBlend::HardLight,
        BlendMode::Difference => SkBlend::Difference,
        BlendMode::Exclusion => SkBlend::Exclusion,
        BlendMode::Hue => SkBlend::Hue,
        BlendMode::Saturation => SkBlend::Saturation,
        BlendMode::Color => SkBlend::Color,
        BlendMode::Luminosity => SkBlend::Luminosity,
    }
}

fn filter_chain(filters: &[Filter]) -> Option<ImageFilter> {
    let mut chain: Option<ImageFilter> = None;
    for f in filters {
        chain = match *f {
            Filter::Blur(r) => image_filters::blur((r, r), TileMode::Decal, chain, None),
            // the third length of drop-shadow() is the standard deviation itself
            Filter::DropShadow(s) => image_filters::drop_shadow((s.x, s.y), (s.blur, s.blur), skia_safe::Color4f::from(gradient::color(s.color)), None, chain, None),
        };
    }
    chain
}

pub const UNDECODABLE: &str = "a picture that cannot be decoded";
pub const BAD_MASK: &str = "a mask that cannot be decoded";

pub struct Painter<'a> {
    pub canvas: &'a Canvas,
    pub laid: &'a Laid,
    pub engine: &'a FontEngine,
    pub images: &'a mut Images,
    /// Device pixels per CSS px.
    pub scale: f32,
    pub deadline: Deadline,
    /// Layers open around the element being painted.
    pub layers: u32,
    /// Problems found while painting (a picture that cannot be read).
    pub unsupported: Vec<(usize, String)>,
}

/// Where an element is painted: the position of its parent's border box, and whether coordinates still are those of the page.
#[derive(Clone, Copy)]
pub struct At {
    pub x: f32,
    pub y: f32,
    pub snap: bool,
}

impl Painter<'_> {
    /// Onto a whole CSS px, at every device scale: Blink snaps before the scale, and the raster then anti-aliases edges that
    /// fall between device pixels (measured in Chromium at 0.33 to 2).
    fn snap(&self, v: f32, on: bool) -> f32 {
        if on { v.round() } else { v }
    }

    pub fn element(&mut self, i: usize, at: At, radius: &[Len; 4]) {
        let laid = self.laid;
        let el = &laid.dom.els[i];
        let style = &el.style;
        if laid.hidden[i] || style.opacity <= 0.0 || self.deadline.over() {
            return;
        }
        let frame = laid.frames[i];
        let canvas = self.canvas;
        let saved = canvas.save();
        // the border box, in the coordinates it is painted in
        let (x, y, snap) = if style.transform.is_identity() {
            (at.x + frame.x, at.y + frame.y, at.snap)
        } else {
            let local = laid.local(i);
            canvas.translate((at.x, at.y));
            canvas.concat(&svg::sk_matrix(local));
            (0.0, 0.0, false)
        };
        let rect = Rect::new(self.snap(x, snap), self.snap(y, snap), self.snap(x + frame.w, snap), self.snap(y + frame.h, snap));
        let (radii, lens) = corners(&style.radius, radius, frame.w, frame.h);

        if let Some(clip) = &style.clip_path {
            self.clip(clip, rect);
        }
        let backdrop = style.backdrop.filter(|s| *s > 0.0).and_then(|sigma| image_filters::blur((sigma, sigma), TileMode::Mirror, None, None));
        let filters = filter_chain(&style.filter);
        let layered = style.opacity < 1.0 || style.blend.is_some() || filters.is_some() || (style.isolate && self.blends());
        let draw_backdrop = |alpha: f32| {
            let Some(f) = &backdrop else { return };
            let mut paint = Paint::default();
            paint.set_alpha_f(alpha);
            canvas.save();
            canvas.clip_rrect(rrect(rect, &radii), ClipOp::Intersect, true);
            canvas.save_layer(&SaveLayerRec::default().backdrop(f).paint(&paint));
            canvas.restore();
            canvas.restore();
        };
        // A see-through element shows its blurred backdrop see-through too: the blur and the content fade together. Over the
        // page that is a layer that starts with what is below it; deeper down the two are faded one after the other.
        let together = backdrop.is_some() && style.opacity < 1.0 && style.blend.is_none() && filters.is_none() && self.layers == 0;
        if !together {
            draw_backdrop(style.opacity);
        }
        if layered {
            let mut paint = Paint::default();
            paint.set_alpha_f(style.opacity);
            if let Some(b) = style.blend {
                paint.set_blend_mode(blend(b));
            }
            if let Some(f) = filters {
                paint.set_image_filter(f);
            }
            let rec = SaveLayerRec::default().paint(&paint);
            if together {
                canvas.save_layer(&rec.flags(SaveLayerFlags::INIT_WITH_PREVIOUS));
                draw_backdrop(1.0);
            } else {
                canvas.save_layer(&rec);
            }
        }
        if style.mask.is_some() {
            canvas.save_layer(&SaveLayerRec::default());
        }
        let deeper = u32::from(layered) + u32::from(style.mask.is_some());
        self.layers += deeper;

        let has_box = frame.w > 0.0 || frame.h > 0.0;
        if has_box {
            let outer = rrect(rect, &radii);
            boxes::outer_shadows(canvas, rect, &radii, &style.box_shadow, self.deadline);
            let ringed = style.ring.then(|| {
                canvas.save();
                let hole = inner(rect, &radii, style.border);
                let mut p = skia_safe::PathBuilder::new();
                p.add_rrect(outer, None, None);
                p.add_rrect(hole, skia_safe::PathDirection::CCW, None);
                canvas.clip_path(&p.detach(), ClipOp::Intersect, true);
            });
            if !style.clip_text {
                self.background(i, &style.layers, rect, &radii);
            }
            if ringed.is_some() {
                canvas.restore();
            }
            let padding = inner(rect, &radii, style.border);
            boxes::inset_shadows(canvas, padding, &style.box_shadow, self.deadline);
            if let Some(c) = style.border_color.or((style.border != [0.0; 4]).then_some(el.text.color)) {
                boxes::border(canvas, rect, &radii, style.border, style.border_dashed, c);
            }
            if let Some((w, c)) = style.outline {
                let mut paint = Paint::default();
                paint.set_anti_alias(true);
                paint.set_color(gradient::color(c));
                let grown = Rect::new(rect.left - w, rect.top - w, rect.right + w, rect.bottom + w);
                let r = radii.map(|p| if p.x > 0.0 { Point::new(p.x + w, p.y + w) } else { p });
                canvas.draw_drrect(rrect(grown, &r), outer, &paint);
            }
        }

        if style.clip {
            canvas.clip_rrect(inner(rect, &radii, style.border), ClipOp::Intersect, true);
        }
        match &el.content {
            Content::Text(_) => {
                if let Some((paragraph, lines)) = laid.text.get(&i) {
                    let fill = style.clip_text.then(|| style.layers.first()).flatten().and_then(|l| match &l.image {
                        CssImage::Gradient(g) => gradient::shader(g, rect),
                        CssImage::Url(_) => None,
                    });
                    // glyphs keep their fraction across the line; the baseline sits on a pixel
                    let origin = (x + style.padding[3], self.snap(y + style.padding[0], snap));
                    let width = frame.w - style.padding[1] - style.padding[3];
                    let to_pixel = move |v: f32| if snap { v.round() } else { v };
                    text::draw(canvas, self.engine, paragraph, lines, origin, width, &el.text.shadows, fill, &to_pixel, self.deadline);
                }
            }
            Content::Svg(s) => {
                if has_box {
                    svg::draw(canvas, s, rect, !style.overflow_visible);
                }
            }
            Content::Image(url) => {
                canvas.save();
                if radii.iter().any(|r| r.x > 0.0 || r.y > 0.0) {
                    canvas.clip_rrect(rrect(rect, &radii), ClipOp::Intersect, true);
                }
                self.picture(i, url, rect);
                canvas.restore();
            }
            Content::Box => {}
        }
        // in-flow text first, then positioned boxes, each in tree order
        let inside = At { x, y, snap };
        for pass in [false, true] {
            for &k in &el.kids {
                if (laid.dom.els[k].style.position != Position::Static) == pass && laid.dom.els[k].style.display != Display::None {
                    self.element(k, inside, &lens);
                }
            }
        }

        if let Some(mask) = &style.mask {
            self.mask(i, mask, rect);
        }
        self.layers -= deeper;
        canvas.restore_to_count(saved);
    }

    fn blends(&self) -> bool {
        self.laid.dom.els.iter().any(|e| e.style.blend.is_some())
    }

    fn clip(&mut self, shape: &ClipShape, rect: Rect) {
        match shape {
            ClipShape::Inset { insets, radii } => {
                let (w, h) = (rect.width(), rect.height());
                let r = Rect::new(rect.left + insets[3].resolve(w), rect.top + insets[0].resolve(h), rect.right - insets[1].resolve(w), rect.bottom - insets[2].resolve(h));
                let c: Corners = radii.map(|l| Point::new(l.resolve(w).max(0.0), l.resolve(h).max(0.0)));
                self.canvas.clip_rrect(rrect(r, &c), ClipOp::Intersect, true);
            }
            ClipShape::Ellipse { rx, ry, x, y } => {
                let r = Rect::new(rect.left + x - rx, rect.top + y - ry, rect.left + x + rx, rect.top + y + ry);
                self.canvas.clip_rrect(RRect::new_oval(r), ClipOp::Intersect, true);
            }
            ClipShape::Path(d) => {
                let path = crate::svg::path_data(d, false).with_offset((rect.left, rect.top));
                self.canvas.clip_path(&path, ClipOp::Intersect, true);
            }
        }
    }

    /// A raster or vector picture stretched over `to`.
    fn draw_image(&mut self, url: &str, to: Rect, paint: &Paint) -> bool {
        // a vector picture is drawn at the very place it lands on, as a browser draws it, not resampled
        let matrix = self.canvas.local_to_device_as_3x3();
        if matrix.is_scale_translate() && matrix.scale_x() > 0.0 && matrix.scale_y() > 0.0 {
            let (device, _) = matrix.map_rect(to);
            if let Some((image, at)) = self.images.vector_at(url, device, self.scale) {
                self.canvas.save();
                self.canvas.reset_matrix();
                self.canvas.draw_image_with_sampling_options(&image, at, SamplingOptions::new(FilterMode::Nearest, MipmapMode::None), Some(paint));
                self.canvas.restore();
                return true;
            }
        }
        let Some(image) = self.images.at(url, to.width() * self.scale, to.height() * self.scale) else { return false };
        let sampling = if image.width() as f32 >= to.width() * self.scale * 0.999 {
            SamplingOptions::new(FilterMode::Linear, MipmapMode::Nearest)
        } else {
            SamplingOptions::from(CubicResampler::mitchell())
        };
        self.canvas.draw_image_rect_with_sampling_options(&image, None, to, sampling, paint);
        true
    }

    fn picture(&mut self, i: usize, url: &str, rect: Rect) {
        let mut paint = Paint::default();
        paint.set_anti_alias(true);
        if rect.width() > 0.0 && rect.height() > 0.0 && !self.draw_image(url, rect, &paint) {
            self.unsupported.push((i, UNDECODABLE.into()));
        }
    }

    fn background(&mut self, i: usize, layers: &[Layer], rect: Rect, radii: &Corners) {
        let style = &self.laid.dom.els[i].style;
        if layers.is_empty() || rect.width() <= 0.0 || rect.height() <= 0.0 {
            return;
        }
        let (size, repeat, border) = (style.background_size, style.background_repeat, style.border);
        let outer = rrect(rect, radii);
        let padding = *inner(rect, radii, border).rect();
        for layer in layers.iter().rev() {
            let area = if layer.border_box { rect } else { padding };
            match &layer.image {
                CssImage::Gradient(g) => {
                    let Some(shader) = gradient::shader(g, area) else { continue };
                    let mut paint = Paint::default();
                    paint.set_anti_alias(true);
                    paint.set_dither(true);
                    paint.set_shader(shader);
                    self.canvas.draw_rrect(outer, &paint);
                }
                CssImage::Url(url) => {
                    let Some(source) = self.images.source(url) else {
                        self.unsupported.push((i, UNDECODABLE.into()));
                        continue;
                    };
                    let (iw, ih) = source.size();
                    if iw <= 0.0 || ih <= 0.0 {
                        continue;
                    }
                    let (w, h) = match size {
                        BackgroundSize::Cover => {
                            let f = (area.width() / iw).max(area.height() / ih);
                            (iw * f, ih * f)
                        }
                        // Blink rounds the side that does not fill the box to whole pixels
                        BackgroundSize::Contain => {
                            let (x, y) = (area.width() / iw, area.height() / ih);
                            if x < y { (area.width(), (ih * x).round().max(1.0)) } else { ((iw * y).round().max(1.0), area.height()) }
                        }
                        BackgroundSize::Fill => (area.width(), area.height()),
                        BackgroundSize::Auto => source.auto_size((area.width(), area.height())),
                    };
                    if w <= 0.0 || h <= 0.0 {
                        continue;
                    }
                    // a picture keeps its fractional place in the box, as Chromium draws backgrounds, unless it is fitted inside it
                    let (mut left, mut top) = ((area.width() - w) / 2.0, (area.height() - h) / 2.0);
                    if size == BackgroundSize::Contain {
                        (left, top) = ((left + 0.5).floor(), (top + 0.5).floor());
                    }
                    let tile = Rect::from_xywh(area.left + left, area.top + top, w.max(1.0 / self.scale), h.max(1.0 / self.scale));
                    let mut paint = Paint::default();
                    paint.set_anti_alias(true);
                    self.canvas.save();
                    self.canvas.clip_rrect(outer, ClipOp::Intersect, true);
                    if repeat && tile.width() >= 1.0 && tile.height() >= 1.0 {
                        // the first tile centred, the rest around it
                        let mut y = tile.top - ((tile.top - rect.top) / tile.height()).ceil() * tile.height();
                        let mut drawn = 0;
                        while y < rect.bottom && drawn < 4000 && !self.deadline.over() {
                            let mut x = tile.left - ((tile.left - rect.left) / tile.width()).ceil() * tile.width();
                            while x < rect.right && drawn < 4000 && !self.deadline.over() {
                                self.draw_image(url, Rect::from_xywh(x, y, tile.width(), tile.height()), &paint);
                                x += tile.width();
                                drawn += 1;
                            }
                            y += tile.height();
                        }
                    } else if !self.draw_image(url, tile, &paint) {
                        self.unsupported.push((i, UNDECODABLE.into()));
                    }
                    self.canvas.restore();
                }
            }
        }
    }

    /// Keeps of the element's layer only what the mask image lets through (`mask-repeat: repeat`, at its own size).
    fn mask(&mut self, i: usize, mask: &MaskImage, rect: Rect) {
        let mut paint = Paint::default();
        paint.set_blend_mode(SkBlend::DstIn);
        if mask.luminance {
            paint.set_color_filter(skia_safe::luma_color_filter::new());
        }
        self.canvas.save_layer(&SaveLayerRec::default().paint(&paint));
        let size = self.images.source(&mask.url).map(|s| s.auto_size((rect.width(), rect.height())));
        match size {
            Some((w, h)) if w > 0.0 && h > 0.0 => {
                let plain = Paint::default();
                let mut y = rect.top;
                let mut drawn = 0;
                while y < rect.bottom && drawn < 64 {
                    let mut x = rect.left;
                    while x < rect.right && drawn < 64 {
                        self.draw_image(&mask.url, Rect::from_xywh(x, y, w, h), &plain);
                        x += w;
                        drawn += 1;
                    }
                    y += h;
                }
            }
            _ => self.unsupported.push((i, BAD_MASK.into())),
        }
        self.canvas.restore();
        self.canvas.restore();
    }

    /// The one colour a square opaque root is filled with. Chromium rasterizes a layer over its background colour, so where the
    /// board ends inside a device pixel (an odd height at scale 0.5) that pixel stays the board's colour, not half white.
    fn ground(&self) -> Option<Color> {
        let style = &self.laid.dom.els.first()?.style;
        let [Layer { image: CssImage::Gradient(g), .. }] = &style.layers[..] else { return None };
        let first = g.stops.first()?.color;
        let square = style.radius.iter().all(|r| matches!(r, Radius::Len(l) if l.px == 0.0 && l.pc == 0.0));
        let plain = square && style.opacity >= 1.0 && style.transform.is_identity() && style.filter.is_empty() && style.mask.is_none() && style.clip_path.is_none() && !style.ring;
        (plain && first.a == 255 && g.stops.iter().all(|s| s.color == first)).then(|| gradient::color(first))
    }

    /// The page: white (or the colour of a plain root), then the root.
    pub fn page(&mut self) {
        self.canvas.clear(self.ground().unwrap_or(Color::WHITE));
        if !self.laid.dom.els.is_empty() {
            self.element(0, At { x: 0.0, y: 0.0, snap: true }, &[Len::default(); 4]);
        }
    }
}
