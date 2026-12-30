//! `runCanvasTool`: a call loads the canvas, runs its actions on a working copy in memory and writes the touched boards only when
//! every action went through. Failures are collected over the whole call. This module is the frame of a call; the actions are in the
//! modules beside it.
mod arrange;
mod draw;
mod edit;
mod look;
mod read;
mod review;

pub(crate) use draw::screen_key;

use crate::args;
use crate::fonts::ProjectFonts;
use crate::host::{ChatInfo, Context, Host};
use crate::media_import;
use crate::pick::PickOptions;
use gora_design::error::DesignError;
use gora_design::store::read_design_model_shared;
use crate::render::{Measure, PictureCache};
use crate::turn::Turns;
use crate::work::Work;
use gora_canvas::brand_bridge::apply_brand_to_variables;
use gora_canvas::format::{CANVAS_DIR, limits, serialize_board, serialize_index, serialize_record, serialize_variables};
use gora_canvas::fs_store::{CanvasStore, StoreError};
use gora_canvas::fs_write::{CanvasWriter, WriteError};
use gora_canvas::plan::{DesignPlan, parse_plan, skill::CANVAS_SKILL};
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::qa::{nodes_rev, review_gate};
use gora_canvas::review::{CheckInput, Issue, Rule, check_board};
use gora_canvas::uikit::is_ui_kit_board;
use gora_canvas::{Board, BoardStatus, CanvasDocument, Field, Node, NodeType, PageInfo};
use gora_jsval::number_to_string;
use indexmap::{IndexMap, IndexSet};
use serde_json::{Map, Value, json};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};

pub(crate) const PAGE_SCREENS: (&str, &str, &str) = ("screens", "Экраны", "screens");
pub(crate) const PAGE_COMPONENTS: (&str, &str, &str) = ("components", "UI-кит", "components");
const MAX_SCENE_ANSWER: usize = 7000;
const STOPPED: &str = "The owner stopped this turn: nothing was changed";

/// What the caller's role may do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Orchestrator,
    Task,
}

/// The switches of `CanvasToolDeps` that are not the outside world.
#[derive(Clone, Copy, Debug)]
pub struct Options {
    /// The short action set of weak models.
    pub short: bool,
    /// `false`: screens are drawn without a plan and without the UI kit.
    pub gates: bool,
    /// `false`: the skill is not attached to the first answer of a chat.
    pub skill: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options { short: false, gates: true, skill: true }
    }
}

/// The rev of a board by where the shared board stands in memory.
type Revs = HashMap<usize, (Weak<Board>, Arc<str>)>;

