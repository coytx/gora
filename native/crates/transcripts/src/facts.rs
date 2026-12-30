//! What readers used to learn by parsing a whole transcript, taken from each message once, when it is written.

use crate::json::{JsStr, Node};
use sha2::{Digest, Sha256};

pub const ASSISTANT: u32 = 1;
pub const USER: u32 = 2;
/// An assistant message that is not a service-job note (`isEngineAnswer`).
pub const ENGINE_ANSWER: u32 = 4;
pub const SERVICE_NOTE: u32 = 8;
pub const EXCLUDED: u32 = 16;
pub const RUN_ERROR: u32 = 32;
/// Has a `tool-ExitPlanMode` part with an output.
pub const PLAN_OUTPUT: u32 = 64;
/// The text mentions `tool-Edit` or `tool-Write`.
pub const MENTIONS_EDIT: u32 = 128;
/// The file totals of the TypeScript would throw on this message.
pub const STATS_BROKEN: u32 = 256;

#[derive(Debug, Default)]
pub struct Facts {
    /// The string id in escaped form.
    pub mid: Option<String>,
    pub flags: u32,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub sdk_uuid: Option<String>,
    /// `trailingScheduleWakeup`: the delay and reason, or an empty string when the last tool call is another one.
    pub wake: Option<String>,
    /// Edits per file: `[path, original, current]`, each side `[hash, lines]`.
    pub edits: Option<String>,
    /// Tool names and token usage of an assistant message.
    pub usage: Option<String>,
    /// `extractAssistantTextFromMessages` of this turn alone.
    pub turn_text: Option<String>,
    /// The last non-blank text part.
    pub last_text: Option<String>,
    /// What `lastAgentText` shows for this message.
    pub agent_text: Option<String>,
    /// The first non-blank line of an owner message.
    pub user_line: Option<String>,
}

fn string_of<'n>(node: Option<&'n Node<'_>>) -> Option<&'n str> {
    node.and_then(Node::as_str).map(JsStr::raw)
}

fn text_parts<'n, 'a>(parts: &'n [Node<'a>]) -> impl Iterator<Item = &'n JsStr<'a>> {
    parts.iter().filter(|p| string_of(p.get("type")) == Some("text")).filter_map(|p| p.get("text").and_then(Node::as_str))
}

fn is_tool_part(part: &Node<'_>) -> bool {
    crate::compact::is_tool_part_type(part.get("type"))
}

/// `toolNameOf`, a falsy name counting as none.
fn tool_name<'n>(part: &'n Node<'_>) -> Option<&'n str> {
    let kind = part.get("type").and_then(Node::as_str)?;
    let name = if kind.raw() == "dynamic-tool" { string_of(part.get("toolName")) } else { kind.raw().strip_prefix("tool-") };
    name.filter(|n| !n.is_empty())
}

/// `Number(value)` for what a tool input can hold.
fn js_number(value: Option<&Node<'_>>) -> f64 {
    match value {
        Some(Node::Null) => 0.0,
        Some(Node::Bool(b)) => f64::from(u8::from(*b)),
        Some(n @ Node::Num(_)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Node::Str(s)) => {
            let text = s.trim().decode().into_owned();
            let radix = |prefix: &str, radix| {
                text.strip_prefix(prefix)
                    .or_else(|| text.strip_prefix(&prefix.to_uppercase()))
                    .map(|d| u64::from_str_radix(d, radix).map_or(f64::NAN, |n| n as f64))
            };
            if text.is_empty() {
                0.0
            } else if let Some(n) = radix("0x", 16).or_else(|| radix("0o", 8)).or_else(|| radix("0b", 2)) {
                n
            } else if text.bytes().all(|b| b.is_ascii_digit() || b"+-.eE".contains(&b)) || matches!(text.as_str(), "Infinity" | "+Infinity" | "-Infinity") {
                text.parse().unwrap_or(f64::NAN)
            } else {
                f64::NAN
            }
        }
        _ => f64::NAN,
    }
}

