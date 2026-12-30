//! `transcripts.*`: the chat transcripts (crate `gora_transcripts`); Node's side is `lib/transcripts/moved/`.
//! Node counts the revisions and keeps each write until it is answered, so `apply` may be sent any number of times.
//! Answers that carry stored text are ready JSON bytes in the body.
use crate::registry::{Plan, Service};
use crate::reply::{Reply, Request, fail, no_method, params};
use crate::sched::Lane;
use gora_transcripts::{Change, Error, Import as ChatCopy, PageRequest, SliceField, SliceRequest, Store, moved_chats, read_old};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, RwLock, Weak};
use std::time::{Duration, Instant};

/// Connections kept for reading beside the writer.
const KEPT_READERS: usize = 4;

/// An import or a removal takes the log into the database after this much: each time costs `fsync`s others feel.
const COPIED_PER_CHECKPOINT: usize = 1 << 20;
const SWEPT_PER_CHECKPOINT: usize = 4 << 20;
/// Nothing left to sweep for this long: what was swept is taken into the database.
const SWEEP_IDLE: Duration = Duration::from_millis(500);
/// The sweeper rests as long as a piece took, up to this: the disk is at least half free for everything else.
const SWEEP_REST: Duration = Duration::from_millis(250);
const SWEEP_RETRY: (Duration, Duration) = (Duration::from_millis(500), Duration::from_secs(30));

/// What Node leaves in a moved row (moved/mark.ts).
const MOVED_PLACEHOLDER: &[u8] = br#"[{"gora":"moved"}]"#;

#[derive(Default)]
pub struct Transcripts {
    open: RwLock<Option<Arc<Opened>>>,
}

struct Opened {
    path: PathBuf,
    file: FileId,
    writer: Mutex<Store>,
    /// Calls waiting for the writer.
    waiting: AtomicUsize,
    readers: Mutex<Vec<Store>>,
    /// Bytes imported since the last checkpoint.
    copied: AtomicUsize,
    sweeps: Arc<Sweeps>,
}

/// Hidden names whose rows are to be removed. Never the name of an import that is still running.
#[derive(Default)]
struct Sweeps {
    names: Mutex<VecDeque<String>>,
    added: Condvar,
}

impl Sweeps {
    fn add(&self, name: String) {
        lock(&self.names).push_back(name);
        self.added.notify_one();
    }
}

