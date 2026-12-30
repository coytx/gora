use super::{Error, Result, Store, head, json_size};
use crate::compact::{NORMAL, TIGHT, compact_message};
use crate::facts::{self, Facts};
use crate::json::{JsStr, Node, parse};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

/// Up to this size the compact forms are made from the message when a page asks (a page of them parses about a
/// megabyte at most); above it they are kept ready, so that a huge tool output never slows a page.
const COMPACT_STORED_OVER: usize = 32 * 1024;

/// What one transaction of an import or of a removal holds at most, unless one message alone is larger: other writes
/// wait for a transaction, not for a whole chat.
const PIECE_BYTES: usize = 1 << 20;
/// Smaller for a removal: nobody waits for it, so it holds the writer only briefly.
const SWEEP_BYTES: usize = 256 << 10;

/// Starts the chat name of rows nothing reads: a copy that is not whole yet, or a chat being removed. No chat id has it.
const HIDDEN: char = '\u{1}';

fn hidden_name() -> String {
    let mut bytes = [0u8; 16];
    let _ = getrandom::fill(&mut bytes);
    std::iter::once(HIDDEN.to_string()).chain(bytes.iter().map(|b| format!("{b:02x}"))).collect()
}

/// An old transcript being copied: `piece` makes the next messages ready without the database, `Store::stage` writes
/// them under a name nothing reads, and `Store::publish` shows them all at once.
pub struct Import<'a> {
    rest: std::vec::IntoIter<Node<'a>>,
    hidden: String,
    count: usize,
    raw_sum: usize,
    /// Of what `JSON.stringify(JSON.parse(old))` gives, from the messages as they were made ready.
    expected: Sha256,
}

/// Messages ready for one transaction.
pub struct Piece {
    first: usize,
    messages: Vec<Prepared>,
}

/// The hash of an array whose items, each after its `[` or `,`, are in `hash`.
fn closed(mut hash: Sha256, count: usize) -> [u8; 32] {
    if count == 0 {
        hash.update(b"[");
    }
    hash.update(b"]");
    hash.finalize().into()
}

fn add(hash: &mut Sha256, at: usize, raw: &[u8]) {
    hash.update(if at == 0 { b"[" } else { b"," });
    hash.update(raw);
}

