//! `figma-fonts.ts`: the fonts a canvas draws its text in, fetched from Google Fonts into the project
//! (`.gora/design/canvas/media/fonts/` with `fonts.json`) and served back as `@font-face` rules with the bytes inside.
//! The network is the caller's [`FontFetch`]; which families a board uses is `gora_canvas::figma::collect_font_usage`.
mod css;
mod download;
mod project;

pub use css::{ParsedFace, parse_google_css};
pub use download::{FetchRequest, FetchResponse, FontDownloads, FontEnv, FontFetch, FontResult, download_google_fonts};
pub use project::{FontSheets, ProjectFonts, fonts_stamp, merge_faces, project_fonts};

use crate::node;
use gora_canvas::fs_store::canvas_dir;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

pub const FONTS_REL: &str = "canvas/media/fonts";
/// Bytes of one font file.
pub const MAX_FILE: usize = 3 * 1024 * 1024;
/// Font files fetched by one call.
pub const MAX_FILES: usize = 80;
/// What `fonts.json` may be when written.
const MANIFEST_WRITE_BYTES: usize = 2_000_000;
/// What is read back: TypeScript has no cap, but it never writes more than [`MANIFEST_WRITE_BYTES`].
const MANIFEST_READ_BYTES: usize = 4 * 1024 * 1024;

/// `fonts.json`: `{v: 1, families: {name: {faces: [{file, weight, style, subset, range?}]}}, missing: [...]}`. The values stay as
/// read, so that what Gora did not write is written back unchanged.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FontManifest {
    pub families: Map<String, Value>,
    pub missing: Vec<Value>,
}

impl FontManifest {
    pub fn to_value(&self) -> Value {
        json!({"v": 1, "families": self.families, "missing": self.missing})
    }

    /// `manifest.families[name]?.faces ?? []`
    pub fn faces(&self, family: &str) -> &[Value] {
        self.families.get(family).and_then(|f| f.get("faces")).and_then(Value::as_array).map_or(&[], Vec::as_slice)
    }

    fn text(&self) -> String {
        gora_jsval::stringify_pretty(&self.to_value(), 1)
    }
}

fn fonts_dir(root: &Path) -> Option<PathBuf> {
    canvas_dir(root).ok().flatten().map(|d| d.join("media").join("fonts"))
}

/// The manifest of the project; empty when there is none or it cannot be read.
pub fn read_font_manifest(root: &Path) -> FontManifest {
    let read = || {
        let bytes = node::read_capped(&fonts_dir(root)?.join("fonts.json"), MANIFEST_READ_BYTES).ok()?;
        if bytes.len() > MANIFEST_READ_BYTES {
            return None;
        }
        let Value::Object(mut j) = gora_canvas::json::parse(&String::from_utf8_lossy(&bytes))? else { return None };
        if j.get("v").and_then(Value::as_f64) != Some(1.0) {
            return None;
        }
        let Some(Value::Object(families)) = j.shift_remove("families") else { return None };
        let missing = match j.shift_remove("missing") {
            Some(Value::Array(missing)) => missing,
            _ => Vec::new(),
        };
        Some(FontManifest { families, missing })
    };
    read().unwrap_or_default()
}
