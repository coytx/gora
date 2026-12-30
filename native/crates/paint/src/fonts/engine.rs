//! Typefaces and shaping fonts made from the library (and from the system for what the library lacks), one engine per thread.
use super::library::FontLibrary;
use crate::limit::Deadline;
use harfrust::Tag;
use harfrust::font::Font as ShapingFont;
use skia_safe::font_arguments::{VariationPosition, variation_position::Coordinate};
use skia_safe::{Data, Font, FontArguments, FontHinting, FontMgr, FontStyle, FourByteTag, Typeface, font};
use std::collections::HashMap;
use std::sync::Arc;

/// An index into [`FontEngine::instances`].
pub type InstanceId = usize;

/// Fonts kept from board to board; past this they are made anew for the next one.
const KEPT: usize = 256;
/// The most fonts one board may ask for.
const MOST: usize = 2048;

pub struct Instance {
    pub typeface: Typeface,
    pub shaping: ShapingFont,
    pub units_per_em: f32,
    /// Synthetic bold and oblique, as a browser fakes a missing face.
    pub embolden: bool,
    pub skew: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Source {
    Face(usize),
    System(usize),
}

pub struct SystemFace {
    data: Arc<[u8]>,
    index: u32,
    weight: f32,
    italic: bool,
}

// Skia's font manager stays on its thread; the engine itself can be moved.
thread_local! {
    pub(crate) static MANAGER: FontMgr = FontMgr::new();
}

pub struct FontEngine {
    pub library: Arc<FontLibrary>,
    pub instances: Vec<Instance>,
    by_key: HashMap<(Source, u32, u32, bool, bool), Option<InstanceId>>,
    system: Vec<SystemFace>,
    fallback: HashMap<(char, bool, bool), Option<usize>>,
    faces: HashMap<usize, Option<Typeface>>,
    /// The optical size axis of each face has to be set per size.
    optical: HashMap<usize, bool>,
    /// A board asked for more fonts than are made.
    pub overflowed: bool,
    pub deadline: Deadline,
}

/// What text asks of a font.
#[derive(Clone, Copy, PartialEq)]
pub struct Wanted {
    pub weight: f32,
    pub italic: bool,
    pub size: f32,
}

impl FontEngine {
    pub fn new(library: Arc<FontLibrary>) -> FontEngine {
        FontEngine { library, instances: Vec::new(), by_key: HashMap::new(), system: Vec::new(), fallback: HashMap::new(), faces: HashMap::new(), optical: HashMap::new(), overflowed: false, deadline: Deadline::default() }
    }

    /// Before a board: nothing holds an [`InstanceId`] then.
    pub fn begin(&mut self, deadline: Deadline) {
        self.deadline = deadline;
        self.overflowed = false;
        if self.instances.len() > KEPT {
            self.instances = Vec::new();
            self.by_key = HashMap::new();
        }
        if self.fallback.len() > 10_000 {
            self.fallback = HashMap::new();
        }
    }

    pub fn instances_kept(&self) -> usize {
        self.instances.len()
    }

    /// The glyph of `c` and its width at `size`, if the font has it.
    pub fn glyph(&self, id: InstanceId, c: char, size: f32) -> Option<(u16, f32)> {
        let font = self.font(id, size)?;
        let glyph = font.unichar_to_glyph(c as i32);
        (glyph != 0).then(|| {
            let mut width = [0.0f32];
            font.get_widths(&[glyph], &mut width);
            (glyph, width[0])
        })
    }

    fn typeface(&mut self, data: &Arc<[u8]>, index: u32, cache: usize) -> Option<Typeface> {
        self.faces.entry(cache).or_insert_with(|| MANAGER.with(|m| m.new_from_data(Data::new_copy(data), index))).clone()
    }

    fn instance(&mut self, source: Source, wanted: Wanted) -> Option<InstanceId> {
        let (data, index, range, italic) = match source {
            Source::Face(i) => {
                let f = self.library.faces.get(i)?;
                (f.data.clone(), 0, f.weight, f.italic)
            }
            Source::System(i) => {
                let f = self.system.get(i)?;
                (f.data.clone(), f.index, (f.weight, f.weight), f.italic)
            }
        };
        let weight = wanted.weight.clamp(range.0, range.1);
        let embolden = wanted.weight >= 600.0 && range.1 < 600.0;
        let skew = wanted.italic && !italic;
        let cache = match source {
            Source::Face(i) => i * 2,
            Source::System(i) => i * 2 + 1,
        };
        // the size matters to the font itself only where it has an optical size axis
        let optical = match self.optical.get(&cache) {
            Some(&o) => o,
            None => {
                let axes = self.typeface(&data, index, cache)?.variation_design_parameters().unwrap_or_default();
                let o = axes.iter().any(|a| a.tag == FourByteTag::from_chars('o', 'p', 's', 'z'));
                self.optical.insert(cache, o);
                o
            }
        };
        let key = (source, weight.to_bits(), if optical { wanted.size.to_bits() } else { 0 }, embolden, skew);
        if let Some(&known) = self.by_key.get(&key) {
            return known;
        }
        if self.instances.len() >= MOST {
            self.overflowed = true;
            return None;
        }
        let made = self.make(&data, index, cache, weight, wanted.size).map(|(typeface, shaping)| {
            let units_per_em = f32::from(shaping.units_per_em()).max(1.0);
            self.instances.push(Instance { typeface, shaping, units_per_em, embolden, skew });
            self.instances.len() - 1
        });
        self.by_key.insert(key, made);
        made
    }

