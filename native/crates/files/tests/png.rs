//! The PNG helpers: the important tests of `png-bitmap.test.ts` / `shot-diff.test.ts` and parity with dumps of the
//! original code (`golden-png.ts`, /golden/files/png.json).
use gora_files::hash::sha256_hex;
use gora_files::png::{Bitmap, ShotBox, crop_png_rows, decode_png_bitmap, diff_regions, png_size, screen_window};
use serde_json::{Value, json};

fn page(width: u32, height: u32, blocks: &[(u32, u32, u32, u32, u8)]) -> Bitmap {
    let mut data = vec![255u8; (width * height * 4) as usize];
    for &(x, y, w, h, colour) in blocks {
        for y in y..y + h {
            for x in x..x + w {
                let i = ((y * width + x) * 4) as usize;
                data[i..i + 3].fill(colour);
            }
        }
    }
    Bitmap { width, height, data }
}

#[test]
fn outlines_changed_places() {
    let same = page(40, 100, &[(0, 10, 40, 10, 0)]);
    assert!(diff_regions(&same, &page(40, 100, &[(0, 10, 40, 10, 0)])).after.is_empty());

    let changed = diff_regions(&page(40, 200, &[]), &page(40, 200, &[(10, 80, 20, 20, 0)]));
    assert_eq!(changed.after.len(), 1);
    let b = changed.after[0];
    assert!(b.y <= 80.0 && b.y + b.h >= 100.0 && b.x <= 10.0 && b.x + b.w >= 30.0);

    let apart = diff_regions(&page(40, 300, &[]), &page(40, 300, &[(0, 20, 40, 10, 0), (0, 250, 40, 10, 0)]));
    assert_eq!(apart.after.len(), 2);

    let added = diff_regions(&page(40, 100, &[(0, 90, 40, 10, 100)]), &page(40, 160, &[(0, 40, 40, 60, 0), (0, 150, 40, 10, 100)]));
    assert_eq!(added.after.len(), 1);
    assert!(added.after[0].y + added.after[0].h < 150.0);
}

#[test]
fn hostile_pictures_give_none() {
    for input in [&b""[..], b"not a png", &[0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, b'I', b'H', b'D', b'R', 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 8, 6, 0, 0, 0, 0, 0, 0, 0]] {
        assert!(decode_png_bitmap(input).is_none());
        assert!(crop_png_rows(input, 0.0, 10.0).is_none());
    }
}

#[test]
fn a_screen_window_holds_the_boxes() {
    assert_eq!(screen_window(390.0, 2400.0, &[]), (0.0, 819.0));
    let at = [ShotBox { x: 0.0, y: 1500.0, w: 100.0, h: 40.0 }];
    let (top, height) = screen_window(390.0, 2400.0, &at);
    assert!(top <= 1500.0 && top + height >= 1540.0);
    assert_eq!(screen_window(390.0, 500.0, &at), (0.0, 500.0));
}

// ---- parity -------------------------------------------------------------------

fn base64(text: &str) -> Vec<u8> {
    let mut out = Vec::new();
    let (mut bits, mut count) = (0u32, 0);
    for byte in text.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(value);
        count += 6;
        if count >= 8 {
            count -= 8;
            out.push((bits >> count) as u8);
        }
    }
    out
}

/// Numbers as doubles, the only kind the other side has.
fn floats(value: Value) -> Value {
    match value {
        Value::Number(n) => json!(n.as_f64()),
        Value::Array(items) => Value::Array(items.into_iter().map(floats).collect()),
        Value::Object(fields) => Value::Object(fields.into_iter().map(|(k, v)| (k, floats(v))).collect()),
        other => other,
    }
}

fn decoded(png: &[u8]) -> Value {
    match decode_png_bitmap(png) {
        Some(b) => json!([b.width, b.height, sha256_hex(&b.data)]),
        None => Value::Null,
    }
}

#[derive(Default)]
struct Tally {
    compared: usize,
    differ: Vec<String>,
}

impl Tally {
    fn check(&mut self, what: impl FnOnce() -> String, ours: Value, theirs: &Value) {
        self.compared += 1;
        if floats(ours.clone()) != floats(theirs.clone()) {
            self.differ.push(format!("{}: rust {ours} ts {theirs}", what()));
        }
    }
}

