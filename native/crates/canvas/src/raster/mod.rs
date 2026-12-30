//! PNG in and out, a picture diff and thumbnails (`png-raster.ts`): 8-bit grey, RGB, palette, RGBA, no interlace.
//! Pixels, chunks and error messages are those of TypeScript and Node. The compressed bytes of a written file are not: Node deflates
//! with Chromium's fork of zlib, which no crate reproduces.
mod diff;
mod png;

pub use diff::{RasterDiff, diff_rasters, thumbnail};
pub use png::{decode_png, encode_png};

use std::fmt;

pub const MAX_PIXELS: u64 = 40_000_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Raster {
    pub width: u32,
    pub height: u32,
    /// RGBA
    pub data: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RasterError(pub String);

impl fmt::Display for RasterError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for RasterError {}

fn err(message: impl Into<String>) -> RasterError {
    RasterError(message.into())
}

impl Raster {
    /// The pixels, when `data` holds all of them.
    fn pixels(&self) -> Result<&[u8], RasterError> {
        let len = (self.width as usize).checked_mul(self.height as usize).and_then(|n| n.checked_mul(4));
        len.and_then(|n| self.data.get(..n)).ok_or_else(|| err("the raster holds fewer pixels than its size says"))
    }
}
