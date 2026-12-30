//! The pixel work of the «Было/Стало» pictures: `png-bitmap.ts`, `crop.ts` and `shot-diff.ts`. 8-bit,
//! non-interlaced PNGs as a browser writes them; anything else gives `None`.
use crate::jsutil::js_round;
use flate2::{Compression, Decompress, FlushDecompress, Status};
use serde::{Deserialize, Serialize};
use std::io::Write;

/// A bigger picture is not decoded.
const MAX_PIXELS: u64 = 40_000_000;
/// No crop keeps or builds more than this.
const MAX_CROP_BYTES: u128 = 1 << 30;
const SIGNATURE: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

pub struct Bitmap {
    pub width: u32,
    pub height: u32,
    /// width × height × 4 bytes
    pub data: Vec<u8>,
}

fn be32(bytes: &[u8], at: usize) -> u32 {
    bytes.get(at..at + 4).and_then(|b| b.try_into().ok()).map_or(0, u32::from_be_bytes)
}

/// Node's "ascii" drops the high bit.
fn chunk_type(bytes: &[u8]) -> [u8; 4] {
    let mut out = [0; 4];
    for (to, from) in out.iter_mut().zip(bytes) {
        *to = from & 0x7f;
    }
    out
}

fn channels(color_type: u8) -> Option<usize> {
    match color_type {
        0 | 3 => Some(1),
        2 => Some(3),
        4 => Some(2),
        6 => Some(4),
        _ => None,
    }
}

fn chunks(png: &[u8]) -> impl Iterator<Item = ([u8; 4], &[u8])> {
    let mut at = 8u64;
    std::iter::from_fn(move || {
        if at + 12 > png.len() as u64 {
            return None;
        }
        let start = at as usize;
        let length = u64::from(be32(png, start));
        let kind = chunk_type(&png[start + 4..start + 8]);
        if &kind == b"IEND" {
            return None;
        }
        let end = (at + 8 + length).min(png.len() as u64) as usize;
        at += 12 + length;
        Some((kind, &png[start + 8..end]))
    })
}

/// Inflates a whole zlib stream, keeping at most `keep` bytes; also says how long it was.
fn inflate(input: &[u8], keep: usize) -> Option<(Vec<u8>, u128)> {
    let mut inflater = Decompress::new(true);
    let mut out = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let (read, written) = (inflater.total_in(), inflater.total_out());
        let status = inflater.decompress(input.get(read as usize..)?, &mut chunk, FlushDecompress::None).ok()?;
        let produced = (inflater.total_out() - written) as usize;
        let room = keep.saturating_sub(out.len());
        out.extend_from_slice(&chunk[..produced.min(room)]);
        match status {
            Status::StreamEnd => return Some((out, u128::from(inflater.total_out()))),
            _ if inflater.total_in() == read && produced == 0 => return None,
            _ => {}
        }
    }
}

/// Undoes the filter of one row (`row` is the filter byte and the line); `None` for an unknown filter. The filter is
/// matched once per row, so each loop is tight.
fn unfilter(row: &[u8], prev: &[u8], cur: &mut [u8], channels: usize) -> Option<()> {
    let (&filter, line) = row.split_first()?;
    let n = cur.len();
    // A row of no width has no filter to check (the TypeScript loop body never ran).
    if n == 0 {
        return Some(());
    }
    let (line, prev) = (line.get(..n)?, prev.get(..n)?);
    match filter {
        0 => cur.copy_from_slice(line),
        1 => {
            for i in 0..n {
                let a = if i >= channels { cur[i - channels] } else { 0 };
                cur[i] = line[i].wrapping_add(a);
            }
        }
        2 => {
            for ((to, &x), &b) in cur.iter_mut().zip(line).zip(prev) {
                *to = x.wrapping_add(b);
            }
        }
        3 => {
            for i in 0..n {
                let a = if i >= channels { cur[i - channels] } else { 0 };
                cur[i] = line[i].wrapping_add(((u16::from(a) + u16::from(prev[i])) >> 1) as u8);
            }
        }
        4 => {
            let first = channels.min(n);
            // Left of the first pixel is zero, so the predictor is the byte above.
            for i in 0..first {
                cur[i] = line[i].wrapping_add(prev[i]);
            }
            for i in first..n {
                let (a, b, c) = (i16::from(cur[i - channels]), i16::from(prev[i]), i16::from(prev[i - channels]));
                let (pa, pb, pc) = ((b - c).abs(), (a - c).abs(), (a + b - c - c).abs());
                let predicted = if pa <= pb && pa <= pc { a } else if pb <= pc { b } else { c };
                cur[i] = line[i].wrapping_add(predicted as u8);
            }
        }
        _ => return None,
    }
    Some(())
}

