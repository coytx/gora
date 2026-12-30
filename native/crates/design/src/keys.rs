//! Design keys and the files they live in (`shared/design.ts`). The key grammar itself is gora-scan's.
use crate::js;
pub use gora_scan::design::model::{DESIGN_DIR, KeyParts, canonical_endpoint_ref, is_dotted, is_slug, parse_design_key};

/// `parseDesignKey(raw)?.kind`
pub fn kind_of(raw: &str) -> Option<&'static str> {
    Some(match parse_design_key(raw)? {
        KeyParts::Token => "token",
        KeyParts::Component => "component",
        KeyParts::Screen => "screen",
        KeyParts::Action { .. } => "action",
        KeyParts::Journey => "journey",
        KeyParts::Endpoint { .. } => "endpoint",
        KeyParts::Process => "process",
    })
}

/// `parseDesignKey(raw).key`: trimmed, an endpoint key canonical.
pub fn canonical_key(raw: &str) -> Option<String> {
    Some(match parse_design_key(raw)? {
        KeyParts::Endpoint { key, .. } => key,
        _ => js::trim(raw).to_owned(),
    })
}

/// The screen key of a screen or action key.
pub fn screen_of_key(key: &str) -> Option<String> {
    match parse_design_key(key)? {
        KeyParts::Screen => Some(js::trim(key).to_owned()),
        KeyParts::Action { screen } => Some(screen),
        _ => None,
    }
}

pub fn is_screen_key(key: &str) -> bool {
    matches!(parse_design_key(key), Some(KeyParts::Screen))
}

/// The slug of a component or journey key, or the `app`, `slug` of a screen key.
pub fn rest_of(key: &str) -> &str {
    js::trim(key).split_once(':').map_or("", |(_, r)| r)
}

pub fn action_key(screen: &str, action: &str) -> String {
    format!("{screen}@{action}")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FileKind {
    Manifest,
    Brand,
    BrandOption,
    Component,
    Screen,
    Journey,
}

impl FileKind {
    pub fn name(self) -> &'static str {
        match self {
            FileKind::Manifest => "manifest",
            FileKind::Brand => "brand",
            FileKind::BrandOption => "brandOption",
            FileKind::Component => "component",
            FileKind::Screen => "screen",
            FileKind::Journey => "journey",
        }
    }
}

/// `^[a-z0-9]+(?:-[a-z0-9]+)*$` with no length limit.
pub fn is_word(s: &str) -> bool {
    !s.is_empty() && s.split('-').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

/// The path of an entity's file under `.gora/design/`; `None` for a key with no file of its own.
pub fn design_file_path(key: &str) -> Option<String> {
    if key == "brand" {
        return Some("brand.json".to_owned());
    }
    if let Some(name) = key.strip_prefix("brand-option:")
        && is_word(name)
    {
        return Some(format!("brand.options/{name}.json"));
    }
    let rest = rest_of(key);
    match parse_design_key(key)? {
        KeyParts::Component => Some(format!("components/{rest}.json")),
        KeyParts::Screen => Some(format!("screens/{rest}.json")),
        KeyParts::Journey => Some(format!("journeys/{rest}.json")),
        _ => None,
    }
}

/// `path.replace(/^\.?\/+/, "").replace(/^\.gora\/design\//, "")`
pub fn normalize_design_path(path: &str) -> &str {
    let after_dot = path.strip_prefix('.').unwrap_or(path);
    let p = if after_dot.starts_with('/') { after_dot.trim_start_matches('/') } else { path };
    p.strip_prefix(".gora/design/").unwrap_or(p)
}

/// The kind of file and the key its path implies.
pub fn design_file_of_path(path: &str) -> Option<(FileKind, Option<String>)> {
    let p = normalize_design_path(path);
    if p == "design.json" {
        return Some((FileKind::Manifest, None));
    }
    if p == "brand.json" {
        return Some((FileKind::Brand, Some("brand".to_owned())));
    }
    let name = |dir: &str| p.strip_prefix(dir).and_then(|r| r.strip_suffix(".json"));
    if let Some(n) = name("brand.options/").filter(|n| is_word(n)) {
        return Some((FileKind::BrandOption, Some(format!("brand-option:{n}"))));
    }
    if let Some(n) = name("components/").filter(|n| is_slug(n)) {
        return Some((FileKind::Component, Some(format!("component:{n}"))));
    }
    if let Some((app, screen)) = name("screens/").and_then(|r| r.split_once('/'))
        && is_slug(app)
        && is_dotted(screen)
    {
        return Some((FileKind::Screen, Some(format!("screen:{app}/{screen}"))));
    }
    if let Some(n) = name("journeys/").filter(|n| is_slug(n)) {
        return Some((FileKind::Journey, Some(format!("journey:{n}"))));
    }
    None
}

/// "brand" (brand and components) or "ux" (screens and journeys).
pub fn stage_of_path(path: &str) -> Option<&'static str> {
    match design_file_of_path(path)?.0 {
        FileKind::Brand | FileKind::Component => Some("brand"),
        FileKind::Screen | FileKind::Journey => Some("ux"),
        _ => None,
    }
}

/// `sha256Hex`
pub fn sha256_hex(input: &str) -> String {
    use sha2::{Digest, Sha256};
    hex(&Sha256::digest(input.as_bytes()))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut out, b| {
        use std::fmt::Write;
        let _ = write!(out, "{b:02x}");
        out
    })
}

/// The hash an approval records: the files of the stage sorted by path, each as "path\n<content>\n".
pub fn stage_content_hash<'a>(stage: &str, files: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let mut own: Vec<(&str, &str)> = files.into_iter().filter(|f| stage_of_path(f.0) == Some(stage)).map(|f| (normalize_design_path(f.0), f.1)).collect();
    own.sort_by(|a, b| js::cmp_utf16(a.0, b.0));
    let mut text = String::new();
    for (path, content) in own {
        for part in [path, "\n", content, "\n"] {
            text.push_str(part);
        }
    }
    sha256_hex(&text)
}
