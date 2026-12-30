//! The `@font-face` rules of a page (`canvasFontCss()` + `projectFonts().css`) with the font bytes decompressed. Built once and
//! shared by every picture of a project.
use crate::css::value::{call, split, url};
use base64::Engine;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

const MAX_FACES: usize = 600;
const MAX_FONT_BYTES: usize = 24 * 1024 * 1024;

#[derive(Clone)]
pub struct Face {
    /// Lower case.
    pub family: String,
    pub weight: (f32, f32),
    pub italic: bool,
    pub ranges: Vec<(u32, u32)>,
    /// An sfnt (TrueType or OpenType).
    pub data: Arc<[u8]>,
}

impl Face {
    pub fn covers(&self, c: char) -> bool {
        self.ranges.is_empty() || self.ranges.iter().any(|&(a, b)| (a..=b).contains(&(c as u32)))
    }
}

#[derive(Default)]
pub struct FontLibrary {
    pub faces: Vec<Face>,
    /// Rules that could not be used, with the reason.
    pub problems: Vec<String>,
    /// Families (lower case) with a face that could not be used: their text may be set in another font.
    pub(crate) broken: HashSet<String>,
}

fn declaration<'a>(body: &'a str, name: &str) -> Option<&'a str> {
    split(body, ';').into_iter().find_map(|d| {
        let (k, v) = d.split_once(':')?;
        (k.trim() == name).then(|| v.trim())
    })
}

fn ranges(v: &str) -> Option<Vec<(u32, u32)>> {
    v.split(',')
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .map(|r| {
            let r = r.strip_prefix("U+").or_else(|| r.strip_prefix("u+"))?;
            let (a, b) = r.split_once('-').unwrap_or((r, r));
            Some((u32::from_str_radix(a, 16).ok()?, u32::from_str_radix(b, 16).ok()?))
        })
        .collect()
}

fn sfnt(src: &str) -> Result<Vec<u8>, String> {
    let address = split(src, ' ').first().and_then(|u| url(u)).ok_or("no url")?;
    let (head, body) = address.split_once(',').ok_or("not a data URL")?;
    if !head.starts_with("data:") || !head.ends_with(";base64") {
        return Err("not a base64 data URL".into());
    }
    if body.len() > MAX_FONT_BYTES {
        return Err("font too large".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(body).map_err(|e| e.to_string())?;
    if bytes.starts_with(b"wOF2") {
        // the header states the decompressed size; refuse a bomb before decompressing
        let total = bytes.get(16..20).and_then(|b| b.try_into().ok()).map(u32::from_be_bytes).unwrap_or(0);
        if total as usize > MAX_FONT_BYTES {
            return Err("font too large".into());
        }
        wuff::decompress_woff2(&bytes).map_err(|e| format!("woff2: {e:?}"))
    } else if bytes.starts_with(b"wOFF") {
        Err("woff (1) is not supported".into())
    } else {
        Ok(bytes)
    }
}

/// Refuses a font that is cut short or is no font: a browser drops it, and text would silently fall to another.
fn sound(data: &[u8]) -> Result<(), String> {
    let u16_at = |at: usize| data.get(at..at + 2).map(|b| u16::from_be_bytes([b[0], b[1]]));
    let u32_at = |at: usize| data.get(at..at + 4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]));
    let start = match data.get(..4) {
        Some(b"ttcf") => u32_at(12).ok_or("damaged font")? as usize,
        Some(b"\0\x01\0\0" | b"OTTO" | b"true") => 0,
        _ => return Err("not a font".into()),
    };
    let count = u16_at(start + 4).ok_or("damaged font")? as usize;
    let mut tables: HashMap<&[u8], (usize, usize)> = HashMap::new();
    for i in 0..count {
        let at = start + 12 + i * 16;
        let tag = data.get(at..at + 4).ok_or("damaged font: the table list is cut")?;
        let (from, len) = u32_at(at + 8).zip(u32_at(at + 12)).ok_or("damaged font: the table list is cut")?;
        if (from as usize).checked_add(len as usize).is_none_or(|end| end > data.len()) {
            return Err("damaged font: a table reaches past the end".into());
        }
        tables.insert(tag, (from as usize, len as usize));
    }
    let has = |t: &[u8; 4]| tables.get(&t[..]).is_some_and(|t| t.1 > 0);
    if !(has(b"cmap") && has(b"head") && has(b"hhea") && has(b"hmtx") && has(b"maxp")) {
        return Err("damaged font: a required table is missing".into());
    }
    if !(has(b"glyf") && has(b"loca") || has(b"CFF ") || has(b"CFF2") || has(b"CBDT") || has(b"sbix") || has(b"SVG ")) {
        return Err("damaged font: no outlines".into());
    }
    if tables.get(&b"head"[..]).and_then(|t| u32_at(t.0 + 12)) != Some(0x5F0F_3CF5) {
        return Err("damaged font: bad head table".into());
    }
    let typeface = super::engine::MANAGER.with(|m| m.new_from_data(skia_safe::Data::new_copy(data), 0)).ok_or("Skia cannot read the font")?;
    if typeface.count_glyphs() == 0 {
        return Err("damaged font: no glyphs".into());
    }
    Ok(())
}

