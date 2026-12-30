//! The parts of `shared/design.ts` the scan uses: the model it is compared with (already parsed and validated by the
//! caller), keys and severities.
use super::js;
use crate::jsre;
use crate::keys;
use serde::Deserialize;
use serde_json::{Map, Value};

pub const DESIGN_DIR: &str = ".gora/design";

pub mod limits {
    pub const SCREENS: usize = 400;
    pub const COMPONENTS: usize = 300;
    pub const TOKENS: usize = 600;
    pub const FILE_BYTES: usize = 64 * 1024;
    pub const DATA: usize = 30;
    pub const ACTIONS: usize = 60;
    pub const VARIANTS: usize = 20;
    pub const SLUG: usize = 48;
    pub const DOTTED: usize = 96;
}

#[derive(Deserialize, Default, Clone, Debug)]
pub struct DesignModel {
    #[serde(default)]
    pub manifest: Option<Manifest>,
    /// Kept as the file's value: extraction writes it back with tokens added.
    #[serde(default)]
    pub brand: Option<Map<String, Value>>,
    #[serde(default)]
    pub components: Vec<Component>,
    #[serde(default)]
    pub screens: Vec<Screen>,
}

#[derive(Deserialize, Default, Clone, Debug)]
pub struct Manifest {
    #[serde(default)]
    pub apps: Vec<ManifestApp>,
    #[serde(default)]
    pub checks: Option<Map<String, Value>>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct ManifestApp {
    pub id: String,
    #[serde(default)]
    pub dir: Option<String>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Component {
    pub key: String,
}

#[derive(Deserialize, Default, Clone, Debug)]
pub struct Screen {
    pub key: String,
    #[serde(default)]
    pub route: String,
    #[serde(default)]
    pub source: Option<Source>,
    #[serde(default)]
    pub data: Vec<Read>,
    #[serde(default)]
    pub actions: Vec<Action>,
    #[serde(default)]
    pub states: Vec<State>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Source {
    pub file: String,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Read {
    pub reads: String,
    #[serde(default)]
    pub planned: Option<bool>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Action {
    pub id: String,
    #[serde(default)]
    pub calls: Option<String>,
    #[serde(default)]
    pub planned: Option<bool>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub id: String,
    #[serde(default)]
    pub not_needed: Option<String>,
}

impl Screen {
    pub fn source_file(&self) -> Option<&str> {
        self.source.as_ref().map(|s| s.file.as_str()).filter(|f| !f.is_empty())
    }
}

/// A brand token as `DesignModel.brand.tokens` holds it.
#[derive(Deserialize, Clone, Debug)]
pub struct Token {
    pub key: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub alias: Option<String>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub themes: Option<Themes>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Themes {
    pub light: String,
    pub dark: String,
}

fn tokens_in(value: Option<&Value>) -> Vec<Token> {
    value.and_then(Value::as_array).map(|a| a.iter().filter_map(|t| Token::deserialize(t).ok()).collect()).unwrap_or_default()
}

impl DesignModel {
    /// The brand's own tokens (`tokensOf(model)` with no app).
    pub fn brand_tokens(&self) -> Vec<Token> {
        tokens_in(self.brand.as_ref().and_then(|b| b.get("tokens")))
    }
    pub fn checks(&self) -> Option<&Map<String, Value>> {
        self.manifest.as_ref().and_then(|m| m.checks.as_ref())
    }
}

// ---- keys ----
fn word(s: &str) -> bool {
    !s.is_empty() && s.split('-').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}
pub fn is_slug(s: &str) -> bool {
    s.len() <= limits::SLUG && word(s)
}
pub fn is_dotted(s: &str) -> bool {
    s.len() <= limits::DOTTED && s.split('.').all(word)
}

const ENDPOINT: &str = r"^endpoint:(?:([a-z0-9][a-z0-9-]*)\/)?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\/\S*)$";

pub fn canonical_endpoint_ref(text: &str) -> Option<String> {
    let cleaned = js::squash_spaces(js::trim(text));
    let m = jsre!(ENDPOINT).captures(&cleaned)?;
    Some(keys::scope_key(&keys::endpoint_key(&m[2], &m[3]), m.get(1).map(|u| u.as_str())))
}

#[derive(Debug, PartialEq)]
pub enum KeyParts {
    Token,
    Component,
    Screen,
    Action { screen: String },
    Journey,
    Endpoint { key: String, method: String, path: String },
    Process,
}

/// `parseDesignKey`; `None` for anything that is not a design key.
pub fn parse_design_key(raw: &str) -> Option<KeyParts> {
    let key = js::trim(raw);
    let (head, rest) = key.split_once(':')?;
    match head {
        "token" => (is_dotted(rest) && rest.contains('.')).then_some(KeyParts::Token),
        "component" => is_slug(rest).then_some(KeyParts::Component),
        "journey" => is_slug(rest).then_some(KeyParts::Journey),
        "screen" => {
            let (screen, action) = match rest.split_once('@') {
                Some((s, a)) => (s, Some(a)),
                None => (rest, None),
            };
            let (app, slug) = screen.split_once('/')?;
            if !is_slug(app) || !is_dotted(slug) {
                return None;
            }
            match action {
                None => Some(KeyParts::Screen),
                Some(a) => is_slug(a).then(|| KeyParts::Action { screen: format!("screen:{screen}") }),
            }
        }
        "endpoint" => {
            let canon = canonical_endpoint_ref(key)?;
            let m = jsre!(ENDPOINT).captures(&canon)?;
            let (method, path) = (m[2].to_owned(), m[3].to_owned());
            Some(KeyParts::Endpoint { key: canon, method, path })
        }
        "process" => jsre!(r"^process:([A-Za-z0-9][A-Za-z0-9._-]{0,59})$").is_match(key).then_some(KeyParts::Process),
        _ => None,
    }
}

/// `belongsTo(where, only)` of `shared/design-checks.ts`.
pub fn belongs_to(at: &str, only: &str) -> bool {
    if at == only {
        return true;
    }
    match parse_design_key(at) {
        Some(KeyParts::Screen) => js::trim(at) == only,
        Some(KeyParts::Action { screen }) => screen == only,
        Some(KeyParts::Token) => only == "brand",
        _ => false,
    }
}

// ---- checks ----
/// The checks the scan reports, with their default severity and title (`DESIGN_CHECKS`).
pub const CHECKS: [(&str, &str, &str); 13] = [
    ("binding.exists", "block", "A bound request exists in code or in the approved server plan"),
    ("code.raw-values", "block", "Colours, sizes and spacing in code only through tokens"),
    ("code.unplanned-calls", "block", "A screen calls no request that is not in its schema"),
    ("css.token-drift", "warn", "CSS tokens match the brand: none undeclared, none drifted"),
    ("shots.coverage", "warn", "A screenshot of every state in the declared windows"),
    ("lint.emoji-icon", "block", "No emoji used as an interface icon"),
    ("lint.raw-hex", "warn", "No raw hex colours outside token declarations"),
    ("lint.external-image", "warn", "No placeholder images from external hosts"),
    ("lint.caps-tracking", "warn", "ALL CAPS text has letter-spacing"),
    ("lint.invented-metric", "warn", "No invented figures or claims without a source"),
    ("lint.placeholder-text", "warn", "No lorem ipsum or placeholder copy"),
    ("lint.accent-overuse", "warn", "The accent colour is used at most twice per screen"),
    ("lint.img-alt", "hint", "Images carry an alt text"),
];

/// The severity a check really has: the manifest's override, else the default.
pub fn effective_severity<'a>(id: &str, checks: Option<&'a Map<String, Value>>) -> &'a str {
    checks.and_then(|c| c.get(id)).and_then(Value::as_str).unwrap_or_else(|| CHECKS.iter().find(|c| c.0 == id).map_or("warn", |c| c.1))
}

pub fn title_of(id: &str) -> &'static str {
    CHECKS.iter().find(|c| c.0 == id).map_or("", |c| c.2)
}
