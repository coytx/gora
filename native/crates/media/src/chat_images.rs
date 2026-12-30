//! `chat-images.ts`: a pasted picture leaves the chat's JSON for the asset store; the part keeps `{assetId, mediaType, filename,
//! digest}`. The store is the caller's [`ImageAssets`].
use crate::node;
use base64::Engine;
use gora_canvas::js;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;

pub const CHAT_IMAGE_KIND: &str = "chat-image";
pub const CHAT_IMAGE_OWNER: &str = "sub-chat";
/// Below this a payload stays inline: the reference would not be much smaller.
pub const MIN_EXTERNALIZED_BASE64_CHARS: usize = 2048;

/// `Buffer.from(text, "base64")`: the low byte of each UTF-16 unit is read, both alphabets count, `=` ends the data and every
/// other character is skipped.
pub fn node_base64_decode(text: &str) -> Vec<u8> {
    // the usual payload: padded standard base64 and nothing else
    if let Ok(out) = base64::engine::general_purpose::STANDARD.decode(text) {
        return out;
    }
    let mut out = Vec::with_capacity(text.len() / 4 * 3 + 3);
    let (mut bits, mut held) = (0u32, 0u32);
    for unit in text.encode_utf16() {
        let value = match unit as u8 {
            c @ b'A'..=b'Z' => c - b'A',
            c @ b'a'..=b'z' => c - b'a' + 26,
            c @ b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(value);
        held += 6;
        if held >= 8 {
            held -= 8;
            out.push((bits >> held) as u8);
        }
    }
    out
}

/// sha256 of the base64 text: what tells a re-sent message from a new one.
pub fn base64_digest(base64_data: &str) -> String {
    node::sha256_hex(base64_data.as_bytes())
}

fn extension(media_type: &str) -> &'static str {
    match media_type.to_lowercase().as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/heic" => "heic",
        "image/svg+xml" => "svg",
        _ => "bin",
    }
}

fn asset_name(filename: Option<&Value>, media_type: &str) -> String {
    let ext = extension(media_type);
    let plain = || format!("image.{ext}");
    let mut base = filename.and_then(Value::as_str).map(js::trim).filter(|f| !f.is_empty()).map_or_else(plain, str::to_string);
    // the store takes names up to 255 characters
    if gora_jsval::js_len(&base) > 200 {
        base = plain();
    }
    let has_extension = base.rsplit_once('.').is_some_and(|(_, e)| (2..=5).contains(&e.len()) && e.bytes().all(|b| b.is_ascii_alphanumeric()));
    if has_extension { base } else { format!("{base}.{ext}") }
}

#[derive(Clone, Debug, PartialEq)]
pub struct StoredAsset {
    pub id: String,
    pub sha256: Option<String>,
    pub size: u64,
    pub deleted: bool,
}

pub trait ImageAssets {
    /// The `chat-image` assets of a sub-chat.
    fn list(&mut self, sub_chat_id: &str) -> Result<Vec<StoredAsset>, String>;
    /// A new `chat-image` asset of a sub-chat; returns its id.
    fn create(&mut self, sub_chat_id: &str, name: &str, mime: &str, data: &[u8]) -> Result<String, String>;
    /// The file of an asset, `None` when it is gone.
    fn resolve_file(&self, asset_id: &str) -> Result<Option<PathBuf>, String>;
}

#[derive(Clone, Debug, PartialEq)]
pub struct Externalized {
    /// The new messages; `None` when nothing moved.
    pub messages: Option<Vec<Value>>,
    pub moved: usize,
}

struct Mover<'a> {
    sub_chat_id: &'a str,
    min_chars: usize,
    store: &'a mut dyn ImageAssets,
    /// `sha256:size` to asset id. The renderer saves its whole transcript back, inline payloads included: the same picture must
    /// map to the asset it already has.
    known: Option<HashMap<String, String>>,
}