/// The tool with what it remembers between calls; keep one for the life of the process.
#[derive(Default)]
pub struct CanvasTool {
    pub store: CanvasStore,
    pub writer: CanvasWriter,
    /// The line of writers of each working copy; the owner's changes of the canvas stand in it too.
    pub turns: Turns,
    revs: Mutex<Revs>,
    pub(crate) pictures: Mutex<PictureCache>,
    /// Chats that have been handed the canvas skill.
    skill_given: Mutex<IndexSet<String>>,
    pub(crate) asked_fonts: Mutex<HashSet<String>>,
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // caches and sets with single inserts: consistent across a panic
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A call that ends at once: a refusal of the store, or a plain error.
pub(crate) struct Fail {
    pub message: String,
    pub code: Option<&'static str>,
}

impl From<String> for Fail {
    fn from(message: String) -> Self {
        Fail { message, code: None }
    }
}

impl From<StoreError> for Fail {
    fn from(e: StoreError) -> Self {
        Fail { code: Some(e.code()).filter(|c| *c != "IO"), message: e.to_string() }
    }
}

impl From<WriteError> for Fail {
    fn from(e: WriteError) -> Self {
        Fail { code: Some(e.code).filter(|c| *c != "IO"), message: e.message }
    }
}

/// A folder whose name is not text has no design folder that the design writers could reach.
fn in_design_line<R>(root: &Path, step: impl FnOnce() -> R) -> R {
    match root.to_str() {
        Some(text) => gora_design::lock::with_design_lock(text, step),
        None => step(),
    }
}

fn refusal(error: impl Into<String>) -> Value {
    json!({ "ok": false, "error": error.into() })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn sha1_8(text: &str) -> String {
    let mut out = hex(&Sha1::digest(text.as_bytes()));
    out.truncate(8);
    out
}

impl CanvasTool {
    pub fn new() -> Self {
        Self::default()
    }

    /// The rev of a board as the agent sees it: neither the record of checks nor where the board stands is part of it.
    pub(crate) fn board_rev(&self, board: &Arc<Board>) -> Arc<str> {
        let key = Arc::as_ptr(board) as usize;
        // a remembered board cannot change in place: `Arc::make_mut` moves it away from a weak holder
        if let Some((weak, rev)) = lock(&self.revs).get(&key)
            && weak.strong_count() > 0
        {
            return rev.clone();
        }
        let mut header = board.header.clone();
        header.qa = None;
        header.section = None;
        header.x = 0.0;
        header.y = 0.0;
        let rev: Arc<str> = sha1_8(&serialize_board(&Board { header, nodes: board.nodes.clone() })).into();
        let mut revs = lock(&self.revs);
        if revs.len() >= 2000 {
            revs.retain(|_, (weak, _)| weak.strong_count() > 0);
            if revs.len() >= 2000 {
                revs.clear();
            }
        }
        revs.insert(key, (Arc::downgrade(board), rev.clone()));
        rev
    }

    /// The content a picture of a board shows: the board and the components it may take from.
    pub(crate) fn looked_at(&self, boards: &[Arc<Board>], board: &Arc<Board>) -> String {
        let components = boards.iter().filter(|b| !Arc::ptr_eq(b, board) && b.nodes.iter().any(|n| n.node_type == NodeType::Component));
        std::iter::once(board).chain(components).map(|b| self.board_rev(b).to_string()).collect::<Vec<_>>().join(",")
    }

    /// A picked design direction becomes a board; it stands in the same line as the calls of the tool.
    pub fn pick_direction(&self, root: &Path, gen_id: &str, index: f64, options: &PickOptions) -> Result<String, DesignError> {
        let Some(text) = root.to_str() else { return Err(DesignError::plain("the project folder has no readable name")) };
        self.turns.exclusive(root, || crate::pick::pick_locked(&self.store, &self.writer, text, gen_id, index, options))
    }

    /// One call of the tool. Never fails: a refusal is `{ ok: false, error, errors? }`.
    pub fn run(&self, host: &dyn Host, raw: Value, context: &Context, role: Role, options: Options) -> Value {
        match self.try_run(host, raw, context, role, options) {
            Ok(answer) => answer,
            Err(Fail { message, code: Some(code) }) => json!({ "ok": false, "error": message, "code": code }),
            Err(Fail { message, code: None }) => refusal(message),
        }
    }

    /// [`CanvasTool::run`] on JSON texts, read and written as JavaScript does.
    pub fn run_json(&self, host: &dyn Host, arguments: &str, context: &Context, role: Role, options: Options) -> String {
        let answer = match gora_canvas::json::parse(arguments) {
            Some(raw) => self.run(host, raw, context, role, options),
            None => refusal("the arguments are not JSON"),
        };
        gora_canvas::json::stringify(&answer)
    }

    fn try_run(&self, host: &dyn Host, raw: Value, context: &Context, role: Role, options: Options) -> Result<Value, Fail> {
        let lite = options.short;
        let args = match args::parse(raw, lite) {
            Ok(args) => args,
            Err(message) => return Ok(refusal(message)),
        };
        let Some(info) = host.chat_info(&context.chat_id) else { return Ok(refusal("This chat has no project, so there is no canvas")) };
        if !host.enabled(&info.project_id) {
            return Ok(refusal("The structure map is off for this project (the owner can turn it on in the project settings)"));
        }
        let task = role == Role::Task;
        let allowed = args::actions_for(task, lite);
        let batch = args.get("action").and_then(Value::as_str) == Some("batch");
        let calls: Vec<Map<String, Value>> = if batch {
            args.get("ops").and_then(Value::as_array).map(|ops| ops.iter().filter_map(|o| o.as_object().cloned()).collect()).unwrap_or_default()
        } else {
            vec![args.clone()]
        };
        if batch && calls.is_empty() {
            return Ok(refusal("batch needs ops: [{action, ...}]"));
        }
        let mut problems = Vec::new();
        for (i, c) in calls.iter().enumerate() {
            let a = c.get("action").filter(|a| !a.is_null()).map(gora_canvas::js::string).unwrap_or_default();
            if a == "batch" {
                problems.push(json!({ "op": i, "message": "batch cannot contain batch" }));
            } else if !allowed.contains(&a.as_str()) {
                let who = if task { "a task" } else { "an orchestrator" };
                let short = if lite { " (short action set)" } else { "" };
                problems.push(json!({ "op": i, "message": format!("Action \"{a}\" is not available to {who} agent{short}"), "hint": format!("available: {}", allowed.join(", ")) }));
            }
        }
        if !problems.is_empty() {
            let n = problems.len();
            return Ok(json!({ "ok": false, "error": format!("{n} problem{}", if n > 1 { "s" } else { "" }), "errors": problems }));
        }
        let read_only = calls.iter().all(|c| matches!(action_of(c).as_str(), "get" | "tokens"));
        let free = args.get("dry") == Some(&Value::Bool(true)) || calls.iter().all(looks_only);
        let run_id = host.run_of(context);
        let call = Call { tool: self, host, args, calls, context, task, info, options, run_id, batch, free };
        if read_only {
            return call.run();
        }
        let root = call.info.root.clone();
        if !free {
            return self.turns.exclusive(&root, || call.run());
        }
        self.turns.writes_done(&root);
        call.run()
    }
}

pub(crate) fn action_of(c: &Map<String, Value>) -> String {
    c.get("action").map(gora_canvas::js::string).unwrap_or_else(|| "undefined".into())
}

/// Ops that change no content of the canvas: at most they record on a board that it was looked at.
fn looks_only(c: &Map<String, Value>) -> bool {
    let a = action_of(c);
    matches!(a.as_str(), "get" | "tokens" | "shot" | "critic") || (a == "check" && c.get("fix").and_then(Value::as_str) != Some("safe"))
}

/// Ops that draw pictures of boards, so their pictures can be taken side by side.
pub(crate) fn draws(action: &str) -> bool {
    matches!(action, "shot" | "check" | "critic")
}

/// A call that was accepted and has not loaded anything yet.
struct Call<'a> {
    tool: &'a CanvasTool,
    host: &'a dyn Host,
    args: Map<String, Value>,
    calls: Vec<Map<String, Value>>,
    context: &'a Context,
    task: bool,
    info: ChatInfo,
    options: Options,
    run_id: Option<String>,
    batch: bool,
    free: bool,
}

/// The record of a check, a picture or a review to put on a board.
pub(crate) enum Mark {
    Check { errors: f64, warns: f64, measured: bool },
    Shot { theme: CanvasTheme, scale: f64 },
    Critic { blockers: f64, majors: f64, summary: String },
}

impl Mark {
    fn add(&self, board: &mut Board, now: f64) {
        use gora_canvas::qa::{CheckResult, CriticResult, record_check, record_critic, record_shot};
        match self {
            Mark::Check { errors, warns, measured } => record_check(board, CheckResult { errors: *errors, warns: *warns, measured: *measured }, now),
            Mark::Shot { theme, scale } => record_shot(board, *theme, *scale, now),
            Mark::Critic { blockers, majors, summary } => record_critic(board, CriticResult { blockers: *blockers, majors: *majors, summary }, now),
        }
    }
}

/// What this call saw of a board it records on, so a call without a turn writes the record on the board as it is now.
struct Record {
    id: String,
    seen: String,
    mark: Mark,
}

pub(crate) struct Runner<'a> {
    pub tool: &'a CanvasTool,
    pub host: &'a dyn Host,
    pub args: Map<String, Value>,
    pub context: &'a Context,
    pub task: bool,
    pub info: ChatInfo,
    pub options: Options,
    run_id: Option<String>,
    batch: bool,
    free: bool,
    pub calls: Arc<Vec<Map<String, Value>>>,

