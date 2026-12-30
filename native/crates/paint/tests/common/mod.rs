//! Loading a canvas with its goldens and holding our result against Chromium's; shared by the parity test and `compare`.
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::model::{Board, CanvasDocument, NodeType};
use gora_canvas::render::{DocRef, Library, RenderOptions};
use gora_canvas::tokens::CanvasTheme;
use gora_paint::{FontLibrary, Options, Renderer};
use indexmap::IndexMap;
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use skia_safe::{AlphaType, ColorType, Data, Image, ImageInfo};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub struct Case {
    pub board: Arc<Board>,
    pub media: IndexMap<String, String>,
}

/// A canvas and the fonts its goldens were taken with.
pub struct Set {
    /// Device pixels per CSS px; the goldens of a scale are in `light-{scale}/`.
    pub scale: f32,
    pub root: PathBuf,
    pub golden: PathBuf,
    pub doc: CanvasDocument,
    pub fonts: Arc<FontLibrary>,
    pub families: Vec<String>,
}

impl Set {
    /// `root` holds `.gora/design/canvas`; `golden` holds `fonts.css`, `families.json` and `light-1/`.
    pub fn load(root: &Path, golden: &Path) -> Result<Set, String> {
        let loaded = CanvasStore::new().read_canvas(root).map_err(|e| e.to_string())?;
        let css = std::fs::read_to_string(golden.join("fonts.css")).map_err(|e| e.to_string())?;
        let families = serde_json::from_slice(&std::fs::read(golden.join("families.json")).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        Ok(Set { scale: 1.0, root: root.to_path_buf(), golden: golden.to_path_buf(), doc: loaded.doc, fonts: Arc::new(FontLibrary::from_css(&css)), families })
    }

    /// The boards with the pictures they refer to, as the tool reads them.
    pub fn cases(&self, chosen: Vec<Arc<Board>>) -> Result<Vec<Case>, String> {
        let store = CanvasStore::new();
        chosen
            .into_iter()
            .map(|board| {
                let shown: Vec<Arc<Board>> = self.doc.boards.iter().filter(|b| b.header.id == board.header.id || b.nodes.iter().any(|n| n.node_type == NodeType::Component)).cloned().collect();
                let media = store.media_of_boards(&self.root, &shown).map_err(|e| e.to_string())?;
                Ok(Case { board, media })
            })
            .collect()
    }

    pub fn options<'a>(&'a self, library: &'a Library<'a>, media: &'a dyn Fn(&str) -> Option<String>) -> RenderOptions<'a> {
        RenderOptions { theme: CanvasTheme::Light, doc: Some(DocRef { boards: &self.doc.boards, variables: &self.doc.variables }), media: Some(media), fonts: &self.families, library: Some(library) }
    }
}

pub fn safe(id: &str) -> String {
    id.chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '_' }).collect()
}

/// Width, height, RGBA.
pub type Raster = (u32, u32, Vec<u8>);

pub fn rgba(png: &[u8]) -> Option<Raster> {
    let image = Image::from_encoded(Data::new_copy(png))?;
    let (w, h) = (image.width(), image.height());
    let info = ImageInfo::new((w, h), ColorType::RGBA8888, AlphaType::Unpremul, None);
    let mut data = vec![0; w as usize * h as usize * 4];
    image.read_pixels(&info, &mut data, w as usize * 4, (0, 0), skia_safe::image::CachingHint::Allow).then_some((w as u32, h as u32, data))
}

#[allow(dead_code, reason = "the test reads the shares only")]
pub struct Pixels {
    /// Share of pixels where a channel differs by more than 32, and by more than 8.
    pub loud: f64,
    pub any: f64,
    /// Chromium | ours | difference.
    pub side: Raster,
}

pub fn differ(a: &Raster, b: &Raster) -> Pixels {
    let (w, h) = (a.0.max(b.0), a.1.max(b.1));
    let gap = 16;
    let width = w * 3 + gap * 2;
    let mut side = vec![0u8; width as usize * h as usize * 4];
    for p in side.as_chunks_mut::<4>().0 {
        *p = [128, 0, 128, 255];
    }
    let (mut loud, mut any) = (0u64, 0u64);
    let get = |img: &Raster, x: u32, y: u32| {
        (x < img.0 && y < img.1).then(|| {
            let at = (y as usize * img.0 as usize + x as usize) * 4;
            [img.2[at], img.2[at + 1], img.2[at + 2], 255]
        })
    };
    for y in 0..h {
        for x in 0..w {
            let (p, q) = (get(a, x, y), get(b, x, y));
            let most = match (p, q) {
                (Some(p), Some(q)) => (0..3).map(|i| p[i].abs_diff(q[i])).max().unwrap_or(0),
                _ => 255,
            };
            loud += u64::from(most > 32);
            any += u64::from(most > 8);
            let base = p.map_or([0, 0, 0, 255], |p| {
                let grey = ((u32::from(p[0]) * 3 + u32::from(p[1]) * 6 + u32::from(p[2])) / 10) as u8;
                let faded = 190 + grey / 4;
                [faded, faded, faded, 255]
            });
            let mark = if most > 32 { [230, 0, 0, 255] } else if most > 8 { [255, 165, 0, 255] } else { base };
            for (column, value) in [(0, p), (1, q), (2, Some(mark))] {
                if let Some(v) = value {
                    let at = (y as usize * width as usize + (column * (w + gap) + x) as usize) * 4;
                    side[at..at + 4].copy_from_slice(&v);
                }
            }
        }
    }
    let all = f64::from(w) * f64::from(h);
    Pixels { loud: loud as f64 / all, any: any as f64 / all, side: (width, h, side) }
}