/// Crops: the written bytes (deflate output) are counted apart from the pixels they hold.
fn crops(t: &mut Tally, bytes: &mut Tally, name: &str, png: &[u8], cases: &Value) {
    for case in cases.as_array().into_iter().flatten() {
        let out = crop_png_rows(png, case["top"].as_f64().unwrap(), case["height"].as_f64().unwrap());
        let what = format!("{name} crop {} {}", case["top"], case["height"]);
        let pixels = out.as_deref().map_or(Value::Null, decoded);
        t.check(|| what.clone(), pixels, &case["pixels"]);
        t.check(|| format!("{what} made"), json!(out.is_some()), &json!(!case["bytes"].is_null()));
        bytes.check(|| what, out.map_or(Value::Null, |o| json!(sha256_hex(&o))), &case["bytes"]);
    }
}

#[test]
fn matches_the_typescript() {
    let Ok(text) = std::fs::read("/golden/files/png.json") else {
        eprintln!("skipped: /golden/files/png.json is absent");
        return;
    };
    let g: Value = serde_json::from_slice(&text).unwrap();
    let (mut t, mut bytes) = (Tally::default(), Tally::default());
    let size = |png: &[u8]| png_size(png).map_or(Value::Null, |(w, h)| json!({ "w": w, "h": h }));
    for case in g["synthetic"].as_array().unwrap() {
        let png = base64(case["png"].as_str().unwrap());
        let name = case["spec"].to_string();
        t.check(|| format!("{name} size"), size(&png), &case["size"]);
        t.check(|| format!("{name} pixels"), decoded(&png), &case["bitmap"]);
        crops(&mut t, &mut bytes, &name, &png, &case["crops"]);
    }
    let synthetic = t.compared;
    let read = |path: &Value| std::fs::read(path.as_str().unwrap()).unwrap();
    let mut real = 0;
    if std::path::Path::new("/data/sample-design").is_dir() {
        for case in g["real"].as_array().unwrap() {
            let png = read(&case["path"]);
            let name = case["path"].as_str().unwrap();
            t.check(|| format!("{name} size"), size(&png), &case["size"]);
            t.check(|| format!("{name} pixels"), decoded(&png), &case["bitmap"]);
            crops(&mut t, &mut bytes, name, &png, &case["crops"]);
            real += 1;
        }
        let bitmap = |path: &Value| decode_png_bitmap(&read(path)).unwrap();
        for case in g["pairs"].as_array().unwrap() {
            let (before, after) = (bitmap(&case["before"]), bitmap(&case["after"]));
            let regions = diff_regions(&before, &after);
            let (top, height) = screen_window(f64::from(after.width), f64::from(after.height), &regions.after);
            t.check(|| format!("regions {} {}", case["before"], case["after"]), serde_json::to_value(&regions).unwrap(), &case["regions"]);
            t.check(|| format!("window {}", case["after"]), json!({ "top": top, "height": height }), &case["window"]);
        }
        for case in g["edits"].as_array().unwrap() {
            let before = bitmap(&case["path"]);
            let mut data = before.data.clone();
            for k in case["blocks"].as_array().unwrap() {
                let at = |key: &str| k[key].as_u64().unwrap() as usize;
                let (width, height) = (before.width as usize, before.height as usize);
                for y in at("y")..height.min(at("y") + at("h")) {
                    for x in at("x")..width.min(at("x") + at("w")) {
                        data[(y * width + x) * 4] ^= 0x80;
                    }
                }
            }
            let after = Bitmap { width: before.width, height: before.height, data };
            let regions = diff_regions(&before, &after);
            let (top, height) = screen_window(f64::from(after.width), f64::from(after.height), &regions.after);
            t.check(|| format!("edit regions {}", case["path"]), serde_json::to_value(&regions).unwrap(), &case["regions"]);
            t.check(|| format!("edit window {}", case["path"]), json!({ "top": top, "height": height }), &case["window"]);
        }
    }
    eprintln!(
        "parity png: {} compared ({synthetic} synthetic, {real} of {} real pictures, {} pairs, {} edits), {} differ; crop bytes {} compared, {} differ",
        t.compared,
        g["total"],
        g["pairs"].as_array().map_or(0, Vec::len),
        g["edits"].as_array().map_or(0, Vec::len),
        t.differ.len(),
        bytes.compared,
        bytes.differ.len()
    );
    for line in bytes.differ.iter().take(3) {
        eprintln!("crop bytes differ: {}", line.chars().take(300).collect::<String>());
    }
    assert!(t.differ.is_empty(), "{}", t.differ.iter().take(10).map(|l| l.chars().take(500).collect::<String>()).collect::<Vec<_>>().join("\n"));
}