    pub work: Work,
    pub problems: Vec<Map<String, Value>>,
    pub shots: Vec<Value>,
    pub checks: Vec<Value>,
    pub reads: Map<String, Value>,
    claims_needed: IndexSet<String>,
    op: usize,
    /// `plan.json`; a stored one that cannot be read counts as none, as in TypeScript.
    pub plan: Option<DesignPlan>,
    pub plan_changed: bool,
    pub base: Option<String>,
    pub base_seen: HashSet<String>,
    /// The order in which fields were added to nodes of this call (the order `changed` lists them).
    pub field_order: HashMap<String, Vec<Field>>,
    image_refs: IndexMap<String, String>,
    records: Vec<Record>,
    stored_images: Vec<Value>,
    pub drawn: HashMap<String, Result<Option<Arc<Measure>>, String>>,
    pub kit_shown: Vec<(String, CanvasTheme)>,
    pub fonts: Option<Arc<ProjectFonts>>,
}

impl<'a> Call<'a> {
    fn stopped(&self) -> bool {
        self.run_id.as_deref().is_some_and(|r| self.host.run_cancelled(r))
    }

    fn run(self) -> Result<Value, Fail> {
        if self.stopped() {
            return Ok(refusal(STOPPED));
        }
        // read anew every call (only changed boards are parsed): a revision of times and sizes misses a quick rewrite of the same length
        let mut doc = self.tool.store.read_canvas(&self.info.root)?.doc;
        let brand_stale = apply_brand(&self.info, &mut doc);
        let plan = read_plan(&self.tool.store, &self.info)?;
        let runner = Runner {
            tool: self.tool,
            host: self.host,
            args: self.args,
            context: self.context,
            task: self.task,
            info: self.info,
            options: self.options,
            run_id: self.run_id,
            batch: self.batch,
            free: self.free,
            calls: Arc::new(self.calls),
            work: Work::new(doc),
            problems: Vec::new(),
            shots: Vec::new(),
            checks: Vec::new(),
            reads: Map::new(),
            claims_needed: IndexSet::new(),
            op: 0,
            plan,
            plan_changed: false,
            base: None,
            base_seen: HashSet::new(),
            field_order: HashMap::new(),
            image_refs: IndexMap::new(),
            records: Vec::new(),
            stored_images: Vec::new(),
            drawn: HashMap::new(),
            kit_shown: Vec::new(),
            fonts: None,
        };
        runner.run(brand_stale)
    }
}

/// The collection `Brand` of `brand.json` on the working copy of the canvas; true when what is on disk differs from it.
fn apply_brand(info: &ChatInfo, doc: &mut CanvasDocument) -> bool {
    let Some(model) = info.root.to_str().and_then(|r| read_design_model_shared(r).ok()) else { return false };
    let Some(brand) = &model.brand else { return false };
    let next = apply_brand_to_variables(&doc.variables, brand);
    match (serialize_variables(&next), serialize_variables(&doc.variables)) {
        (Ok(a), Ok(b)) if a != b => {
            doc.variables = next;
            true
        }
        _ => false,
    }
}

