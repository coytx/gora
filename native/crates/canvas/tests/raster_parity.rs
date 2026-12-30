//! Parity of `raster` with `png-raster.ts`: tests/raster_golden.ts writes the cases.
#![cfg(feature = "native")]
use gora_canvas::raster::{MAX_PIXELS, Raster, decode_png, diff_rasters, encode_png, thumbnail};
use serde_json::Value;
use sha1::{Digest, Sha1};
use std::io::{BufRead, Read};

const CASES: &str = "/golden/canvas-render/raster.jsonl";

fn sha(b: &[u8]) -> String {
    Sha1::digest(b).iter().map(|b| format!("{b:02x}")).collect()
}

fn base64_decode(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0);
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => continue,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}

fn bytes(src: &Value) -> Vec<u8> {
    match src.get("file").and_then(Value::as_str) {
        Some(file) => std::fs::read(file).expect("a picture of the real project"),
        None => base64_decode(src["b64"].as_str().expect("b64")),
    }
}

#[test]
fn parity_with_typescript() {
    let Ok(file) = std::fs::File::open(CASES) else {
        eprintln!("skipped: {CASES} is not there");
        return;
    };
    let (mut total, mut differ) = (0, Vec::new());
    let (mut written, mut same_bytes, mut ts_size, mut rust_size) = (0, 0, 0u64, 0u64);
    for (i, line) in std::io::BufReader::new(file).lines().enumerate() {
        let c: Value = serde_json::from_str(&line.expect("a line")).expect("JSON");
        total += 1;
        let mut check = |what: &str, same: bool, detail: String| {
            if !same {
                differ.push(format!("case {i} {what}: {detail}"));
            }
        };
        if c["k"] == "decode" {
            match (c["error"].as_str(), decode_png(&bytes(&c["src"]))) {
                (Some(want), Err(e)) => check("error", want == e.0, format!("ts {want:?} rust {:?}", e.0)),
                (Some(want), Ok(_)) => check("error", false, format!("ts refused with {want:?}, rust decoded")),
                (None, Err(e)) => check("decode", false, format!("rust refused: {e}")),
                (None, Ok(r)) => {
                    check("pixels", c["w"] == r.width && c["h"] == r.height && c["sha"] == sha(&r.data), format!("{}x{}", r.width, r.height));
                    let encoded = encode_png(&r).expect("encode");
                    let want = &c["encoded"];
                    let len = u32::from_be_bytes(encoded[33..37].try_into().expect("length")) as usize;
                    let mut rows = Vec::new();
                    flate2::read::ZlibDecoder::new(&encoded[41..41 + len]).read_to_end(&mut rows).expect("IDAT");
                    check("written file", want["head"] == sha(&encoded[..33]) && want["rows"] == sha(&rows) && want["tail"] == sha(&encoded[45 + len..]), String::new());
                    written += 1;
                    same_bytes += usize::from(want["bytes"] == sha(&encoded));
                    ts_size += want["size"].as_u64().unwrap_or(0);
                    rust_size += encoded.len() as u64;
                    for t in c["thumbs"].as_array().expect("thumbs") {
                        let got = thumbnail(&r, t[0].as_u64().expect("max") as u32).expect("thumbnail");
                        check("thumbnail", t[1] == got.width && t[2] == got.height && t[3] == sha(&got.data), format!("max {}", t[0]));
                    }
                }
            }
        } else {
            let (a, b) = (decode_png(&bytes(&c["a"])).expect("a"), decode_png(&bytes(&c["b"])).expect("b"));
            let d = diff_rasters(&a, &b, c["threshold"].as_f64().unwrap_or(0.1)).expect("diff");
            let same = c["match"].as_f64().map(f64::to_bits) == Some(d.matched.to_bits()) && c["sizeMismatch"] == d.size_mismatch && c["width"] == d.width && c["height"] == d.height;
            check("diff", same && c["sha"] == sha(&d.diff.data), format!("match ts {} rust {}", c["match"], d.matched));
        }
    }
    eprintln!("compared {total} raster cases, {} differ", differ.len());
    eprintln!("written files: {written}, byte identical to Node {same_bytes}; total size TypeScript {ts_size}, Rust {rust_size}");
    for d in differ.iter().take(12) {
        eprintln!("{d}");
    }
    assert!(differ.is_empty());
}

#[test]
fn a_bomb_is_refused() {
    // 2 x 2 by the header, 50 MB by the data
    let r = Raster { width: 1, height: 1, data: vec![0; 4] };
    let big = Raster { width: 5_000, height: 2_500, data: vec![0; 5_000 * 2_500 * 4] };
    let mut png = encode_png(&big).expect("encode");
    png[16..20].copy_from_slice(&2u32.to_be_bytes());
    png[20..24].copy_from_slice(&2u32.to_be_bytes());
    assert_eq!(decode_png(&png).expect_err("too much data").0, "Cannot create a Buffer larger than 18 bytes");
    assert!(u64::from(big.width) * u64::from(big.height) <= MAX_PIXELS);
    assert!(encode_png(&Raster { width: 2, height: 2, data: vec![0; 15] }).is_err());
    assert!(thumbnail(&r, 320).is_ok());
    let wide = Raster { width: 40_000_000, height: 0, data: Vec::new() };
    let tall = Raster { width: 0, height: 40_000_000, data: Vec::new() };
    assert!(diff_rasters(&wide, &tall, 0.1).is_err());
}

#[test]
fn hostile_bytes_never_panic() {
    let good = encode_png(&Raster { width: 9, height: 7, data: (0..252).map(|i| (i * 7) as u8).collect() }).expect("encode");
    for len in 0..=good.len() {
        let _ = decode_png(&good[..len]);
    }
    for at in 0..good.len() {
        for v in [0, 1, 0x7f, 0xff] {
            let mut bad = good.clone();
            bad[at] = v;
            let _ = decode_png(&bad);
        }
    }
}