#[derive(Deserialize)]
struct Open {
    path: PathBuf,
    /// `agents.db`: while it says chats are moved, a missing file is not made anew.
    agents: Option<PathBuf>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Apply {
    id: String,
    revision: i64,
    kind: String,
    #[serde(default)]
    now: i64,
}

#[derive(Deserialize)]
struct Import {
    id: String,
    agents: PathBuf,
}

#[derive(Deserialize)]
struct One {
    id: String,
}

#[derive(Deserialize)]
struct Many {
    ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    id: String,
    before: Option<usize>,
    limit: usize,
    #[serde(default)]
    compact: bool,
    max_bytes: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    id: String,
    message_index: usize,
    part_index: Option<usize>,
    field: Option<String>,
    offset: Option<usize>,
    length: Option<usize>,
}

fn refused(error: Error) -> anyhow::Error {
    let code = match error {
        Error::NotFound(_) => "TRANSCRIPTS_NOT_FOUND",
        Error::Invalid(_) | Error::Unreadable(_) => "TRANSCRIPTS_REQUEST",
        _ => "TRANSCRIPTS_DB",
    };
    fail(code, error.to_string())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Opened {
    fn read<T>(&self, work: impl FnOnce(&Store) -> gora_transcripts::Result<T>) -> gora_transcripts::Result<T> {
        let free = lock(&self.readers).pop();
        let store = match free {
            Some(store) => store,
            None => Store::open(&self.path)?,
        };
        let result = work(&store);
        let mut readers = lock(&self.readers);
        if readers.len() < KEPT_READERS {
            readers.push(store);
        }
        result
    }

    fn write<T>(&self, work: impl FnOnce(&mut Store) -> gora_transcripts::Result<T>) -> gora_transcripts::Result<T> {
        self.waiting.fetch_add(1, Ordering::SeqCst);
        let mut writer = lock(&self.writer);
        self.waiting.fetch_sub(1, Ordering::SeqCst);
        work(&mut writer)
    }

    /// One piece of a long write, after whoever waits: the mutex would as soon go to the same thread again.
    fn piece<T>(&self, work: impl FnOnce(&mut Store) -> gora_transcripts::Result<T>) -> gora_transcripts::Result<T> {
        while self.waiting.load(Ordering::SeqCst) > 0 {
            std::thread::sleep(Duration::from_millis(1));
        }
        self.write(work)
    }

    /// Beside the writer, so that nobody's `sync` finds much to write out. What is committed stays committed: one that
    /// fails is left to a later one.
    fn checkpoint(&self) {
        let _ = self.read(Store::checkpoint);
    }
}

/// Removes the rows of hidden names beside the calls, a piece at a time. A piece that fails (a full disk) is tried again
/// later. Ends when the database is let go of.
fn sweeper(opened: Weak<Opened>, sweeps: Arc<Sweeps>) {
    let (mut swept, mut retry) = (0, SWEEP_RETRY.0);
    loop {
        let name = {
            let names = lock(&sweeps.names);
            let (names, _) = sweeps.added.wait_timeout_while(names, SWEEP_IDLE, |n| n.is_empty()).unwrap_or_else(PoisonError::into_inner);
            names.front().cloned()
        };
        let Some(opened) = opened.upgrade() else { return };
        if file_id(&opened.path) != opened.file {
            return;
        }
        let Some(name) = name else {
            if swept > 0 {
                opened.checkpoint();
                swept = 0;
            }
            continue;
        };
        let began = Instant::now();
        match opened.piece(|store| store.sweep(&name)) {
            Ok(0) => {
                lock(&sweeps.names).pop_front();
            }
            Ok(bytes) => {
                retry = SWEEP_RETRY.0;
                swept += bytes;
                if swept >= SWEPT_PER_CHECKPOINT {
                    opened.checkpoint();
                    swept = 0;
                }
                drop(opened);
                std::thread::sleep(began.elapsed().min(SWEEP_REST));
            }
            Err(error) => {
                eprintln!("transcripts: removed rows stay for now: {error}");
                lock(&sweeps.names).rotate_left(1);
                drop(opened);
                std::thread::sleep(retry);
                retry = (retry * 2).min(SWEEP_RETRY.1);
            }
        }
    }
}

fn text(body: Vec<u8>) -> anyhow::Result<String> {
    String::from_utf8(body).map_err(|_| fail("TRANSCRIPTS_REQUEST", "a body that is not UTF-8"))
}

/// The file behind a path: a file that was removed or replaced keeps taking writes nothing would ever read again.
type FileId = Option<(u64, u64)>;

fn file_id(path: &Path) -> FileId {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata(path).ok().map(|m| (m.dev(), m.ino()))
    }
    #[cfg(not(unix))]
    {
        std::fs::metadata(path).ok().map(|_| (0, 0))
    }
}

impl Transcripts {
    fn opened(&self) -> anyhow::Result<Arc<Opened>> {
        let opened = self.open.read().unwrap_or_else(PoisonError::into_inner).clone();
        let opened = opened.ok_or_else(|| fail("TRANSCRIPTS_NOT_OPEN", "the transcripts database is not open"))?;
        if file_id(&opened.path) == opened.file {
            return Ok(opened);
        }
        // Gone or replaced under this process: let go, and let `open` decide what may take its place.
        let mut open = self.open.write().unwrap_or_else(PoisonError::into_inner);
        if open.as_ref().is_some_and(|now| Arc::ptr_eq(now, &opened)) {
            *open = None;
        }
        Err(fail("TRANSCRIPTS_NOT_OPEN", "the transcripts database was replaced"))
    }

    fn read<T>(&self, work: impl FnOnce(&Store) -> gora_transcripts::Result<T>) -> anyhow::Result<T> {
        self.opened()?.read(work).map_err(refused)
    }

    /// Answers only if the file written is still the one at the path.
    fn write<T>(&self, work: impl FnOnce(&mut Store) -> gora_transcripts::Result<T>) -> anyhow::Result<T> {
        let written = self.opened()?.write(work).map_err(refused)?;
        self.opened()?;
        Ok(written)
    }