fn read_plan(store: &CanvasStore, info: &ChatInfo) -> Result<Option<DesignPlan>, Fail> {
    Ok(parse_plan(store.read_plan_text(&info.root)?.as_deref()))
}

impl Runner<'_> {
    fn stopped(&self) -> bool {
        self.run_id.as_deref().is_some_and(|r| self.host.run_cancelled(r))
    }

    pub fn gated(&self) -> bool {
        self.options.gates && !self.options.short
    }

    pub fn now(&self) -> f64 {
        self.host.now()
    }

    fn entry(&self, message: String, hint: Option<&str>, line: Option<usize>) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("message".into(), message.into());
        if let Some(hint) = hint.filter(|h| !h.is_empty()) {
            m.insert("hint".into(), hint.into());
        }
        if let Some(line) = line {
            m.insert("line".into(), line.into());
        }
        if self.batch {
            m.insert("op".into(), self.op.into());
        }
        m
    }

    pub fn err_at(&mut self, message: impl Into<String>, hint: Option<&str>, line: Option<usize>) {
        let entry = self.entry(message.into(), hint, line);
        self.problems.push(entry);
    }
    pub fn err(&mut self, message: impl Into<String>) {
        self.err_at(message, None, None);
    }
    pub fn err_hint(&mut self, message: impl Into<String>, hint: &str) {
        self.err_at(message, Some(hint), None);
    }
    pub fn warn_at(&mut self, message: impl Into<String>, hint: Option<&str>, line: Option<usize>) {
        let entry = self.entry(message.into(), hint, line);
        self.work.warnings.push(Value::Object(entry));
    }
    pub fn warn(&mut self, message: impl Into<String>) {
        self.warn_at(message, None, None);
    }
    /// A warning of the whole call: it names no operation of a batch.
    pub fn warn_call(&mut self, message: impl Into<String>) {
        self.work.warnings.push(json!({ "message": message.into() }));
    }

    fn run(mut self, brand_stale: bool) -> Result<Value, Fail> {
        let dry = self.args.get("dry") == Some(&Value::Bool(true));
        let calls = self.calls.clone();
        for (i, c) in calls.iter().enumerate() {
            if self.stopped() {
                return Ok(refusal(STOPPED));
            }
            self.op = i;
            self.base = c.get("base").and_then(Value::as_str).map(str::to_string);
            self.base_seen.clear();
            let action = action_of(c);
            if !draws(&action) {
                self.drawn.clear();
            } else if i == 0 || !draws(&action_of(&calls[i - 1])) {
                self.draw_ahead(i);
            }
            let done = self.dispatch(&action, c).and_then(|()| if self.problems.is_empty() { self.store_images() } else { Ok(()) });
            if let Err(e) = done {
                self.err(e.message);
            }
            if self.problems.len() >= 40 {
                self.err("more than 40 problems: stopping here");
                break;
            }
        }
        let w = &mut self.work;
        let writes = !w.touched.is_empty() || !w.deleted.is_empty() || w.meta.index || w.meta.variables || w.meta.components || w.meta.styles || self.plan_changed;
        // the brand set before the canvas existed (or changed past it) goes down with the first write
        if writes && brand_stale {
            w.meta.variables = true;
        }
        if writes && self.problems.is_empty() {
            self.rehome_kit();
            self.guard();
            self.demote_edited();
        }
        // the pictures that did come out stay on record: nothing else of such a call could be lost
        if !self.problems.is_empty() {
            if self.free {
                self.commit_records()?;
            }
            return Ok(self.failure());
        }
        self.kit_sheet();
        if self.stopped() {
            return Ok(refusal(STOPPED));
        }
        if self.free {
            self.commit_records()?;
        } else if (writes || !self.work.qa_dirty.is_empty()) && !dry {
            self.commit()?;
            if !self.work.touched.is_empty() || !self.work.deleted.is_empty() {
                self.sync_screens();
            }
        }
        Ok(self.answer(dry, writes))
    }

    fn dispatch(&mut self, action: &str, c: &Map<String, Value>) -> Result<(), Fail> {
        match action {
            "plan" => self.plan_call(c),
            "draw" => self.draw(c)?,
            "set" => self.set(c)?,
            "move" => self.move_op(c)?,
            "delete" => self.delete(c)?,
            "dup" => self.dup(c),
            "align" => self.align(c, false),
            "distribute" => self.align(c, true),
            "fit" => self.fit(c),
            "component" => self.component(c),
            "inst" => self.inst(c)?,
            "style" => self.style(c)?,
            "var" => self.variable(c),
            "link" => self.link(c)?,
            "bind" => self.bind(c)?,
            "get" => self.get(c),
            "tokens" => self.tokens(),
            "check" => self.check(c),
            "shot" => self.shot(c)?,
            "critic" => self.critic(c),
            "claim" => self.claim(c, true),
            "release" => self.claim(c, false),
            other => self.err(format!("Unknown action \"{other}\"")),
        }
        Ok(())
    }

    pub fn record(&mut self, board: &Arc<Board>, mark: Mark) -> Arc<Board> {
        let now = self.work.board(&board.header.id).unwrap_or(board).clone();
        let mut next = Board::clone(&now);
        mark.add(&mut next, self.now());
        let seen = self.tool.looked_at(&self.work.doc.boards, &now);
        self.records.push(Record { id: now.header.id.clone(), seen, mark });
        let next = Arc::new(next);
        self.work.set_qa(Board::clone(&next));
        next
    }

    fn commit_records(&mut self) -> Result<(), Fail> {
        if self.records.is_empty() {
            return Ok(());
        }
        let root = &self.info.root;
        self.tool.turns.exclusive(root, || in_design_line(root, || -> Result<(), Fail> {
            let mut fresh = Work::new(self.tool.store.read_canvas(root)?.doc);
            for r in &self.records {
                // edited meanwhile: the record would be about a board that is gone
                let Some(board) = fresh.board(&r.id) else { continue };
                if self.tool.looked_at(&fresh.doc.boards, board) != r.seen {
                    continue;
                }
                let mut next = Board::clone(board);
                r.mark.add(&mut next, self.host.now());
                fresh.set_qa(next);
            }
            for id in &fresh.qa_dirty {
                if let Some(board) = fresh.board(id) {
                    self.tool.writer.write_parsed_board(root, page_dir_of(&fresh.doc, &board.header.page), Board::clone(board), Vec::new())?;
                }
            }
            Ok(())
        }))
    }

    /// The pictures the touched boards name by path (`fill=img:photos/hero.png/cover`) go into the canvas; an answer names each once.
    fn store_images(&mut self) -> Result<(), Fail> {
        if self.args.get("dry") == Some(&Value::Bool(true)) || (self.task && self.own_folder_missing()) {
            return Ok(());
        }
        let mut i = 0;
        while i < self.work.touched.len() {
            let id = self.work.touched[i].clone();
            i += 1;
            let Some(board) = self.work.board(&id).cloned() else { continue };
            let done = media_import::import_board_images(&self.tool.writer, self.host, &self.info.root, &self.context.chat_id, &board, &mut self.image_refs);
            for e in done.errors {
                self.err_hint(format!("picture {} on {}: {}", e.reference, e.node, e.message), "img:<path of a file in this project, or as generate_image saved it>/cover");
            }
            self.stored_images.extend(done.stored.into_iter().map(|(from, to)| json!({ "from": from, "ref": to })));
            if let Some(next) = done.board {
                self.work.replace(next);
            }
        }
        Ok(())
    }

    fn own_folder_missing(&self) -> bool {
        self.info.project_path.as_ref().is_some_and(|p| p.as_os_str() == self.info.root.as_os_str())
    }

    fn failure(&mut self) -> Value {
        let taken = self.free && !self.shots.is_empty();
        let n = self.problems.len();
        let mut out = Map::new();
        out.insert("ok".into(), false.into());
        let what = if taken { "the other pictures were taken, see shots" } else { "nothing was changed" };
        let (s, all) = if n > 1 { ("s", "; fix them all and call again") } else { ("", "") };
        out.insert("error".into(), format!("{n} problem{s}: {what}{all}").into());
        if taken {
            out.insert("shots".into(), Value::Array(std::mem::take(&mut self.shots)));
        }
        out.insert("errors".into(), Value::Array(std::mem::take(&mut self.problems).into_iter().map(Value::Object).collect()));
        if !self.work.warnings.is_empty() {
            self.work.warnings.truncate(20);
            out.insert("warnings".into(), Value::Array(std::mem::take(&mut self.work.warnings)));
        }
        Value::Object(out)
    }

    /// A board on review whose record no longer holds goes back to draft, and so does an approved one whose nodes changed.
    fn demote_edited(&mut self) {
        let touched: Vec<String> = self.work.touched.iter().cloned().collect();
        for id in touched {
            let Some(i) = self.work.doc.boards.iter().position(|b| b.header.id == id) else { continue };
            let b = self.work.doc.boards[i].clone();
            let was = self.work.orig.get(&id).cloned().flatten();
            let approved = b.header.status == Some(BoardStatus::Approved) && was.is_some_and(|was| nodes_rev(&was.nodes) != nodes_rev(&b.nodes));
            if !approved && (b.header.status != Some(BoardStatus::Review) || review_gate(&b).ok) {
                continue;
            }
            let mut next = Board::clone(&b);
            next.header.status = Some(BoardStatus::Draft);
            self.work.doc.boards[i] = Arc::new(next);
            let name = &b.header.name;
            if approved {
                self.warn_at(format!("board {name} ({id}) is no longer approved: you changed what the owner approved, so it is a draft again"), Some("tell the owner what changed; check, shot (both themes), then set {board, status:review}"), None);
            } else {
                self.warn_at(format!("board {name} ({id}) went back from review to draft: it was edited after its checks"), Some("check, shot (both themes), then set {board, status:review}"), None);
            }
        }
    }

    /// Components drawn among the screens move to the page of the UI kit.
    fn rehome_kit(&mut self) {
        let touched: Vec<String> = self.work.touched.iter().cloned().collect();
        for id in touched {
            let Some(b) = self.work.board(&id) else { continue };
            if b.header.page == PAGE_COMPONENTS.0 || !is_ui_kit_board(b) {
                continue;
            }
            let mut next = Board::clone(b);
            next.header.page = self.page_for(true);
            self.work.replace(next);
        }
    }

    /// The page new screens or components go to, made when there is none.
    pub fn page_for(&mut self, component: bool) -> String {
        let pages = &self.work.doc.index.pages;
        let existing = if component { pages.iter().find(|p| p.id == "components") } else { pages.iter().find(|p| !matches!(p.id.as_str(), "kit" | "v1" | "components")) };
        if let Some(p) = existing {
            return p.id.clone();
        }
        let (id, name, dir) = if component { PAGE_COMPONENTS } else { PAGE_SCREENS };
        self.work.doc.index.pages.push(PageInfo { id: id.into(), name: name.into(), dir: dir.into(), ..PageInfo::default() });
        self.work.meta.index = true;
        id.into()
    }

    fn guard(&mut self) {
        let me = &self.context.chat_id;
        if self.task && self.own_folder_missing() {
            self.err("This chat has no working copy of its own, so a task agent cannot write the canvas here");
            return;
        }
        let ids: Vec<String> = self.work.touched.iter().chain(&self.work.deleted).cloned().collect();
        let me = me.clone();
        for id in ids {
            let Some(b) = self.work.board(&id).cloned().or_else(|| self.work.orig.get(&id).cloned().flatten()) else { continue };
            if b.header.page == "kit" {
                continue;
            }
            if b.header.page == "v1" {
                self.err(format!("Board {} is a v1 frame (read only)", b.header.name));
                continue;
            }
            let held = match self.host.claim_on(&self.info.project_id, &claim_key_of(&id), self.now()) {
                Ok(held) => held,
                // the orchestrator writes any board nobody is known to hold; a task agent only when it is known
                Err(_) if self.task => {
                    self.err_hint(format!("Board {} ({id}) is not written: the claims of other agents cannot be read right now", b.header.name), "try again in a moment");
                    continue;
                }
                Err(_) => None,
            };
            match held {
                Some(held) if held.by != me => {
                    let until = iso(held.expires_at);
                    self.err_hint(format!("Board {} ({id}) is claimed by another agent until {until}", b.header.name), "draw another board, or ask the orchestrator");
                }
                _ => {
                    self.claims_needed.insert(id);
                }
            }
        }
    }

    fn commit(&mut self) -> Result<(), Fail> {
        let root = self.info.root.clone();
        in_design_line(&root, || self.write_work())?;
        if self.task && !self.claims_needed.is_empty() {
            let keys: Vec<String> = self.claims_needed.iter().map(|id| claim_key_of(id)).collect();
            self.host.claim_screens(&self.info.project_id, &self.context.chat_id, &keys, self.now());
        }
        Ok(())
    }

    fn write_work(&self) -> Result<(), Fail> {
        let root = &self.info.root;
        let w = &self.work;
        let writer = &self.tool.writer;
        let meta = |name: &str, text: &str| writer.write_design_atomic(root, &format!("{CANVAS_DIR}/{name}"), text.as_bytes(), limits::META_BYTES);
        // metadata first (a board needs its page in the index)
        if w.meta.index {
            meta("index.json", &serialize_index(&w.doc.index))?;
        }
        if w.meta.variables {
            meta("variables.json", &serialize_variables(&w.doc.variables).map_err(|e| Fail::from(e.to_string()))?)?;
        }
        if w.meta.components {
            meta("components.json", &serialize_record(&w.doc.components))?;
        }
        if w.meta.styles {
            meta("styles.json", &serialize_record(&w.doc.styles))?;
        }
        if self.plan_changed
            && let Some(plan) = &self.plan
        {
            meta("plan.json", &plan.to_file())?;
        }
        let write = |b: &Board| writer.write_parsed_board(root, page_dir_of(&w.doc, &b.header.page), b.clone(), Vec::new());
        for id in &w.touched {
            let Some(b) = w.board(id) else { continue };
            write(b)?;
            if let Some(Some(was)) = w.orig.get(id)
                && was.header.page != b.header.page
            {
                writer.delete_canvas_board(root, page_dir_of(&w.doc, &was.header.page), &was.header.id, &was.header.name)?;
            }
        }
        for id in &w.qa_dirty {
            if w.touched.contains(id) || w.deleted.contains(id) {
                continue;
            }
            if let Some(b) = w.board(id) {
                write(b)?;
            }
        }
        for id in &w.deleted {
            if let Some(Some(old)) = w.orig.get(id) {
                writer.delete_canvas_board(root, page_dir_of(&w.doc, &old.header.page), &old.header.id, &old.header.name)?;
            }
        }
        Ok(())
    }

    /// Transitions, bindings and new screens go into the screen files of «Схема» at once. The boards are already written: a failure
    /// here is a warning.
    fn sync_screens(&mut self) {
        let w = &self.work;
        if !w.doc.boards.iter().chain(w.orig.values().flatten()).any(|b| b.header.screen.is_some()) {
            return;
        }
        let mine: HashSet<String> = w
            .touched
            .iter()
            .chain(&w.deleted)
            .flat_map(|id| [w.board(id).and_then(|b| b.header.screen.clone()), w.orig.get(id).and_then(|b| b.as_ref()).and_then(|b| b.header.screen.clone())])
            .flatten()
            .collect();
        let none = HashSet::new();
        // all screens for the orchestrator (a link resolves when its target appears); a task agent holds only its own and creates none
        let options = if self.task {
            crate::bind::SyncOptions { journeys: false, only: Some(&mine), create: Some(&none) }
        } else {
            crate::bind::SyncOptions { journeys: false, only: None, create: Some(&mine) }
        };
        match crate::bind::sync_canvas_screens(&self.tool.store, &self.info.root, &options) {
            Ok(done) if !done.screens.is_empty() => {
                self.reads.insert("screensSynced".into(), done.screens.into());
            }
            Ok(_) => {}
            Err(e) => self.warn(format!("the boards are saved, but the screen files were not updated: {e}")),
        }
    }

    fn answer(&mut self, dry: bool, wrote: bool) -> Value {
        let mut out = Map::new();
        out.insert("ok".into(), true.into());
        if dry {
            out.insert("dry".into(), true.into());
        } else if wrote {
            out.insert("applied".into(), true.into());
        }
        let w = &self.work;
        let user_board = |id: &String| w.board(id).filter(|b| b.header.page != "kit");
        let boards: Vec<Value> = w
            .touched
            .iter()
            .filter_map(user_board)
            .map(|b| {
                let mut m = Map::new();
                m.insert("id".into(), b.header.id.clone().into());
                m.insert("name".into(), b.header.name.clone().into());
                if let Some(screen) = b.header.screen.as_ref().filter(|s| !s.is_empty()) {
                    m.insert("screen".into(), screen.clone().into());
                }
                m.insert("size".into(), size_of(b.nodes.first()).into());
                m.insert("nodes".into(), b.nodes.len().into());
                m.insert("rev".into(), self.tool.board_rev(b).to_string().into());
                if matches!(w.orig.get(&b.header.id), Some(None)) {
                    m.insert("created".into(), true.into());
                }
                Value::Object(m)
            })
            .collect();
        if !boards.is_empty() {
            out.insert("boards".into(), boards.into());
        }
        if !w.deleted.is_empty() {
            out.insert("removedBoards".into(), w.deleted.iter().cloned().collect::<Vec<_>>().into());
        }
        if !w.added_scenes.is_empty() {
            let text = w.added_scenes.join("\n");
            let added = if crate::args::units(&text) > MAX_SCENE_ANSWER {
                format!("{}\n... ({} lines in all; get shows the rest)", gora_jsval::js_take(&text, MAX_SCENE_ANSWER), text.split('\n').count())
            } else {
                text
            };
            out.insert("added".into(), added.into());
        }
        let mut changes = self.change_lines();
        if !changes.is_empty() {
            changes.truncate(80);
            out.insert("changed".into(), changes.into());
        }
        if !self.stored_images.is_empty() {
            out.insert("images".into(), Value::Array(std::mem::take(&mut self.stored_images)));
        }
        if !w.renamed.is_empty() {
            let mut names: Vec<(&String, &String)> = w.renamed.iter().collect();
            names.sort_by_key(|(k, _)| index_of_key(k));
            out.insert("renamedIds".into(), Value::Object(names.into_iter().map(|(k, v)| (k.clone(), v.clone().into())).collect()));
        }
        if !w.warnings.is_empty() {
            out.insert("warnings".into(), Value::Array(w.warnings.iter().take(30).cloned().collect()));
        }
        if w.meta.index && w.touched.is_empty() && w.deleted.is_empty() {
            out.insert("note".into(), "pages changed".into());
        }
        if !dry && wrote {
            // the cheap checks (no layout) on what was touched: tokens, contrast, links, icons
            let library = gora_canvas::render::Library::new(&w.doc.boards);
            let mut issues: Vec<Issue> = Vec::new();
            for b in w.touched.iter().filter_map(user_board) {
                let mut input = CheckInput::new(b, (&w.doc).into());
                input.library = Some(&library);
                issues.extend(check_board(&input).into_iter().filter(|i| !matches!(i.rule, Rule::Size | Rule::Font)));
            }
            if !issues.is_empty() {
                out.insert("issues".into(), Value::Array(issues.iter().take(8).map(issue_view).collect()));
            }
            let kit = w.touched.iter().filter_map(user_board).any(|b| is_ui_kit_board(b));
            out.insert("next".into(), if kit { "shot {board}: is the element beautiful, does it fit the brand and the rest of the UI kit (they come in the second picture)? Only then place it on a screen" } else { "shot {board} to look at it, check {board} for layout problems" }.into());
        }
        if !self.shots.is_empty() {
            out.insert("shots".into(), Value::Array(std::mem::take(&mut self.shots)));
        }
        if !self.checks.is_empty() {
            out.insert("checks".into(), Value::Array(std::mem::take(&mut self.checks)));
        }
        for (k, v) in std::mem::take(&mut self.reads) {
            out.insert(k, v);
        }
        // the skill «Макеты на холсте» comes once per chat with the first answer
        if !out.contains_key("skill") && self.options.skill {
            let mut given = lock(&self.tool.skill_given);
            if given.insert(self.context.chat_id.clone()) {
                out.insert("skill".into(), CANVAS_SKILL.into());
                if given.len() > 2000 {
                    given.shift_remove_index(0);
                }
            }
        }
        Value::Object(out)
    }

    pub fn give_skill(&mut self) {
        self.reads.insert("skill".into(), CANVAS_SKILL.into());
        lock(&self.tool.skill_given).insert(self.context.chat_id.clone());
    }

    /// Per touched board: what changed in nodes that existed before (field names), and what was removed.
    fn change_lines(&self) -> Vec<String> {
        let w = &self.work;
        let mut lines = Vec::new();
        for id in w.touched.iter().chain(&w.deleted) {
            let Some(Some(before)) = w.orig.get(id) else { continue };
            let Some(after) = w.board(id) else {
                lines.push(format!("- board {} ({id}) deleted", before.header.name));
                continue;
            };
            let was: HashMap<&str, &Node> = before.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
            let now: HashSet<&str> = after.nodes.iter().map(|n| n.id.as_str()).collect();
            for n in &after.nodes {
                let Some(o) = was.get(n.id.as_str()) else { continue };
                let fields = changed_fields(o, n, self.field_order.get(&n.id));
                if !fields.is_empty() {
                    lines.push(format!("~ {} {}: {}", n.id, n.name, fields.join(", ")));
                }
            }
            for o in &before.nodes {
                if !now.contains(o.id.as_str()) {
                    lines.push(format!("- {} {}", o.id, o.name));
                }
            }
        }
        lines
    }

    /// Remembers in which order an edit added fields to a node, as the object of the TypeScript keeps them.
    pub fn note_fields(&mut self, before: &Node, after: &Node, added: &[Field]) {
        let order = self.field_order.entry(before.id.clone()).or_insert_with(|| Field::ALL.iter().copied().filter(|f| before.has(*f)).collect());
        order.retain(|f| after.has(*f));
        for f in added.iter().chain(Field::ALL) {
            if after.has(*f) && !order.contains(f) {
                order.push(*f);
            }
        }
    }
}

