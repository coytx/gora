//! `profile-store.ts`, `pipeline/state.ts` and the shot references of `shots.ts`: the owner's and the pipeline's records in
//! the profile's key/value store. A malformed value reads as empty.
use crate::error::{DesignError, Result};
use crate::js;
use crate::keys::is_word;
use crate::parse::parse_json;
use crate::schema::{self, limits};
use crate::zod::{Field, NumCheck, Schema, StrCheck, opt, req};
pub use gora_scan::design::service::ScanStore as Kv;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

pub mod pipeline_limits {
    pub const SHOT_BYTES: u64 = 8 * 1024 * 1024;
    pub const SHOTS_PER_SCREEN: usize = 36;
    pub const SHOTS: usize = 1000;
    pub const NOTES_PER_SCREEN: usize = 30;
    pub const NOTES: usize = 1200;
    pub const NOTE_TEXT: usize = 1000;
    pub const BUILD_TASKS: usize = 30;
    pub const IMPACT_LISTED: usize = 200;
}

pub const SHOT_VIEWPORTS: [&str; 3] = ["phone", "tablet", "desktop"];
pub const SHOT_THEMES: [&str; 2] = ["light", "dark"];
const SHOT_MIMES: [&str; 3] = ["image/png", "image/jpeg", "image/webp"];
const NOTE_KINDS: [&str; 3] = ["comment", "accepted", "unaccepted"];
pub const DESIGN_BUILD_PREFIX: &str = "design-build:";
pub const RUNNING_TASK_STATUSES: [&str; 3] = ["running", "needs_input", "stalled"];
const TERMINAL: [&str; 3] = ["done", "failed", "cancelled"];
const MAX_TASKS: usize = 600;

pub fn approvals_key(project: &str) -> String {
    format!("design.approvals.v1:{project}")
}
pub fn claims_key(project: &str) -> String {
    format!("design.claims.v1:{project}")
}
pub fn shots_key(project: &str) -> String {
    format!("design.shots.v1:{project}")
}
pub fn pipeline_key(project: &str) -> String {
    format!("design.pipeline.v1:{project}")
}
pub fn tasks_key(project: &str) -> String {
    format!("design.tasks.v1:{project}")
}

/// `getJson`: `None` when absent, empty or not JSON.
pub fn get_json(kv: &dyn Kv, key: &str) -> Option<Value> {
    let value = kv.get(key).filter(|v| !v.is_empty())?;
    parse_json(&value).ok()
}

/// What a store answers when the record changed since it was read (another process writes it too).
pub const KV_CONFLICT: &str = "the record changed while it was being written";

/// Read, change and write again from the start until the write is made from what is stored.
pub fn retried<T>(mut change: impl FnMut() -> Result<T>) -> Result<T> {
    for _ in 0..8 {
        match change() {
            Err(e) if e.message == KV_CONFLICT => continue,
            done => return done,
        }
    }
    change()
}

pub fn set_json<T: Serialize>(kv: &dyn Kv, key: &str, value: &T) -> Result<()> {
    let value = serde_json::to_value(value).map_err(|e| DesignError::plain(e.to_string()))?;
    kv.set(key, &gora_jsval::stringify(&value)).map_err(DesignError::plain)
}

/// The stored value when it fits the schema, as zod would hand it over.
fn load<T: serde::de::DeserializeOwned>(kv: &dyn Kv, key: &str, schema: &Schema) -> Option<T> {
    let value = schema.safe_parse(&get_json(kv, key)?).ok()?;
    T::deserialize(value).ok()
}

