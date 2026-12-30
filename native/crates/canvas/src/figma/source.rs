//! How a Figma file reaches the importer. The REST client is the host's; the owner's token never comes near the importer.
#[cfg(feature = "native")]
use crate::js;
use serde_json::Value;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct FigmaFileRef {
    pub file_key: String,
    /// `1:2` form; empty = the whole file.
    pub node_ids: Vec<String>,
}

/// Reads a Figma file (api.figma.com with the owner's token, or fixtures in a test).
pub trait FigmaSource: Sync {
    /// The file tree; `skipped` in the answer lists frames that could not be read.
    fn get_file(&self, file: &FigmaFileRef) -> Result<Value, String>;
    /// Download URLs of the images a file uses, by `imageRef`.
    fn get_image_fills(&self, file_key: &str) -> Result<serde_json::Map<String, Value>, String>;
    /// Local variables (Enterprise only); `None` when the plan does not give them.
    fn get_variables(&self, file_key: &str) -> Result<Option<Value>, String>;
    /// URLs of the rasters of nodes as Figma draws them.
    fn get_renders(&self, file_key: &str, node_ids: &[String], scale: u32) -> Result<serde_json::Map<String, Value>, String>;
    /// The bytes behind a URL the other calls returned; `None` when it gave nothing.
    fn download(&self, url: &str) -> Result<Option<Vec<u8>>, String>;
}

/// A source for a build where no token is set: every read says so.
pub struct Unconfigured;

impl FigmaSource for Unconfigured {
    fn get_file(&self, _: &FigmaFileRef) -> Result<Value, String> {
        Err("Figma access is not set up: the owner pastes a personal access token in Settings".into())
    }
    fn get_image_fills(&self, _: &str) -> Result<serde_json::Map<String, Value>, String> {
        Err("Figma access is not set up".into())
    }
    fn get_variables(&self, _: &str) -> Result<Option<Value>, String> {
        Ok(None)
    }
    fn get_renders(&self, _: &str, _: &[String], _: u32) -> Result<serde_json::Map<String, Value>, String> {
        Err("Figma access is not set up".into())
    }
    fn download(&self, _: &str) -> Result<Option<Vec<u8>>, String> {
        Err("Figma access is not set up".into())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct FigmaUrl {
    pub file_key: String,
    pub node_id: Option<String>,
}

/// `^[0-9]+[-:][0-9]+(?:[-:;][0-9]+)*$`
#[cfg(feature = "native")]
fn is_node_id(s: &str) -> bool {
    let number = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit());
    let Some((first, rest)) = s.split_once(['-', ':']) else { return false };
    number(first) && rest.split(['-', ':', ';']).all(number)
}

/// The file key and node id out of a Figma link; `None` when it is not a Figma file link.
#[cfg(feature = "native")]
pub fn parse_figma_url(url: &str) -> Option<FigmaUrl> {
    let u = url::Url::parse(js::trim(url)).ok()?;
    let host = u.host_str()?.to_ascii_lowercase();
    if u.scheme() != "https" || (host != "figma.com" && host != "www.figma.com") {
        return None;
    }
    let mut parts = u.path().strip_prefix('/')?.split('/');
    if !matches!(parts.next()?, "file" | "design" | "proto" | "board") {
        return None;
    }
    let key = parts.next()?;
    if !(10..=40).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    let node_id = u.query_pairs().find(|(k, _)| k == "node-id").map(|(_, v)| v.into_owned()).filter(|raw| is_node_id(raw)).map(|raw| raw.replace('-', ":"));
    Some(FigmaUrl { file_key: key.to_string(), node_id })
}