/// The keys of `{ ...after, ...before }` whose values differ.
fn changed_fields(before: &Node, after: &Node, order: Option<&Vec<Field>>) -> Vec<&'static str> {
    let mut out = Vec::new();
    if before.node_type != after.node_type {
        out.push("type");
    }
    if before.name != after.name {
        out.push("name");
    }
    // `p` stands before the fields in a stored node
    if before.p != after.p && after.p.is_some() {
        out.push("p");
    }
    let canonical;
    let order = match order {
        Some(order) => order,
        None => {
            canonical = Field::ALL.iter().copied().filter(|f| after.has(*f)).collect::<Vec<_>>();
            &canonical
        }
    };
    out.extend(order.iter().filter(|f| after.has(**f) && before.get(**f) != after.get(**f)).map(|f| f.name()));
    if before.p != after.p && after.p.is_none() {
        out.push("p");
    }
    out.extend(Field::ALL.iter().filter(|f| before.has(**f) && !after.has(**f)).map(|f| f.name()));
    out
}

pub(crate) fn index_of_key(k: &str) -> u64 {
    let index = !k.is_empty() && k.len() <= 10 && (k.len() == 1 || !k.starts_with('0')) && k.bytes().all(|b| b.is_ascii_digit());
    if index { k.parse().unwrap_or(u64::MAX) } else { u64::MAX }
}