// ---- approvals ----
/// `{brand?, ux?}` as parsed; an invalid value reads as none.
pub fn load_approvals(kv: &dyn Kv, project: &str) -> Map<String, Value> {
    match load::<Value>(kv, &approvals_key(project), &schema::APPROVALS) {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

/// `files` (ux stage): the hash of each file as approved.
pub fn save_approval(kv: &dyn Kv, project: &str, stage: &str, hash: &str, now: i64, files: Option<Map<String, Value>>) -> Result<Map<String, Value>> {
    retried(|| {
        let mut next = load_approvals(kv, project);
        let mut entry = Map::new();
        entry.insert("stage".into(), stage.into());
        entry.insert("hash".into(), hash.into());
        entry.insert("at".into(), now.into());
        if let Some(files) = files.clone().filter(|f| !f.is_empty()) {
            entry.insert("files".into(), Value::Object(files));
        }
        next.insert(stage.into(), Value::Object(entry));
        set_json(kv, &approvals_key(project), &next)?;
        Ok(next)
    })
}

pub fn clear_approval(kv: &dyn Kv, project: &str, stage: &str) -> Result<Map<String, Value>> {
    retried(|| {
        let mut next = load_approvals(kv, project);
        next.shift_remove(stage);
        set_json(kv, &approvals_key(project), &next)?;
        Ok(next)
    })
}

// ---- claims ----
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Claim {
    pub key: String,
    pub by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub since: i64,
    pub expires_at: i64,
}

#[derive(Deserialize)]
struct Claims {
    claims: Vec<Claim>,
}

static CLAIMS: LazyLock<Schema> = LazyLock::new(|| Schema::Object {
    fields: vec![req(
        "claims",
        Schema::Array {
            item: Box::new(Schema::Object {
                fields: vec![
                    req("key", screen_ref()),
                    req("by", text_min1(120)),
                    opt("note", Schema::Str { trim: true, checks: vec![StrCheck::Max(200)] }),
                    req("since", int_min0()),
                    req("expiresAt", int_min0()),
                ],
                strict: true,
                refine: None,
            }),
            min: None,
            max: Some(limits::SCREENS),
        },
    )],
    strict: true,
    refine: None,
});

fn screen_ref() -> Schema {
    Schema::Str {
        trim: true,
        checks: vec![StrCheck::Max(400), StrCheck::Test(crate::keys::is_screen_key, "expected a screen key like screen:web/orders.list")],
    }
}
fn text_min1(max: usize) -> Schema {
    Schema::Str { trim: true, checks: vec![StrCheck::Min(1), StrCheck::Max(max)] }
}
fn int_min0() -> Schema {
    Schema::Num(vec![NumCheck::Int, NumCheck::Min(0.0)])
}

/// The claims that still hold.
pub fn load_claims(kv: &dyn Kv, project: &str, now: i64) -> Vec<Claim> {
    load::<Claims>(kv, &claims_key(project), &CLAIMS).map_or_else(Vec::new, |c| c.claims.into_iter().filter(|c| c.expires_at > now).collect())
}

fn save_claims(kv: &dyn Kv, project: &str, claims: &[Claim]) -> Result<()> {
    set_json(kv, &claims_key(project), &json!({ "claims": claims }))
}

pub fn claim_on(kv: &dyn Kv, project: &str, key: &str, now: i64) -> Option<Claim> {
    load_claims(kv, project, now).into_iter().find(|c| c.key == key)
}

pub struct Rejected {
    pub key: String,
    pub held_by: String,
    pub until: i64,
}

#[derive(Default)]
pub struct ClaimResult {
    pub claimed: Vec<Claim>,
    pub rejected: Vec<Rejected>,
}

/// Claim screens for `by` (a chat id); a screen held by someone else is refused, one's own claim is renewed.
pub fn claim_screens(kv: &dyn Kv, project: &str, by: &str, keys: &[String], note: Option<&str>, now: i64) -> Result<ClaimResult> {
    retried(|| {
        let mut next = load_claims(kv, project, now);
        let mut result = ClaimResult::default();
        for key in keys {
            let held = next.iter().position(|c| &c.key == key);
            if let Some(i) = held
                && next[i].by != by
            {
                result.rejected.push(Rejected { key: key.clone(), held_by: next[i].by.clone(), until: next[i].expires_at });
                continue;
            }
            let claim = Claim {
                key: key.clone(),
                by: by.to_owned(),
                note: note.filter(|n| !n.is_empty()).map(str::to_owned),
                since: held.map_or(now, |i| next[i].since),
                expires_at: now + limits::CLAIM_TTL_MS,
            };
            match held {
                Some(i) => next[i] = claim.clone(),
                None => next.push(claim.clone()),
            }
            result.claimed.push(claim);
        }
        save_claims(kv, project, &next)?;
        Ok(result)
    })
}

/// Release `by`'s claims: the named screens, or all of theirs (`None`). The keys released.
pub fn release_screens(kv: &dyn Kv, project: &str, by: &str, keys: Option<&[String]>, now: i64) -> Result<Vec<String>> {
    retried(|| {
        let current = load_claims(kv, project, now);
        let released: Vec<String> = current.iter().filter(|c| c.by == by && keys.is_none_or(|k| k.contains(&c.key))).map(|c| c.key.clone()).collect();
        if !released.is_empty() {
            let left: Vec<Claim> = current.into_iter().filter(|c| !released.contains(&c.key)).collect();
            save_claims(kv, project, &left)?;
        }
        Ok(released)
    })
}

/// Drop every claim on the screens that were removed.
pub fn drop_claims(kv: &dyn Kv, project: &str, keys: &[String], now: i64) -> Result<()> {
    retried(|| {
        let current = load_claims(kv, project, now);
        if current.iter().any(|c| keys.contains(&c.key)) {
            let left: Vec<Claim> = current.into_iter().filter(|c| !keys.contains(&c.key)).collect();
            save_claims(kv, project, &left)?;
        }
        Ok(())
    })
}

// ---- shot references ----
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Shot {
    pub id: String,
    pub screen: String,
    pub state: String,
    pub viewport: String,
    pub theme: String,
    pub asset_id: String,
    pub sha256: String,
    pub bytes: u64,
    pub mime: String,
    pub at: i64,
    pub by: String,
}

impl Shot {
    pub fn slot(&self) -> (&str, &str, &str, &str) {
        (&self.screen, &self.state, &self.viewport, &self.theme)
    }
}

fn lower_digits(s: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}
fn exact(test: fn(&str) -> bool) -> Schema {
    Schema::Str { trim: false, checks: vec![StrCheck::Test(test, "Invalid")] }
}
fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub static SHOT: LazyLock<Schema> = LazyLock::new(|| Schema::Object {
    fields: vec![
        req("id", exact(|s| s.strip_prefix("shot-").is_some_and(|r| lower_digits(r, 6, 32)))),
        req("screen", screen_ref()),
        req("state", Schema::Str { trim: false, checks: vec![StrCheck::Test(is_word, "Invalid"), StrCheck::Max(48)] }),
        req("viewport", Schema::Enum(&SHOT_VIEWPORTS)),
        req("theme", Schema::Enum(&SHOT_THEMES)),
        req("assetId", exact(|s| lower_digits(s, 8, 64))),
        req("sha256", exact(is_sha256)),
        req("bytes", Schema::Num(vec![NumCheck::Int, NumCheck::Min(1.0), NumCheck::Max(pipeline_limits::SHOT_BYTES as f64)])),
        req("mime", Schema::Enum(&SHOT_MIMES)),
        req("at", int_min0()),
        req("by", Schema::Str { trim: false, checks: vec![StrCheck::Min(1), StrCheck::Max(120)] }),
    ],
    strict: true,
    refine: None,
});

/// The stored references; an invalid entry is skipped.
pub fn load_shots(kv: &dyn Kv, project: &str) -> Vec<Shot> {
    let raw = get_json(kv, &shots_key(project));
    let Some(Value::Array(list)) = raw.as_ref().and_then(|r| r.get("shots")) else { return Vec::new() };
    list.iter()
        .filter_map(|item| SHOT.safe_parse(item).ok())
        .filter_map(|v| Shot::deserialize(v).ok())
        .take(pipeline_limits::SHOTS)
        .collect()
}

pub fn save_shots(kv: &dyn Kv, project: &str, shots: &[Shot]) -> Result<()> {
    set_json(kv, &shots_key(project), &json!({ "shots": shots }))
}

// ---- acceptances and notes ----
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Acceptance {
    pub screen: String,
    pub hash: String,
    pub shot_ids: Vec<String>,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub without_shots: Option<bool>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Note {
    pub id: String,
    pub screen: String,
    pub text: String,
    pub kind: String,
    pub at: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct PipelineState {
    pub acceptances: Vec<Acceptance>,
    pub notes: Vec<Note>,
}

fn list_field(name: &'static str, item: Vec<Field>, max: usize) -> Field {
    req(name, Schema::Array { item: Box::new(Schema::Object { fields: item, strict: true, refine: None }), min: None, max: Some(max) })
}

static PIPELINE: LazyLock<Schema> = LazyLock::new(|| Schema::Object {
    fields: vec![
        list_field(
            "acceptances",
            vec![
                req("screen", screen_ref()),
                req("hash", exact(is_sha256)),
                req("shotIds", Schema::Array { item: Box::new(Schema::Str { trim: false, checks: vec![StrCheck::Max(48)] }), min: None, max: Some(pipeline_limits::SHOTS_PER_SCREEN) }),
                req("at", Schema::Num(vec![NumCheck::Int, NumCheck::Positive])),
                opt("comment", Schema::Str { trim: false, checks: vec![StrCheck::Max(pipeline_limits::NOTE_TEXT)] }),
                opt("withoutShots", Schema::Bool),
            ],
            400,
        ),
        list_field(
            "notes",
            vec![
                req("id", exact(|s| s.strip_prefix("note-").is_some_and(|r| lower_digits(r, 6, 32)))),
                req("screen", screen_ref()),
                req("text", text_min1(pipeline_limits::NOTE_TEXT)),
                req("kind", Schema::Enum(&NOTE_KINDS)),
                req("at", int_min0()),
            ],
            pipeline_limits::NOTES,
        ),
    ],
    strict: true,
    refine: None,
});

pub fn load_pipeline_state(kv: &dyn Kv, project: &str) -> PipelineState {
    load(kv, &pipeline_key(project), &PIPELINE).unwrap_or_default()
}

/// Refuses a state that breaks the contract.
pub fn save_pipeline_state(kv: &dyn Kv, project: &str, state: &PipelineState) -> Result<()> {
    let value = serde_json::to_value(state).map_err(|e| DesignError::plain(e.to_string()))?;
    let parsed = PIPELINE.safe_parse(&value).map_err(|(issues, _)| {
        DesignError::plain(format!("The pipeline state does not fit its format: {}", issues.first().map_or("", |i| i.message.as_str())))
    })?;
    set_json(kv, &pipeline_key(project), &parsed)
}

pub fn add_note(current: &[Note], note: Note) -> Vec<Note> {
    let screen = note.screen.clone();
    let mut next = current.to_vec();
    next.push(note);
    let mut own: Vec<usize> = (0..next.len()).filter(|&i| next[i].screen == screen).collect();
    own.sort_by_key(|&i| next[i].at);
    if own.len() > pipeline_limits::NOTES_PER_SCREEN {
        let drop: Vec<usize> = own[..own.len() - pipeline_limits::NOTES_PER_SCREEN].to_vec();
        next = next.into_iter().enumerate().filter(|(i, _)| !drop.contains(i)).map(|x| x.1).collect();
    }
    if next.len() > pipeline_limits::NOTES {
        next.sort_by_key(|n| n.at);
        next.drain(..next.len() - pipeline_limits::NOTES);
    }
    next
}

pub struct AcceptInput<'a> {
    pub screen: &'a str,
    pub hash: &'a str,
    pub shot_ids: &'a [String],
    pub comment: Option<&'a str>,
    pub without_shots: bool,
}

fn comment_of(comment: Option<&str>) -> Option<String> {
    comment.map(|c| js::take(js::trim(c), pipeline_limits::NOTE_TEXT)).filter(|c| !c.is_empty())
}

/// Record the owner's acceptance of a screen as it is now. `note_id` makes the id of the note a comment becomes.
pub fn accept_screen(kv: &dyn Kv, project: &str, input: &AcceptInput, now: i64, note_id: &dyn Fn() -> String) -> Result<Acceptance> {
    retried(|| {
        let state = load_pipeline_state(kv, project);
        let comment = comment_of(input.comment);
        let mut shot_ids = input.shot_ids.to_vec();
        js::sort_strings(&mut shot_ids);
        let acceptance = Acceptance {
            screen: input.screen.to_owned(),
            hash: input.hash.to_owned(),
            shot_ids,
            at: now,
            comment: comment.clone(),
            without_shots: input.without_shots.then_some(true),
        };
        let notes = match comment {
            Some(text) => add_note(&state.notes, Note { id: note_id(), screen: input.screen.to_owned(), text, kind: "accepted".into(), at: now }),
            None => state.notes,
        };
        let mut acceptances: Vec<Acceptance> = state.acceptances.into_iter().filter(|a| a.screen != input.screen).collect();
        acceptances.push(acceptance.clone());
        save_pipeline_state(kv, project, &PipelineState { acceptances, notes })?;
        Ok(acceptance)
    })
}

/// Take the acceptance back; the comment becomes a note. False when the screen was not accepted.
pub fn unaccept_screen(kv: &dyn Kv, project: &str, screen: &str, comment: Option<&str>, now: i64, note_id: &dyn Fn() -> String) -> Result<bool> {
    retried(|| {
        let state = load_pipeline_state(kv, project);
        let had = state.acceptances.iter().any(|a| a.screen == screen);
        let text = comment_of(comment);
        if !had && text.is_none() {
            return Ok(false);
        }
        let notes = match text {
            Some(text) => add_note(&state.notes, Note { id: note_id(), screen: screen.to_owned(), text, kind: "unaccepted".into(), at: now }),
            None => state.notes,
        };
        let acceptances = state.acceptances.into_iter().filter(|a| a.screen != screen).collect();
        save_pipeline_state(kv, project, &PipelineState { acceptances, notes })?;
        Ok(had)
    })
}

/// A comment on a screen card that changes no acceptance.
pub fn note_screen(kv: &dyn Kv, project: &str, screen: &str, text: &str, now: i64, kind: &str, note_id: &dyn Fn() -> String) -> Result<Note> {
    retried(|| {
        let state = load_pipeline_state(kv, project);
        let note = Note { id: note_id(), screen: screen.to_owned(), text: js::take(js::trim(text), pipeline_limits::NOTE_TEXT), kind: kind.to_owned(), at: now };
        let notes = add_note(&state.notes, note.clone());
        save_pipeline_state(kv, project, &PipelineState { acceptances: state.acceptances, notes })?;
        Ok(note)
    })
}

pub fn notes_of(state: &PipelineState, screen: &str) -> Vec<Note> {
    let mut notes: Vec<Note> = state.notes.iter().filter(|n| n.screen == screen).cloned().collect();
    notes.sort_by_key(|n| n.at);
    notes
}

/// Forget the acceptance and the notes of removed screens.
pub fn drop_screen_state(kv: &dyn Kv, project: &str, screens: &[String]) -> Result<()> {
    retried(|| {
        let state = load_pipeline_state(kv, project);
        if !state.acceptances.iter().any(|a| screens.contains(&a.screen)) && !state.notes.iter().any(|n| screens.contains(&n.screen)) {
            return Ok(());
        }
        let next = PipelineState {
            acceptances: state.acceptances.into_iter().filter(|a| !screens.contains(&a.screen)).collect(),
            notes: state.notes.into_iter().filter(|n| !screens.contains(&n.screen)).collect(),
        };
        save_pipeline_state(kv, project, &next)
    })
}

// ---- the registry of the build tasks plan_build made ----
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskEntry {
    /// The idempotency key of the task.
    pub key: String,
    pub task_id: String,
    /// The task's own chat: a claim `by` it belongs to this task.
    pub task_chat_id: String,
    /// "base" or "screen".
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screen: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub at: i64,
}

#[derive(Deserialize)]
struct Tasks {
    tasks: Vec<TaskEntry>,
}

fn task_fields() -> Vec<Field> {
    let plain = |min: usize, max: usize| Schema::Str { trim: false, checks: vec![StrCheck::Min(min), StrCheck::Max(max)] };
    let at_most = |max: usize| Schema::Str { trim: false, checks: vec![StrCheck::Max(max)] };
    vec![
        req("key", plain(1, 200)),
        req("taskId", plain(1, 120)),
        req("taskChatId", plain(1, 200)),
        req("kind", Schema::Enum(&["base", "screen"])),
        opt("screen", at_most(400)),
        req("status", plain(1, 40)),
        opt("title", at_most(200)),
        req("at", int_min0()),
    ]
}

static TASKS: LazyLock<Schema> = LazyLock::new(|| Schema::Object { fields: vec![list_field("tasks", task_fields(), MAX_TASKS)], strict: true, refine: None });
static TASK: LazyLock<Schema> = LazyLock::new(|| Schema::Object { fields: task_fields(), strict: true, refine: None });

pub fn load_design_tasks(kv: &dyn Kv, project: &str) -> Vec<TaskEntry> {
    load::<Tasks>(kv, &tasks_key(project), &TASKS).map_or_else(Vec::new, |t| t.tasks)
}

fn save_design_tasks(kv: &dyn Kv, project: &str, tasks: Vec<TaskEntry>) -> Result<()> {
    // over the cap the finished ones go first, oldest first
    let mut next = tasks;
    if next.len() > MAX_TASKS {
        let mut done: Vec<usize> = (0..next.len()).filter(|&i| TERMINAL.contains(&next[i].status.as_str())).collect();
        done.sort_by_key(|&i| next[i].at);
        done.truncate(next.len() - MAX_TASKS);
        next = next.into_iter().enumerate().filter(|(i, _)| !done.contains(i)).map(|x| x.1).collect();
        let over = next.len().saturating_sub(MAX_TASKS);
        next.drain(..over);
    }
    set_json(kv, &tasks_key(project), &json!({ "tasks": next }))
}

/// Remember a task plan_build made (or found already made under its key).
pub fn register_design_task(kv: &dyn Kv, project: &str, entry: TaskEntry) -> Result<()> {
    let value = serde_json::to_value(&entry).map_err(|e| DesignError::plain(e.to_string()))?;
    let entry = TASK.safe_parse(&value).ok().and_then(|v| TaskEntry::deserialize(v).ok()).ok_or_else(|| DesignError::plain("The task entry does not fit its format"))?;
    retried(|| {
        let mut tasks: Vec<TaskEntry> = load_design_tasks(kv, project).into_iter().filter(|t| t.key != entry.key).collect();
        tasks.push(entry.clone());
        save_design_tasks(kv, project, tasks)
    })
}

/// The task's new status; false for a task the registry does not know.
pub fn set_design_task_status(kv: &dyn Kv, project: &str, task_id: &str, status: &str) -> Result<bool> {
    retried(|| {
        let mut tasks = load_design_tasks(kv, project);
        let Some(i) = tasks.iter().position(|t| t.task_id == task_id) else { return Ok(false) };
        if tasks[i].status == status {
            return Ok(false);
        }
        tasks[i].status = status.to_owned();
        save_design_tasks(kv, project, tasks)?;
        Ok(true)
    })
}

/// The newest registered task of each screen.
pub fn latest_task_by_screen(tasks: &[TaskEntry]) -> std::collections::HashMap<String, TaskEntry> {
    let mut sorted: Vec<&TaskEntry> = tasks.iter().collect();
    sorted.sort_by_key(|t| t.at);
    sorted.into_iter().filter_map(|t| t.screen.clone().filter(|s| !s.is_empty()).map(|s| (s, t.clone()))).collect()
}

/// The screens a task chat was made for.
pub fn screens_of_task_chat(tasks: &[TaskEntry], chat: &str) -> Vec<String> {
    tasks.iter().filter(|t| t.task_chat_id == chat).filter_map(|t| t.screen.clone().filter(|s| !s.is_empty())).collect()
}