impl FontLibrary {
    /// Parses the `@font-face` rules of `css`; anything else in it is ignored.
    pub fn from_css(css: &str) -> FontLibrary {
        let mut out = FontLibrary::default();
        let mut decoded: HashMap<&str, Arc<[u8]>> = HashMap::new();
        let mut rest = css;
        while let Some(at) = rest.find("@font-face") {
            rest = &rest[at + "@font-face".len()..];
            let Some(open) = rest.find('{') else { break };
            let Some(close) = rest.find('}') else { break };
            if close < open {
                break;
            }
            let body = &rest[open + 1..close];
            rest = &rest[close + 1..];
            if out.faces.len() >= MAX_FACES {
                out.problems.push("too many @font-face rules".into());
                break;
            }
            let family = declaration(body, "font-family").map(|f| f.trim_matches(['\'', '"']).to_lowercase());
            let (Some(family), Some(src)) = (family, declaration(body, "src")) else { continue };
            let data = match decoded.get(src) {
                Some(d) => d.clone(),
                None => match sfnt(src).and_then(|d| sound(&d).map(|()| d)) {
                    Ok(d) => {
                        let d: Arc<[u8]> = d.into();
                        decoded.insert(src, d.clone());
                        d
                    }
                    Err(e) => {
                        out.problems.push(format!("font {family}: {e}"));
                        out.broken.insert(family);
                        continue;
                    }
                },
            };
            let weights: Vec<f32> = declaration(body, "font-weight")
                .unwrap_or("400")
                .split_whitespace()
                .filter_map(|w| match w {
                    "normal" => Some(400.0),
                    "bold" => Some(700.0),
                    w => w.parse().ok(),
                })
                .collect();
            let lo = weights.first().copied().unwrap_or(400.0);
            let hi = weights.get(1).copied().unwrap_or(lo);
            let italic = declaration(body, "font-style").is_some_and(|s| s.starts_with("italic") || call(s).is_some() || s.starts_with("oblique"));
            let ranges = declaration(body, "unicode-range").and_then(ranges).unwrap_or_default();
            out.faces.push(Face { family, weight: (lo.min(hi), lo.max(hi)), italic, ranges, data });
        }
        out
    }

    pub fn has_family(&self, name: &str) -> bool {
        let name = name.to_lowercase();
        self.faces.iter().any(|f| f.family == name)
    }

    /// The faces of the best (style, weight) match of a family, in the order they win: the last declared first.
    pub fn matching(&self, name: &str, weight: f32, italic: bool) -> Vec<usize> {
        let name = name.to_lowercase();
        // the CSS weight search order as a sortable rank: lower is better
        let rank = |f: &Face| -> (u8, u8, f32) {
            let style = u8::from(f.italic != italic);
            let (lo, hi) = f.weight;
            if (lo..=hi).contains(&weight) {
                return (style, 0, 0.0);
            }
            let near = if lo > weight { lo } else { hi };
            let (band, distance) = if (400.0..=500.0).contains(&weight) {
                if near > weight && near <= 500.0 { (1, near - weight) } else if near < weight { (2, weight - near) } else { (3, near - weight) }
            } else if weight < 400.0 {
                if near < weight { (1, weight - near) } else { (2, near - weight) }
            } else if near > weight {
                (1, near - weight)
            } else {
                (2, weight - near)
            };
            (style, band, distance)
        };
        let family = self.faces.iter().enumerate().filter(|(_, f)| f.family == name);
        let Some(best) = family.clone().map(|(_, f)| rank(f)).min_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal)) else { return Vec::new() };
        let mut out: Vec<usize> = family.filter(|(_, f)| rank(f) == best).map(|(i, _)| i).collect();
        out.reverse();
        out
    }
}
