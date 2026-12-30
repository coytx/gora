//! `transcript-compact.ts`: compact messages, the stub of an oversize one, capped parts and slices.
//! A function that changes nothing returns `None`, where the TypeScript returns the same object.

use crate::json::{JsStr, Member, Node};
use std::borrow::Cow;

pub const TOOL_FIELD_LIMIT_BYTES: usize = 4096;
pub const MARKER_HEAD_CHARS: usize = 2000;
pub const TEXT_PART_LIMIT_BYTES: usize = 64 * 1024;
pub const DEFAULT_COMPACT_PAGE_BYTES: usize = 524_288;
pub const TOOL_PART_FIELD_CAP_BYTES: usize = 262_144;
/// Room a page keeps for the response around `messages`.
pub const PAGE_ENVELOPE_BYTES: usize = 256;
pub const SLICE_DEFAULT_CHARS: usize = 256 * 1024;
pub const SLICE_MAX_CHARS: usize = 1024 * 1024;

const TOOL_FIELDS: [&str; 3] = ["input", "output", "result"];
const STUB_KEYS: [&str; 5] = ["type", "id", "toolCallId", "toolName", "state"];

/// How hard to cut. `TIGHT` is for one message that alone would pass the page budget.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub tool_field: usize,
    pub text: usize,
    pub head: usize,
    /// What is left of one part after its known heavy fields: anything bigger becomes a stub.
    pub part: usize,
    /// `metadata` and every other top-level key of a message besides `id`, `role` and `parts`.
    pub extra: usize,
}

pub const NORMAL: Limits = Limits { tool_field: TOOL_FIELD_LIMIT_BYTES, text: TEXT_PART_LIMIT_BYTES, head: MARKER_HEAD_CHARS, part: 96 * 1024, extra: 16 * 1024 };
pub const TIGHT: Limits = Limits { tool_field: 256, text: 8 * 1024, head: 0, part: 4 * 1024, extra: 2 * 1024 };

pub fn is_tool_part_type(kind: Option<&Node<'_>>) -> bool {
    kind.and_then(Node::as_str).is_some_and(|s| s.starts_with("tool-") || s.raw() == "dynamic-tool")
}

fn marker<'a>(bytes: usize, head: Option<JsStr<'static>>, field: Option<&str>, from: Option<usize>) -> Node<'a> {
    let mut members = vec![("__goraTruncated", Node::Bool(true)), ("bytes", Node::number(bytes))];
    if let Some(head) = head {
        members.push(("head", Node::Str(head)));
    }
    if let Some(field) = field {
        members.push(("field", Node::string(field)));
    }
    if let Some(from) = from {
        members.push(("from", Node::number(from)));
    }
    Node::object(members)
}

/// The text form of a value: a string as it is, anything else as JSON.
fn text_form<'n>(value: &'n Node<'_>) -> Cow<'n, JsStr<'n>> {
    match value {
        Node::Str(s) => Cow::Borrowed(s),
        other => Cow::Owned(JsStr::escape(&other.to_json())),
    }
}

fn head_of(text: &JsStr<'_>, limits: Limits) -> Option<JsStr<'static>> {
    (limits.head > 0).then(|| text.take_utf16(limits.head))
}

fn compact_tool_part<'a>(part: &Node<'a>, limits: Limits) -> Option<Node<'a>> {
    let mut next: Option<Node<'a>> = None;
    for field in TOOL_FIELDS {
        let Some(value) = part.get(field).filter(|v| **v != Node::Null) else { continue };
        let bytes = value.json_len();
        if bytes <= limits.tool_field {
            continue;
        }
        let head = if limits.head > 0 { head_of(&text_form(value), limits) } else { None };
        next.get_or_insert_with(|| part.clone()).set(field, marker(bytes, head, None, None));
    }
    next
}

fn compact_text_part<'a>(part: &Node<'a>, field: &'static str, limits: Limits) -> Option<Node<'a>> {
    let text = part.get(field)?.as_str()?;
    let bytes = text.utf8_len();
    if bytes <= limits.text {
        return None;
    }
    let mut next = part.clone();
    next.set(field, Node::Str(text.cut_utf8(limits.text)));
    next.set("goraTruncated", marker(bytes, head_of(text, limits), None, None));
    Some(next)
}