fn wakeup(parts: &[Node<'_>]) -> Option<String> {
    let last = parts.iter().rev().find(|p| tool_name(p).is_some())?;
    let name = tool_name(last)?;
    if !name.to_ascii_lowercase().ends_with("schedulewakeup") {
        return Some(String::new());
    }
    let input = last.get("input");
    let field = |key: &str| input.and_then(|i| i.get(key));
    let coalesced = field("delaySeconds").filter(|v| **v != Node::Null).or_else(|| field("delay_seconds"));
    let seconds = match coalesced {
        Some(Node::Null) | None => f64::NAN,
        value => js_number(value),
    };
    let minutes = js_number(field("delayMinutes"));
    let delay = if seconds.is_finite() && seconds > 0.0 {
        seconds * 1000.0
    } else if minutes.is_finite() && minutes > 0.0 {
        minutes * 60_000.0
    } else {
        20.0 * 60_000.0
    };
    let reason = field("reason")
        .and_then(Node::as_str)
        .map(JsStr::trim)
        .filter(|r| !r.is_empty())
        .map_or_else(|| JsStr::plain("ScheduleWakeup"), |r| r.take_utf16(300));
    Some(Node::object(vec![("delayMs", Node::Num(gora_jsval::number_to_string(delay).into())), ("reason", Node::Str(reason))]).to_json())
}

/// The closing words of one answer (`extractAssistantTextFromMessages`).
fn closing_words(parts: &[Node<'_>]) -> Option<String> {
    let mut block: Vec<&JsStr<'_>> = Vec::new();
    let mut last: Vec<&JsStr<'_>> = Vec::new();
    for part in parts {
        if is_tool_part(part) {
            if !block.is_empty() {
                last = std::mem::take(&mut block);
            }
        } else if string_of(part.get("type")) == Some("text")
            && let Some(text) = part.get("text").and_then(Node::as_str)
            && !text.is_blank()
        {
            block.push(text);
        }
    }
    let joined = JsStr::join_lines(if block.is_empty() { &last } else { &block });
    let text = joined.trim();
    (!text.is_empty()).then(|| text.raw().to_owned())
}

/// Size and identity of one side of an edit: equal texts have equal escaped forms.
fn side<'a>(text: &JsStr<'_>) -> Node<'a> {
    let hash = if text.is_empty() {
        String::new()
    } else {
        Sha256::digest(text.raw().as_bytes()).iter().take(16).map(|b| format!("{b:02x}")).collect()
    };
    let lines = if text.is_empty() { 0 } else { text.lines().len() };
    Node::Arr(vec![Node::string(&hash), Node::number(lines)])
}

/// The files this message edited. `Err` where `transcriptFileStats` throws and gives no totals.
fn edits(parts: Option<&Node<'_>>) -> Result<Option<String>, ()> {
    let parts = match parts {
        Some(Node::Arr(parts)) => parts.as_slice(),
        Some(value) if value.truthy() && !matches!(value, Node::Str(_)) => return Err(()),
        _ => return Ok(None),
    };
    // (path, first original, latest current)
    let mut files: Vec<(&str, Node<'_>, Node<'_>)> = Vec::new();
    for part in parts {
        if *part == Node::Null {
            return Err(());
        }
        let write = match string_of(part.get("type")) {
            Some("tool-Edit") => false,
            Some("tool-Write") => true,
            _ => continue,
        };
        let input = part.get("input");
        let field = |key: &str| input.and_then(|i| i.get(key)).filter(|v| v.truthy());
        let Some(path) = field("file_path") else { continue };
        let Some(path) = path.as_str().map(JsStr::raw) else { return Err(()) };
        if path.contains("claude-sessions") || path.contains("Application Support") {
            continue;
        }
        let empty = JsStr::plain("");
        let text = |value: Option<&Node<'_>>| value.map_or(Ok(empty.clone()), |v| v.as_str().map(|s| s.clone().into_owned()).ok_or(()));
        let new = text(field("new_string").or_else(|| field("content")))?;
        match files.iter_mut().find(|f| f.0 == path) {
            Some(file) => file.2 = side(&new),
            None => {
                let original = if write { empty.clone() } else { text(field("old_string"))? };
                files.push((path, side(&original), side(&new)));
            }
        }
    }
    if files.is_empty() {
        return Ok(None);
    }
    let list = files.into_iter().map(|(path, original, current)| Node::Arr(vec![Node::Str(JsStr::stored(path)), original, current])).collect();
    Ok(Some(Node::Arr(list).to_json()))
}