/// Row `y` of the inflated data, filter byte first.
fn line(raw: &[u8], y: usize, stride: usize) -> Option<&[u8]> {
    raw.get(y * (stride + 1)..(y + 1) * (stride + 1))
}

pub fn decode_png_bitmap(png: &[u8]) -> Option<Bitmap> {
    if png.len() < 33 || be32(png, 0) != 0x8950_4e47 || &chunk_type(&png[12..16]) != b"IHDR" {
        return None;
    }
    let (width, height) = (be32(png, 16), be32(png, 20));
    let (bit_depth, color_type) = (png[24], png[25]);
    let channels = channels(color_type)?;
    let pixels = u64::from(width) * u64::from(height);
    if bit_depth != 8 || png[28] != 0 || width < 1 || height < 1 || pixels > MAX_PIXELS {
        return None;
    }
    let (mut idat, mut palette, mut trns) = (Vec::new(), None, None);
    for (kind, data) in chunks(png) {
        match &kind {
            b"IDAT" => idat.extend_from_slice(data),
            b"PLTE" => palette = Some(data),
            b"tRNS" => trns = Some(data),
            _ => {}
        }
    }
    let (width_, height_) = (width as usize, height as usize);
    let stride = width_ * channels;
    let needed = (stride + 1) * height_;
    let (raw, total) = inflate(&idat, needed)?;
    if total < needed as u128 {
        return None;
    }
    let mut out = vec![0u8; width_ * height_ * 4];
    let mut prev = vec![0u8; stride];
    let mut cur = vec![0u8; stride];
    for (y, row) in out.chunks_exact_mut(width_ * 4).enumerate() {
        unfilter(line(&raw, y, stride)?, &prev, &mut cur, channels)?;
        match color_type {
            6 => row.copy_from_slice(&cur),
            2 => {
                for (to, from) in row.as_chunks_mut::<4>().0.iter_mut().zip(cur.as_chunks::<3>().0) {
                    to[..3].copy_from_slice(from);
                    to[3] = 255;
                }
            }
            0 => {
                for (to, &grey) in row.as_chunks_mut::<4>().0.iter_mut().zip(&cur) {
                    to.copy_from_slice(&[grey, grey, grey, 255]);
                }
            }
            4 => {
                for (to, from) in row.as_chunks_mut::<4>().0.iter_mut().zip(cur.as_chunks::<2>().0) {
                    to.copy_from_slice(&[from[0], from[0], from[0], from[1]]);
                }
            }
            _ => {
                let palette: &[u8] = palette?;
                for (to, &index) in row.as_chunks_mut::<4>().0.iter_mut().zip(&cur) {
                    let index = usize::from(index);
                    let colour = |k: usize| palette.get(index * 3 + k).copied().unwrap_or(0);
                    let alpha = trns.and_then(|t: &[u8]| t.get(index).copied()).unwrap_or(255);
                    to.copy_from_slice(&[colour(0), colour(1), colour(2), alpha]);
                }
            }
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    Some(Bitmap { width, height, data: out })
}

pub fn png_size(png: &[u8]) -> Option<(u32, u32)> {
    if png.len() < 33 || png[..8] != SIGNATURE || &chunk_type(&png[12..16]) != b"IHDR" {
        return None;
    }
    Some((be32(png, 16), be32(png, 20)))
}

fn push_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let mut crc = crc32fast::Hasher::new();
    crc.update(kind);
    crc.update(data);
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    out.extend_from_slice(&crc.finalize().to_be_bytes());
}

/// The rows `[top, top + height)` as a new PNG.
pub fn crop_png_rows(png: &[u8], top: f64, height: f64) -> Option<Vec<u8>> {
    let (w, h) = png_size(png)?;
    let (bit_depth, color_type, interlace) = (png[24], png[25], png[28]);
    let channels = channels(color_type)?;
    if bit_depth != 8 || interlace != 0 || !top.is_finite() || !height.is_finite() {
        return None;
    }
    let y0 = js_round(top).min(f64::from(h) - 1.0).max(0.0);
    let rows = js_round(height).min(f64::from(h) - y0).max(1.0);
    let (y0, rows) = (y0 as u128, rows as u128);
    let (mut keep_chunks, mut idat) = (Vec::new(), Vec::new());
    for (kind, data) in chunks(png) {
        match &kind {
            b"IDAT" => idat.extend_from_slice(data),
            b"PLTE" | b"tRNS" => push_chunk(&mut keep_chunks, &kind, data),
            _ => {}
        }
    }
    let stride = u128::from(w) * channels as u128;
    let window = (stride + 1) * (y0 + rows);
    if window > MAX_CROP_BYTES {
        return None;
    }
    let (raw, total) = inflate(&idat, window as usize)?;
    if total < (stride + 1) * u128::from(h) {
        return None;
    }
    let (stride, y0, rows) = (stride as usize, y0 as usize, rows as usize);
    let mut out = vec![0u8; (stride + 1) * rows];
    let mut prev = vec![0u8; stride];
    let mut cur = vec![0u8; stride];
    for y in 0..y0 + rows {
        unfilter(line(&raw, y, stride)?, &prev, &mut cur, channels)?;
        if y >= y0 {
            let target = (y - y0) * (stride + 1);
            out[target + 1..target + 1 + stride].copy_from_slice(&cur);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    let mut ihdr = [0u8; 13];
    ihdr[..4].copy_from_slice(&w.to_be_bytes());
    ihdr[4..8].copy_from_slice(&(rows as u32).to_be_bytes());
    ihdr[8] = 8;
    ihdr[9] = color_type;
    let mut deflate = flate2::write::ZlibEncoder::new(Vec::new(), Compression::new(6));
    deflate.write_all(&out).ok()?;
    let compressed = deflate.finish().ok()?;
    let mut picture = SIGNATURE.to_vec();
    push_chunk(&mut picture, b"IHDR", &ihdr);
    picture.extend_from_slice(&keep_chunks);
    push_chunk(&mut picture, b"IDAT", &compressed);
    push_chunk(&mut picture, b"IEND", &[]);
    Some(picture)
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ShotBox {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Size {
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotRegions {
    pub before: Vec<ShotBox>,
    pub after: Vec<ShotBox>,
    pub before_size: Size,
    pub after_size: Size,
}

const TOLERANCE: u32 = 24;
const BAND_GAP: usize = 24;
const MAX_BANDS: usize = 5;
const PAD: i64 = 6;

fn row(bitmap: &Bitmap, y: usize) -> &[u8] {
    let stride = bitmap.width as usize * 4;
    bitmap.data.get(y * stride..(y + 1) * stride).unwrap_or_default()
}

/// The first and last differing columns of two rows.
fn row_range(a: &Bitmap, ay: usize, b: &Bitmap, by: usize) -> Option<(usize, usize)> {
    let width = a.width.min(b.width) as usize;
    let (left, right) = (row(a, ay), row(b, by));
    let same_width = a.width == b.width;
    if same_width && left == right {
        return None;
    }
    let differs = |(p, q): (&[u8; 4], &[u8; 4])| u32::from(p[0].abs_diff(q[0])) + u32::from(p[1].abs_diff(q[1])) + u32::from(p[2].abs_diff(q[2])) > TOLERANCE;
    let pairs = || left.as_chunks::<4>().0.iter().zip(right.as_chunks::<4>().0);
    let first = pairs().position(differs);
    if !same_width {
        return Some((first.unwrap_or(width), (a.width.max(b.width) as usize).saturating_sub(1)));
    }
    let first = first?;
    let last = width - 1 - pairs().rev().position(differs).unwrap_or(0);
    Some((first, last))
}

fn pad_box(x: i64, y: i64, w: i64, h: i64, size: Size) -> ShotBox {
    let (px, py) = ((x - PAD).max(0), (y - PAD).max(0));
    ShotBox {
        x: px as f64,
        y: py as f64,
        w: (i64::from(size.w).min(x + w + PAD) - px) as f64,
        h: (i64::from(size.h).min(y + h + PAD) - py) as f64,
    }
}

pub fn diff_regions(before: &Bitmap, after: &Bitmap) -> ShotRegions {
    let before_size = Size { w: before.width, h: before.height };
    let after_size = Size { w: after.width, h: after.height };
    let mut regions = ShotRegions { before: Vec::new(), after: Vec::new(), before_size, after_size };
    let (bh, ah) = (before.height as usize, after.height as usize);
    let common = bh.min(ah);
    let mut top = 0;
    while top < common && row_range(before, top, after, top).is_none() {
        top += 1;
    }
    if top == common && bh == ah {
        return regions;
    }
    let mut bottom = 0;
    while bottom < common - top && row_range(before, bh - 1 - bottom, after, ah - 1 - bottom).is_none() {
        bottom += 1;
    }
    if bh == ah {
        // (y0, y1, x0, x1)
        let mut bands: Vec<(usize, usize, usize, usize)> = Vec::new();
        for y in top..bh - bottom {
            let Some((first, last)) = row_range(before, y, after, y) else { continue };
            match bands.last_mut() {
                Some(band) if y - band.1 <= BAND_GAP => {
                    band.1 = y;
                    band.2 = band.2.min(first);
                    band.3 = band.3.max(last);
                }
                _ => bands.push((y, y, first, last)),
            }
        }
        if bands.len() > MAX_BANDS {
            let x0 = bands.iter().map(|b| b.2).min().unwrap_or(0);
            let x1 = bands.iter().map(|b| b.3).max().unwrap_or(0);
            bands = vec![(bands[0].0, bands[bands.len() - 1].1, x0, x1)];
        }
        regions.before = bands
            .into_iter()
            .map(|(y0, y1, x0, x1)| pad_box(x0 as i64, y0 as i64, x1 as i64 - x0 as i64 + 1, (y1 - y0 + 1) as i64, after_size))
            .collect();
        regions.after = regions.before.clone();
        return regions;
    }
    // Different heights: one region, from the first changed row to the last one that differs from the end.
    let widest = i64::from(before.width.max(after.width));
    let tall = |h: usize| (h as i64 - bottom as i64 - top as i64).max(1);
    regions.before = vec![pad_box(0, top as i64, widest, tall(bh), before_size)];
    regions.after = vec![pad_box(0, top as i64, widest, tall(ah), after_size)];
    regions
}

/// One phone screen is about twice as tall as wide.
pub const SCREEN_ASPECT: f64 = 2.1;

/// Where a screen-sized window starts so the changed boxes are in it: `(top, height)`.
pub fn screen_window(w: f64, h: f64, boxes: &[ShotBox]) -> (f64, f64) {
    let height = h.min(js_round(w * SCREEN_ASPECT));
    let real: Vec<&ShotBox> = boxes.iter().filter(|b| b.h > 0.0 && b.w > 0.0 && b.y.is_finite()).collect();
    if real.is_empty() || height >= h {
        return (0.0, height);
    }
    let min_y = real.iter().map(|b| b.y).fold(f64::INFINITY, f64::min);
    let max_y = real.iter().map(|b| b.y + b.h).fold(f64::NEG_INFINITY, f64::max);
    let span = max_y - min_y;
    let top = if span >= height - 80.0 { min_y - 40.0 } else { (min_y + max_y) / 2.0 - height / 2.0 };
    (js_round(top).min(h - height).max(0.0), height)
}