impl Mover<'_> {
    fn asset_for(&mut self, bytes: &[u8], filename: Option<&Value>, media_type: &str) -> Result<String, String> {
        let fingerprint = format!("{}:{}", node::sha256_hex(bytes), bytes.len());
        if self.known.is_none() {
            // set before the list is read: a store that fails once is not asked again
            let known = self.known.insert(HashMap::new());
            for asset in self.store.list(self.sub_chat_id)? {
                if let Some(sha) = asset.sha256.filter(|s| !asset.deleted && !s.is_empty()) {
                    known.insert(format!("{sha}:{}", asset.size), asset.id);
                }
            }
        }
        if let Some(id) = self.known.as_ref().and_then(|k| k.get(&fingerprint)).filter(|id| !id.is_empty()) {
            return Ok(id.clone());
        }
        let id = self.store.create(self.sub_chat_id, &asset_name(filename, media_type), media_type, bytes)?;
        if let Some(known) = &mut self.known {
            known.insert(fingerprint, id.clone());
        }
        Ok(id)
    }

    /// The part with its payload moved out, or `None` when it stays as it is (also when it cannot be stored: saving a message
    /// never fails over an optimisation).
    fn part(&mut self, part: &Value) -> Option<Value> {
        let record = part.as_object()?;
        if record.get("type").and_then(Value::as_str) != Some("data-image") {
            return None;
        }
        let data = record.get("data")?.as_object()?;
        let base64 = data.get("base64Data")?.as_str()?;
        let media_type = data.get("mediaType")?.as_str()?;
        if base64.len() < self.min_chars || gora_jsval::js_len(base64) < self.min_chars {
            return None;
        }
        let bytes = node_base64_decode(base64);
        let asset_id = self.asset_for(&bytes, data.get("filename"), media_type).ok()?;
        let mut rest: Map<String, Value> = data.iter().filter(|(k, _)| *k != "base64Data").map(|(k, v)| (k.clone(), v.clone())).collect();
        rest.insert("assetId".into(), asset_id.into());
        rest.insert("mediaType".into(), media_type.into());
        rest.insert("digest".into(), base64_digest(base64).into());
        // as `{...rest, assetId, mediaType, filename?, digest}`: a key already in `rest` keeps its place
        let mut rest = Some(Value::Object(rest));
        // the old `data` is not copied: it holds the payload that just left
        let out = record.iter().map(|(k, v)| (k.clone(), if k == "data" { rest.take().unwrap_or_default() } else { v.clone() })).collect();
        Some(Value::Object(out))
    }
}

/// The message with those parts in place of the old ones, which are not copied.
fn replaced(message: &Value, changed: Vec<(usize, Value)>) -> Value {
    let Some(record) = message.as_object() else { return message.clone() };
    let mut changed = changed.into_iter().peekable();
    let parts = |source: &Value| {
        let source = source.as_array().map_or(&[][..], Vec::as_slice);
        Value::Array(source.iter().enumerate().map(|(i, old)| changed.next_if(|(at, _)| *at == i).map_or_else(|| old.clone(), |(_, new)| new)).collect())
    };
    let mut parts = Some(parts);
    Value::Object(record.iter().map(|(k, v)| (k.clone(), match parts.take_if(|_| k == "parts") {
        Some(mut build) => build(v),
        None => v.clone(),
    })).collect())
}

/// The messages with every inline `data-image` payload moved to the asset store.
pub fn externalize_inline_images(messages: &[Value], sub_chat_id: &str, min_chars: Option<usize>, store: &mut dyn ImageAssets) -> Externalized {
    let mut mover = Mover { sub_chat_id, min_chars: min_chars.unwrap_or(MIN_EXTERNALIZED_BASE64_CHARS), store, known: None };
    let changes: Vec<Vec<(usize, Value)>> = messages
        .iter()
        .map(|message| {
            let parts = message.get("parts").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
            parts.iter().enumerate().filter_map(|(i, part)| Some((i, mover.part(part)?))).collect()
        })
        .collect();
    let moved = changes.iter().map(Vec::len).sum();
    let out = (moved > 0).then(|| messages.iter().zip(changes).map(|(m, changed)| if changed.is_empty() { m.clone() } else { replaced(m, changed) }).collect());
    Externalized { messages: out, moved }
}

/// Base64 of a stored part's `data`: the inline payload, else the asset's bytes; `None` when neither is there.
pub fn read_stored_image_base64(data: &Value, store: &dyn ImageAssets) -> Option<String> {
    let record = data.as_object()?;
    if let Some(inline) = record.get("base64Data").and_then(Value::as_str) {
        return Some(inline.to_string());
    }
    let file = store.resolve_file(record.get("assetId")?.as_str()?).ok()??;
    Some(base64::engine::general_purpose::STANDARD.encode(std::fs::read(file).ok()?))
}

/// The digest of a stored image part, equal to [`base64_digest`] of the payload it was saved from.
pub fn stored_image_digest(data: &Value, store: &dyn ImageAssets) -> Option<String> {
    let record = data.as_object()?;
    if let Some(inline) = record.get("base64Data").and_then(Value::as_str) {
        return Some(base64_digest(inline));
    }
    if let Some(digest) = record.get("digest").and_then(Value::as_str) {
        return Some(digest.to_string());
    }
    Some(base64_digest(&read_stored_image_base64(data, store)?))
}