    fn make(&mut self, data: &Arc<[u8]>, index: u32, cache: usize, weight: f32, size: f32) -> Option<(Typeface, ShapingFont)> {
        let base = self.typeface(data, index, cache)?;
        let shaping = ShapingFont::new(Arc::new(data.clone()) as Arc<dyn AsRef<[u8]> + Send + Sync>, index)?;
        // the axes a browser sets on its own: weight, and the optical size (`font-optical-sizing: auto`)
        let mut settings: Vec<(&[u8; 4], f32)> = Vec::new();
        for axis in base.variation_design_parameters().unwrap_or_default() {
            if axis.tag == FourByteTag::from_chars('w', 'g', 'h', 't') {
                settings.push((b"wght", weight.clamp(axis.min, axis.max)));
            } else if axis.tag == FourByteTag::from_chars('o', 'p', 's', 'z') {
                settings.push((b"opsz", size.clamp(axis.min, axis.max)));
            }
        }
        if settings.is_empty() {
            return Some((base, shaping));
        }
        let coordinates: Vec<Coordinate> = settings
            .iter()
            .map(|(t, v)| Coordinate { axis: FourByteTag::from_chars(t[0] as char, t[1] as char, t[2] as char, t[3] as char), value: *v })
            .collect();
        let arguments = FontArguments::new().set_variation_design_position(VariationPosition { coordinates: &coordinates });
        let typeface = base.clone_with_arguments(&arguments).unwrap_or(base);
        let shaping = shaping.instance_builder().variations(settings.iter().map(|(t, v)| (Tag::new(t), *v))).build();
        Some((typeface, shaping))
    }

    fn has_glyph(&mut self, id: InstanceId, c: char) -> bool {
        self.instances.get(id).is_some_and(|i| i.typeface.unichar_to_glyph(c as i32) != 0)
    }

    /// The font of one family of a stack that draws `c`: by `unicode-range`, then by the glyphs it really has.
    pub fn in_family(&mut self, family: &str, wanted: Wanted, c: char) -> Option<InstanceId> {
        let faces = self.library.matching(family, wanted.weight, wanted.italic);
        for face in faces {
            if !self.library.faces.get(face).is_some_and(|f| f.covers(c)) {
                continue;
            }
            if let Some(id) = self.instance(Source::Face(face), wanted)
                && self.has_glyph(id, c)
            {
                return Some(id);
            }
        }
        None
    }

    /// A font of the machine for a character no face of the stack draws (what Chromium does through fontconfig).
    pub fn system(&mut self, wanted: Wanted, c: char) -> Option<InstanceId> {
        let bold = wanted.weight >= 600.0;
        let key = (c, bold, wanted.italic);
        let found = match self.fallback.get(&key) {
            Some(&f) => f,
            None => {
                let style = if bold { FontStyle::bold() } else { FontStyle::normal() };
                let face = MANAGER.with(|m| m.match_family_style_character("", style, &["und"], c as i32)).and_then(|t| {
                    let style = t.font_style();
                    let (bytes, index) = t.to_existing_font_data()?;
                    Some(SystemFace { data: bytes.as_bytes().into(), index, weight: *style.weight() as f32, italic: style.slant() != skia_safe::font_style::Slant::Upright })
                });
                let slot = face.map(|face| {
                    // the same file again is the same face
                    match self.system.iter().position(|s| s.index == face.index && s.data == face.data) {
                        Some(i) => i,
                        None => {
                            self.system.push(face);
                            self.system.len() - 1
                        }
                    }
                });
                self.fallback.insert(key, slot);
                slot
            }
        };
        self.instance(Source::System(found?), wanted)
    }

    /// The Skia font of an instance at `size`, set up as Chromium sets it for `text-rendering: geometricPrecision`.
    pub fn font(&self, id: InstanceId, size: f32) -> Option<Font> {
        let i = self.instances.get(id)?;
        let mut f = Font::from_typeface(i.typeface.clone(), size);
        f.set_subpixel(true);
        f.set_linear_metrics(true);
        f.set_hinting(FontHinting::None);
        f.set_edging(font::Edging::AntiAlias);
        f.set_embolden(i.embolden);
        if i.skew {
            f.set_skew_x(-0.25);
        }
        Some(f)
    }

    /// Ascent and descent in whole pixels, rounded as Blink rounds them on Linux.
    pub fn ascent_descent(&self, id: InstanceId, size: f32) -> (f32, f32) {
        let Some(font) = self.font(id, size) else { return (size, 0.0) };
        let (_, m) = font.metrics();
        let mut ascent = (-m.ascent).round();
        let mut descent = m.descent.round();
        if descent < m.descent && ascent >= 1.0 {
            descent += 1.0;
            ascent -= 1.0;
        }
        (ascent, descent)
    }
}
