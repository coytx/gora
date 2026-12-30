//! `canvas get format:kit`: the catalog of the kit for the agent, on request.
use super::MACRO_NAMES;
use crate::compact::text::num_text as number;
use super::texts::KIT_USAGE;
use crate::render::CANVAS_ICONS;
use crate::scales::{RADIUS, SHADOWS, SPACE, TEXT_STYLES};
use crate::tokens::default_token_keys;
use indexmap::IndexMap;

#[derive(Clone, Debug, PartialEq)]
pub struct KitWords {
    pub space: String,
    pub radius: String,
    pub shadow: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct KitCatalog {
    pub usage: String,
    pub components: IndexMap<String, String>,
    pub words: KitWords,
    pub colors: String,
    pub icons: String,
    pub note: String,
}

impl KitCatalog {
    /// The object as the tool returns it (key order kept).
    pub fn to_value(&self) -> serde_json::Value {
        serde_json::json!({
            "usage": self.usage,
            "components": self.components.iter().map(|(k, v)| (k.clone(), v.clone().into())).collect::<serde_json::Map<String, serde_json::Value>>(),
            "words": { "space": self.words.space, "radius": self.words.radius, "shadow": self.words.shadow, "text": self.words.text },
            "colors": self.colors,
            "icons": self.icons,
            "note": self.note,
        })
    }
}

pub fn kit_catalog() -> KitCatalog {
    let sizes = |table: &[(&str, f64)]| table.iter().map(|(k, v)| format!("{k}={}", number(*v))).collect::<Vec<_>>().join(" ");
    let styles = TEXT_STYLES
        .iter()
        .map(|(k, v)| {
            let color = v.color.map(|c| format!(" {c}")).unwrap_or_default();
            format!("{k}={}/{}{color}", number(v.size), number(v.weight))
        })
        .collect::<Vec<_>>()
        .join(" ");
    let names: Vec<&str> = CANVAS_ICONS.iter().map(|i| i.0).collect();
    KitCatalog {
        usage: "One line is one element: comp <Name> \"main text\" key=value flag ...; states are keys or flags (disabled, selected, state=loading); keys of the node (w=fill, fill=, go=, #id, n=) still work on the line. set {id, props:\"label=.. icon=..\"} changes the call.".into(),
        components: MACRO_NAMES.iter().map(|n| (n.to_string(), KIT_USAGE.iter().find(|u| u.0 == *n).map_or(*n, |u| u.1).to_string())).collect(),
        words: KitWords {
            space: format!("pad= gap= : {} (or numbers; pad=m,l)", sizes(&SPACE)),
            radius: format!("r= : {}", sizes(&RADIUS)),
            shadow: format!("shadow= : {}", SHADOWS.iter().map(|s| s.0).collect::<Vec<_>>().join(" ")),
            text: format!("t= : {styles} (in the brand's fonts when it has them: display from 24 px up, body below; mega hero h1 are for pages that sell or tell; c= after t= changes the colour)"),
        },
        colors: default_token_keys().map(|k| format!("${k}")).collect::<Vec<_>>().join(" "),
        icons: format!("{} names: {}", names.len(), names.join(" ")),
        note: "Fill with opacity: fill=$danger/0.12. Icons: icon=<name> on a frame, stroke= is its colour; the stroke thins by itself on small icons.".into(),
    }
}