fn usage(message: &Node<'_>, parts: &[Node<'_>]) -> Option<String> {
    let tools: Vec<Node<'_>> = parts
        .iter()
        .filter(|p| p.get("type").and_then(Node::as_str).is_some_and(|t| t.starts_with("tool-")))
        .filter_map(|p| p.get("toolName").and_then(Node::as_str).filter(|n| !n.is_empty()))
        .map(|n| Node::Str(n.clone()))
        .collect();
    let tokens = message.get("metadata").and_then(|m| m.get("usage"));
    let token = |key: &str| tokens.and_then(|u| u.get(key)).filter(|v| matches!(v, Node::Num(_))).cloned().unwrap_or(Node::number(0));
    if tools.is_empty() && !tokens.is_some_and(Node::truthy) {
        return None;
    }
    Some(Node::Arr(vec![Node::Arr(tools), token("inputTokens"), token("outputTokens")]).to_json())
}

/// The owner's first line: text parts joined, else a `content` string.
fn user_line(message: &Node<'_>, parts: &[Node<'_>]) -> Option<String> {
    let joined = JsStr::join_lines(&text_parts(parts).collect::<Vec<_>>());
    let text = if !joined.is_empty() { joined } else { message.get("content").and_then(Node::as_str)?.clone().into_owned() };
    text.lines().iter().map(JsStr::trim).find(|l| !l.is_empty()).map(|l| l.raw().to_owned())
}

pub fn facts(message: &Node<'_>, raw: &str) -> Facts {
    let mut facts = Facts { mid: string_of(message.get("id")).map(str::to_owned), ..Facts::default() };
    let role = string_of(message.get("role"));
    let metadata = message.get("metadata");
    let meta = |key: &str| metadata.and_then(|m| m.get(key));
    let parts_node = message.get("parts");
    let parts = parts_node.and_then(Node::as_arr);
    if raw.contains("tool-Edit") || raw.contains("tool-Write") {
        facts.flags |= MENTIONS_EDIT;
    }
    if string_of(meta("gora")) == Some("service-job") {
        facts.flags |= SERVICE_NOTE;
    }
    if meta("contextExcluded") == Some(&Node::Bool(true)) {
        facts.flags |= EXCLUDED;
    }
    if matches!(meta("runError"), Some(Node::Str(_))) {
        facts.flags |= RUN_ERROR;
    }
    facts.provider = string_of(meta("provider")).map(str::to_owned);
    facts.model = string_of(meta("model")).map(str::to_owned);
    facts.sdk_uuid = string_of(meta("sdkMessageUuid")).map(str::to_owned);
    // `msg.role` of a null message throws.
    if *message == Node::Null {
        facts.flags |= STATS_BROKEN;
    }
    match role {
        Some("user") => {
            facts.flags |= USER;
            facts.user_line = user_line(message, parts.unwrap_or(&[]));
        }
        Some("assistant") => {
            facts.flags |= ASSISTANT;
            let engine = facts.flags & SERVICE_NOTE == 0;
            if engine {
                facts.flags |= ENGINE_ANSWER;
            }
            match edits(parts_node) {
                Ok(edits) => facts.edits = edits,
                Err(()) => facts.flags |= STATS_BROKEN,
            }
            let list = parts.unwrap_or(&[]);
            facts.usage = usage(message, list);
            facts.last_text = text_parts(list).filter(|t| !t.is_blank()).last().map(|t| t.raw().to_owned());
            facts.agent_text = facts.last_text.clone().or_else(|| {
                message.get("content").and_then(Node::as_str).filter(|c| !c.is_blank()).map(|c| c.raw().to_owned())
            });
            if let Some(list) = parts {
                if engine {
                    facts.turn_text = closing_words(list);
                }
                facts.wake = wakeup(list);
                if list.iter().any(|p| string_of(p.get("type")) == Some("tool-ExitPlanMode") && p.get("output").is_some()) {
                    facts.flags |= PLAN_OUTPUT;
                }
            }
        }
        _ => {}
    }
    facts
}