    fn piece<T>(&self, work: impl FnOnce(&mut Store) -> gora_transcripts::Result<T>) -> anyhow::Result<T> {
        let written = self.opened()?.piece(work).map_err(refused)?;
        self.opened()?;
        Ok(written)
    }

    /// Takes a chat's copy out of sight; the sweeper removes its rows.
    fn remove(&self, id: &str) -> anyhow::Result<()> {
        let opened = self.opened()?;
        if let Some(hidden) = opened.write(|store| store.hide(id)).map_err(refused)? {
            opened.sweeps.add(hidden);
        }
        self.opened()?;
        Ok(())
    }

    /// Writes the pieces, then shows the chat; returns its size.
    fn copy(&self, id: &str, revision: i64, copy: &mut ChatCopy<'_>) -> anyhow::Result<usize> {
        let opened = self.opened()?;
        let mut size = 0;
        while let Some(piece) = copy.piece() {
            self.piece(|store| store.stage(copy, piece))?;
            // counted over the chats: many small ones share one checkpoint
            let added = copy.size() - size;
            size += added;
            if opened.copied.fetch_add(added, Ordering::SeqCst) + added >= COPIED_PER_CHECKPOINT {
                opened.copied.store(0, Ordering::SeqCst);
                opened.checkpoint();
            }
        }
        self.read(|store| store.check_staged(id, copy))?;
        self.piece(|store| store.publish(id, revision, copy))
    }

    fn open(&self, request: Open) -> anyhow::Result<Reply> {
        let Open { path, agents } = request;
        if self.opened().is_err() {
            let mut open = self.open.write().unwrap_or_else(PoisonError::into_inner);
            if open.is_none() {
                if let Some(agents) = agents
                    && std::fs::metadata(&path).map_or(true, |m| m.len() == 0)
                {
                    let moved = moved_chats(&agents).map_err(refused)?;
                    if moved > 0 {
                        return Err(fail(
                            "TRANSCRIPTS_MISSING",
                            format!("{} is missing while {moved} chats are moved into it: restore it from the backup", path.display()),
                        ));
                    }
                }
                let writer = Store::open(&path).map_err(refused)?;
                // what an import or a removal of a killed process left: removed beside the calls, so that a full disk
                // does not keep the file from opening
                let left = writer.leftovers().map_err(refused)?;
                let sweeps = Arc::new(Sweeps { names: Mutex::new(left.into()), added: Condvar::new() });
                let file = file_id(&path);
                let opened = Arc::new(Opened {
                    path: path.clone(),
                    file,
                    writer: Mutex::new(writer),
                    waiting: AtomicUsize::new(0),
                    readers: Mutex::default(),
                    copied: AtomicUsize::new(0),
                    sweeps: sweeps.clone(),
                });
                let weak = Arc::downgrade(&opened);
                std::thread::Builder::new().name("transcripts-sweep".into()).spawn(move || sweeper(weak, sweeps))?;
                *open = Some(opened);
            }
        }
        if self.opened()?.path != path {
            return Err(fail("TRANSCRIPTS_REQUEST", "another transcripts database is open"));
        }
        Ok(json!({}).into())
    }

    /// Copies a chat out of `agents.db`, replacing a copy left by an earlier try. It is on the disk when this answers,
    /// and shows up only whole; other writes go on meanwhile. An unreadable old value is not copied.
    fn import(&self, request: Import) -> anyhow::Result<Reply> {
        let Some((revision, old)) = read_old(&request.agents, &request.id).map_err(refused)? else {
            return Ok(json!({ "found": false }).into());
        };
        // A row already emptied holds no transcript: the copy made of it before is the only one.
        if old == MOVED_PLACEHOLDER {
            return Ok(json!({ "found": false }).into());
        }
        self.remove(&request.id)?;
        let (mut readable, mut count, mut bytes) = (false, 0, old.len());
        if let Some(mut copy) = ChatCopy::read(&old) {
            let copied = self.copy(&request.id, revision, &mut copy);
            if copied.is_err()
                && let Ok(opened) = self.opened()
            {
                opened.sweeps.add(copy.name().to_owned());
            }
            (readable, bytes, count) = (true, copied?, copy.count());
        }
        Ok(json!({
            "found": true, "readable": readable, "revision": revision, "octets": old.len(),
            "count": count, "bytes": bytes,
        })
        .into())
    }
}

impl Service for Transcripts {
    fn plan(&self, method: &str, _params: &Value) -> Option<Plan> {
        match method {
            "open" => Some(Lane::Quick.into()),
            "sync" | "apply" | "export" | "page" | "part" | "fileStats" | "planKeys" | "chatStats" => Some(Lane::Heavy.into()),
            "import" => Some(Lane::Long.into()),
            _ => None,
        }
    }

