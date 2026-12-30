//! What the server used to learn by parsing whole transcripts, from the small rows.

use crate::facts::{ASSISTANT, ENGINE_ANSWER, EXCLUDED, MENTIONS_EDIT, PLAN_OUTPUT, RUN_ERROR, STATS_BROKEN, USER};
use crate::json::{JsStr, Node, parse};
use crate::store::{Result, Store, head};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashMap;

/// `transcriptFileStats`: the file changes of a sub-chat's Edit and Write calls.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FileStats {
    pub additions: usize,
    pub deletions: usize,
    pub file_count: usize,
    pub has_edits: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Wakeup {
    pub delay_ms: f64,
    pub reason: String,
}

/// Hash and line count of one side of an edit.
type Side = (String, usize);

/// The counts of `chats.getChatStats`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ChatStats {
    pub message_count: usize,
    pub user_message_count: usize,
    pub assistant_message_count: usize,
    pub tool_calls: usize,
    /// Calls per tool name, in the order the names first appear.
    pub tool_usage: Vec<(String, usize)>,
    pub total_input_tokens: f64,
    pub total_output_tokens: f64,
}

fn decoded(stored: &str) -> String {
    JsStr::stored(stored).decode().into_owned()
}

fn file_stats(conn: &Connection, id: &str) -> Result<Option<FileStats>> {
    if !head(conn, id)?.is_some_and(|h| h.readable) {
        return Ok(None);
    }
    let any = |mask: u32| -> Result<bool> {
        Ok(conn.prepare_cached("SELECT 1 FROM msg WHERE chat = ?1 AND flags & ?2 != 0 LIMIT 1")?.exists(params![id, mask])?)
    };
    if any(STATS_BROKEN)? {
        return Ok(None);
    }
    let mut stats = FileStats { has_edits: any(MENTIONS_EDIT)?, ..FileStats::default() };
    // path -> ((hash, lines) of the original, of the current)
    let mut files: HashMap<String, (Side, Side)> = HashMap::new();
    let mut statement = conn.prepare_cached("SELECT edits FROM msg WHERE chat = ?1 AND edits IS NOT NULL ORDER BY ord")?;
    let mut rows = statement.query(params![id])?;
    while let Some(row) = rows.next()? {
        let text: String = row.get(0)?;
        let Ok(list) = parse(&text) else { continue };
        for file in list.as_arr().unwrap_or(&[]) {
            let Some([path, original, current]) = file.as_arr() else { continue };
            let side = |node: &Node<'_>| {
                let pair = node.as_arr()?;
                Some((pair.first()?.as_str()?.raw().to_owned(), pair.get(1)?.as_f64()? as usize))
            };
            let (Some(path), Some(original), Some(current)) = (path.as_str(), side(original), side(current)) else { continue };
            files.entry(path.raw().to_owned()).and_modify(|f| f.1 = current.clone()).or_insert((original, current));
        }
    }
    for (original, current) in files.into_values() {
        if original.0 == current.0 {
            continue;
        }
        stats.additions += current.1;
        stats.deletions += original.1;
        stats.file_count += 1;
    }
    Ok(Some(stats))
}

impl Store {
    /// `None` when there is no readable transcript (the row is skipped, as in TypeScript).
    pub fn file_stats(&self, id: &str) -> Result<Option<FileStats>> {
        self.snapshot(|conn| file_stats(conn, id))
    }

    /// The newest message with a flag of `mask`; `None` too when an owner message comes later and `stop_at_user`.
    fn newest(&self, id: &str, stop_at_user: bool, mask: u32) -> Result<Option<(usize, Option<String>, u32)>> {
        let stop = if stop_at_user { USER } else { 0 };
        let found = self
            .conn()
            .prepare_cached("SELECT ord, mid, flags FROM msg WHERE chat = ?1 AND flags & ?2 != 0 ORDER BY ord DESC LIMIT 1")?
            .query_row(params![id, stop | mask], |r| Ok((r.get::<_, i64>(0)? as usize, r.get::<_, Option<String>>(1)?, r.get::<_, u32>(2)?)))
            .optional()?;
        Ok(found.filter(|f| f.2 & stop == 0))
    }

    fn message_key(ord: usize, mid: Option<String>) -> String {
        mid.filter(|m| !m.is_empty()).map_or_else(|| format!("#{ord}"), |m| decoded(&m))
    }

    /// `pendingPlanMessageKey`: the chat waits for the owner to approve a plan.
    pub fn pending_plan_key(&self, id: &str) -> Result<Option<String>> {
        Ok(self.newest(id, true, ENGINE_ANSWER)?.filter(|f| f.2 & PLAN_OUTPUT != 0).map(|f| Self::message_key(f.0, f.1)))
    }