/// Everything measured of one board against its golden.
pub fn compare(set: &Set, case: &Case, renderer: &mut Renderer, library: &Library) -> Result<(Value, Pixels), String> {
    let golden = set.golden.join(format!("light-{}", set.scale));
    let name = safe(&case.board.header.id);
    let want: Value = serde_json::from_slice(&std::fs::read(golden.join(format!("{name}.json"))).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let media = |src: &str| case.media.get(src).cloned();
    let render = set.options(library, &media);
    let html = gora_canvas::render::board_document_html(&case.board, &render, "").map_err(|e| e.to_string())?;
    let sha: String = Sha1::digest(html.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    let same_input = want["html"].as_str() == Some(sha.as_str());
    let m = renderer.measure(&case.board, &render, Options { scale: set.scale, band: None, no_png: false }).map_err(|e| e.to_string())?;

    let kinds: std::collections::HashMap<&str, NodeType> = case.board.nodes.iter().map(|n| (n.id.as_str(), n.node_type)).collect();
    let (mut boxes, mut half, mut one, mut missing) = (0u32, 0u32, 0u32, 0u32);
    let mut worst = Vec::new();
    for (id, b) in want["boxes"].as_object().into_iter().flatten() {
        boxes += 1;
        let Some(ours) = m.boxes.get(id) else {
            missing += 1;
            continue;
        };
        let n = |k: &str| b[k].as_f64().unwrap_or(f64::NAN);
        let d = [ours.x - n("x"), ours.y - n("y"), ours.w - n("w"), ours.h - n("h")].iter().fold(0.0f64, |m, d| m.max(d.abs()));
        half += u32::from(d <= 0.5);
        one += u32::from(d <= 1.0);
        // in the order of the document: the first wrong box usually is the cause of the rest
        if d > 0.5 && worst.len() < 6 {
            let kind = kinds.get(id.as_str()).map_or_else(|| "?".to_string(), |k| format!("{k:?}"));
            worst.push(format!("{id} {kind} chromium {} {} {} {} ours {:.2} {:.2} {:.2} {:.2}", n("x"), n("y"), n("w"), n("h"), ours.x, ours.y, ours.w, ours.h));
        }
    }
    let mut texts = 0u32;
    let mut text_diff = m.text.keys().filter(|k| want["text"].get(k.as_str()).is_none()).count() as u32;
    let mut metrics = Vec::new();
    for (id, t) in want["text"].as_object().into_iter().flatten() {
        texts += 1;
        let same = m.text.get(id).is_some_and(|o| [(o.sw, "sw"), (o.sh, "sh"), (o.cw, "cw"), (o.ch, "ch")].iter().all(|(v, k)| t[k].as_f64() == Some(*v)));
        text_diff += u32::from(!same);
        if !same && metrics.len() < 4 {
            let o = m.text.get(id).copied().unwrap_or_default();
            metrics.push(format!("{id} chromium {} {} {} {} ours {} {} {} {}", t["sw"], t["sh"], t["cw"], t["ch"], o.sw, o.sh, o.cw, o.ch));
        }
    }
    let lines: Value = std::fs::read(golden.join(format!("{name}.lines.json"))).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
    let ours = renderer.line_widths(&case.board, &render).map_err(|e| e.to_string())?;
    let (mut blocks, mut rewrapped) = (0u32, 0u32);
    let mut wraps = Vec::new();
    for (id, w) in lines.as_object().into_iter().flatten() {
        blocks += 1;
        let got = ours.get(id).cloned().unwrap_or_default();
        // empty lines have no rectangle in the page
        let cut = got.last() == Some(&-1.0);
        let mut got: Vec<f64> = got.into_iter().filter(|w| *w > 0.0).collect();
        let mut want: Vec<f64> = w.as_array().into_iter().flatten().filter_map(Value::as_f64).filter(|w| *w > 0.0).collect();
        if cut {
            // the page also reports the lines a clamp hides, and the cut line before its ellipsis
            want.truncate(got.len());
            got.pop();
            want.truncate(got.len());
        }
        // a justified line is wider in the page than the text it holds
        let justified = want.len() > 1 && want.first() > got.first() && got.len() == want.len() && set.doc.boards.iter().any(|b| b.nodes.iter().any(|n| &n.id == id && n.style.as_ref().is_some_and(|s| format!("{s:?}").contains("Justified"))));
        if !justified && (got.len() != want.len() || got.iter().zip(&want).any(|(a, b)| (a - b).abs() > 2.0)) {
            rewrapped += 1;
            if wraps.len() < 3 {
                wraps.push(format!("{id} chromium {want:?} ours {got:?}"));
            }
        }
    }
    let png = std::fs::read(golden.join(format!("{name}.png"))).map_err(|e| e.to_string())?;
    let (a, b) = (rgba(&png).ok_or("golden png")?, rgba(&m.png).ok_or("our png")?);
    let pixels = differ(&a, &b);
    let report = json!({ "id": case.board.header.id, "sameInput": same_input, "size": [a.0, a.1], "ours": [b.0, b.1], "boxes": boxes, "half": half, "one": one, "missing": missing,
        "texts": texts, "textDiff": text_diff, "blocks": blocks, "rewrapped": rewrapped, "loud": pixels.loud, "any": pixels.any,
        "unsupported": m.unsupported.iter().map(|u| format!("{}: {}", u.node, u.what)).collect::<Vec<_>>(), "worst": worst, "wraps": wraps, "metrics": metrics });
    Ok((report, pixels))
}
