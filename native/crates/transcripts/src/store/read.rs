use super::write::form;
use super::{Result, Store, head};
use crate::compact::{self, DEFAULT_COMPACT_PAGE_BYTES, Limits, NORMAL, PAGE_ENVELOPE_BYTES, SLICE_DEFAULT_CHARS, SLICE_MAX_CHARS, SliceField, TIGHT};
use crate::json::{Node, parse};
use rusqlite::{Connection, OptionalExtension, params};
use std::fmt::Write as _;

/// `chats.getSubChatMessagesPage`.
#[derive(Clone, Copy, Debug)]
pub struct PageRequest {
    pub before: Option<usize>,
    pub limit: usize,
    pub compact: bool,
    pub max_bytes: Option<usize>,
}

/// The slice mode of `chats.getSubChatToolPart`.
#[derive(Clone, Copy, Debug)]
pub struct SliceRequest {
    pub message_index: usize,
    pub part_index: Option<usize>,
    pub field: Option<SliceField>,
    pub offset: Option<usize>,
    pub length: Option<usize>,
}

struct Row {
    rowid: i64,
    ord: usize,
    raw_bytes: usize,
    norm_bytes: usize,
}

/// Rows `[floor, end)`, newest first, until `visit` says stop.
fn rows_back(conn: &Connection, id: &str, floor: usize, end: usize, mut visit: impl FnMut(Row) -> Result<bool>) -> Result<()> {
    let mut statement = conn.prepare_cached("SELECT id, ord, raw_bytes, norm_bytes FROM msg WHERE chat = ?1 AND ord >= ?2 AND ord < ?3 ORDER BY ord DESC")?;
    let mut rows = statement.query(params![id, floor as i64, end as i64])?;
    while let Some(r) = rows.next()? {
        let row = Row { rowid: r.get(0)?, ord: r.get::<_, i64>(1)? as usize, raw_bytes: r.get::<_, i64>(2)? as usize, norm_bytes: r.get::<_, i64>(3)? as usize };
        if !visit(row)? {
            break;
        }
    }
    Ok(())
}

fn text_of(conn: &Connection, sql: &str, rowid: i64) -> Result<String> {
    Ok(conn.prepare_cached(sql)?.query_row(params![rowid], |r| r.get(0))?)
}

fn raw_json(conn: &Connection, rowid: i64) -> Result<String> {
    text_of(conn, "SELECT raw FROM body WHERE id = ?1", rowid)
}

fn made(conn: &Connection, rowid: i64, limits: Limits) -> Result<String> {
    let raw = raw_json(conn, rowid)?;
    let compacted = parse(&raw).ok().and_then(|node| compact::compact_message(&node, limits).map(|n| n.to_json()));
    Ok(compacted.unwrap_or(raw))
}

fn modes(conn: &Connection, rowid: i64) -> Result<(u8, u8)> {
    Ok(conn.prepare_cached("SELECT compact_mode, tight_mode FROM body WHERE id = ?1")?.query_row(params![rowid], |r| Ok((r.get(0)?, r.get(1)?)))?)
}

fn normal_json(conn: &Connection, rowid: i64) -> Result<String> {
    match modes(conn, rowid)?.0 {
        form::SAME => raw_json(conn, rowid),
        form::STORED => text_of(conn, "SELECT compact FROM body WHERE id = ?1", rowid),
        _ => made(conn, rowid, NORMAL),
    }
}

fn tight_json(conn: &Connection, rowid: i64) -> Result<String> {
    match modes(conn, rowid)?.1 {
        form::SAME => normal_json(conn, rowid),
        form::STORED => text_of(conn, "SELECT tight FROM body WHERE id = ?1", rowid),
        _ => made(conn, rowid, TIGHT),
    }
}

/// The compact form of the newest message of a page, when the normal one alone passes `max_bytes`.
fn squeezed(conn: &Connection, row: &Row, max_bytes: usize) -> Result<String> {
    let tight = tight_json(conn, row.rowid)?;
    if 2 + tight.len() < max_bytes {
        return Ok(tight);
    }
    let fitted = parse(&tight).ok().and_then(|node| compact::fit_message(&node, max_bytes.saturating_sub(3), row.raw_bytes).map(|n| n.to_json()));
    Ok(fitted.unwrap_or(tight))
}