    /// `lastAssistantMessageKey`.
    pub fn last_answer_key(&self, id: &str) -> Result<Option<String>> {
        Ok(self.newest(id, false, ENGINE_ANSWER)?.map(|f| Self::message_key(f.0, f.1)))
    }

    /// `trailingScheduleWakeup`.
    pub fn trailing_wakeup(&self, id: &str) -> Result<Option<Wakeup>> {
        let found: Option<(u32, Option<String>)> = self
            .conn()
            .prepare_cached("SELECT flags, wake FROM msg WHERE chat = ?1 AND (flags & ?2 != 0 OR (flags & ?3 != 0 AND wake IS NOT NULL)) ORDER BY ord DESC LIMIT 1")?
            .query_row(params![id, USER, ASSISTANT], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let Some((flags, Some(wake))) = found else { return Ok(None) };
        if flags & USER != 0 {
            return Ok(None);
        }
        let Ok(node) = parse(&wake) else { return Ok(None) };
        let delay = node.get("delayMs").and_then(Node::as_f64);
        let reason = node.get("reason").and_then(Node::as_str);
        Ok(delay.zip(reason).map(|(delay_ms, reason)| Wakeup { delay_ms, reason: reason.decode().into_owned() }))
    }

    fn column(&self, sql: &str, id: &str, mask: u32) -> Result<Option<String>> {
        Ok(self.conn().prepare_cached(sql)?.query_row(params![id, mask], |r| r.get::<_, Option<String>>(0)).optional()?.flatten())
    }

    /// `extractAssistantTextFromMessages`: the closing words of the turn after the last owner message.
    pub fn turn_text(&self, id: &str) -> Result<String> {
        let found: Option<(u32, Option<String>)> = self
            .conn()
            .prepare_cached(
                "SELECT msg.flags, body.turn_text FROM msg JOIN body ON body.id = msg.id
                 WHERE msg.chat = ?1 AND (msg.flags & ?2 != 0 OR body.turn_text IS NOT NULL) ORDER BY msg.ord DESC LIMIT 1",
            )?
            .query_row(params![id, USER], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        Ok(match found {
            Some((flags, Some(text))) if flags & USER == 0 => decoded(&text),
            _ => String::new(),
        })
    }

    /// `lastAgentText`, or an empty string.
    pub fn last_agent_text(&self, id: &str) -> Result<String> {
        let sql = "SELECT body.agent_text FROM msg JOIN body ON body.id = msg.id WHERE msg.chat = ?1 AND msg.flags & ?2 != 0 AND body.agent_text IS NOT NULL ORDER BY msg.ord DESC LIMIT 1";
        Ok(self.column(sql, id, ASSISTANT)?.map(|t| decoded(&t)).unwrap_or_default())
    }

    /// `lastAnswer` of automations: the newest answer's last text without markdown marks.
    pub fn last_answer_text(&self, id: &str) -> Result<Option<String>> {
        let sql = "SELECT body.last_text FROM msg JOIN body ON body.id = msg.id WHERE msg.chat = ?1 AND msg.flags & ?2 != 0 ORDER BY msg.ord DESC LIMIT 1";
        Ok(self.column(sql, id, ENGINE_ANSWER)?.map(|t| JsStr::stored(&t).strip_line_marks().trim().decode().into_owned()))
    }

    /// The first non-blank line of the first owner message (card titles).
    pub fn first_user_line(&self, id: &str) -> Result<Option<String>> {
        let sql = "SELECT body.user_line FROM msg JOIN body ON body.id = msg.id WHERE msg.chat = ?1 AND msg.flags & ?2 != 0 ORDER BY msg.ord LIMIT 1";
        Ok(self.column(sql, id, USER)?.map(|t| decoded(&t)))
    }

    /// The model the newest owner message names for `provider` (`modelNamedFor`).
    pub fn model_named(&self, id: &str, provider: &str) -> Result<Option<String>> {
        let found: Option<Option<String>> = self
            .conn()
            .prepare_cached("SELECT model FROM msg WHERE chat = ?1 AND flags & ?2 != 0 AND provider = ?3 ORDER BY ord DESC LIMIT 1")?
            .query_row(params![id, USER, JsStr::escape(provider).raw()], |r| r.get(0))
            .optional()?;
        Ok(found.flatten().filter(|m| !m.is_empty()).map(|m| decoded(&m)))
    }

    /// `chats.getChatStats` over these sub-chats.
    pub fn chat_stats(&self, ids: &[&str]) -> Result<ChatStats> {
        let mut stats = ChatStats::default();
        let mut statement = self.conn().prepare_cached("SELECT flags, usage FROM msg WHERE chat = ?1 ORDER BY ord")?;
        for id in ids {
            let mut rows = statement.query(params![id])?;
            while let Some(row) = rows.next()? {
                let flags: u32 = row.get(0)?;
                stats.message_count += 1;
                if flags & USER != 0 {
                    stats.user_message_count += 1;
                }
                if flags & ASSISTANT == 0 {
                    continue;
                }
                stats.assistant_message_count += 1;
                let Some(usage) = row.get::<_, Option<String>>(1)? else { continue };
                let Ok(node) = parse(&usage) else { continue };
                let Some([tools, input, output]) = node.as_arr() else { continue };
                for tool in tools.as_arr().unwrap_or(&[]) {
                    let Some(name) = tool.as_str().map(|n| n.decode().into_owned()) else { continue };
                    stats.tool_calls += 1;
                    match stats.tool_usage.iter_mut().find(|t| t.0 == name) {
                        Some(entry) => entry.1 += 1,
                        None => stats.tool_usage.push((name, 1)),
                    }
                }
                stats.total_input_tokens += input.as_f64().unwrap_or(0.0);
                stats.total_output_tokens += output.as_f64().unwrap_or(0.0);
            }
        }
        Ok(stats)
    }

    /// `documentConversationExcerpt`: the newest owner and agent texts for a fresh provider, as a JSON array, or empty.
    pub fn document_excerpt(&self, id: &str) -> Result<String> {
        let mut statement = self.conn().prepare_cached(
            "SELECT body.raw FROM msg JOIN body ON body.id = msg.id WHERE msg.chat = ?1 AND msg.flags & ?2 != 0 AND msg.flags & ?3 = 0 ORDER BY msg.ord DESC",
        )?;
        let mut found = statement.query(params![id, USER | ASSISTANT, EXCLUDED | RUN_ERROR])?;
        let mut rows: Vec<String> = Vec::new();
        let mut budget: usize = 12_000;
        while rows.len() < 24 && budget > 0 {
            let Some(row) = found.next()? else { break };
            let raw: String = row.get(0)?;
            let Ok(message) = parse(&raw) else { continue };
            let content = message.get("content");
            let parts = message.get("parts").and_then(Node::as_arr).or_else(|| content.and_then(Node::as_arr)).unwrap_or(&[]);
            let text = match content.and_then(Node::as_str) {
                Some(content) => content.clone().into_owned(),
                None => {
                    let texts: Vec<_> = parts
                        .iter()
                        .filter(|p| p.get("type").and_then(Node::as_str).is_some_and(|t| t.raw() == "text"))
                        .filter_map(|p| p.get("text").and_then(Node::as_str))
                        .collect();
                    JsStr::join_lines(&texts)
                }
            };
            if text.is_empty() {
                continue;
            }
            let Some(role) = message.get("role") else { continue };
            let entry = Node::object(vec![("role", role.clone()), ("text", Node::Str(text.take_last_utf16(budget.min(4000))))]).to_json();
            // `.length`, not bytes.
            let cost: usize = entry.chars().map(char::len_utf16).sum();
            if cost > budget {
                continue;
            }
            budget -= cost;
            rows.push(entry);
        }
        if rows.is_empty() {
            return Ok(String::new());
        }
        rows.reverse();
        Ok(format!("[{}]", rows.join(",")))
    }

    /// The sub-chats among `ids` whose transcript JSON is `LIKE pattern ESCAPE '\'` (the space chat search). A match
    /// lies inside one message: one that would span two is not found.
    pub fn matching(&self, ids: &[&str], pattern: &str) -> Result<Vec<String>> {
        let conn = self.conn();
        let mut in_messages = conn.prepare_cached("SELECT 1 FROM msg JOIN body ON body.id = msg.id WHERE msg.chat = ?1 AND body.raw LIKE ?2 ESCAPE '\\' LIMIT 1")?;
        let mut in_opaque = conn.prepare_cached("SELECT 1 FROM chats WHERE id = ?1 AND CAST(opaque AS TEXT) LIKE ?2 ESCAPE '\\'")?;
        let mut found = Vec::new();
        for id in ids {
            if in_messages.exists(params![id, pattern])? || in_opaque.exists(params![id, pattern])? {
                found.push((*id).to_owned());
            }
        }
        Ok(found)
    }
}
