//! `presentations/fonts.ts`: the embedded Geist and PT Sans (with the DejaVu symbols) as `@font-face` rules with the bytes inside.
//! The editor and the server picture both embed exactly [`canvas_font_css`]. Licences are in `assets/fonts/`.
use base64::Engine;
use std::fmt::Write;
use std::sync::LazyLock;

const CYRILLIC: &str = "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116";
const RUBLE: &str = "U+20BD";
const SYMBOLS: &str = "U+2190-2193,U+2605,U+2713";
const LATIN: &str = "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2212,U+2215,U+FEFF,U+FFFD";
const GEIST_LATIN: &str = "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";
const GEIST_CYRILLIC_EXT: &str = "U+0460-052F,U+1C80-1C8A,U+20B4,U+2DE0-2DFF,U+A640-A69F,U+FE2E-FE2F";

macro_rules! font {
    ($name:literal) => {
        include_bytes!(concat!("../assets/fonts/", $name, ".woff2")).as_slice()
    };
}

fn face(out: &mut String, family: &str, weight: &str, bytes: &[u8], range: &str) {
    let _ = write!(out, "@font-face{{font-family:'{family}';font-style:normal;font-weight:{weight};font-display:block;src:url(data:font/woff2;base64,");
    base64::engine::general_purpose::STANDARD.encode_string(bytes, out);
    let _ = write!(out, ") format('woff2');unicode-range:{range}}}");
}

static PRESENTATION: LazyLock<String> = LazyLock::new(|| {
    let faces = [
        ("400", font!("pt-sans-cyrillic-400-normal"), CYRILLIC),
        ("700", font!("pt-sans-cyrillic-700-normal"), CYRILLIC),
        ("400", font!("pt-sans-latin-400-normal"), LATIN),
        ("700", font!("pt-sans-latin-700-normal"), LATIN),
        ("400", font!("pt-sans-ruble-400-normal"), RUBLE),
        ("700", font!("pt-sans-ruble-700-normal"), RUBLE),
        ("400", font!("symbols-400-normal"), SYMBOLS),
        ("700", font!("symbols-700-normal"), SYMBOLS),
    ];
    let mut css = String::new();
    for (weight, bytes, range) in faces {
        face(&mut css, "PT Sans", weight, bytes, range);
    }
    css
});

static GEIST: LazyLock<String> = LazyLock::new(|| {
    let mut css = String::new();
    for (bytes, range) in [(font!("geist-latin"), GEIST_LATIN), (font!("geist-cyrillic"), CYRILLIC), (font!("geist-cyrillic-ext"), GEIST_CYRILLIC_EXT)] {
        face(&mut css, "Geist", "100 900", bytes, range);
    }
    css
});

static CANVAS: LazyLock<String> = LazyLock::new(|| format!("{}{}", geist_font_css(), presentation_font_css()));

/// PT Sans, for the preview and PDF pages.
pub fn presentation_font_css() -> &'static str {
    &PRESENTATION
}

/// Geist, one variable file per subset.
pub fn geist_font_css() -> &'static str {
    &GEIST
}

/// The fonts of the canvas: Geist, then PT Sans for what Geist has no glyph for.
pub fn canvas_font_css() -> &'static str {
    &CANVAS
}