fn compact_image_part<'a>(part: &Node<'a>) -> Option<Node<'a>> {
    let data = part.get("data").filter(|d| d.is_record())?;
    let length = data.get("base64Data")?.as_str()?.utf16_len();
    // `bytes` is the payload's size in the stored JSON (base64 characters).
    let mut data = data.clone();
    data.set("base64Data", marker(length, None, None, None));
    let mut next = part.clone();
    next.set("data", data);
    Some(next)
}

fn compact_file_part<'a>(part: &Node<'a>, over: usize) -> Option<Node<'a>> {
    let url = part.get("url")?.as_str()?;
    if !url.starts_with("data:") || url.utf16_len() <= over {
        return None;
    }
    let length = url.utf16_len();
    let mut next = part.clone();
    next.set("url", Node::string(""));
    next.set("goraTruncated", marker(length, None, None, None));
    Some(next)
}

/// A part still over `limits.part`: its identifying scalars and a marker with its size.
fn stub_if_oversize<'a>(part: &Node<'a>, limits: Limits) -> Option<Node<'a>> {
    if !part.is_record() {
        return None;
    }
    let bytes = part.json_len();
    if bytes <= limits.part {
        return None;
    }
    let mut stub = Node::Obj(Vec::new());
    for key in STUB_KEYS {
        if let Some(Node::Str(value)) = part.get(key)
            && value.utf16_len() <= 200
        {
            stub.set(key, Node::Str(value.clone()));
        }
    }
    if stub.get("type").is_none() {
        let kind = part.get("type").and_then(Node::as_str).map_or_else(|| JsStr::plain("unknown"), |s| s.take_utf16(200));
        stub.set("type", Node::Str(kind));
    }
    stub.set("goraTruncated", marker(bytes, None, Some("part"), None));
    Some(stub)
}

pub fn compact_part<'a>(part: &Node<'a>, limits: Limits) -> Option<Node<'a>> {
    if !part.is_record() {
        return None;
    }
    let kind = part.get("type");
    let compacted = if is_tool_part_type(kind) {
        compact_tool_part(part, limits)
    } else {
        match kind.and_then(Node::as_str).map(JsStr::raw) {
            Some("text" | "reasoning") => compact_text_part(part, "text", limits),
            Some("file-content") => compact_text_part(part, "content", limits),
            Some("data-image") => compact_image_part(part),
            Some("file") => compact_file_part(part, limits.text),
            _ => None,
        }
    };
    match stub_if_oversize(compacted.as_ref().unwrap_or(part), limits) {
        Some(stub) => Some(stub),
        None => compacted,
    }
}

/// `metadata` and any other top-level key held to `limits.extra`.
fn compact_message_extras<'a>(message: &Node<'a>, limits: Limits) -> Option<Node<'a>> {
    let Node::Obj(members) = message else { return None };
    let mut next: Option<Vec<Member<'a>>> = None;
    for (i, Member { key, value }) in members.iter().enumerate() {
        if matches!(key.raw(), "id" | "role" | "parts") || matches!(value, Node::Null | Node::Bool(_) | Node::Num(_)) {
            continue;
        }
        let bytes = value.json_len();
        if bytes <= limits.extra {
            continue;
        }
        let replaced = if key.raw() == "metadata" && value.is_record() {
            let Node::Obj(entries) = value else { continue };
            let small = |v: &Node<'_>| match v {
                Node::Null | Node::Bool(_) | Node::Num(_) => true,
                Node::Str(s) => s.utf16_len() <= 200,
                _ => false,
            };
            let mut kept = Node::Obj(entries.iter().filter(|m| small(&m.value)).cloned().collect());
            kept.set("goraTruncated", marker(bytes, None, Some("metadata"), None));
            kept
        } else {
            marker(bytes, None, Some(&format!("extra:{}", key.decode())), None)
        };
        next.get_or_insert_with(|| members.clone())[i].value = replaced;
    }
    next.map(Node::Obj)
}

/// The message with its heavy fields replaced by markers.
pub fn compact_message<'a>(message: &Node<'a>, limits: Limits) -> Option<Node<'a>> {
    let source = message.get("parts")?.as_arr()?;
    let mut parts: Option<Vec<Node<'a>>> = None;
    for (i, part) in source.iter().enumerate() {
        if let Some(compacted) = compact_part(part, limits) {
            parts.get_or_insert_with(|| source.to_vec())[i] = compacted;
        }
    }
    let with_parts = parts.map(|parts| {
        let mut next = message.clone();
        next.set("parts", Node::Arr(parts));
        next
    });
    match compact_message_extras(with_parts.as_ref().unwrap_or(message), limits) {
        Some(next) => Some(next),
        None => with_parts,
    }
}

