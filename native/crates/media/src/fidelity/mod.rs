//! `figma-fidelity.ts`: every imported frame drawn by Gora against Figma's own picture of it, by pixels and by boxes. Stored in
//! `.gora/design/canvas/fidelity/` as `report.json` with small pictures: Gora, Figma, the difference.
mod boxes;
mod report;

pub use boxes::{BoxDiff, FigmaBox, WorstBox, compare_boxes, figma_boxes};
pub use report::{FidelityReport, FrameFidelity, FrameStatus, Thumbs, read_report, read_thumb, thumb_key};

use crate::canvas_png::MeasuredBoard;
use crate::node;
use gora_canvas::fs_write::{CanvasWriter, WriteError};
use gora_canvas::js;
use gora_canvas::model::Board;
use gora_canvas::raster::{decode_png, diff_rasters, encode_png, thumbnail};
use indexmap::IndexMap;
use serde_json::Value;
use std::path::Path;

pub const FIDELITY_REL: &str = "canvas/fidelity";
/// Frames checked when the caller sets no limit (each takes about a second).
const FRAMES: usize = 24;
const DIFF_THRESHOLD: f64 = 0.1;
const THUMB_SIDE: u32 = 320;

/// Figma's picture of a frame (PNG bytes), when there is one.
pub type FigmaPicture<'a> = dyn Fn(&str) -> Result<Option<Vec<u8>>, String> + 'a;

pub struct FidelityInput<'a> {
    pub root: &'a Path,
    /// Boards to check (the imported ones).
    pub boards: &'a [Board],
    pub reference: &'a FigmaPicture<'a>,
    /// The REST node of a frame, for the boxes.
    pub figma_node: &'a dyn Fn(&str) -> Option<&'a Value>,
    /// Gora's own picture and boxes of a board.
    pub measure: &'a dyn Fn(&Board) -> Result<MeasuredBoard, String>,
    pub source: &'a str,
    pub fonts_missing: &'a [String],
    pub notes: &'a [String],
    pub limit: Option<usize>,
    /// Milliseconds since 1970, for `createdAt`.
    pub now_ms: u64,
    pub progress: &'a dyn Fn(usize, usize),
}

struct Checked {
    frame: FrameFidelity,
    files: Vec<(String, Vec<u8>)>,
}

fn check(input: &FidelityInput<'_>, board: &Board, mut frame: FrameFidelity) -> Result<Checked, String> {
    let id = &board.header.id;
    let reference = (input.reference)(id)?;
    let measured = (input.measure)(board)?;
    let gora = decode_png(&measured.png).map_err(|e| e.0)?;
    let boxes = (input.figma_node)(id).filter(|n| js::truthy(n)).map(|node| {
        let names: IndexMap<String, String> = board.nodes.iter().map(|n| (n.id.clone(), n.name.clone())).collect();
        compare_boxes(&measured.boxes, &figma_boxes(node), &names)
    });
    frame.box_match = boxes.as_ref().map(|b| b.matched);
    let Some(reference) = reference else {
        frame.status = FrameStatus::NoReference;
        frame.score = frame.box_match.map(|m| js::round(m * 100.0));
        frame.worst_boxes = boxes.map(|b| b.worst).unwrap_or_default();
        frame.message = Some("Figma gave no picture of this frame".into());
        return Ok(Checked { frame, files: Vec::new() });
    };
    let figma = decode_png(&reference).map_err(|e| e.0)?;
    let diff = diff_rasters(&gora, &figma, DIFF_THRESHOLD).map_err(|e| e.0)?;
    let key = thumb_key(id);
    let thumbs = Thumbs { gora: format!("{key}-gora.png"), figma: format!("{key}-figma.png"), diff: format!("{key}-diff.png") };
    let mut files = Vec::with_capacity(3);
    for (name, raster) in [(&thumbs.gora, &gora), (&thumbs.figma, &figma), (&thumbs.diff, &diff.diff)] {
        let small = thumbnail(raster, THUMB_SIDE).map_err(|e| e.0)?;
        files.push((name.clone(), encode_png(&small).map_err(|e| e.0)?));
    }
    let both = match &boxes {
        Some(b) if b.compared > 0 => 0.8 * diff.matched + 0.2 * b.matched,
        _ => diff.matched,
    };
    frame.status = FrameStatus::Ok;
    frame.score = Some(js::round(100.0 * both));
    frame.pixel_match = Some(js::round4(diff.matched));
    frame.box_match = frame.box_match.map(js::round4);
    frame.size_mismatch = diff.size_mismatch.then_some(([gora.width, gora.height], [figma.width, figma.height]));
    frame.worst_boxes = boxes.map(|b| b.worst).unwrap_or_default();
    frame.thumbs = Some(thumbs);
    Ok(Checked { frame, files })
}

/// `message.slice(0, max)`: half of a surrogate pair at the cut is kept, carried as `gora_canvas::json` writes it back.
fn js_slice(text: &str, max: usize) -> String {
    let mut out = gora_jsval::js_take(text, max).to_string();
    if gora_jsval::js_len(&out) < max
        && let Some(cut) = text[out.len()..].chars().next()
    {
        let mut units = [0u16; 2];
        let high = cut.encode_utf16(&mut units)[0];
        out.extend(char::from_u32(0xF0000 + u32::from(high) - 0xD800));
    }
    out
}

/// Checks the frames, writes the report over the last one and returns it. A frame that fails is reported as `error`.
pub fn run_fidelity(writer: &CanvasWriter, input: &FidelityInput<'_>) -> Result<FidelityReport, WriteError> {
    let boards = &input.boards[..input.boards.len().min(input.limit.unwrap_or(FRAMES))];
    let mut frames = Vec::with_capacity(boards.len());
    let mut files = Vec::new();
    let mut notes = input.notes.to_vec();
    if input.boards.len() > boards.len() {
        notes.push(format!("only the first {} of {} frames were checked", boards.len(), input.boards.len()));
    }
    (input.progress)(0, boards.len());
    for (done, board) in boards.iter().enumerate() {
        let root = board.nodes.first();
        let size = |v: Option<f64>| js::round(v.unwrap_or(0.0));
        let base = FrameFidelity::new(board.header.id.clone(), board.header.name.clone(), size(root.and_then(|n| n.w)), size(root.and_then(|n| n.h)));
        match check(input, board, base.clone()) {
            Ok(checked) => {
                frames.push(checked.frame);
                files.extend(checked.files);
            }
            Err(message) => frames.push(FrameFidelity { message: Some(js_slice(&message, 200)), ..base }),
        }
        (input.progress)(done + 1, boards.len());
    }
    let scored: Vec<f64> = frames.iter().filter_map(|f| f.score).collect();
    let report = FidelityReport {
        created_at: node::iso_date(input.now_ms),
        source: input.source.to_string(),
        score: (!scored.is_empty()).then(|| js::round(scored.iter().sum::<f64>() / scored.len() as f64)),
        frames,
        fonts_missing: input.fonts_missing.to_vec(),
        notes,
    };
    report::write_report(writer, input.root, &report, &files)?;
    Ok(report)
}
