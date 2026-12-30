//! The font families the boards draw text in (the download from Google Fonts is the host's).
use crate::js;
use crate::model::*;
use indexmap::{IndexMap, IndexSet};
use std::borrow::Borrow;

#[derive(Clone, Debug, PartialEq)]
pub struct FontUse {
    pub family: String,
    pub weights: Vec<f64>,
    pub italic: bool,
}

/// The families of the text nodes, with the weights and whether italics are used (a family with no weight is 400).
pub fn collect_font_usage<B: Borrow<Board>>(boards: &[B]) -> Vec<FontUse> {
    let mut by: IndexMap<&str, (IndexSet<i64>, bool)> = IndexMap::new();
    for board in boards {
        for n in &board.borrow().nodes {
            if n.node_type != NodeType::Text {
                continue;
            }
            let base = n.style.as_deref();
            let own = base.map(|s| (s.font_family.as_deref(), s.font_weight, s.italic));
            let overrides = n.style_override_table.iter().flat_map(|t| {
                let mut entries: Vec<_> = t.iter().collect();
                entries.sort_by_key(|(k, _)| if crate::json::is_index(k) { k.parse::<u64>().unwrap_or(u64::MAX) } else { u64::MAX });
                entries.into_iter().map(|(_, s)| {
                    Some((s.font_family.as_deref().or_else(|| base?.font_family.as_deref()), s.font_weight.or_else(|| base?.font_weight), s.italic.or_else(|| base?.italic)))
                })
            });
            for (family, weight, italic) in std::iter::once(own).chain(overrides).flatten() {
                let Some(family) = family.filter(|f| !f.is_empty() && *f != "PT Sans") else { continue };
                let entry = by.entry(family).or_default();
                let weight = js::round(weight.unwrap_or(400.0));
                if (100.0..=900.0).contains(&weight) {
                    entry.0.insert(weight as i64);
                }
                entry.1 |= italic == Some(true);
            }
        }
    }
    let mut out: Vec<FontUse> = by
        .into_iter()
        .map(|(family, (weights, italic))| {
            let mut weights: Vec<i64> = weights.into_iter().collect();
            weights.sort_unstable();
            FontUse { family: family.to_string(), weights: weights.into_iter().map(|w| w as f64).collect(), italic }
        })
        .collect();
    out.sort_by(|a, b| js::cmp_utf16(&a.family, &b.family));
    out
}
