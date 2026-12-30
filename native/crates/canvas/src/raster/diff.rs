//! The picture diff of the fidelity report, and box-filtered thumbnails.
use super::{MAX_PIXELS, Raster, RasterError, err};
use crate::js;
use std::borrow::Cow;

#[derive(Clone, Debug, PartialEq)]
pub struct RasterDiff {
    /// Share of pixels that match, 0..1 (the part only one picture covers counts as different).
    pub matched: f64,
    pub size_mismatch: bool,
    pub width: u32,
    pub height: u32,
    /// Red where they differ, the first picture faded elsewhere.
    pub diff: Raster,
}

/// Two pictures of allowed sizes but far different shapes would need more than this (TypeScript fails to allocate).
const MAX_DIFF_PIXELS: u64 = MAX_PIXELS * 4;

/// The top left `w` x `h` part, alpha flattened on white: what a render looks like on a page.
fn flat(r: &Raster, pixels: &[u8], w: usize, h: usize) -> Vec<[f32; 3]> {
    let stride = r.width as usize * 4;
    let mut out = Vec::with_capacity(w * h);
    for y in 0..h {
        for p in pixels[y * stride..y * stride + w * 4].as_chunks::<4>().0 {
            let a = f64::from(p[3]) / 255.0;
            out.push(std::array::from_fn(|c| (f64::from(p[c]) * a + 255.0 * (1.0 - a)) as f32));
        }
    }
    out
}

fn mean(values: &[[f32; 3]]) -> [f32; 3] {
    let n = values.len() as f64;
    std::array::from_fn(|c| (values.iter().fold(0.0, |s, v| s + f64::from(v[c])) / n) as f32)
}

/// A 3 x 3 mean (horizontal then vertical pass), so one pixel of anti-aliasing noise does not count.
fn blur3(mut src: Vec<[f32; 3]>, w: usize, h: usize) -> Vec<[f32; 3]> {
    if w == 0 || h == 0 {
        return src;
    }
    let mut tmp = vec![[0f32; 3]; w * h];
    for (from, to) in src.chunks_exact(w).zip(tmp.chunks_exact_mut(w)) {
        for (x, v) in to.iter_mut().enumerate() {
            *v = mean(&from[x.saturating_sub(1)..(x + 2).min(w)]);
        }
    }
    for y in 0..h {
        let rows = y.saturating_sub(1)..(y + 2).min(h);
        let n = rows.len() as f64;
        for x in 0..w {
            src[y * w + x] = std::array::from_fn(|c| (rows.clone().fold(0.0, |s, yy| s + f64::from(tmp[yy * w + x][c])) / n) as f32);
        }
    }
    src
}

pub fn diff_rasters(a: &Raster, b: &Raster, threshold: f64) -> Result<RasterDiff, RasterError> {
    let (pa, pb) = (a.pixels()?, b.pixels()?);
    let (width, height) = (a.width.max(b.width), a.height.max(b.height));
    if u64::from(width) * u64::from(height) > MAX_DIFF_PIXELS {
        return Err(err("PNG size is not supported"));
    }
    let (w, h) = (width as usize, height as usize);
    let (ow, oh) = (a.width.min(b.width) as usize, a.height.min(b.height) as usize);
    let fa = blur3(flat(a, pa, ow, oh), ow, oh);
    let fb = blur3(flat(b, pb, ow, oh), ow, oh);
    let mut diff = Vec::new();
    diff.try_reserve_exact(w * h * 4).map_err(|_| err("PNG size is not supported"))?;
    let lim = threshold * 255.0;
    let mut bad = 0u64;
    for y in 0..h {
        for x in 0..w {
            if x >= ow || y >= oh {
                diff.extend_from_slice(&[255, 0, 0, 255]);
                bad += 1;
                continue;
            }
            let (va, vb) = (fa[y * ow + x], fb[y * ow + x]);
            if (0..3).any(|c| (f64::from(va[c]) - f64::from(vb[c])).abs() > lim) {
                diff.extend_from_slice(&[255, 40, 60, 255]);
                bad += 1;
            } else {
                let g = (f64::from(va[0]) + f64::from(va[1]) + f64::from(va[2])) / 3.0;
                let v = js::round(255.0 - (255.0 - g) * 0.35) as u8;
                diff.extend_from_slice(&[v, v, v, 255]);
            }
        }
    }
    Ok(RasterDiff {
        matched: 1.0 - bad as f64 / (u64::from(width) * u64::from(height)) as f64,
        size_mismatch: a.width != b.width || a.height != b.height,
        width,
        height,
        diff: Raster { width, height, data: diff },
    })
}

/// Box-filtered thumbnail no larger than `max` on its long side (never scaled up). TypeScript's default `max` is 320.
pub fn thumbnail(r: &Raster, max: u32) -> Result<Cow<'_, Raster>, RasterError> {
    let pixels = r.pixels()?;
    let k = f64::from(r.width.max(r.height)) / f64::from(max.max(1));
    if k <= 1.0 {
        return Ok(Cow::Borrowed(r));
    }
    let size = |v: u32| js::max(1.0, js::round(f64::from(v) / k)) as u32;
    let (w, h) = (size(r.width), size(r.height));
    // a side of zero has no pixels to average
    if r.width == 0 || r.height == 0 {
        return Ok(Cow::Owned(Raster { width: w, height: h, data: vec![0; w as usize * h as usize * 4] }));
    }
    let span = |i: u32, side: u32| {
        let from = (f64::from(i) * k).floor() as usize;
        let to = js::min(f64::from(side), (f64::from(i + 1) * k).floor()) as usize;
        from..to.max(from + 1).min(side as usize)
    };
    let columns: Vec<_> = (0..w).map(|x| span(x, r.width)).collect();
    let mut data = Vec::with_capacity(w as usize * h as usize * 4);
    let stride = r.width as usize * 4;
    for y in 0..h {
        let rows = span(y, r.height);
        for cols in &columns {
            let mut sum = [0u64; 4];
            for yy in rows.clone() {
                for p in pixels[yy * stride + cols.start * 4..yy * stride + cols.end * 4].as_chunks::<4>().0 {
                    for c in 0..4 {
                        sum[c] += u64::from(p[c]);
                    }
                }
            }
            let n = (rows.len() * cols.len()) as f64;
            data.extend(sum.map(|s| js::round(s as f64 / n) as u8));
        }
    }
    Ok(Cow::Owned(Raster { width: w, height: h, data }))
}
