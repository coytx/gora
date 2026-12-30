//! The PNG file format.
use super::{MAX_PIXELS, Raster, RasterError, err};
use flate2::{Compression, Decompress, FlushDecompress, Status, write::ZlibEncoder};
use std::io::Write;

const SIGNATURE: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];

fn chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) -> Result<(), RasterError> {
    let len = u32::try_from(data.len()).map_err(|_| err("PNG size is not supported"))?;
    out.extend_from_slice(&len.to_be_bytes());
    let mut crc = flate2::Crc::new();
    crc.update(kind);
    crc.update(data);
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    out.extend_from_slice(&crc.sum().to_be_bytes());
    Ok(())
}

pub fn encode_png(r: &Raster) -> Result<Vec<u8>, RasterError> {
    let pixels = r.pixels()?;
    let mut head = [0u8; 13];
    head[..4].copy_from_slice(&r.width.to_be_bytes());
    head[4..8].copy_from_slice(&r.height.to_be_bytes());
    head[8] = 8;
    head[9] = 6;
    let stride = r.width as usize * 4;
    let mut rows = Vec::new();
    rows.try_reserve_exact(pixels.len() + r.height as usize).map_err(|_| err("PNG size is not supported"))?;
    for y in 0..r.height as usize {
        rows.push(0);
        rows.extend_from_slice(&pixels[y * stride..(y + 1) * stride]);
    }
    let fail = |e: std::io::Error| err(e.to_string());
    let mut z = ZlibEncoder::new(Vec::new(), Compression::default());
    z.write_all(&rows).map_err(fail)?;
    let idat = z.finish().map_err(fail)?;
    let mut out = SIGNATURE.to_vec();
    chunk(&mut out, b"IHDR", &head)?;
    chunk(&mut out, b"IDAT", &idat)?;
    chunk(&mut out, b"IEND", &[])?;
    Ok(out)
}

fn be32(data: &[u8], at: usize) -> Option<u32> {
    data.get(at..at.checked_add(4)?).and_then(|b| b.try_into().ok()).map(u32::from_be_bytes)
}

/// `Buffer.readUInt32BE` with the message Node throws.
fn read32(data: &[u8], at: usize) -> Result<u32, RasterError> {
    be32(data, at).ok_or_else(|| match data.len().checked_sub(4) {
        Some(max) => err(format!("The value of \"offset\" is out of range. It must be >= 0 and <= {max}. Received {at}")),
        None => err("Attempt to access memory outside buffer bounds"),
    })
}

/// `inflateSync(input, { maxOutputLength })`
fn inflate(input: &[u8], max: usize) -> Result<Vec<u8>, RasterError> {
    // Node hands zlib 16 KB at a time and checks the length after each: an error inside that chunk wins over the limit
    const CHUNK: usize = 16 * 1024;
    let mut z = Decompress::new(true);
    let mut out: Vec<u8> = Vec::new();
    let too_large = || err(format!("Cannot create a Buffer larger than {max} bytes"));
    loop {
        // grows with what comes out, so a header that promises much costs nothing
        let len = out.len();
        out.try_reserve(CHUNK).map_err(|_| too_large())?;
        out.resize(len + CHUNK, 0);
        let (before_in, before_out) = (z.total_in(), z.total_out());
        let rest = input.get(before_in as usize..).unwrap_or_default();
        let status = z.decompress(rest, &mut out[len..], FlushDecompress::None).map_err(|e| {
            if e.needs_dictionary().is_some() { err("Missing dictionary") } else { err(e.message().unwrap_or("invalid compressed data")) }
        })?;
        let produced = (z.total_out() - before_out) as usize;
        out.truncate(len + produced);
        if out.len() > max {
            return Err(too_large());
        }
        if status == Status::StreamEnd {
            return Ok(out);
        }
        if z.total_in() == before_in && produced == 0 {
            return Err(err("unexpected end of file"));
        }
    }
}

fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let p = i16::from(a) + i16::from(b) - i16::from(c);
    let (pa, pb, pc) = ((p - i16::from(a)).abs(), (p - i16::from(b)).abs(), (p - i16::from(c)).abs());
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