fn short_string<'a>(value: Option<&Node<'_>>, fallback: &'static str) -> Node<'a> {
    Node::Str(value.and_then(Node::as_str).map_or_else(|| JsStr::plain(fallback), |s| s.take_utf16(120)))
}

/// Last resort for one message over `budget` after both passes: its leading parts that fit and a `parts-tail` marker,
/// else a stub. `total` is the JSON size of the original message.
pub fn fit_message<'a>(message: &Node<'a>, budget: usize, total: usize) -> Option<Node<'a>> {
    if !message.is_record() || message.json_len() <= budget {
        return None;
    }
    let parts = message.get("parts").and_then(Node::as_arr).unwrap_or(&[]);
    let head = |parts: Vec<Node<'a>>| {
        let mut members = vec![("id", short_string(message.get("id"), "")), ("role", short_string(message.get("role"), "assistant")), ("parts", Node::Arr(parts))];
        if let Some(metadata) = message.get("metadata").filter(|m| m.is_record()) {
            members.push(("metadata", metadata.clone()));
        }
        Node::object(members)
    };
    let empty_text = |mark: Node<'a>| Node::object(vec![("type", Node::string("text")), ("text", Node::string("")), ("goraTruncated", mark)]);
    let tail = |from: usize| empty_text(marker(total, None, Some("parts-tail"), Some(from)));
    let skeleton = head(Vec::new()).json_len();
    // sizes[n]: the first n parts with a comma after each.
    let mut sizes = Vec::with_capacity(parts.len() + 1);
    let mut sum = 0;
    sizes.push(0);
    for part in parts {
        sum += part.json_len() + 1;
        sizes.push(sum);
    }
    let size = |count: usize| skeleton + sizes[count] + tail(count).json_len();
    // Keep the longest prefix that fits.
    let (mut lo, mut hi) = (0, parts.len());
    while lo < hi {
        let mid = (lo + hi).div_ceil(2);
        if size(mid) <= budget {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    if size(lo) <= budget {
        let mut kept = parts[..lo].to_vec();
        kept.push(tail(lo));
        return Some(head(kept));
    }
    Some(Node::object(vec![
        ("id", short_string(message.get("id"), "")),
        ("role", short_string(message.get("role"), "assistant")),
        ("parts", Node::Arr(vec![empty_text(marker(total, None, Some("message"), None))])),
    ]))
}

fn cap_text<'a>(part: &Node<'a>, field: &'static str, cap: usize) -> Option<Node<'a>> {
    let text = part.get(field)?.as_str()?;
    let bytes = text.utf8_len();
    if bytes <= cap {
        return None;
    }
    let mut next = part.clone();
    next.set(field, Node::Str(text.cut_utf8(cap)));
    next.set("goraTruncated", marker(bytes, None, None, None));
    Some(next)
}

fn cap_other_part<'a>(part: &Node<'a>, cap: usize) -> Option<Node<'a>> {
    match part.get("type").and_then(Node::as_str).map(JsStr::raw) {
        Some("text" | "reasoning") => cap_text(part, "text", cap),
        Some("file-content") => cap_text(part, "content", cap),
        Some("data-image") => {
            let length = part.get("data").filter(|d| d.is_record())?.get("base64Data")?.as_str()?.utf16_len();
            (length > cap).then(|| compact_image_part(part)).flatten()
        }
        Some("file") => compact_file_part(part, cap),
        _ => {
            let bytes = part.json_len();
            if bytes <= cap {
                return None;
            }
            let head = JsStr::escape(&part.to_json()).take_utf16(MARKER_HEAD_CHARS);
            let mut members = Vec::new();
            if let Some(kind) = part.get("type") {
                members.push(("type", kind.clone()));
            }
            members.push(("goraTruncated", marker(bytes, Some(head), None, None)));
            Some(Node::object(members))
        }
    }
}

