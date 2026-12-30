use serde::Serialize;

use crate::js;

/// Longest line of an edge label, in characters; a longer text stands in two lines.
const LABEL_LINE: usize = 22;

#[derive(Clone, Debug, Serialize)]
pub struct LabelBox {
    /// With the line break in it.
    pub text: String,
    pub w: f64,
    pub h: f64,
}

/// The lines an edge label is drawn in: what the caller measures before [`label_box`].
pub fn label_lines(text: &str) -> Vec<String> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let len = units.len();
    let lines = if len > LABEL_LINE {
        let middle = len as f64 / 2.0;
        // the space nearest to the middle, the first of two as near
        let cut = (0..len)
            .filter(|&i| units[i] == u16::from(b' '))
            .min_by(|&a, &b| js::by_number((a as f64 - middle).abs(), (b as f64 - middle).abs()));
        match cut {
            Some(cut) if cut > 0 => vec![(0, cut), (cut + 1, len)],
            _ => vec![(0, LABEL_LINE), (LABEL_LINE, len)],
        }
    } else {
        vec![(0, len)]
    };
    lines
        .into_iter()
        .map(|(from, to)| {
            if to - from > LABEL_LINE + 4 {
                format!("{}…", js::slice(&units, from, from + LABEL_LINE + 3))
            } else {
                js::slice(&units, from, to)
            }
        })
        .collect()
}

/// The box of an edge label (11 px text). `width` gives the measured width of a line in px; where it has none (or not
/// above zero) the width is estimated from the length.
pub fn label_box(text: &str, width: impl Fn(&str) -> Option<f64>) -> LabelBox {
    let lines = label_lines(text);
    let widest = js::max_of(lines.iter().map(|line| match width(line) {
        Some(w) if w > 0.0 => w,
        _ => gora_jsval::js_len(line) as f64 * 6.2,
    }));
    LabelBox { w: (widest + 16.0).ceil(), h: 4.0 + 14.0 * lines.len() as f64, text: lines.join("\n") }
}
