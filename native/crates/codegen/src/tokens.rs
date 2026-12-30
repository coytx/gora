//! Variables of the design document to the code's tokens: a Tailwind v4 `@theme` block (colour variables become `--color-*`) plus one
//! override block for the dark mode.
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::translit::translit;
use gora_canvas::variables::{GORA_COLLECTION_ID, default_variables, mode_for};
use gora_canvas::{VariableType, VariablesFile, is_token};
use std::collections::{HashMap, HashSet};

/// `color/Surface Alt` to `surface-alt`, `$` and a leading `color/` dropped.
pub fn token_slug(variable_name: &str) -> String {
    let raw = variable_name.strip_prefix('$').unwrap_or(variable_name);
    let raw = ["colours", "colors", "colour", "color"]
        .iter()
        .find_map(|p| {
            let head = raw.get(..p.len())?;
            let rest = &raw[p.len()..];
            (head.eq_ignore_ascii_case(p) && rest.starts_with(['/', '.', '-'])).then(|| &rest[1..])
        })
        .unwrap_or(raw);
    let mut out = String::new();
    for part in translit(raw).to_lowercase().split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit())).filter(|p| !p.is_empty()) {
        if !out.is_empty() {
            out.push('-');
        }
        out.push_str(part);
    }
    if out.is_empty() { "token".into() } else { out }
}

pub struct TokenSet {
    /// The text of `tokens.css`.
    pub css: String,
    /// Variable name (`color/surface`) to the class name part (`surface`).
    pub class_of: HashMap<String, String>,
    /// How many colours the theme declares.
    pub colors: usize,
}

fn is_color(s: &str) -> bool {
    s.strip_prefix('#').is_some_and(|d| (d.len() == 6 || d.len() == 8) && d.bytes().all(|b| b.is_ascii_hexdigit())) || is_token(s)
}

fn css_value(v: &str, by_name: &HashMap<String, String>) -> String {
    match v.strip_prefix('$') {
        Some(name) => format!("var(--color-{})", by_name.get(name).cloned().unwrap_or_else(|| token_slug(v))),
        None => v.to_string(),
    }
}

/// The theme file. `used` leaves out the built-in Gora tokens nothing references.
pub fn build_tokens(variables: &VariablesFile, used: Option<&HashSet<String>>) -> TokenSet {
    let defaults = default_variables();
    let mut class_of: HashMap<String, String> = HashMap::new();
    let mut taken: HashSet<String> = HashSet::new();
    let mut names: HashSet<&str> = HashSet::new();
    let mut vars = Vec::new();
    for c in variables.collections.iter().chain(&defaults.collections) {
        for v in &c.variables {
            if v.var_type != VariableType::Color || !names.insert(&v.name) {
                continue;
            }
            if used.is_some_and(|u| !u.contains(&v.name)) && c.id == GORA_COLLECTION_ID {
                continue;
            }
            let base = token_slug(&v.name);
            let mut slug = base.clone();
            let mut n = 2usize;
            while taken.contains(&slug) {
                slug = format!("{base}-{n}");
                n += 1;
            }
            taken.insert(slug.clone());
            class_of.insert(v.name.clone(), slug.clone());
            vars.push((c, v, slug));
        }
    }
    let line = |slug: &str, raw: Option<&str>| raw.filter(|r| is_color(r)).map(|r| format!("  --color-{slug}: {};", css_value(r, &class_of)));
    let light: Vec<String> = vars
        .iter()
        .filter_map(|(c, v, slug)| line(slug, v.values.get(mode_for(c, CanvasTheme::Light)).or_else(|| v.values.get(&c.default_mode_id)).and_then(|x| x.as_str())))
        .collect();
    let dark: Vec<String> = vars
        .iter()
        .filter_map(|(c, v, slug)| {
            let dark_mode = mode_for(c, CanvasTheme::Dark);
            if dark_mode == mode_for(c, CanvasTheme::Light) {
                return None;
            }
            line(slug, v.values.get(dark_mode).and_then(|x| x.as_str()))
        })
        .collect();
    let mut css = format!("/* @gora-generated: the colour variables of the design (regenerate, do not edit) */\n\n@theme {{\n{}\n}}", light.join("\n"));
    if !dark.is_empty() {
        css.push_str(&format!("\n\n[data-theme=\"dark\"] {{\n{}\n}}", dark.join("\n")));
    }
    css.push('\n');
    TokenSet { css, class_of, colors: light.len() }
}