/// The messages of the page newest first, and the index of its first.
fn page_messages(conn: &Connection, id: &str, total: usize, request: PageRequest) -> Result<(Vec<String>, usize)> {
    let end = request.before.unwrap_or(total).min(total);
    let floor = end.saturating_sub(request.limit);
    let mut picked: Vec<String> = Vec::new();
    let mut start = end;
    let mut size = 2;
    if request.compact {
        let requested = request.max_bytes.unwrap_or(DEFAULT_COMPACT_PAGE_BYTES).max(1);
        let max_bytes = if requested > 2 * PAGE_ENVELOPE_BYTES { requested - PAGE_ENVELOPE_BYTES } else { requested };
        rows_back(conn, id, floor, end, |row| {
            let mut bytes = row.norm_bytes + 1;
            let json = if picked.is_empty() && size + bytes > max_bytes {
                let json = squeezed(conn, &row, max_bytes)?;
                bytes = json.len() + 1;
                json
            } else {
                if !picked.is_empty() && size + bytes > max_bytes {
                    return Ok(false);
                }
                normal_json(conn, row.rowid)?
            };
            picked.push(json);
            size += bytes;
            start = row.ord;
            Ok(size < max_bytes)
        })?;
    } else if let Some(max_bytes) = request.max_bytes {
        let max_bytes = max_bytes.max(1);
        rows_back(conn, id, floor, end, |row| {
            let bytes = row.raw_bytes + 1;
            if start < end && size + bytes > max_bytes {
                return Ok(false);
            }
            picked.push(raw_json(conn, row.rowid)?);
            size += bytes;
            start = row.ord;
            Ok(size < max_bytes)
        })?;
    } else {
        rows_back(conn, id, floor, end, |row| {
            picked.push(raw_json(conn, row.rowid)?);
            Ok(true)
        })?;
        start = floor;
    }
    Ok((picked, start))
}

fn message(conn: &Connection, id: &str, index: usize) -> Result<Option<String>> {
    Ok(conn
        .prepare_cached("SELECT body.raw FROM msg JOIN body ON body.id = msg.id WHERE msg.chat = ?1 AND msg.ord = ?2")?
        .query_row(params![id, i64::try_from(index).unwrap_or(-1)], |r| r.get(0))
        .optional()?)
}

pub(super) fn export(conn: &Connection, id: &str) -> Result<Option<Vec<u8>>> {
    let opaque: Option<Option<Vec<u8>>> =
        conn.prepare_cached("SELECT opaque FROM chats WHERE id = ?1")?.query_row(params![id], |r| r.get(0)).optional()?;
    match opaque {
        None => return Ok(None),
        Some(Some(bytes)) => return Ok(Some(bytes)),
        Some(None) => {}
    }
    let size = head(conn, id)?.map_or(2, |h| h.bytes);
    let mut out = Vec::with_capacity(size);
    out.push(b'[');
    let mut statement = conn.prepare_cached("SELECT body.raw FROM msg JOIN body ON body.id = msg.id WHERE msg.chat = ?1 ORDER BY msg.ord")?;
    let mut rows = statement.query(params![id])?;
    while let Some(row) = rows.next()? {
        if out.len() > 1 {
            out.push(b',');
        }
        out.extend_from_slice(row.get_ref(0)?.as_bytes().map_err(rusqlite::Error::from)?);
    }
    out.push(b']');
    Ok(Some(out))
}

impl Store {
    /// The whole transcript, byte for byte what `JSON.stringify` of the array gives (an unreadable old value: as it was).
    pub fn export(&self, id: &str) -> Result<Option<Vec<u8>>> {
        self.snapshot(|conn| export(conn, id))
    }

