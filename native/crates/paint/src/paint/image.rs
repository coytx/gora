//! The pictures a board refers to (`data:` URLs only): decoded once, SVG rasterised at the size it is drawn.
use crate::fonts::engine::MANAGER;
use base64::Engine;
use resvg::usvg::{FontdbResolver, ImageHrefResolver, Resolvers};
use skia_safe::{AlphaType, ColorType, Data, Image, ImageInfo, Rect, images};
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::Cursor;
use std::sync::{Arc, LazyLock};

const MAX_URL: usize = 24 * 1024 * 1024;
/// The most pixels of one decoded or rasterised picture.
const MAX_PIXELS: u64 = 40_000_000;
/// Decoded pictures kept between boards, and the most of them.
const CACHE_BYTES: usize = 192 * 1024 * 1024;
const CACHE_COUNT: usize = 4000;

#[derive(Clone)]
pub enum Source {
    Raster(Image),
    Vector(Arc<Vector>),
}

pub struct Vector {
    pub tree: resvg::usvg::Tree,
    /// The text is kept only when the picture has strokes whose width depends on the size it is drawn at.
    strokes: Option<Box<str>>,
    /// What of it would not be drawn.
    pub flaw: Option<&'static str>,
    /// `width` and `height` of the root in px, where they are written.
    written: (Option<f32>, Option<f32>),
    view_box: bool,
}

impl Source {
    /// The intrinsic size in CSS px.
    pub fn size(&self) -> (f32, f32) {
        match self {
            Source::Raster(i) => (i.width() as f32, i.height() as f32),
            Source::Vector(v) => (v.tree.size().width(), v.tree.size().height()),
        }
    }

    /// The size a background or mask of `auto` size takes in an `area`: CSS's default sizing.
    pub fn auto_size(&self, area: (f32, f32)) -> (f32, f32) {
        let (iw, ih) = self.size();
        let Source::Vector(v) = self else { return (iw, ih) };
        // the height for a width, of a picture that has a ratio
        let ratio = (v.view_box && iw > 0.0 && ih > 0.0).then(|| ih / iw);
        match v.written {
            (Some(w), Some(h)) => (w, h),
            (Some(w), None) => (w, ratio.map_or(area.1, |r| w * r)),
            (None, Some(h)) => (ratio.map_or(area.0, |r| h / r), h),
            // fitted into the area, as `contain` fits
            (None, None) if ratio.is_some() => {
                let (x, y) = (area.0 / iw, area.1 / ih);
                if x < y { (area.0, (ih * x).round().max(1.0)) } else { ((iw * y).round().max(1.0), area.1) }
            }
            (None, None) => area,
        }
    }
}

#[derive(Default)]
pub struct Images {
    /// What is wrong with each picture seen, outliving the pictures: a check that draws nothing decodes each once.
    judged: HashMap<(u64, usize), Result<Option<&'static str>, ()>>,
    sources: HashMap<(u64, usize), Option<Source>>,
    rasters: HashMap<(u64, usize, u32, u32), Option<Image>>,
    placed: HashMap<(u64, usize, [u32; 4]), Image>,
    bytes: usize,
}

fn key(url: &str) -> (u64, usize) {
    let mut h = DefaultHasher::new();
    url.hash(&mut h);
    (h.finish(), url.len())
}

/// Text inside SVG pictures is set in the fonts of the machine, as a browser does for pictures.
static SYSTEM_FONTS: LazyLock<FontdbResolver> = LazyLock::new(|| {
    FontdbResolver::new(|| {
        let mut db = resvg::usvg::fontdb::Database::new();
        db.load_system_fonts();
        db.set_sans_serif_family("DejaVu Sans");
        db.set_serif_family("DejaVu Serif");
        db.set_monospace_family("DejaVu Sans Mono");
        db
    })
});

/// `parsed`: the XML of `bytes`, where the caller has read it already.
fn tree(bytes: &[u8], parsed: Option<&roxmltree::Document>) -> Option<resvg::usvg::Tree> {
    let options = resvg::usvg::Options { font_family: "DejaVu Serif".into(), ..Default::default() };
    // a picture reaches nothing outside itself: no files, only data: references
    let resolvers = Resolvers { image_href: ImageHrefResolver { resolve_data: ImageHrefResolver::default_data_resolver(), resolve_string: Box::new(|_, _, _| None) }, font: &*SYSTEM_FONTS };
    match parsed {
        Some(document) => resvg::usvg::Tree::from_xmltree(document, &options, &resolvers),
        None => resvg::usvg::Tree::from_data(bytes, &options, &resolvers),
    }
    .ok()
}

/// Some character of the picture's text no font of the machine has: it would be left out.
fn unwritable(document: &roxmltree::Document) -> bool {
    let mut seen = std::collections::HashSet::new();
    document
        .descendants()
        .filter(|n| n.is_text() && n.ancestors().any(|a| a.tag_name().name() == "text"))
        .flat_map(|n| n.text().unwrap_or_default().chars())
        .filter(|c| !c.is_ascii() && !c.is_whitespace() && seen.insert(*c))
        .take(200)
        // the thread's manager: making one reads the machine's whole font list
        .any(|c| MANAGER.with(|m| m.match_family_style_character("", skia_safe::FontStyle::normal(), &["und"], c as i32)).is_none())
}