impl<'a> Import<'a> {
    /// `None` when the old value is not a JSON array.
    pub fn read(old: &'a [u8]) -> Option<Import<'a>> {
        let Ok(Node::Arr(messages)) = parse(std::str::from_utf8(old).ok()?) else { return None };
        Some(Import { rest: messages.into_iter(), hidden: hidden_name(), count: 0, raw_sum: 0, expected: Sha256::new() })
    }

    pub fn piece(&mut self) -> Option<Piece> {
        let (first, mut bytes, mut messages) = (self.count, 0, Vec::new());
        while bytes < PIECE_BYTES {
            let Some(message) = self.rest.next() else { break };
            let prepared = prepare(&message);
            add(&mut self.expected, self.count, prepared.raw.as_bytes());
            self.count += 1;
            bytes += prepared.raw.len();
            messages.push(prepared);
        }
        self.raw_sum += bytes;
        (!messages.is_empty()).then_some(Piece { first, messages })
    }

    /// Under which the rows stand until they are published: what `sweep` removes when the copy is given up.
    pub fn name(&self) -> &str {
        &self.hidden
    }

    /// Size of the messages made ready so far.
    pub fn size(&self) -> usize {
        self.raw_sum
    }

    /// Messages made ready so far.
    pub fn count(&self) -> usize {
        self.count
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Appended {
    pub revision: i64,
    pub appended: usize,
    pub count: usize,
    pub bytes: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Imported {
    pub count: usize,
    pub bytes: usize,
    /// The old value was a JSON array and is now rows. Otherwise it is kept byte for byte.
    pub readable: bool,
    /// The export equals the old value byte for byte, not only as `JSON.stringify` would write it.
    pub identical: bool,
    /// Of what `export` gives now.
    pub sha256: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Forked {
    pub count: usize,
    pub fork_at_sdk_uuid: Option<String>,
}

/// Which message a call means.
#[derive(Clone, Copy, Debug)]
pub enum Target<'a> {
    Id(&'a str),
    Index(usize),
    /// `metadata.sdkMessageUuid`
    SdkUuid(&'a str),
}

/// What a write of the server does to a transcript.
#[derive(Clone, Copy, Debug)]
pub enum Change<'a> {
    /// A JSON array of messages.
    Append { messages: &'a str, now_ms: i64 },
    /// The new transcript as a JSON array: a number keeps the message now at that index, `{"m": message}` is a new one.
    Replace { items: &'a str },
}

/// A message of a replacement.
enum Item<'a> {
    Keep(usize),
    New(Node<'a>),
}

fn append_in(tx: &Connection, id: &str, mut messages: Vec<Node<'_>>, now_ms: i64) -> Result<Appended> {
    for message in &mut messages {
        stamp(message, now_ms);
    }
    messages.retain(|m| !is_empty_assistant(m));
    let before = writable(tx, id)?;
    let (mut added, mut bytes) = (0, 0);
    for message in &messages {
        let known = match message.get("id") {
            Some(Node::Str(mid)) => tx.prepare_cached("SELECT 1 FROM msg WHERE chat = ?1 AND mid = ?2")?.exists(params![id, mid.raw()])?,
            _ => {
                let hash = fingerprint(&message.to_json());
                tx.prepare_cached("SELECT 1 FROM msg WHERE chat = ?1 AND mid IS NULL AND hash = ?2")?.exists(params![id, &hash[..]])?
            }
        };
        if known {
            continue;
        }
        let prepared = prepare(message);
        insert(tx, id, before.count + added, &prepared)?;
        added += 1;
        bytes += prepared.raw.len();
    }
    let after = finish_added(tx, id, added, bytes)?;
    Ok(Appended { revision: after.revision, appended: added, count: after.count, bytes: after.bytes })
}

fn replace_in(tx: &Connection, id: &str, items: Vec<Item<'_>>) -> Result<i64> {
    let mut old: Vec<Option<(i64, i64, Vec<u8>)>> = Vec::new();
    {
        let mut statement = tx.prepare_cached("SELECT id, ord, hash FROM msg WHERE chat = ?1 ORDER BY ord")?;
        let mut rows = statement.query(params![id])?;
        while let Some(row) = rows.next()? {
            old.push(Some((row.get(0)?, row.get(1)?, row.get(2)?)));
        }
    }
    // Rows named by index are taken first, so that an equal new message cannot take one of them.
    let kept = items
        .iter()
        .map(|item| match item {
            Item::Keep(at) => old.get_mut(*at).and_then(Option::take).ok_or(Error::Invalid("a replacement keeps a message that is not there")).map(Some),
            Item::New(_) => Ok(None),
        })
        .collect::<Result<Vec<_>>>()?;
    let mut by_hash: HashMap<Vec<u8>, Vec<(i64, i64)>> = HashMap::new();
    for (rowid, ord, hash) in old.iter().rev().flatten() {
        by_hash.entry(hash.clone()).or_default().push((*rowid, *ord));
    }
    for (ord, (item, kept)) in items.iter().zip(kept).enumerate() {
        let same = match (item, kept) {
            (_, Some((rowid, was, _))) => Some((rowid, was)),
            (Item::New(message), None) => by_hash.get_mut(&fingerprint(&message.to_json())[..]).and_then(Vec::pop),
            (Item::Keep(_), None) => None,
        };
        match (same, item) {
            (Some((rowid, was)), _) => {
                if was != ord as i64 {
                    tx.prepare_cached("UPDATE msg SET ord = ?2 WHERE id = ?1")?.execute(params![rowid, ord as i64])?;
                }
            }
            (None, Item::New(message)) => {
                insert(tx, id, ord, &prepare(message))?;
            }
            (None, Item::Keep(_)) => {}
        }
    }
    for (rowid, _) in by_hash.into_values().flatten() {
        remove(tx, rowid)?;
    }
    Ok(finish(tx, id)?.revision)
}

/// What tells two stored messages apart without reading them.
fn fingerprint(raw: &str) -> [u8; 32] {
    *blake3::hash(raw.as_bytes()).as_bytes()
}

/// How a compact form is kept (`body.compact_mode`, `body.tight_mode`).
pub(super) mod form {
    /// The same as the form before it: `raw` for the compact one, the compact one for the tight one.
    pub const SAME: u8 = 0;
    pub const STORED: u8 = 1;
    /// Made from `raw` when asked.
    pub const MADE: u8 = 2;
}

/// A message ready to be written.
struct Prepared {
    raw: String,
    /// Of the compact form, stored or not.
    norm_bytes: usize,
    compact: Option<String>,
    compact_mode: u8,
    tight: Option<String>,
    tight_mode: u8,
    hash: [u8; 32],
    facts: Facts,
}

fn prepare(message: &Node<'_>) -> Prepared {
    let raw = message.to_json();
    let mut compact = compact_message(message, NORMAL).map(|n| n.to_json());
    let norm_bytes = compact.as_ref().unwrap_or(&raw).len();
    let mut tight = None;
    let (compact_mode, tight_mode) = if raw.len() <= COMPACT_STORED_OVER {
        (if compact.take().is_some() { form::MADE } else { form::SAME }, form::MADE)
    } else {
        let made = compact_message(message, TIGHT).map(|n| n.to_json());
        let tight_mode = if made.as_deref().unwrap_or(&raw) == compact.as_deref().unwrap_or(&raw) {
            form::SAME
        } else {
            tight = Some(made.unwrap_or_else(|| raw.clone()));
            form::STORED
        };
        (if compact.is_some() { form::STORED } else { form::SAME }, tight_mode)
    };
    let hash = fingerprint(&raw);
    let facts = facts::facts(message, &raw);
    Prepared { raw, norm_bytes, compact, compact_mode, tight, tight_mode, hash, facts }
}

fn insert(conn: &Connection, chat: &str, ord: usize, m: &Prepared) -> Result<i64> {
    conn.prepare_cached(
        "INSERT INTO msg (chat, ord, mid, flags, raw_bytes, norm_bytes, hash, provider, model, sdk_uuid, wake, edits, usage)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
    )?
    .execute(params![
        chat,
        ord as i64,
        m.facts.mid,
        m.facts.flags,
        m.raw.len() as i64,
        m.norm_bytes as i64,
        &m.hash[..],
        m.facts.provider,
        m.facts.model,
        m.facts.sdk_uuid,
        m.facts.wake,
        m.facts.edits,
        m.facts.usage,
    ])?;
    let rowid = conn.last_insert_rowid();
    conn.prepare_cached(
        "INSERT INTO body (id, raw, compact, compact_mode, tight, tight_mode, turn_text, last_text, agent_text, user_line)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
    )?
    .execute(params![
        rowid,
        m.raw,
        m.compact,
        m.compact_mode,
        m.tight,
        m.tight_mode,
        m.facts.turn_text,
        m.facts.last_text,
        m.facts.agent_text,
        m.facts.user_line,
    ])?;
    Ok(rowid)
}

fn remove(conn: &Connection, rowid: i64) -> Result<()> {
    conn.prepare_cached("DELETE FROM body WHERE id = ?1")?.execute(params![rowid])?;
    conn.prepare_cached("DELETE FROM msg WHERE id = ?1")?.execute(params![rowid])?;
    Ok(())
}

fn begin(conn: &mut Connection) -> Result<Transaction<'_>> {
    Ok(conn.transaction_with_behavior(TransactionBehavior::Immediate)?)
}

/// The head of a transcript that may be written: it exists and is an array.
fn writable(conn: &Connection, id: &str) -> Result<super::Head> {
    let head = head(conn, id)?.ok_or_else(|| Error::NotFound(id.to_owned()))?;
    if head.readable { Ok(head) } else { Err(Error::Unreadable(id.to_owned())) }
}

fn expect_revision(id: &str, expected: i64, actual: i64) -> Result<()> {
    if expected == actual { Ok(()) } else { Err(Error::Conflict { id: id.to_owned(), expected, actual }) }
}

/// Recounts the chat after its rows changed and moves its revision on.
fn finish(conn: &Connection, id: &str) -> Result<super::Head> {
    conn.prepare_cached(
        "UPDATE chats SET revision = revision + 1,
           count = (SELECT count(*) FROM msg WHERE chat = ?1), raw_sum = (SELECT coalesce(sum(raw_bytes), 0) FROM msg WHERE chat = ?1)
         WHERE id = ?1",
    )?
    .execute(params![id])?;
    head(conn, id)?.ok_or_else(|| Error::NotFound(id.to_owned()))
}

/// The same, told what was added: an append must not walk the whole chat.
fn finish_added(conn: &Connection, id: &str, added: usize, added_bytes: usize) -> Result<super::Head> {
    conn.prepare_cached("UPDATE chats SET revision = revision + 1, count = count + ?2, raw_sum = raw_sum + ?3 WHERE id = ?1")?
        .execute(params![id, added as i64, added_bytes as i64])?;
    head(conn, id)?.ok_or_else(|| Error::NotFound(id.to_owned()))
}

fn new_chat(conn: &Connection, id: &str, revision: i64, opaque: Option<&[u8]>) -> Result<()> {
    if head(conn, id)?.is_some() {
        return Err(Error::Exists(id.to_owned()));
    }
    conn.prepare_cached("INSERT INTO chats (id, revision, count, raw_sum, opaque) VALUES (?1, ?2, 0, 0, ?3)")?.execute(params![id, revision, opaque])?;
    Ok(())
}

fn insert_all(conn: &Connection, id: &str, messages: &[Node<'_>]) -> Result<()> {
    let mut sum = 0;
    for (ord, message) in messages.iter().enumerate() {
        let prepared = prepare(message);
        sum += prepared.raw.len();
        insert(conn, id, ord, &prepared)?;
    }
    conn.prepare_cached("UPDATE chats SET count = ?2, raw_sum = ?3 WHERE id = ?1")?.execute(params![id, messages.len() as i64, sum as i64])?;
    Ok(())
}

fn parse_array(json: &str) -> Result<Vec<Node<'_>>> {
    match parse(json) {
        Ok(Node::Arr(items)) => Ok(items),
        Ok(_) => Err(Error::Invalid("Sub-chat messages must be a JSON array")),
        Err(_) => Err(Error::Invalid("Sub-chat messages must be valid JSON")),
    }
}

fn parse_message(json: &str) -> Result<Node<'_>> {
    parse(json).map_err(|_| Error::Invalid("Sub-chat messages must be valid JSON"))
}

/// `metadata.createdAt` (ms) on a message with an id that does not have one (`stampCreatedAt`).
fn stamp(message: &mut Node<'_>, now_ms: i64) {
    if !matches!(message.get("id"), Some(Node::Str(_))) {
        return;
    }
    let mut metadata = match message.get("metadata") {
        None => Node::Obj(Vec::new()),
        Some(m @ Node::Obj(_)) => m.clone(),
        Some(_) => return,
    };
    if matches!(metadata.get("createdAt"), Some(Node::Num(_))) {
        return;
    }
    metadata.set("createdAt", Node::Num(now_ms.to_string().into()));
    message.set("metadata", metadata);
}

/// An assistant turn with nothing to show (`isEmptyAssistantMessage`).
fn is_empty_assistant(message: &Node<'_>) -> bool {
    if message.get("role").and_then(Node::as_str).is_none_or(|r| r.raw() != "assistant") {
        return false;
    }
    let Some(parts) = message.get("parts").and_then(Node::as_arr) else { return false };
    parts.iter().all(|part| match part.get("type").and_then(Node::as_str).map(JsStr::raw) {
        None => true,
        Some("text") => part.get("text").and_then(Node::as_str).is_none_or(JsStr::is_blank),
        Some(kind) => matches!(kind, "step-start" | "reasoning" | "tool-ToolSearch" | "tool-Thinking"),
    })
}

/// The rowid of the first message the target names, and its index.
fn find(conn: &Connection, chat: &str, target: Target<'_>) -> Result<Option<(i64, usize)>> {
    let row = |r: &rusqlite::Row<'_>| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)? as usize));
    let found = match target {
        Target::Id(id) => conn
            .prepare_cached("SELECT id, ord FROM msg WHERE chat = ?1 AND mid = ?2 ORDER BY ord LIMIT 1")?
            .query_row(params![chat, JsStr::escape(id).raw()], row)
            .optional()?,
        Target::Index(index) => conn
            .prepare_cached("SELECT id, ord FROM msg WHERE chat = ?1 AND ord = ?2")?
            .query_row(params![chat, index as i64], row)
            .optional()?,
        Target::SdkUuid(uuid) => conn
            .prepare_cached("SELECT id, ord FROM msg WHERE chat = ?1 AND sdk_uuid = ?2 ORDER BY ord LIMIT 1")?
            .query_row(params![chat, JsStr::escape(uuid).raw()], row)
            .optional()?,
    };
    Ok(found)
}

fn raw_of(conn: &Connection, rowid: i64) -> Result<String> {
    Ok(conn.prepare_cached("SELECT raw FROM body WHERE id = ?1")?.query_row(params![rowid], |r| r.get(0))?)
}

/// Puts a new form of a message in the place of an old row.
fn rewrite(conn: &Connection, chat: &str, rowid: i64, ord: usize, message: &Node<'_>) -> Result<()> {
    remove(conn, rowid)?;
    insert(conn, chat, ord, &prepare(message))?;
    Ok(())
}

impl Store {
    /// A new transcript with these messages at revision 0 (a new or forked sub-chat).
    pub fn create(&mut self, id: &str, messages: &str) -> Result<()> {
        let messages = parse_array(messages)?;
        let tx = begin(&mut self.conn)?;
        new_chat(&tx, id, 0, None)?;
        insert_all(&tx, id, &messages)?;
        tx.commit()?;
        Ok(())
    }

    /// Adds the messages whose id (without one: whose JSON) is not there yet. Every call moves the revision on, as
    /// `appendSubChatMessages` does. New messages are stamped with `now_ms`; empty assistant turns are left out.
    pub fn append(&mut self, id: &str, messages: &str, now_ms: i64) -> Result<Appended> {
        let messages = parse_array(messages)?;
        let tx = begin(&mut self.conn)?;
        let appended = append_in(&tx, id, messages, now_ms)?;
        tx.commit()?;
        Ok(appended)
    }

    /// The whole transcript replaced, only if it is still at `expected_revision`. Messages that did not change keep
    /// their rows, wherever they moved.
    pub fn replace(&mut self, id: &str, expected_revision: i64, messages: &str) -> Result<i64> {
        let messages = parse_array(messages)?;
        let tx = begin(&mut self.conn)?;
        expect_revision(id, expected_revision, writable(&tx, id)?.revision)?;
        let revision = replace_in(&tx, id, messages.into_iter().map(Item::New).collect())?;
        tx.commit()?;
        Ok(revision)
    }

    /// One write of the server, which counts the revisions itself and keeps the write until it is answered: applied once,
    /// however often it is sent. A write at or below the stored revision has been applied already.
    pub fn apply(&mut self, id: &str, revision: i64, change: Change<'_>) -> Result<super::Head> {
        let tx = begin(&mut self.conn)?;
        let before = writable(&tx, id)?;
        if revision <= before.revision {
            return Ok(before);
        }
        match change {
            Change::Append { messages, now_ms } => {
                append_in(&tx, id, parse_array(messages)?, now_ms)?;
            }
            Change::Replace { items } => {
                let items = parse_array(items)?
                    .into_iter()
                    .map(|item| match item {
                        Node::Obj(ref fields) if fields.len() == 1 => {
                            item.get("m").cloned().map(Item::New).ok_or(Error::Invalid("a replacement item without a message"))
                        }
                        other => other.as_f64().map(|n| Item::Keep(n as usize)).ok_or(Error::Invalid("a replacement item of an unknown kind")),
                    })
                    .collect::<Result<Vec<_>>>()?;
                replace_in(&tx, id, items)?;
            }
        }
        tx.prepare_cached("UPDATE chats SET revision = ?2 WHERE id = ?1")?.execute(params![id, revision])?;
        let after = head(&tx, id)?.ok_or_else(|| Error::NotFound(id.to_owned()))?;
        tx.commit()?;
        Ok(after)
    }

    /// One message replaced. With `expected_revision` only if nothing else was written meanwhile.
    pub fn replace_message(&mut self, id: &str, expected_revision: Option<i64>, target: Target<'_>, message: &str) -> Result<i64> {
        let message = parse_message(message)?;
        let tx = begin(&mut self.conn)?;
        let actual = writable(&tx, id)?.revision;
        if let Some(expected) = expected_revision {
            expect_revision(id, expected, actual)?;
        }
        let (rowid, ord) = find(&tx, id, target)?.ok_or(Error::MessageNotFound)?;
        rewrite(&tx, id, rowid, ord, &message)?;
        let after = finish(&tx, id)?;
        tx.commit()?;
        Ok(after.revision)
    }

    /// The answer of an interrupted turn, put after the owner message it answers (`insertInterruptedAnswer`). Without
    /// that message it goes before a trailing owner message, else to the end. False when there is nothing to store.
    pub fn insert_interrupted(&mut self, id: &str, user_message_id: Option<&str>, message: &str, now_ms: i64) -> Result<bool> {
        let mut message = parse_message(message)?;
        if is_empty_assistant(&message) {
            return Ok(false);
        }
        let Some(mid) = message.get("id").and_then(Node::as_str).map(|s| s.raw().to_owned()) else {
            return Err(Error::Invalid("an interrupted answer needs an id"));
        };
        stamp(&mut message, now_ms);
        let tx = begin(&mut self.conn)?;
        let count = writable(&tx, id)?.count;
        if tx.prepare_cached("SELECT 1 FROM msg WHERE chat = ?1 AND mid = ?2")?.exists(params![id, mid])? {
            return Ok(false);
        }
        let own = match user_message_id.filter(|u| !u.is_empty()) {
            Some(user) => find(&tx, id, Target::Id(user))?,
            None => None,
        };
        let at = match own {
            Some((_, ord)) => ord + 1,
            None => {
                let last_is_user = count > 0
                    && tx
                        .prepare_cached("SELECT 1 FROM msg WHERE chat = ?1 AND ord = ?2 AND flags & ?3 != 0")?
                        .exists(params![id, count as i64 - 1, facts::USER])?;
                if last_is_user { count - 1 } else { count }
            }
        };
        tx.prepare_cached("UPDATE msg SET ord = ord + 1 WHERE chat = ?1 AND ord >= ?2")?.execute(params![id, at as i64])?;
        let prepared = prepare(&message);
        insert(&tx, id, at, &prepared)?;
        finish_added(&tx, id, 1, prepared.raw.len())?;
        tx.commit()?;
        Ok(true)
    }

    /// Rollback: the messages up to and including the target, the `shouldResume` mark moved to it
    /// (`chats.rollbackToMessage`). To undo, `replace` with an `export` taken before.
    pub fn truncate_after(&mut self, id: &str, expected_revision: i64, target: Target<'_>) -> Result<i64> {
        let tx = begin(&mut self.conn)?;
        expect_revision(id, expected_revision, writable(&tx, id)?.revision)?;
        let (_, last) = find(&tx, id, target)?.ok_or(Error::MessageNotFound)?;
        let rows: Vec<(i64, i64)> = tx
            .prepare_cached("SELECT id, ord FROM msg WHERE chat = ?1 ORDER BY ord")?
            .query_map(params![id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?;
        for (rowid, ord) in rows {
            let ord = ord as usize;
            if ord > last {
                remove(&tx, rowid)?;
                continue;
            }
            let raw = raw_of(&tx, rowid)?;
            let mut message = parse_message(&raw)?;
            if !message.is_record() {
                continue;
            }
            let mut metadata = message.get("metadata").filter(|m| m.is_record()).cloned().unwrap_or(Node::Obj(Vec::new()));
            metadata.remove("shouldResume");
            if ord == last {
                metadata.set("shouldResume", Node::Bool(true));
            }
            message.set("metadata", metadata);
            if message.to_json() != raw {
                rewrite(&tx, id, rowid, ord, &message)?;
            }
        }
        let after = finish(&tx, id)?;
        tx.commit()?;
        Ok(after.revision)
    }

    /// `chats.forkSubChat`: `destination` gets the messages of `source` up to the target, with new ids.
    pub fn fork(&mut self, source: &str, destination: &str, message_id: &str, message_index: Option<usize>, now_ms: i64) -> Result<Forked> {
        let tx = begin(&mut self.conn)?;
        let count = writable(&tx, source)?.count;
        let cutoff = match find(&tx, source, Target::Id(message_id))? {
            Some((_, ord)) => ord,
            None => message_index.filter(|i| *i < count).ok_or(Error::MessageNotFound)?,
        };
        let raws: Vec<String> = tx
            .prepare_cached("SELECT body.raw FROM msg JOIN body ON body.id = msg.id WHERE msg.chat = ?1 AND msg.ord <= ?2 ORDER BY msg.ord")?
            .query_map(params![source, cutoff as i64], |r| r.get(0))?
            .collect::<std::result::Result<_, _>>()?;
        let mut messages = raws.iter().map(|raw| parse_message(raw)).collect::<Result<Vec<_>>>()?;
        let last_answer = messages.iter().rposition(is_engine_answer);
        let fork_at = last_answer
            .and_then(|i| messages[i].get("metadata")?.get("sdkMessageUuid"))
            .filter(|v| v.truthy())
            .cloned();
        for (i, message) in messages.iter_mut().enumerate() {
            if !message.is_record() {
                *message = Node::Obj(Vec::new());
            }
            let claude = is_claude_answer(message);
            let mut metadata = message.get("metadata").filter(|m| m.is_record()).cloned().unwrap_or(Node::Obj(Vec::new()));
            metadata.remove("shouldResume");
            // Only Claude forks a session: another engine's id would make the fork write into the source's own.
            if metadata.get("sessionId").is_some_and(Node::truthy) && !claude {
                metadata.remove("sessionId");
            }
            if Some(i) == last_answer && fork_at.is_some() {
                metadata.set("shouldForkResume", Node::Bool(true));
            }
            message.set("id", Node::string(&format!("fork-{now_ms}-{i}-{}", random_suffix())));
            message.set("metadata", metadata);
        }
        new_chat(&tx, destination, 0, None)?;
        insert_all(&tx, destination, &messages)?;
        tx.commit()?;
        Ok(Forked { count: messages.len(), fork_at_sdk_uuid: fork_at.and_then(|v| v.as_str().map(|s| s.decode().into_owned())) })
    }

    /// Removes a transcript; false when there was none.
    pub fn delete(&mut self, id: &str) -> Result<bool> {
        let tx = begin(&mut self.conn)?;
        tx.prepare_cached("DELETE FROM body WHERE id IN (SELECT id FROM msg WHERE chat = ?1)")?.execute(params![id])?;
        tx.prepare_cached("DELETE FROM msg WHERE chat = ?1")?.execute(params![id])?;
        let removed = tx.prepare_cached("DELETE FROM chats WHERE id = ?1")?.execute(params![id])?;
        tx.commit()?;
        Ok(removed > 0)
    }

    /// Runs `write` with its commit on the disk when it returns.
    fn durably<T>(&mut self, write: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        self.set_durable(true)?;
        let written = write(&mut self.conn);
        self.set_durable(false)?;
        written
    }

    /// Runs `write` without the checkpoint its commit could start: that one writes and syncs while the writer is taken.
    fn deferred<T>(&mut self, write: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let every: i64 = self.conn.query_row("PRAGMA wal_autocheckpoint", [], |r| r.get(0))?;
        self.conn.query_row("PRAGMA wal_autocheckpoint = 0", [], |_| Ok(()))?;
        let written = write(&mut self.conn);
        self.conn.query_row(&format!("PRAGMA wal_autocheckpoint = {every}"), [], |_| Ok(()))?;
        written
    }

    /// Moves what is committed from the log into the database, as far as it can without making anybody wait. Any
    /// connection may do it; a writer goes on beside it.
    pub fn checkpoint(&self) -> Result<()> {
        self.conn.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()))?;
        Ok(())
    }

    /// One piece of an import. Not yet on the disk: `checkpoint` takes it there, `publish` at the latest.
    pub fn stage(&mut self, import: &Import<'_>, piece: Piece) -> Result<()> {
        self.deferred(|conn| {
            let tx = begin(conn)?;
            for (at, message) in piece.messages.iter().enumerate() {
                insert(&tx, &import.hidden, piece.first + at, message)?;
            }
            Ok(tx.commit()?)
        })
    }

    /// Reads the staged rows back and compares them with what the old value gives.
    pub fn check_staged(&self, id: &str, import: &Import<'_>) -> Result<[u8; 32]> {
        let back = self.snapshot(|conn| {
            let mut statement = conn.prepare_cached("SELECT body.raw FROM msg JOIN body ON body.id = msg.id WHERE msg.chat = ?1 ORDER BY msg.ord")?;
            let mut rows = statement.query(params![import.hidden])?;
            let (mut hash, mut count) = (Sha256::new(), 0);
            while let Some(row) = rows.next()? {
                add(&mut hash, count, row.get_ref(0)?.as_bytes().map_err(rusqlite::Error::from)?);
                count += 1;
            }
            Ok(closed(hash, count))
        })?;
        if back == closed(import.expected.clone(), import.count) { Ok(back) } else { Err(Error::Verify(id.to_owned())) }
    }

    /// Shows the staged messages as the chat `id`, in one transaction; returns the size of the transcript.
    pub fn publish(&mut self, id: &str, revision: i64, import: &Import<'_>) -> Result<usize> {
        self.durably(|conn| {
            let tx = begin(conn)?;
            new_chat(&tx, id, revision, None)?;
            tx.prepare_cached("UPDATE chats SET count = ?2, raw_sum = ?3 WHERE id = ?1")?
                .execute(params![id, import.count as i64, import.raw_sum as i64])?;
            let renamed = tx.prepare_cached("UPDATE msg SET chat = ?2 WHERE chat = ?1")?.execute(params![import.hidden, id])?;
            if renamed != import.count || import.rest.len() != 0 {
                return Err(Error::Verify(id.to_owned()));
            }
            tx.commit()?;
            Ok(json_size(import.count, import.raw_sum))
        })
    }

    /// Takes a chat out of sight in one short transaction; `sweep` then removes the rows. `None` when it had none.
    pub fn hide(&mut self, id: &str) -> Result<Option<String>> {
        let hidden = hidden_name();
        let tx = begin(&mut self.conn)?;
        let rows = tx.prepare_cached("UPDATE msg SET chat = ?2 WHERE chat = ?1")?.execute(params![id, hidden])?;
        tx.prepare_cached("DELETE FROM chats WHERE id = ?1")?.execute(params![id])?;
        tx.commit()?;
        Ok((rows > 0).then_some(hidden))
    }

    /// Removes about a piece of the rows of a hidden name and returns their size; 0 when there were none left.
    pub fn sweep(&mut self, hidden: &str) -> Result<usize> {
        self.deferred(|conn| sweep_piece(conn, hidden))
    }

    /// Hidden names still there: of an import or a removal that a process did not finish.
    pub fn leftovers(&self) -> Result<Vec<String>> {
        let found = self
            .conn
            .prepare_cached("SELECT DISTINCT chat FROM msg WHERE chat >= char(1) AND chat < char(2)")?
            .query_map([], |r| r.get(0))?
            .collect::<std::result::Result<_, _>>()?;
        Ok(found)
    }

    /// Takes the value of the old `sub_chats.messages` column. An array becomes rows, which are read back and compared
    /// with what `JSON.stringify(JSON.parse(old))` gives before the chat is shown. Anything else is kept as it is.
    pub fn import(&mut self, id: &str, revision: i64, old: &[u8]) -> Result<Imported> {
        let Some(mut import) = Import::read(old) else {
            let tx = begin(&mut self.conn)?;
            new_chat(&tx, id, revision, Some(old))?;
            tx.commit()?;
            return Ok(Imported { count: 0, bytes: old.len(), readable: false, identical: true, sha256: Sha256::digest(old).into() });
        };
        let copied = self.copy(id, revision, &mut import);
        if copied.is_err() {
            while self.sweep(&import.hidden)? > 0 {}
        }
        let (bytes, sha256) = copied?;
        let identical = sha256[..] == Sha256::digest(old)[..];
        Ok(Imported { count: import.count, bytes, readable: true, identical, sha256 })
    }

    fn copy(&mut self, id: &str, revision: i64, import: &mut Import<'_>) -> Result<(usize, [u8; 32])> {
        while let Some(piece) = import.piece() {
            self.stage(import, piece)?;
            self.checkpoint()?;
        }
        let sha256 = self.check_staged(id, import)?;
        Ok((self.publish(id, revision, import)?, sha256))
    }
}

/// The rows of `Store::sweep`.
fn sweep_piece(conn: &mut Connection, hidden: &str) -> Result<usize> {
    let tx = begin(conn)?;
    let mut rows = Vec::new();
    let mut bytes = 0;
    {
        let mut statement = tx.prepare_cached("SELECT id, raw_bytes FROM msg WHERE chat = ?1 ORDER BY ord")?;
        let mut found = statement.query(params![hidden])?;
        while bytes < SWEEP_BYTES {
            let Some(row) = found.next()? else { break };
            rows.push(row.get::<_, i64>(0)?);
            bytes += row.get::<_, i64>(1)? as usize;
        }
    }
    for rowid in &rows {
        remove(&tx, *rowid)?;
    }
    tx.commit()?;
    Ok(bytes)
}

fn is_engine_answer(message: &Node<'_>) -> bool {
    message.get("role").and_then(Node::as_str).is_some_and(|r| r.raw() == "assistant")
        && message.get("metadata").and_then(|m| m.get("gora")).and_then(Node::as_str).is_none_or(|g| g.raw() != "service-job")
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36 && s.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })
}

/// `/^(?:opus|sonnet|haiku|fable)(?:[- _]?\d+(?:[.-]\d+)*)?$/i`
fn is_claude_alias(model: &str) -> bool {
    let model = model.to_ascii_lowercase();
    let Some(rest) = ["opus", "sonnet", "haiku", "fable"].iter().find_map(|name| model.strip_prefix(name)) else { return false };
    if rest.is_empty() {
        return true;
    }
    let rest = rest.strip_prefix(['-', ' ', '_']).unwrap_or(rest);
    rest.split(['.', '-']).all(|group| !group.is_empty() && group.bytes().all(|b| b.is_ascii_digit()))
}

/// A Claude answer by its own metadata (`isClaudeAnswer`; older answers name no provider).
fn is_claude_answer(message: &Node<'_>) -> bool {
    let Some(metadata) = message.get("metadata") else { return false };
    let text = |key: &str| metadata.get(key).and_then(Node::as_str).map(JsStr::raw);
    let claude_provider = matches!(text("provider"), Some("claude-code" | "claude"));
    if claude_provider {
        return true;
    }
    if !is_engine_answer(message) || !text("sessionId").is_some_and(is_uuid) || metadata.get("provider").is_some() {
        return false;
    }
    text("model").is_some_and(|m| m.to_ascii_lowercase().starts_with("claude-") || is_claude_alias(m))
        || matches!(metadata.get("totalCostUsd"), Some(Node::Num(_)))
        || text("sdkMessageUuid").is_some_and(is_uuid)
}

/// Five characters like `Math.random().toString(36).slice(2, 7)`.
fn random_suffix() -> String {
    let mut bytes = [0u8; 5];
    // Ids only have to differ; the position is in them too.
    let _ = getrandom::fill(&mut bytes);
    bytes.iter().filter_map(|b| char::from_digit(u32::from(b % 36), 36)).collect()
}
