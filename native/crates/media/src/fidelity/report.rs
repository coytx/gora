//! `report.json` and its pictures.
use super::{FIDELITY_REL, WorstBox};
use crate::node;
use base64::Engine;
use gora_canvas::fs_store::canvas_dir;
use gora_canvas::fs_write::{CanvasWriter, WriteError};
use serde_json::{Map, Value, json};
use std::path::Path;
use std::sync::{Mutex, PoisonError};

/// Bytes of one file of the report.
const FILE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FrameStatus {
    Ok,
    NoReference,
    Error,
}

/// File names under `fidelity/`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Thumbs {
    pub gora: String,
    pub figma: String,
    pub diff: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FrameFidelity {
    pub id: String,
    pub name: String,
    pub w: f64,
    pub h: f64,
    pub status: FrameStatus,
    /// 0..1 share of matching pixels; `None` when there is no Figma picture.
    pub pixel_match: Option<f64>,
    pub box_match: Option<f64>,
    /// 0..100, pixels and boxes together.
    pub score: Option<f64>,
    /// `(gora, figma)` pixel sizes when they differ.
    pub size_mismatch: Option<([u32; 2], [u32; 2])>,
    pub worst_boxes: Vec<WorstBox>,
    pub thumbs: Option<Thumbs>,
    pub message: Option<String>,
}

impl FrameFidelity {
    /// A frame not checked yet: `error` until something better is known.
    pub(super) fn new(id: String, name: String, w: f64, h: f64) -> Self {
        FrameFidelity { id, name, w, h, status: FrameStatus::Error, pixel_match: None, box_match: None, score: None, size_mismatch: None, worst_boxes: Vec::new(), thumbs: None, message: None }
    }

    /// The keys in the order TypeScript writes them.
    pub fn to_value(&self) -> Value {
        let status = match self.status {
            FrameStatus::Ok => "ok",
            FrameStatus::NoReference => "noReference",
            FrameStatus::Error => "error",
        };
        let worst: Vec<Value> = self.worst_boxes.iter().map(|b| json!({"id": b.id, "name": b.name, "dx": b.dx, "dy": b.dy, "dw": b.dw, "dh": b.dh})).collect();
        let mut out = Map::new();
        let mut put = |key: &str, value: Value| out.insert(key.to_string(), value);
        put("id", json!(self.id));
        put("name", json!(self.name));
        put("w", json!(self.w));
        put("h", json!(self.h));
        put("worstBoxes", Value::Array(worst));
        put("status", json!(status));
        put("pixelMatch", json!(self.pixel_match));
        put("boxMatch", json!(self.box_match));
        put("score", json!(self.score));
        if let Some((gora, figma)) = self.size_mismatch {
            put("sizeMismatch", json!({"gora": gora, "figma": figma}));
        }
        if let Some(t) = &self.thumbs {
            put("thumbs", json!({"gora": t.gora, "figma": t.figma, "diff": t.diff}));
        }
        if let Some(message) = &self.message {
            put("message", json!(message));
        }
        Value::Object(out)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct FidelityReport {
    pub created_at: String,
    pub source: String,
    pub frames: Vec<FrameFidelity>,
    /// Mean score of the frames that have one.
    pub score: Option<f64>,
    pub fonts_missing: Vec<String>,
    pub notes: Vec<String>,
}

impl FidelityReport {
    pub fn to_value(&self) -> Value {
        json!({
            "v": 1,
            "createdAt": self.created_at,
            "source": self.source,
            "frames": self.frames.iter().map(FrameFidelity::to_value).collect::<Vec<_>>(),
            "score": self.score,
            "fontsMissing": self.fonts_missing,
            "notes": self.notes,
        })
    }
}

/// `boardId.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 70)`
pub fn thumb_key(board_id: &str) -> String {
    let mut key = String::new();
    let mut gap = false;
    for c in board_id.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            key.push(c);
            gap = false;
        } else if !gap {
            key.push('-');
            gap = true;
        }
    }
    key.truncate(70); // ASCII only
    key
}

/// One report at a time, so that its pictures and its `report.json` are of the same run.
static WRITING: Mutex<()> = Mutex::new(());

pub(super) fn write_report(writer: &CanvasWriter, root: &Path, report: &FidelityReport, files: &[(String, Vec<u8>)]) -> Result<(), WriteError> {
    let _turn = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    // the old pictures go: a report is always of the last import. A link in place of the folder is not followed.
    if let Some(old) = canvas_dir(root)?.map(|d| d.join("fidelity"))
        && old.symlink_metadata().is_ok_and(|m| m.is_dir())
        && let Ok(entries) = std::fs::read_dir(&old)
    {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_str().is_some_and(|n| n.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    for (name, bytes) in files {
        writer.write_design_atomic(root, &format!("{FIDELITY_REL}/{name}"), bytes, FILE_BYTES)?;
    }
    let text = gora_canvas::json::stringify(&report.to_value());
    writer.write_design_atomic(root, &format!("{FIDELITY_REL}/report.json"), text.as_bytes(), FILE_BYTES)
}

/// The stored report, as it lies (`None` when there is none).
pub fn read_report(root: &Path) -> Option<Value> {
    let file = canvas_dir(root).ok()??.join("fidelity").join("report.json");
    let bytes = node::read_capped(&file, FILE_BYTES).ok().filter(|b| b.len() <= FILE_BYTES)?;
    let j = gora_canvas::json::parse(&String::from_utf8_lossy(&bytes))?;
    (j.get("v").and_then(Value::as_f64) == Some(1.0) && j.get("frames").is_some_and(Value::is_array)).then_some(j)
}

/// `^([A-Za-z0-9_-]{1,80})-(gora|figma|diff)\.png$`
fn is_thumb_name(name: &str) -> bool {
    name.strip_suffix(".png").and_then(|n| n.rsplit_once('-')).is_some_and(|(key, kind)| {
        matches!(kind, "gora" | "figma" | "diff") && (1..=80).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

/// A report picture as a data: URL (`None` when it is not there).
pub fn read_thumb(root: &Path, name: &str) -> Option<String> {
    if !is_thumb_name(name) {
        return None;
    }
    let file = canvas_dir(root).ok()??.join("fidelity").join(name);
    let st = file.symlink_metadata().ok()?;
    if !st.is_file() || st.len() > FILE_BYTES as u64 {
        return None;
    }
    let bytes = node::read_capped(&file, FILE_BYTES).ok().filter(|b| b.len() <= FILE_BYTES)?;
    Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}