/// Undoes the filter of one row in place. `line` may be shorter than the row when the data ends early.
fn unfilter(filter: Option<u8>, line: &mut [u8], prev: &[u8], bpp: usize) {
    let n = line.len();
    let up = |i: usize| prev.get(i).copied().unwrap_or(0);
    match filter {
        Some(1) => {
            for i in bpp..n {
                line[i] = line[i].wrapping_add(line[i - bpp]);
            }
        }
        Some(2) => {
            for (v, &b) in line.iter_mut().zip(prev) {
                *v = v.wrapping_add(b);
            }
        }
        Some(3) => {
            for i in 0..n {
                let a = if i >= bpp { line[i - bpp] } else { 0 };
                line[i] = line[i].wrapping_add(((u16::from(a) + u16::from(up(i))) >> 1) as u8);
            }
        }
        Some(4) => {
            for i in 0..n {
                let (a, c) = if i >= bpp { (line[i - bpp], up(i - bpp)) } else { (0, 0) };
                line[i] = line[i].wrapping_add(paeth(a, up(i), c));
            }
        }
        _ => {}
    }
}

pub fn decode_png(buf: &[u8]) -> Result<Raster, RasterError> {
    if buf.len() < 33 || be32(buf, 0) != Some(0x8950_4e47) {
        return Err(err("not a PNG"));
    }
    let mut pos = 8usize;
    let (mut width, mut height, mut depth, mut color) = (0u32, 0u32, 0u8, 0u8);
    let mut palette: &[u8] = &[];
    let mut trns: &[u8] = &[];
    let mut idat = Vec::new();
    while pos.checked_add(12).is_some_and(|end| end <= buf.len()) {
        let len = read32(buf, pos)? as usize;
        // Node's "ascii" drops the high bit
        let kind: [u8; 4] = std::array::from_fn(|i| buf[pos + 4 + i] & 0x7f);
        let start = pos + 8;
        let data = &buf[start..start.saturating_add(len).min(buf.len())];
        match &kind {
            b"IHDR" => {
                width = read32(data, 0)?;
                height = read32(data, 4)?;
                depth = data.get(8).copied().unwrap_or(0);
                color = data.get(9).copied().unwrap_or(0);
                if data.get(12) != Some(&0) {
                    return Err(err("interlaced PNG"));
                }
            }
            b"PLTE" => palette = data,
            b"tRNS" => trns = data,
            b"IDAT" => idat.extend_from_slice(data),
            _ => {}
        }
        pos = pos.saturating_add(12).saturating_add(len);
    }
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(err("PNG size is not supported"));
    }
    if depth != 8 || !matches!(color, 0 | 2 | 3 | 4 | 6) {
        return Err(err(format!("unsupported PNG: depth {depth} colour {color}")));
    }
    let bpp = match color {
        6 => 4,
        2 => 3,
        4 => 2,
        _ => 1,
    };
    let (width_n, height_n) = (width as usize, height as usize);
    let stride = width_n * bpp;
    let mut raw = inflate(&idat, (stride + 1) * height_n)?;
    let mut out = Vec::new();
    out.try_reserve_exact(width_n * height_n * 4).map_err(|_| err("PNG size is not supported"))?;
    out.resize(width_n * height_n * 4, 0);
    let zeros = vec![0u8; stride];
    let mut prev: std::ops::Range<usize> = 0..0;
    for (y, row) in out.chunks_exact_mut(width_n * 4).enumerate() {
        let at = y * (stride + 1);
        let filter = raw.get(at).copied();
        let line_at = (at + 1).min(raw.len())..(at + 1 + stride).min(raw.len());
        let (done, rest) = raw.split_at_mut(line_at.start);
        let line = &mut rest[..line_at.len()];
        unfilter(filter, line, if y == 0 { &zeros } else { &done[prev.clone()] }, bpp);
        prev = line_at;
        let line: &[u8] = line;
        match color {
            6 => row[..line.len()].copy_from_slice(line),
            2 => {
                for (x, px) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                    let v = |c: usize| line.get(x * 3 + c).copied().unwrap_or(0);
                    *px = [v(0), v(1), v(2), 255];
                }
            }
            0 => {
                for (x, px) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                    let v = line.get(x).copied().unwrap_or(0);
                    *px = [v, v, v, 255];
                }
            }
            4 => {
                for (x, px) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                    let v = line.get(x * 2).copied().unwrap_or(0);
                    *px = [v, v, v, line.get(x * 2 + 1).copied().unwrap_or(0)];
                }
            }
            _ => {
                for (x, px) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                    let Some(&i) = line.get(x) else {
                        *px = [0, 0, 0, 255];
                        continue;
                    };
                    let i = usize::from(i);
                    let entry = |c: usize| palette.get(i * 3 + c).copied().unwrap_or(0);
                    *px = [entry(0), entry(1), entry(2), trns.get(i).copied().unwrap_or(255)];
                }
            }
        }
    }
    Ok(Raster { width, height, data: out })
}