/// `capToolPart`: `Some` is the capped part (`truncated: true`), `None` the part as it is.
pub fn cap_part<'a>(part: &Node<'a>, cap: usize) -> Option<Node<'a>> {
    if !part.is_record() {
        return None;
    }
    if !is_tool_part_type(part.get("type")) {
        return cap_other_part(part, cap);
    }
    let mut next: Option<Node<'a>> = None;
    for field in TOOL_FIELDS {
        let Some(value) = part.get(field).filter(|v| **v != Node::Null) else { continue };
        if value.json_len() <= cap {
            continue;
        }
        let cut = text_form(value).cut_utf8(cap);
        next.get_or_insert_with(|| part.clone()).set(field, Node::Str(cut));
    }
    next
}

/// What a slice reads: a whole part, one tool field, the message's `metadata`, or the whole message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SliceField {
    Part,
    Input,
    Output,
    Result,
    Metadata,
    Message,
}

impl SliceField {
    pub fn from_name(name: &str) -> Option<Self> {
        Some(match name {
            "part" => Self::Part,
            "input" => Self::Input,
            "output" => Self::Output,
            "result" => Self::Result,
            "metadata" => Self::Metadata,
            "message" => Self::Message,
            _ => return None,
        })
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Part => "part",
            Self::Input => "input",
            Self::Output => "output",
            Self::Result => "result",
            Self::Metadata => "metadata",
            Self::Message => "message",
        }
    }
}

/// `fieldTextOf`: the text a field reads, `None` when it does not exist.
pub fn field_text(message: &Node<'_>, part_index: Option<usize>, field: SliceField) -> Option<JsStr<'static>> {
    if !message.is_record() {
        return None;
    }
    let json = |node: &Node<'_>| JsStr::escape(&node.to_json());
    match field {
        SliceField::Message => return Some(json(message)),
        SliceField::Metadata => return message.get("metadata").map(json),
        _ => {}
    }
    let part = message.get("parts")?.as_arr()?.get(part_index?).filter(|p| **p != Node::Null)?;
    if field == SliceField::Part {
        return Some(json(part));
    }
    let value = part.get(field.name()).filter(|v| **v != Node::Null)?;
    Some(text_form(value).into_owned().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::parse;

    fn compacted(json: &str) -> String {
        let node = parse(json).unwrap();
        compact_message(&node, NORMAL).unwrap_or(node).to_json()
    }

    #[test]
    fn tool_fields_over_the_limit_become_markers() {
        let big = "x".repeat(10_000);
        let out = compacted(&format!(r#"{{"id":"m","role":"assistant","parts":[{{"type":"tool-Bash","output":"{big}","result":"ok"}}]}}"#));
        let head = "x".repeat(2000);
        assert_eq!(out, format!(r#"{{"id":"m","role":"assistant","parts":[{{"type":"tool-Bash","output":{{"__goraTruncated":true,"bytes":10002,"head":"{head}"}},"result":"ok"}}]}}"#));
    }

    #[test]
    fn a_split_pair_leaves_half_a_character() {
        let text = format!("{}😀tail", "a".repeat(1999));
        assert!(JsStr::escape(&text).take_utf16(2000).raw().ends_with("a\\ud83d"));
        assert!(JsStr::escape(&text).take_last_utf16(5).raw().starts_with("\\ude00tail"));
        assert_eq!(JsStr::escape("яяя").cut_utf8(5).raw(), "яя");
    }

    #[test]
    fn slices_count_code_points() {
        let s = JsStr::escape("aя😀\n\"bб");
        for from in 0..9 {
            for take in 0..9 {
                let (piece, taken, total) = s.code_points(from, take);
                let want: String = "aя😀\n\"bб".chars().skip(from).take(take).collect();
                assert_eq!((piece, taken, total), (JsStr::escape(&want).raw(), want.chars().count(), 7), "{from} {take}");
            }
        }
    }

    #[test]
    fn canonical_like_stringify() {
        let node = parse(r#" {"b":1.50,"2":"\/A\uD83D\uDE00\ud800","1":1e400,"b":-0} "#).unwrap();
        assert_eq!(node.to_json(), "{\"1\":null,\"2\":\"/A😀\\ud800\",\"b\":0}");
    }

    #[test]
    fn hostile_input_is_refused() {
        for bad in ["", "[", "\"a", "{\"a\"}", "01", "1.", "+1", "\"\u{1}\"", "\"\\x\"", "\"\\u12", "[1,]", "{},"] {
            assert!(parse(bad).is_err(), "{bad:?}");
        }
        assert!(parse(&"[".repeat(1_000_000)).is_err());
    }
}