pub(crate) fn size_of(root: Option<&Node>) -> String {
    let side = |v: Option<f64>| v.map_or_else(|| "?".to_string(), number_to_string);
    format!("{}x{}", side(root.and_then(|n| n.w)), side(root.and_then(|n| n.h)))
}

pub(crate) fn page_dir_of<'a>(doc: &'a CanvasDocument, page: &'a str) -> &'a str {
    doc.index.pages.iter().find(|p| p.id == page).map_or(page, |p| p.dir.as_str())
}

pub(crate) fn claim_key_of(board: &str) -> String {
    let mut slug = String::new();
    for c in board.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            slug.push(c);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let mut slug = slug.trim_matches('-').to_string();
    slug.truncate(40);
    format!("screen:canvas/{}", if slug.is_empty() { "board" } else { &slug })
}

/// `new Date(ms).toISOString()`
pub(crate) fn iso(ms: f64) -> String {
    let ms = ms as i64;
    let (days, rest) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // civil date of a day count (Howard Hinnant's algorithm)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000)
}

pub(crate) fn issue_view(i: &Issue) -> Value {
    let mut m = Map::new();
    m.insert("rule".into(), i.rule.as_str().into());
    m.insert("severity".into(), i.severity.as_str().into());
    m.insert("id".into(), i.id.clone().into());
    m.insert("name".into(), i.name.clone().into());
    m.insert("message".into(), i.message.clone().into());
    if let Some(fix) = &i.fix {
        m.insert("fix".into(), fix.note.clone().into());
    }
    Value::Object(m)
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claim_keys_and_times() {
        assert_eq!(claim_key_of("Вход_1 Main!"), "screen:canvas/1-main");
        assert_eq!(claim_key_of("Вход"), "screen:canvas/board");
        assert_eq!(iso(0.0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_766_577_723_004.0), "2025-12-24T12:02:03.004Z");
    }
}