    /// `{"messages":[...],"start","total","hasMore","nextBefore","revision"}`, as `compactPage`, `bytePage` or the
    /// plain slice give it. An unreadable transcript is an empty one.
    pub fn page(&self, id: &str, request: PageRequest) -> Result<Option<Vec<u8>>> {
        let found = self.snapshot(|conn| {
            let Some(head) = head(conn, id)? else { return Ok(None) };
            Ok(Some((head, page_messages(conn, id, head.count, request)?)))
        })?;
        let Some((head, (picked, start))) = found else { return Ok(None) };
        let total = head.count;
        let mut out = String::with_capacity(picked.iter().map(|m| m.len() + 1).sum::<usize>() + 128);
        out.push_str("{\"messages\":[");
        for (i, message) in picked.iter().rev().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(message);
        }
        let _ = write!(out, "],\"start\":{start},\"total\":{total},\"hasMore\":{},\"nextBefore\":{start},\"revision\":{}}}", start > 0, head.revision);
        Ok(Some(out.into_bytes()))
    }

    /// The last `count` messages as a JSON array; with `in_context` only those an agent may see (`inContext`).
    pub fn tail(&self, id: &str, count: usize, in_context: bool) -> Result<Option<Vec<u8>>> {
        if self.head(id)?.is_none() {
            return Ok(None);
        }
        let hidden = if in_context { crate::facts::EXCLUDED | crate::facts::RUN_ERROR } else { 0 };
        let rows: Vec<String> = self
            .conn
            .prepare_cached("SELECT body.raw FROM msg JOIN body ON body.id = msg.id WHERE msg.chat = ?1 AND msg.flags & ?2 = 0 ORDER BY msg.ord DESC LIMIT ?3")?
            .query_map(params![id, hidden, i64::try_from(count).unwrap_or(i64::MAX)], |r| r.get(0))?
            .collect::<std::result::Result<_, _>>()?;
        let mut out = String::from("[");
        for (i, raw) in rows.iter().rev().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(raw);
        }
        out.push(']');
        Ok(Some(out.into_bytes()))
    }

    /// One message by its index.
    pub fn message(&self, id: &str, index: usize) -> Result<Option<String>> {
        message(&self.conn, id, index)
    }

    /// `{"part","truncated"}`: one part with `input`, `output` and `result` capped (`capToolPart`).
    pub fn part(&self, id: &str, message_index: usize, part_index: usize) -> Result<Option<Vec<u8>>> {
        let Some(raw) = self.message(id, message_index)? else { return Ok(None) };
        let Ok(message) = parse(&raw) else { return Ok(None) };
        let Some(part) = message.get("parts").and_then(Node::as_arr).and_then(|p| p.get(part_index)).filter(|p| **p != Node::Null) else {
            return Ok(None);
        };
        let capped = compact::cap_part(part, compact::TOOL_PART_FIELD_CAP_BYTES);
        let mut out = String::from("{\"part\":");
        capped.as_ref().unwrap_or(part).write(&mut out);
        let _ = write!(out, ",\"truncated\":{}}}", capped.is_some());
        Ok(Some(out.into_bytes()))
    }

    /// `{"field","text","offset","length","totalChars","totalBytes","nextOffset","revision"}`: a slice of one field,
    /// counted in code points.
    pub fn slice(&self, id: &str, request: SliceRequest) -> Result<Option<Vec<u8>>> {
        let found = self.snapshot(|conn| {
            let Some(head) = head(conn, id)? else { return Ok(None) };
            Ok(message(conn, id, request.message_index)?.map(|raw| (head, raw)))
        })?;
        let Some((head, raw)) = found else { return Ok(None) };
        let Ok(message) = parse(&raw) else { return Ok(None) };
        let field = request.field.unwrap_or(SliceField::Part);
        let Some(full) = compact::field_text(&message, request.part_index, field) else { return Ok(None) };
        let from = request.offset.unwrap_or(0);
        let take = request.length.unwrap_or(SLICE_DEFAULT_CHARS).clamp(1, SLICE_MAX_CHARS);
        let (text, length, total) = full.code_points(from, take);
        let offset = from.min(total);
        let next = if offset + length < total { (offset + length).to_string() } else { "null".to_owned() };
        let out = format!(
            "{{\"field\":\"{}\",\"text\":\"{text}\",\"offset\":{offset},\"length\":{length},\"totalChars\":{total},\"totalBytes\":{},\"nextOffset\":{next},\"revision\":{}}}",
            field.name(),
            full.utf8_len(),
            head.revision
        );
        Ok(Some(out.into_bytes()))
    }
}