    fn call(&self, request: Request) -> anyhow::Result<Reply> {
        let body = |body: Option<Vec<u8>>| match body {
            Some(body) => Reply::new(json!({ "found": true }), body),
            None => json!({ "found": false }).into(),
        };
        Ok(match request.method.as_str() {
            "open" => self.open(params(&request.params)?)?,
            "sync" => {
                self.write(Store::sync)?;
                json!({}).into()
            }
            "import" => self.import(params(&request.params)?)?,
            "apply" => {
                let p: Apply = params(&request.params)?;
                if p.kind == "delete" {
                    self.remove(&p.id)?;
                    return Ok(json!({}).into());
                }
                let payload = text(request.body)?;
                let change = match p.kind.as_str() {
                    "append" => Change::Append { messages: &payload, now_ms: p.now },
                    "replace" => Change::Replace { items: &payload },
                    _ => return Err(fail("TRANSCRIPTS_REQUEST", "an unknown kind of write")),
                };
                let head = self.write(|store| store.apply(&p.id, p.revision, change))?;
                json!({ "revision": head.revision, "count": head.count, "bytes": head.bytes }).into()
            }
            "export" => {
                let p: One = params(&request.params)?;
                body(self.read(|store| store.export(&p.id))?)
            }
            "page" => {
                let p: Page = params(&request.params)?;
                let page = PageRequest { before: p.before, limit: p.limit, compact: p.compact, max_bytes: p.max_bytes };
                body(self.read(|store| store.page(&p.id, page))?)
            }
            "part" => {
                let p: Part = params(&request.params)?;
                let sliced = p.field.is_some() || p.offset.is_some() || p.length.is_some();
                body(match (sliced, p.part_index) {
                    (false, Some(part)) => self.read(|store| store.part(&p.id, p.message_index, part))?,
                    _ => {
                        let field = p.field.as_deref().map(|name| SliceField::from_name(name).ok_or_else(|| fail("TRANSCRIPTS_REQUEST", "an unknown field")));
                        let slice = SliceRequest {
                            message_index: p.message_index,
                            part_index: p.part_index,
                            field: field.transpose()?,
                            offset: p.offset,
                            length: p.length,
                        };
                        self.read(|store| store.slice(&p.id, slice))?
                    }
                })
            }
            "fileStats" => {
                let ids = params::<Many>(&request.params)?.ids;
                let found = self.read(|store| ids.iter().map(|id| store.file_stats(id)).collect::<gora_transcripts::Result<Vec<_>>>())?;
                let stats: Vec<Value> = found
                    .into_iter()
                    .map(|s| {
                        s.map_or(Value::Null, |s| {
                            json!({ "additions": s.additions, "deletions": s.deletions, "fileCount": s.file_count, "hasEdits": s.has_edits })
                        })
                    })
                    .collect();
                json!({ "stats": stats }).into()
            }
            "planKeys" => {
                let ids = params::<Many>(&request.params)?.ids;
                let keys = self.read(|store| ids.iter().map(|id| store.pending_plan_key(id)).collect::<gora_transcripts::Result<Vec<_>>>())?;
                json!({ "keys": keys }).into()
            }
            "chatStats" => {
                let ids = params::<Many>(&request.params)?.ids;
                let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
                let s = self.read(|store| store.chat_stats(&ids))?;
                json!({
                    "messageCount": s.message_count, "userMessageCount": s.user_message_count,
                    "assistantMessageCount": s.assistant_message_count, "toolCalls": s.tool_calls, "toolUsage": s.tool_usage,
                    "totalInputTokens": s.total_input_tokens, "totalOutputTokens": s.total_output_tokens,
                })
                .into()
            }
            other => return Err(no_method(other)),
        })
    }
}