fn svg(bytes: &[u8]) -> Option<Source> {
    let text = std::str::from_utf8(bytes).ok();
    let document = text.and_then(|t| roxmltree::Document::parse_with_options(t, roxmltree::ParsingOptions { allow_dtd: true, ..roxmltree::ParsingOptions::default() }).ok());
    let Some(document) = document else {
        // a compressed or odd picture: nothing is known of it
        let drawn = tree(bytes, None)?;
        return Some(Source::Vector(Arc::new(Vector { tree: drawn, strokes: None, flaw: Some("an SVG picture that cannot be looked into"), written: (None, None), view_box: true })));
    };
    let drawn = tree(bytes, Some(&document))?;
    let root = document.root_element();
    let written = |name: &str| root.attribute(name).and_then(|v| v.trim().trim_end_matches("px").parse::<f32>().ok()).filter(|v| *v > 0.0);
    let written = (written("width"), written("height"));
    let view_box = root.attribute("viewBox").is_some();
    let flaw = if document.descendants().any(|n| n.tag_name().name() == "foreignObject") {
        Some("an SVG picture with <foreignObject>")
    } else if unwritable(&document) {
        Some("an SVG picture with characters no font draws")
    } else if !view_box && (written.0.is_none() || written.1.is_none()) {
        Some("an SVG picture without a size or a viewBox")
    } else {
        None
    };
    let strokes = text.filter(|t| t.contains("non-scaling-stroke")).map(Box::from);
    Some(Source::Vector(Arc::new(Vector { tree: drawn, strokes, flaw, written, view_box })))
}

/// `vector-effect: non-scaling-stroke`, which resvg does not know: such strokes keep their width in CSS px however the
/// picture is stretched, so the width is divided by the stretch of the view box into `width` x `height`. Uneven stretching
/// is taken as its mean, and transforms inside the picture are not counted.
fn unscaled_strokes(source: &str, width: f32, height: f32) -> Option<resvg::usvg::Tree> {
    let options = roxmltree::ParsingOptions { allow_dtd: false, ..roxmltree::ParsingOptions::default() };
    let document = roxmltree::Document::parse_with_options(source, options).ok()?;
    let root = document.root_element();
    let numbers = |v: &str| v.split(|c: char| c == ',' || c.is_ascii_whitespace()).filter_map(|n| n.parse::<f32>().ok()).collect::<Vec<f32>>();
    let length = |name: &str| root.attribute(name).and_then(|v| v.trim_end_matches("px").parse::<f32>().ok());
    let view = root.attribute("viewBox").map(numbers).filter(|v| v.len() == 4).map_or_else(|| Some((length("width")?, length("height")?)), |v| Some((v[2], v[3])))?;
    let (x, y) = (width / view.0, height / view.1);
    let even = root.attribute("preserveAspectRatio").is_none_or(|v| !v.trim().starts_with("none"));
    let stretch = if even { x.min(y) } else { (x * y).sqrt() };
    if !(stretch.is_finite() && stretch > 0.0) {
        return None;
    }
    // (where, how many bytes there to drop, what to put), in document order
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    for node in document.descendants().filter(|n| n.attribute("vector-effect") == Some("non-scaling-stroke")) {
        let own = node.attributes().find(|a| a.name() == "stroke-width");
        let width = node.ancestors().find_map(|n| n.attribute("stroke-width")).map_or(Some(1.0), |v| v.trim_end_matches("px").parse::<f32>().ok())?;
        let set = format!("{}", width / stretch);
        match own {
            Some(a) => edits.push((a.range_value().start, a.range_value().len(), set)),
            // right after the name of the element
            None => edits.push((node.range().start + 1 + node.tag_name().name().len(), 0, format!(" stroke-width=\"{set}\""))),
        }
    }
    let mut out = String::with_capacity(source.len() + edits.len() * 24);
    let mut from = 0;
    for (at, drop, put) in edits {
        out.push_str(source.get(from..at)?);
        out.push_str(&put);
        from = at + drop;
    }
    out.push_str(source.get(from..)?);
    tree(out.as_bytes(), None)
}

fn rgba(width: u32, height: u32, pixels: Vec<u8>, alpha: AlphaType) -> Option<Image> {
    let info = ImageInfo::new((width as i32, height as i32), ColorType::RGBA8888, alpha, None);
    images::raster_from_data(&info, Data::new_copy(&pixels), width as usize * 4)
}

fn webp(bytes: &[u8]) -> Option<Image> {
    let mut decoder = image_webp::WebPDecoder::new(Cursor::new(bytes)).ok()?;
    let (w, h) = decoder.dimensions();
    if u64::from(w) * u64::from(h) > MAX_PIXELS {
        return None;
    }
    let mut buf = vec![0; decoder.output_buffer_size()?];
    decoder.read_image(&mut buf).ok()?;
    if !decoder.has_alpha() {
        buf = buf.as_chunks::<3>().0.iter().flat_map(|p| [p[0], p[1], p[2], 255]).collect();
    }
    rgba(w, h, buf, AlphaType::Unpremul)
}

