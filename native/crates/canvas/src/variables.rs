//! Colour variables and modes: `$name` is looked up in the document's variable collections, then in the built-in `Gora` one. The theme
//! picks the mode whose name says light or dark. Only validated `#rrggbb[aa]` values ever reach CSS.
use crate::js;
use crate::model::*;
use crate::tokens::{CanvasTheme, DEFAULT_TOKEN_TABLE};
use std::collections::HashMap;
use std::sync::LazyLock;

pub const GORA_COLLECTION_ID: &str = "gora:tokens";

static DEFAULTS: LazyLock<VariablesFile> = LazyLock::new(default_variables);

/// The v1 tokens as the collection `Gora` with the modes Light and Dark.
pub fn default_variables() -> VariablesFile {
    let mode = |id: &str, name: &str| VariableMode { mode_id: id.into(), name: name.into() };
    let variables = DEFAULT_TOKEN_TABLE
        .iter()
        .map(|&(name, light, dark)| VariableDef {
            id: format!("gora:{name}"),
            name: name.into(),
            var_type: VariableType::Color,
            values: [("light".to_string(), VarValue::Str(light.into())), ("dark".to_string(), VarValue::Str(dark.into()))].into_iter().collect(),
        })
        .collect();
    VariablesFile {
        collections: vec![VariableCollection {
            id: GORA_COLLECTION_ID.into(),
            name: "Gora".into(),
            default_mode_id: "light".into(),
            modes: vec![mode("light", "Light"), mode("dark", "Dark")],
            variables,
        }],
    }
}

/// The mode of a collection for a theme: names of Figma modes, in English or Russian.
pub fn mode_for(c: &VariableCollection, theme: CanvasTheme) -> &str {
    let prefixes: &[&str] = match theme {
        CanvasTheme::Dark => &["dark", "night", "тёмн", "темн", "ночн"],
        CanvasTheme::Light => &["light", "day", "светл", "дневн"],
    };
    let matches = |name: &str| {
        let lower = js::trim(name).to_lowercase();
        prefixes.iter().any(|p| lower.starts_with(p))
    };
    c.modes.iter().find(|m| matches(&m.name)).map_or(&c.default_mode_id, |m| &m.mode_id)
}

/// `name/0.4`: the token and the opacity of a gradient stop.
fn token_alpha(name: &str) -> Option<(&str, &str)> {
    let (base, alpha) = name.rsplit_once('/')?;
    let (int, frac) = alpha.split_once('.').unwrap_or(("", alpha));
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    let ok = !base.is_empty() && !base.contains(['\n', '\r', '\u{2028}', '\u{2029}']) && !frac.is_empty() && digits(int) && digits(frac);
    ok.then_some((base, alpha))
}

/// The name of the token without the opacity of a gradient stop (`bg/0.4` is `bg`).
pub fn token_base(name: &str) -> &str {
    token_alpha(name).map_or(name, |(base, _)| base)
}

pub struct ColorResolver<'a> {
    theme: CanvasTheme,
    by_name: HashMap<&'a str, (&'a VariableCollection, &'a VariableDef)>,
}

impl<'a> ColorResolver<'a> {
    pub fn new(doc: Option<&'a VariablesFile>, theme: CanvasTheme) -> Self {
        let defaults: &'a VariablesFile = LazyLock::force(&DEFAULTS);
        let mut by_name = HashMap::new();
        for c in doc.map_or(&[][..], |d| &d.collections[..]).iter().chain(&defaults.collections) {
            for v in c.variables.iter().filter(|v| v.var_type == VariableType::Color) {
                by_name.entry(v.name.as_str()).or_insert((c, v));
            }
        }
        ColorResolver { theme, by_name }
    }

    fn lookup(&self, name: &str, depth: usize) -> Option<String> {
        if depth > 8 {
            return None;
        }
        let Some((c, v)) = self.by_name.get(name) else {
            let (base, alpha) = token_alpha(name)?;
            let base = self.lookup(base, depth + 1)?;
            let alpha = js::round(js::min(1.0, js::number(alpha)?) * 255.0) as u32;
            return Some(format!("{}{alpha:02x}", base.get(..7).unwrap_or(&base)));
        };
        let value = v.values.get(mode_for(c, self.theme)).or_else(|| v.values.get(&c.default_mode_id))?;
        let val = value.as_str()?;
        if let Some(token) = val.strip_prefix('$') {
            return if is_token(val) { self.lookup(token, depth + 1) } else { None };
        }
        is_hex_color(val).then(|| val.to_string())
    }

    /// A `#rrggbb[aa]` for a colour value: a token is looked up, an unknown one is `None`.
    pub fn hex(&self, value: Option<&str>) -> Option<String> {
        let value = value?;
        match value.strip_prefix('$') {
            Some(token) => {
                if is_token(value) { self.lookup(token, 0) } else { None }
            }
            None => is_hex_color(value).then(|| value.to_string()),
        }
    }

    pub fn has(&self, name: &str) -> bool {
        self.by_name.contains_key(name) || self.by_name.contains_key(token_base(name))
    }
}

/// `parseInt(s.slice(from, to), 16)`
pub(crate) fn hex_at(s: &str, from: usize, to: usize) -> f64 {
    let part = s.get(from..to.min(s.len())).unwrap_or("");
    let digits: Vec<u32> = part.chars().map_while(|c| c.to_digit(16)).collect();
    if digits.is_empty() { f64::NAN } else { digits.iter().fold(0.0, |n, d| n * 16.0 + f64::from(*d)) }
}

/// `#rrggbb[aa]` with an extra opacity as a CSS colour (`#rrggbb` when nothing changes, else `rgba()`).
pub fn css_color(hex: &str, opacity: f64) -> String {
    let a = if hex.len() == 9 { hex_at(hex, 7, 9) / 255.0 } else { 1.0 };
    let alpha = js::round(a * opacity * 1000.0) / 1000.0;
    if alpha == 1.0 {
        return hex.get(..7).unwrap_or(hex).to_string();
    }
    let n = gora_jsval::number_to_string;
    format!("rgba({},{},{},{})", n(hex_at(hex, 1, 3)), n(hex_at(hex, 3, 5)), n(hex_at(hex, 5, 7)), n(alpha))
}