fn decode(url: &str) -> Option<Source> {
    if url.len() > MAX_URL {
        return None;
    }
    let (head, body) = url.strip_prefix("data:image/")?.split_once(";base64,")?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(body).ok()?;
    if head == "svg+xml" {
        return svg(&bytes);
    }
    if bytes.starts_with(b"RIFF") {
        return webp(&bytes).map(Source::Raster);
    }
    let image = Image::from_encoded(Data::new_copy(&bytes))?;
    if image.width() as u64 * image.height() as u64 > MAX_PIXELS {
        return None;
    }
    // decode now, not at every draw
    Some(Source::Raster(image.make_raster_image(None, None).unwrap_or(image)))
}

impl Images {
    /// `Err` for a picture that cannot be decoded, else what it has that is not drawn.
    pub fn verdict(&mut self, url: &str) -> Result<Option<&'static str>, ()> {
        let k = key(url);
        if let Some(&v) = self.judged.get(&k) {
            return v;
        }
        let v = match self.source(url) {
            None => Err(()),
            Some(Source::Vector(v)) => Ok(v.flaw),
            Some(Source::Raster(_)) => Ok(None),
        };
        if self.judged.len() >= 100_000 {
            self.judged.clear();
        }
        self.judged.insert(k, v);
        v
    }

    pub fn source(&mut self, url: &str) -> Option<Source> {
        let k = key(url);
        if self.bytes > CACHE_BYTES || self.sources.len() + self.rasters.len() + self.placed.len() > CACHE_COUNT {
            self.sources.clear();
            self.rasters.clear();
            self.placed.clear();
            self.bytes = 0;
        }
        if let Some(s) = self.sources.get(&k) {
            return s.clone();
        }
        let s = decode(url);
        match &s {
            Some(Source::Raster(i)) => self.bytes += i.width() as usize * i.height() as usize * 4,
            // a parsed picture is about as large as its text, a few times over
            Some(Source::Vector(_)) => self.bytes += url.len() * 4,
            None => {}
        }
        self.sources.insert(k, s.clone());
        s
    }

    /// A vector picture drawn to cover exactly `to` (device px): the raster and the whole pixel its corner goes to.
    /// `None` for raster pictures and for places too large to hold.
    pub fn vector_at(&mut self, url: &str, to: Rect, scale: f32) -> Option<(Image, (f32, f32))> {
        let Source::Vector(vector) = self.source(url)? else { return None };
        let at = (to.left.floor(), to.top.floor());
        let (w, h) = ((to.right - at.0).ceil(), (to.bottom - at.1).ceil());
        if !(w >= 1.0 && h >= 1.0) || f64::from(w) * f64::from(h) > MAX_PIXELS as f64 {
            return None;
        }
        let part = [to.left - at.0, to.top - at.1, to.width(), to.height()].map(f32::to_bits);
        let k = key(url);
        let k = (k.0, k.1, part);
        if let Some(i) = self.placed.get(&k) {
            return Some((i.clone(), at));
        }
        let mut map = resvg::tiny_skia::Pixmap::new(w as u32, h as u32)?;
        let restroked = vector.strokes.as_deref().and_then(|t| unscaled_strokes(t, to.width() / scale, to.height() / scale));
        let drawn = restroked.as_ref().unwrap_or(&vector.tree);
        let size = drawn.size();
        let [x, y, width, height] = part.map(f32::from_bits);
        resvg::render(drawn, resvg::tiny_skia::Transform::from_row(width / size.width(), 0.0, 0.0, height / size.height(), x, y), &mut map.as_mut());
        let image = rgba(w as u32, h as u32, map.take(), AlphaType::Premul)?;
        self.bytes += image.width() as usize * image.height() as usize * 4;
        self.placed.insert(k, image.clone());
        Some((image, at))
    }

    /// The picture as `width` x `height` device pixels (a raster picture is returned as it is).
    pub fn at(&mut self, url: &str, width: f32, height: f32) -> Option<Image> {
        let vector = match self.source(url)? {
            Source::Raster(i) => return Some(i),
            Source::Vector(v) => v,
        };
        let tree = &vector.tree;
        let (w, h) = (width.round().max(1.0), height.round().max(1.0));
        if !w.is_finite() || !h.is_finite() || f64::from(w) * f64::from(h) > MAX_PIXELS as f64 {
            return None;
        }
        let k = key(url);
        let k = (k.0, k.1, w as u32, h as u32);
        if let Some(i) = self.rasters.get(&k) {
            return i.clone();
        }
        let image = resvg::tiny_skia::Pixmap::new(w as u32, h as u32).and_then(|mut map| {
            let size = tree.size();
            resvg::render(tree, resvg::tiny_skia::Transform::from_scale(w / size.width(), h / size.height()), &mut map.as_mut());
            rgba(w as u32, h as u32, map.take(), AlphaType::Premul)
        });
        if let Some(i) = &image {
            self.bytes += i.width() as usize * i.height() as usize * 4;
        }
        self.rasters.insert(k, image.clone());
        image
    }
}
