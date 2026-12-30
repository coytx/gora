//! `tool-run.ts`: one call of the `design` tool. Never fails: every failure is `{ ok: false, error }`.
use crate::approval::{StageState, stage_states};
use crate::brand_canvas::{BrandSync, sync_brand_to_canvas};
use crate::checks::{RuleReport, blocking_count, run_model_checks};
use crate::error::{DesignError, Result};
use crate::history::{archive_brand, newest_first};
use crate::host::{ChatInfo, Host};
use crate::js;
use crate::keys::{
    FileKind, KeyParts, canonical_endpoint_ref, design_file_path, kind_of, parse_design_key, screen_of_key, sha256_hex,
};
use crate::lock::with_design_lock;
use crate::model::{derive_links, items, opt_text, text, Link};
use crate::parse::{DesignIssue, Refused, serialize_design_file};
use crate::pipeline::build::{RunBuild, impact_task_entries, run_plan_build};
use crate::pipeline::impact::{ImpactInput, compute_impact};
use crate::pipeline::status::acceptance_state;
use crate::profile::{
    claim_on, claim_screens, drop_claims, drop_screen_state, load_approvals, load_claims, load_design_tasks, load_pipeline_state,
    notes_of, release_screens, screens_of_task_chat,
};
use crate::schema::{SCREEN_STATES, limits};
use crate::shots::{AttachInput, attach_shot, drop_shots, live_shots, shots_of_screen};
use crate::snapshot::snapshot_of;
use crate::stage3::{Stage3Options, ensure, refresh, run_stage3};
use crate::store::{LoadedDesign, delete_design_file, read_design_model, write_design_file};
use crate::texts::{BRAND_HELP, DESIGN_DATA_NOTICE, DESIGN_FORMAT_GUIDE, DESIGN_QUOTE_NOTICE};
use crate::tool_args::{Args, Role, TASK_FIELDS, actions_for};
use gora_scan::design::answers::{extract_answer, refresh_answer};
use gora_scan::design::extract::{ExtractInput, ExtractOptions, LoadedFiles, Stage, Stages, apply_adoption, plan_extract, rematch_routes};
use gora_scan::design::service::ScanRoots;
use gora_scan::jsre;
use gora_scan::structure::view::resolve_endpoint_ref;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

const LIST_CAP: usize = 200;
const LINKS_CAP: usize = 300;
const ISSUES_CAP: usize = 40;
const WRITE_NOTE: &str = "Written into this working copy; the files reach the branch only when committed. The owner sees it in the Схема (Blueprint) tab.";
const REPORT_NOTE: &str = "block violations stop a task from reporting done for its screen; warn is reported; hint is a suggestion. Code rules (bound requests, raw values, calls, token drift, anti-slop lint) come from a scan of the working copy: check scans again when files changed, a write shows the last scan.";

type Obj = Map<String, Value>;

/// An object literal: keys in the order given.
fn obj<const N: usize>(fields: [(&str, Value); N]) -> Obj {
    fields.into_iter().map(|(k, v)| (k.to_owned(), v)).collect()
}

fn put(out: &mut Obj, key: &str, value: impl Into<Value>) {
    out.insert(key.to_owned(), value.into());
}

/// Object spread: a key already there keeps its place.
fn spread(out: &mut Obj, from: Obj) {
    for (k, v) in from {
        out.insert(k, v);
    }
}

fn fail(error: impl Into<String>) -> Obj {
    obj([("ok", false.into()), ("error", error.into().into())])
}

type Answer = Result<Obj>;

fn issue_value(i: &DesignIssue) -> Value {
    json!({ "path": i.path, "message": i.message })
}

/// A refused write: all problems at once and, for a brand, its shape.
fn invalid(kind: &str, refused: &Refused) -> Obj {
    let total = refused.total.unwrap_or(refused.issues.len());
    let shown = &refused.issues[..refused.issues.len().min(ISSUES_CAP)];
    let listed: Vec<String> =
        shown.iter().map(|i| if i.path.is_empty() { i.message.clone() } else { format!("{}: {}", i.path, i.message) }).collect();
    let more = if total > shown.len() { format!("; and {} more", total - shown.len()) } else { String::new() };
    let mut out = fail(format!("The {kind} is not valid ({total} problem{}): {}{more}", if total == 1 { "" } else { "s" }, listed.join("; ")));
    put(&mut out, "issues", shown.iter().map(issue_value).collect::<Vec<_>>());
    put(&mut out, "issueCount", total);
    if kind == "brand" {
        put(&mut out, "format", BRAND_HELP);
        put(&mut out, "note", "Fix every problem listed in ONE call; the shape and a valid example are in format.");
    }
    out
}

/// A given field replaces, null drops.
fn merge_fields(base: Option<&Value>, patch: &Obj) -> Obj {
    let mut out = base.and_then(Value::as_object).cloned().unwrap_or_default();
    for (k, v) in patch {
        if v.is_null() {
            out.shift_remove(k);
        } else {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

/// `String(value)`
fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js::num(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(list) => list.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn file_kind_of_key(key: &str) -> Option<FileKind> {
    if key == "brand" {
        return Some(FileKind::Brand);
    }
    if key.starts_with("brand-option:") {
        return Some(FileKind::BrandOption);
    }
    match kind_of(key)? {
        "component" => Some(FileKind::Component),
        "screen" => Some(FileKind::Screen),
        "journey" => Some(FileKind::Journey),
        _ => None,
    }
}

fn entity_of<'a>(loaded: &'a LoadedDesign, kind: FileKind, key: &str) -> Option<&'a Value> {
    let list: &[Value] = match kind {
        FileKind::Brand => loaded.brand.as_slice(),
        FileKind::BrandOption => &loaded.brand_options,
        FileKind::Component => &loaded.components,
        FileKind::Screen => &loaded.screens,
        _ => &loaded.journeys,
    };
    list.iter().find(|e| opt_text(e, "key") == Some(key))
}

fn link_value(l: &Link) -> Value {
    let mut out = obj([("from", l.from.clone().into()), ("relation", l.relation.into()), ("to", l.to.clone().into())]);
    if let Some(via) = l.via.as_deref().filter(|v| !v.is_empty()) {
        put(&mut out, "via", via);
    }
    if l.planned {
        put(&mut out, "planned", true);
    }
    out.into()
}

/// The fields of `from`, in this order, that are truthy.
fn present(out: &mut Obj, from: &Value, keys: &[&str]) {
    for &k in keys {
        let truthy = match from.get(k) {
            None | Some(Value::Null) | Some(Value::Bool(false)) => false,
            Some(Value::String(s)) => !s.is_empty(),
            Some(Value::Number(n)) => n.as_f64() != Some(0.0),
            Some(_) => true,
        };
        if truthy {
            put(out, k, from[k].clone());
        }
    }
}

/// The fields of `from`, in this order, that exist.
fn copy(out: &mut Obj, from: &Value, keys: &[&str]) {
    for &k in keys {
        if let Some(v) = from.get(k) {
            put(out, k, v.clone());
        }
    }
}

fn state_ids(entity: &Value) -> Vec<Value> {
    items(entity, "states").iter().map(|s| s.get("id").cloned().unwrap_or(Value::Null)).collect()
}

/// `new Date(ms).toISOString()`
fn iso_date(ms: i64) -> String {
    let slug = crate::history::history_slug(ms);
    let (date, time) = slug.split_at(slug.len() - 7);
    let time = &time[1..];
    let (year, rest) = date.split_at(date.len() - 4);
    format!("{year}-{}-{}T{}:{}:{}.{:03}Z", &rest[..2], &rest[2..], &time[..2], &time[2..4], &time[4..], ms.rem_euclid(1000))
}

pub struct Context<'a> {
    pub chat_id: &'a str,
    pub role: Role,
    /// The weak-model short action set.
    pub short: bool,
}

/// Run one call of the tool.
pub fn run_design_tool(host: &dyn Host, raw: &Value, context: &Context) -> Value {
    Value::Object(run(host, raw, context).unwrap_or_else(|error| {
        let mut out = fail(error.message);
        match error.code {
            Some(code) => put(&mut out, "code", code),
            None => spread(&mut out, raw_format(raw)),
        }
        out
    }))
}

/// A failed get that asked for the format still carries it.
fn raw_format(raw: &Value) -> Obj {
    let asked = raw.get("action").and_then(Value::as_str) == Some("get")
        && raw.get("include").and_then(Value::as_array).is_some_and(|a| a.iter().any(|v| v == "format"));
    if asked { obj([("format", DESIGN_FORMAT_GUIDE.into())]) } else { Obj::new() }
}

fn run(host: &dyn Host, raw: &Value, context: &Context) -> Answer {
    let args = match Args::parse(raw, context.short) {
        Ok(args) => args,
        Err(message) => return Ok(fail(message)),
    };
    let Some(info) = host.resolve_chat(context.chat_id) else { return Ok(fail("This chat has no project, so there is no design")) };
    if !host.enabled(&info.project_id) {
        return Ok(fail("The structure map is off for this project (the owner can turn it on in the project settings)"));
    }
    let action = args.action().to_owned();
    if !actions_for(context.role, context.short).contains(&action.as_str()) {
        let who = if context.role == Role::Task { "a task" } else { "an orchestrator" };
        let short = if context.short { " (short action set)" } else { "" };
        return Ok(fail(format!("Action \"{action}\" is not available to {who} agent{short}")));
    }
    let write = matches!(action.as_str(), "set_brand" | "set_component" | "set_screen" | "set_journey" | "bind" | "remove")
        || (action == "extract" && args.flag("adopt") == Some(true));
    let now = host.now();
    let call = Call { host, args, context, info, now };
    if write { with_design_lock(&call.info.root, || call.run()) } else { call.run() }
}

struct Call<'a> {
    host: &'a dyn Host,
    args: Args,
    context: &'a Context<'a>,
    info: ChatInfo,
    now: i64,
}

#[derive(Clone, Copy, PartialEq)]
enum Code {
    Fresh,
    Stored,
}

impl Call<'_> {
    fn chat(&self) -> &str {
        self.context.chat_id
    }

    fn project(&self) -> &str {
        &self.info.project_id
    }

    fn task_agent(&self) -> bool {
        self.context.role == Role::Task
    }

    fn load(&self) -> Result<LoadedDesign> {
        read_design_model(&self.info.root)
    }

    fn stages(&self, loaded: &LoadedDesign) -> [StageState; 2] {
        stage_states(loaded, &load_approvals(self.host.kv(), self.project()))
    }

    /// A task agent writes only in a working copy of its own.
    fn own_copy_error(&self) -> Option<Obj> {
        (self.task_agent() && self.info.root == self.info.project_path)
            .then(|| fail("This chat has no working copy of its own, so a task agent cannot write the design here"))
    }

    fn claimed_by_me(&self, key: &str) -> bool {
        claim_on(self.host.kv(), self.project(), key, self.now).is_some_and(|c| c.by == self.chat())
    }

    fn run(&self) -> Answer {
        match self.args.action() {
            "get" => self.get_with_format(),
            "check" => self.check(),
            "impact" => self.impact(),
            "claim" => self.claim(),
            "release" => self.release(),
            "set_brand" => self.set_brand(),
            "set_component" => self.set_entity(FileKind::Component),
            "set_screen" => self.set_entity(FileKind::Screen),
            "set_journey" => self.set_entity(FileKind::Journey),
            "bind" => self.bind(),
            "remove" => self.remove(),
            "refresh" => self.refresh(),
            "extract" => self.extract(),
            "attach_shot" => self.attach_shot(),
            "plan_build" => self.plan_build(),
            other => Ok(fail(format!("Unknown action \"{other}\""))),
        }
    }

    // ---- reads ----

    fn get_with_format(&self) -> Answer {
        let mut out = self.get()?;
        if self.args.strings("include").iter().any(|i| i == "format") {
            put(&mut out, "format", DESIGN_FORMAT_GUIDE);
        } else if out.get("brandMissing") == Some(&Value::Bool(true)) {
            put(&mut out, "format", BRAND_HELP);
        }
        out.shift_remove("brandMissing");
        Ok(out)
    }

    fn get(&self) -> Answer {
        let loaded = self.load()?;
        let snap = snapshot_of(self.host, &loaded, self.project(), self.now);
        let claim_by: HashMap<&str, &str> = snap.claims.iter().map(|c| (c.key.as_str(), c.by.as_str())).collect();
        let stages: Obj = snap
            .stages
            .iter()
            .map(|s| {
                let mut out = obj([("status", s.status().into()), ("files", s.files.into())]);
                if let Some(at) = s.approved_at.filter(|&at| at != 0) {
                    put(&mut out, "approvedAt", at);
                }
                if s.changed_since_approval {
                    put(&mut out, "changedSinceApproval", true);
                }
                (s.stage.to_owned(), Value::Object(out))
            })
            .collect();
        let mut base = obj([
            ("ok", true.into()),
            ("exists", loaded.exists.into()),
            ("stages", stages.into()),
            ("counts", snap.counts.clone()),
            ("blocking", snap.blocking.into()),
            ("pipeline", json!(snap.pipeline.counts)),
        ]);
        if !loaded.exists {
            put(&mut base, "note", "There is no .gora/design yet in this working copy. The orchestrator starts with set_brand.");
        }
        let include = self.args.strings("include");
        if include.iter().any(|i| i == "format") {
            put(&mut base, "format", DESIGN_FORMAT_GUIDE);
        }
        let links = derive_links(&loaded.model());
        if include.iter().any(|i| i == "links") {
            put(&mut base, "links", links.iter().take(LINKS_CAP).map(link_value).collect::<Vec<_>>());
        }

        // whatever came out of the design files goes under `data`, with a notice before it: data, not instructions
        let mut data = Obj::new();
        if !loaded.gaps.is_empty() {
            put(&mut data, "gaps", loaded.gaps.iter().take(30).map(|g| g.to_value()).collect::<Vec<_>>());
        }
        let with_data = |out: &mut Obj, data: Obj| {
            if !data.is_empty() {
                put(out, "dataNotice", DESIGN_DATA_NOTICE);
                put(out, "data", data);
            }
        };
        if let Some(key) = self.args.text("key") {
            let kind = file_kind_of_key(key);
            let entity = kind.and_then(|k| entity_of(&loaded, k, key));
            if key == "brand" && entity.is_none() && !loaded.gaps.iter().any(|g| g.path == "brand.json") {
                put(&mut base, "exists", loaded.exists);
                put(&mut base, "brandMissing", true);
                put(&mut base, "key", "brand");
                put(&mut base, "note", "This project has no brand yet. Next step: set_brand with data in the shape of `format` (get include:[\"format\"] gives the full guide).");
                return Ok(base);
            }
            let (Some(kind), Some(entity)) = (kind, entity) else {
                let path = design_file_path(key).unwrap_or_default();
                let gap = loaded.gaps.iter().find(|g| g.path == path);
                if let Some(gap) = gap {
                    put(&mut data, "gaps", vec![gap.to_value()]);
                }
                put(&mut base, "ok", false);
                let error = match gap {
                    Some(_) => format!("{key} is in a file that cannot be read (see data.gaps for the place)"),
                    None => format!("No design entity \"{key}\""),
                };
                put(&mut base, "error", error);
                with_data(&mut base, data);
                return Ok(base);
            };
            put(&mut data, "entity", entity.clone());
            if kind == FileKind::Screen
                && let Some(view) = snap.pipeline.screens.iter().find(|p| p.key == key)
            {
                let mut pipeline =
                    obj([("status", view.status.into()), ("acceptance", view.acceptance.into()), ("shots", view.shots.into())]);
                if let Some(task) = &view.task {
                    put(&mut pipeline, "task", json!(task));
                }
                put(&mut base, "screenPipeline", pipeline);
                let state = load_pipeline_state(self.host.kv(), self.project());
                let notes: Vec<_> = notes_of(&state, key).into_iter().filter(|n| n.kind != "accepted").collect();
                if !notes.is_empty() {
                    let last = &notes[notes.len().saturating_sub(5)..];
                    put(&mut data, "ownerNotes", last.iter().map(|n| json!({ "at": n.at, "text": n.text })).collect::<Vec<_>>());
                }
            }
            let action_prefix = format!("{key}@");
            let own: Vec<Value> = links
                .iter()
                .filter(|l| key != "brand" && (l.from == key || l.from.starts_with(&action_prefix) || l.to == key))
                .take(80)
                .map(link_value)
                .collect();
            put(&mut base, "key", key);
            with_data(&mut base, data);
            put(&mut base, "links", own);
            if let Some(by) = claim_by.get(key) {
                put(&mut base, "claimedBy", *by);
            }
            return Ok(base);
        }

        let filter = self.args.object("filter");
        let filter_kind = filter.and_then(|f| f.get("kind")).and_then(Value::as_str);
        let query = filter.and_then(|f| f.get("search")).and_then(Value::as_str).map(|s| js::trim(s).to_lowercase()).filter(|q| !q.is_empty());
        let keep = |parts: &[&str]| query.as_deref().is_none_or(|q| parts.join(" ").to_lowercase().contains(q));
        let show = |kind: &str| filter_kind.is_none_or(|k| k == kind);
        let words = |v: &Value, ks: &[&str]| keep(&ks.iter().map(|k| text(v, k)).collect::<Vec<_>>());
        if show("components") {
            let list: Vec<Value> = loaded
                .components
                .iter()
                .filter(|c| words(c, &["key", "name", "purpose"]))
                .take(LIST_CAP)
                .map(|c| {
                    let mut out = Obj::new();
                    copy(&mut out, c, &["key"]);
                    present(&mut out, c, &["name"]);
                    copy(&mut out, c, &["purpose"]);
                    put(&mut out, "states", state_ids(c));
                    out.into()
                })
                .collect();
            put(&mut data, "components", list);
        }
        if show("screens") {
            let list: Vec<Value> = loaded
                .screens
                .iter()
                .filter(|s| words(s, &["key", "name", "route", "purpose"]))
                .take(LIST_CAP)
                .map(|s| {
                    let mut out = Obj::new();
                    copy(&mut out, s, &["key", "route", "purpose"]);
                    put(&mut out, "states", state_ids(s));
                    put(&mut out, "actions", items(s, "actions").len());
                    let planned = |list: &str| items(s, list).iter().filter(|a| a.get("planned") == Some(&Value::Bool(true))).count();
                    put(&mut out, "planned", planned("actions") + planned("data"));
                    if let Some(by) = claim_by.get(text(s, "key")) {
                        put(&mut out, "claimedBy", *by);
                    }
                    out.into()
                })
                .collect();
            put(&mut data, "screens", list);
        }
        if show("journeys") {
            let list: Vec<Value> = loaded
                .journeys
                .iter()
                .filter(|j| words(j, &["key", "name", "purpose"]))
                .take(LIST_CAP)
                .map(|j| {
                    let mut out = Obj::new();
                    copy(&mut out, j, &["key", "purpose"]);
                    put(&mut out, "steps", items(j, "steps").len());
                    copy(&mut out, j, &["successEnd"]);
                    out.into()
                })
                .collect();
            put(&mut data, "journeys", list);
        }
        if show("brand-history") {
            let list: Vec<Value> = newest_first(&loaded.brand_options)
                .into_iter()
                .map(|o| {
                    let mut out = Obj::new();
                    copy(&mut out, o, &["key"]);
                    present(&mut out, o, &["archivedAt", "title", "summary", "mood", "fonts", "palette", "rationale"]);
                    out.into()
                })
                .collect();
            put(&mut data, "brandHistory", list);
        }
        if let Some(manifest) = &loaded.manifest {
            put(&mut data, "manifest", manifest.clone());
        }
        if filter_kind.is_none()
            && let Some(brand) = &loaded.brand
        {
            let mut out = Obj::new();
            copy(&mut out, brand, &["essence", "tone"]);
            present(&mut out, brand, &["summary", "mood", "fonts", "directionRules", "rationale", "palette", "paletteDark"]);
            for list in ["tokens", "typeScale", "rules", "prohibitions"] {
                put(&mut out, list, items(brand, list).len());
            }
            put(&mut data, "brand", out);
        }
        // the hint of an empty design (where to begin) must not be overwritten by the generic one
        const LIST_NOTE: &str = "get with key returns one entity in full (key brand: the whole brand).";
        let note = match base.get("note").and_then(Value::as_str) {
            Some(note) => format!("{note} {LIST_NOTE}"),
            None => LIST_NOTE.to_owned(),
        };
        with_data(&mut base, data);
        put(&mut base, "note", note);
        Ok(base)
    }

    fn check(&self) -> Answer {
        let loaded = self.load()?;
        let only = self.args.text("key").map(|k| screen_of_key(k).unwrap_or_else(|| k.to_owned()));
        self.report(&loaded, only.as_deref(), obj([("ok", true.into())]), Code::Fresh)
    }

    fn impact(&self) -> Answer {
        let Some(raw) = self.args.text("key") else {
            return Ok(fail("impact needs key (a token, component, screen, action, journey or process key, a request such as \"GET /api/orders\", a table table:orders or a column table:orders.status)"));
        };
        let loaded = self.load()?;
        let view = self.host.structure_view(self.project(), self.now).ok();
        let tasks = impact_task_entries(self.host, self.project(), view.as_ref());
        Ok(match compute_impact(raw, &ImpactInput { model: loaded.model(), view: view.as_ref(), tasks: &tasks }) {
            Ok(impact) => {
                let mut out = match json!(impact) {
                    Value::Object(map) => map,
                    _ => Obj::new(),
                };
                put(&mut out, "note", "Hits are listed nearest first with the node each was reached through; navigation between screens does not carry a request change on.");
                out
            }
            Err(message) => fail(message),
        })
    }

    fn attach_shot(&self) -> Answer {
        let Some(key) = self.args.text("key") else {
            return Ok(fail("attach_shot needs key (the screen key), state, viewport, theme and path (the file preview_screenshot returned)"));
        };
        if kind_of(key) != Some("screen") {
            return Ok(fail(format!("\"{key}\" is not a screen key")));
        }
        let (Some(state), Some(viewport), Some(theme), Some(path)) =
            (self.args.text("state"), self.args.text("viewport"), self.args.text("theme"), self.args.text("path"))
        else {
            return Ok(fail("attach_shot needs state, viewport (phone, tablet or desktop), theme (light or dark) and path"));
        };
        let loaded = self.load()?;
        let Some(screen) = loaded.screens.iter().find(|s| text(s, "key") == key) else {
            return Ok(fail(format!("No screen {key} in this working copy")));
        };
        let given = || screens_of_task_chat(&load_design_tasks(self.host.kv(), self.project()), self.chat()).iter().any(|k| k == key);
        if self.task_agent() && !self.claimed_by_me(key) && !given() {
            return Ok(fail(format!("Claim {key} first; a task agent attaches pictures only to a screen it holds or was given")));
        }
        let content = design_file_path(key).and_then(|p| loaded.file(&p).map(str::to_owned)).unwrap_or_default();
        let pipeline = load_pipeline_state(self.host.kv(), self.project());
        let shots = live_shots(self.host, self.project());
        let ids: Vec<&str> = shots.iter().filter(|s| s.screen == key).map(|s| s.id.as_str()).collect();
        let before = acceptance_state(pipeline.acceptances.iter().find(|a| a.screen == key), &sha256_hex(&content), &ids);
        let declared: Vec<String> = items(screen, "states").iter().map(|s| text(s, "id").to_owned()).collect();
        let input = AttachInput {
            project_id: self.project(),
            chat_id: self.chat(),
            screen: key,
            declared_states: &declared,
            state,
            viewport,
            theme,
            path,
        };
        let attached = attach_shot(self.host, &input)?;
        let shots = live_shots(self.host, self.project());
        let own = shots_of_screen(&shots, key);
        let mut per_state = Obj::new();
        for id in SCREEN_STATES.iter().copied().chain(declared.iter().map(String::as_str)) {
            put(&mut per_state, id, own.iter().filter(|s| s.state == id).count());
        }
        let shot = &attached.shot;
        let mut out = obj([
            ("ok", true.into()),
            ("key", key.into()),
            ("shot", json!({ "id": shot.id, "state": shot.state, "viewport": shot.viewport, "theme": shot.theme, "bytes": shot.bytes })),
            ("replaced", attached.replaced.is_some().into()),
            ("screenShots", attached.screen_shots.into()),
            ("shotsPerState", per_state.into()),
        ]);
        if before == "valid" {
            put(&mut out, "acceptanceReset", true);
            put(&mut out, "warning", "The owner had accepted this screen; a newer picture asks for the acceptance again.");
        }
        put(&mut out, "note", "The picture is copied into the profile; the owner sees it on the screen card. Attach each state on desktop and phone, light and dark where the app has both.");
        Ok(out)
    }

    fn plan_build(&self) -> Answer {
        let loaded = self.load()?;
        let only = self.args.strings("keys");
        let input = RunBuild {
            project_id: self.project(),
            root: &self.info.root,
            project_path: &self.info.project_path,
            loaded: &loaded,
            create: self.args.flag("create") == Some(true),
            with_server: self.args.flag("withServer") != Some(false),
            only: &only,
        };
        let mut out = match run_plan_build(self.host, &input)? {
            Value::Object(map) => map,
            _ => Obj::new(),
        };
        let blocked = out.get("blocked").and_then(|b| b.get("message")).cloned();
        let dry = out.get("dryRun") == Some(&Value::Bool(true));
        put(&mut out, "dataNotice", DESIGN_QUOTE_NOTICE);
        let note = blocked.unwrap_or_else(|| {
            if dry {
                "Nothing was created. Call plan_build again with create:true to make these tasks; the same call twice makes each task once.".into()
            } else {
                "Tasks are created and started; each screen task waits for the base task and for the server tasks it lists. The owner accepts finished screens in the tab.".into()
            }
        });
        put(&mut out, "note", note);
        Ok(out)
    }

    fn roots(&self) -> ScanRoots {
        ScanRoots { project_id: self.info.project_id.clone(), root: self.info.root.clone(), project_path: self.info.project_path.clone() }
    }

    /// The rules report of the design (or of one entity) with the stage statuses, merged into `extra`. `Fresh` scans again
    /// when anything changed; `Stored` only reads what the last scan stored.
    fn report(&self, loaded: &LoadedDesign, only: Option<&str>, extra: Obj, code: Code) -> Answer {
        let mut rules: Vec<RuleReport> = run_model_checks(&loaded.model(), only);
        let stages = self.stages(loaded);
        let claims = load_claims(self.host.kv(), self.project(), self.now);
        // a task agent is held to its own claims; the orchestrator sees every claim
        let held: Vec<String> = claims.into_iter().filter(|c| !self.task_agent() || c.by == self.chat()).map(|c| c.key).collect();
        let screen = only.filter(|o| kind_of(o) == Some("screen"));
        let options = Stage3Options {
            fresh: code == Code::Fresh,
            only,
            lint: match screen {
                Some(screen) => vec![screen.to_owned()],
                None => held.clone(),
            },
            claimed: held.into_iter().collect(),
        };
        let stage3 = run_stage3(self.host, &self.roots(), loaded, &options);
        rules.extend(stage3.reports);
        let quoted = rules.iter().any(|r| !r.violations.is_empty());
        let has_data = extra.contains_key("data");
        let note = extra.get("note").and_then(Value::as_str).map(str::to_owned);
        let notice = extra.get("dataNotice").and_then(Value::as_str).map(str::to_owned);
        let mut out = extra;
        // violation texts quote the project's files: say so, next to the data notice an answer may carry already
        if quoted {
            let text = match notice {
                Some(notice) => format!("{notice} {DESIGN_QUOTE_NOTICE}"),
                None => DESIGN_QUOTE_NOTICE.to_owned(),
            };
            put(&mut out, "dataNotice", text);
        }
        let listed: Vec<Value> = rules
            .iter()
            .map(|r| {
                let mut rule = obj([
                    ("id", r.id.clone().into()),
                    ("severity", r.severity.clone().into()),
                    ("title", r.title.clone().into()),
                    ("violations", json!(r.violations.iter().take(40).collect::<Vec<_>>())),
                ]);
                if r.violations.len() > 40 {
                    put(&mut rule, "more", r.violations.len() - 40);
                }
                rule.into()
            })
            .collect();
        put(&mut out, "rules", listed);
        put(&mut out, "blocking", blocking_count(&rules));
        let statuses: Obj = stages.iter().map(|s| (s.stage.to_owned(), s.status().into())).collect();
        put(&mut out, "stages", statuses);
        if let Some(scan) = stage3.scan {
            let mut info = obj([("scannedAt", scan.scanned_at.into())]);
            if code == Code::Fresh {
                put(&mut info, "rescanned", !scan.reused);
            } else {
                put(&mut info, "asOfLastScan", true);
            }
            if scan.truncated {
                put(&mut info, "truncated", true);
            }
            put(&mut out, "code", info);
        } else if let Some(note) = stage3.note.filter(|n| !n.is_empty()) {
            put(&mut out, "codeRules", note);
        }
        if !loaded.gaps.is_empty() && !has_data {
            let text = if quoted { format!("{DESIGN_DATA_NOTICE} {DESIGN_QUOTE_NOTICE}") } else { DESIGN_DATA_NOTICE.to_owned() };
            put(&mut out, "dataNotice", text);
            put(&mut out, "data", json!({ "gaps": loaded.gaps.iter().take(20).map(|g| g.to_value()).collect::<Vec<_>>() }));
        }
        let note = match note {
            Some(note) => format!("{note} {REPORT_NOTE}"),
            None => REPORT_NOTE.to_owned(),
        };
        put(&mut out, "note", note);
        Ok(out)
    }

    // ---- the code scan ----

    fn refresh(&self) -> Answer {
        let loaded = self.load()?;
        let outcome = refresh(self.host, &self.roots(), &loaded)?;
        let answer = refresh_answer(&outcome.scan, false);
        let mut out = obj([("ok", true.into())]);
        if let Some(Value::Object(summary)) = answer.get("summary") {
            spread(&mut out, summary.clone());
        }
        put(&mut out, "dataNotice", DESIGN_DATA_NOTICE);
        put(&mut out, "data", answer.get("data").cloned().unwrap_or(Value::Null));
        put(&mut out, "note", "The scan is stored for this branch and drives the code rules of check and of the task closing gate. Drift items with probable:true are guesses (never blocking).");
        Ok(out)
    }

    fn extract(&self) -> Answer {
        let loaded = self.load()?;
        let scan = ensure(self.host, &self.roots(), &loaded)?.scan;
        let model = loaded.model().to_scan();
        let routes = rematch_routes(&scan.routes, &model.screens);
        let stages = self.stages(&loaded);
        let stage_of = |s: &StageState| match () {
            () if s.files == 0 => Stage::None,
            () if s.approved => Stage::Approved,
            () => Stage::Proposed,
        };
        let only = self.args.strings("only");
        let options = ExtractOptions {
            only: self.args.has("only").then_some(only),
            prefix: self.args.text("prefix").map(str::to_owned),
            limit: None,
        };
        let plan = plan_extract(&ExtractInput {
            routes: &routes,
            tokens: &scan.tokens,
            components: &scan.components,
            bindings: &scan.bindings,
            model: &model,
            stages: Stages { brand: stage_of(&stages[0]), ux: stage_of(&stages[1]) },
            options: &options,
        });
        let mut base = obj([("ok", true.into()), ("scannedAt", scan.scanned_at.into())]);
        if scan.stacks.is_empty() {
            put(&mut base, "warning", "No Next, react-router or Tailwind 4 app was recognised in this working copy: nothing could be extracted.");
        } else {
            put(&mut base, "stacks", json!(scan.stacks));
        }
        const STOP_NOTE: &str = "Stop and ask the owner (stopAndAsk): do not invent brand colours.";
        let answer = |written| {
            let answer = extract_answer(&plan, written);
            let part = |k: &str| answer.get(k).and_then(Value::as_object).cloned().unwrap_or_default();
            (part("summary"), part("data"))
        };
        if self.args.flag("adopt") != Some(true) {
            let (summary, data) = answer(None);
            spread(&mut base, summary);
            put(&mut base, "dataNotice", DESIGN_DATA_NOTICE);
            put(&mut base, "data", data);
            let note = if plan.stop_and_ask.is_some() {
                STOP_NOTE
            } else {
                "Nothing was written. Call extract again with adopt:true (optionally prefix and only) to write the found items as drafts."
            };
            put(&mut base, "note", note);
            return Ok(base);
        }
        let files = LoadedFiles {
            files: loaded.files.iter().map(|f| (f.path.clone(), f.content.clone())).collect(),
            brand: loaded.brand.as_ref().and_then(Value::as_object).cloned(),
        };
        let written = apply_adoption(&self.info.root, &plan, &files);
        let after = if written.written.is_empty() { loaded.clone() } else { self.load()? };
        let (summary, mut data) = answer(Some(&written));
        spread(&mut base, summary);
        put(&mut base, "dataNotice", DESIGN_DATA_NOTICE);
        if !after.gaps.is_empty() {
            put(&mut data, "gaps", after.gaps.iter().take(20).map(|g| g.to_value()).collect::<Vec<_>>());
        }
        put(&mut base, "data", data);
        spread(&mut base, self.approval_note(&stages, &after));
        let note = if plan.stop_and_ask.is_some() {
            STOP_NOTE.to_owned()
        } else {
            format!("{WRITE_NOTE} The drafts need the owner's review; describe their purpose, states and bindings with set_screen / set_component.")
        };
        put(&mut base, "note", note);
        self.report(&after, None, base, Code::Stored)
    }

    // ---- claims ----

    fn claim(&self) -> Answer {
        let keys = self.args.strings("keys");
        if keys.is_empty() {
            return Ok(fail("claim needs keys (screen keys such as screen:web/orders.list)"));
        }
        let loaded = self.load()?;
        let known: HashSet<&str> = loaded.screens.iter().map(|s| text(s, "key")).collect();
        let mut rejected: Vec<Value> = Vec::new();
        let mut wanted = Vec::new();
        for key in keys {
            let reason = if kind_of(&key) != Some("screen") {
                "not a screen key"
            } else if !known.contains(key.as_str()) {
                "no such screen in this working copy (commit or merge the schema first)"
            } else {
                wanted.push(key);
                continue;
            };
            rejected.push(json!({ "key": key, "reason": reason }));
        }
        let result = claim_screens(self.host.kv(), self.project(), self.chat(), &wanted, self.args.text("note"), self.now)?;
        for r in &result.rejected {
            rejected.push(json!({ "key": r.key, "reason": format!("claimed by another agent until {}", iso_date(r.until)) }));
        }
        let mut out = obj([("ok", true.into()), ("claimed", result.claimed.iter().map(|c| c.key.clone()).collect::<Vec<_>>().into())]);
        if let Some(first) = result.claimed.first() {
            put(&mut out, "expiresAt", first.expires_at);
        }
        put(&mut out, "rejected", rejected);
        put(&mut out, "hours", limits::CLAIM_TTL_MS / 3_600_000);
        Ok(out)
    }

    fn release(&self) -> Answer {
        let keys = self.args.strings("keys");
        let only = (!keys.is_empty()).then_some(keys.as_slice());
        let released = release_screens(self.host.kv(), self.project(), self.chat(), only, self.now)?;
        Ok(obj([("ok", true.into()), ("released", released.into())]))
    }

    // ---- writes ----

    /// Validate, merge and write one entity; the answer carries the violations and the approval status.
    fn write_entity(&self, kind: FileKind, key: &str, patch: &Obj, replace: bool) -> Answer {
        let Some(rel) = design_file_path(key) else { return Ok(fail(format!("\"{key}\" is not a key with a file of its own"))) };
        if let Some(given) = patch.get("key").filter(|k| k.as_str() != Some(key)) {
            return Ok(fail(format!("data.key \"{}\" does not match key \"{key}\"; leave key out of data", js_string(given))));
        }
        let loaded = self.load()?;
        let before = self.stages(&loaded);
        let existing = entity_of(&loaded, kind, key);
        let mut merged = merge_fields(existing.filter(|_| !replace), patch);
        put(&mut merged, "key", key);
        let body = match serialize_design_file(kind, &Value::Object(merged)) {
            Ok((body, _)) => body,
            Err(refused) => return Ok(invalid(kind.name(), &refused)),
        };
        let old = loaded.file(&rel);
        let (changed, created) = (old != Some(body.as_str()), old.is_none());
        if changed {
            write_design_file(&self.info.root, &rel, &body, Some(&loaded))?;
        }
        let after = if changed { self.load()? } else { loaded };
        let mut extra = obj([
            ("ok", true.into()),
            ("key", key.into()),
            ("path", format!(".gora/design/{rel}").into()),
            ("changed", changed.into()),
            ("created", created.into()),
        ]);
        spread(&mut extra, self.approval_note(&before, &after));
        put(&mut extra, "note", WRITE_NOTE);
        self.report(&after, Some(key), extra, Code::Stored)
    }

    /// The approvals a write took away.
    fn approval_note(&self, before: &[StageState; 2], after: &LoadedDesign) -> Obj {
        let now = self.stages(after);
        let lost: Vec<&str> = before.iter().zip(&now).filter(|(b, n)| b.approved && !n.approved).map(|(b, _)| b.stage).collect();
        if lost.is_empty() {
            return Obj::new();
        }
        let warning = format!(
            "The owner's approval of {} no longer holds: the stage is proposed again and needs the owner's approval in the tab.",
            lost.join(", ")
        );
        obj([("approvalReset", lost.into()), ("warning", warning.into())])
    }

    fn set_brand(&self) -> Answer {
        let data = self.args.object("data");
        let manifest = self.args.object("manifest");
        let replace = self.args.flag("replace") == Some(true);
        if data.is_none() && manifest.is_none() {
            return Ok(fail("set_brand needs data (the brand fields) and/or manifest (design.json)"));
        }
        if replace && data.is_none() {
            return Ok(fail("replace:true needs data: the whole new brand"));
        }
        let mut written = Vec::new();
        if let Some(patch) = manifest {
            let loaded = self.load()?;
            let base = loaded.manifest.clone().filter(|m| !m.is_null()).unwrap_or_else(|| json!({ "version": 1, "apps": [] }));
            let body = match serialize_design_file(FileKind::Manifest, &Value::Object(merge_fields(Some(&base), patch))) {
                Ok((body, _)) => body,
                Err(refused) => return Ok(invalid("manifest", &refused)),
            };
            if loaded.file("design.json") != Some(body.as_str()) {
                write_design_file(&self.info.root, "design.json", &body, Some(&loaded))?;
            }
            written.push(json!({ "manifest": "design.json" }));
        }
        let Some(data) = data else {
            return Ok(obj([("ok", true.into()), ("written", written.into()), ("note", WRITE_NOTE.into())]));
        };
        let mut result = if replace { self.replace_brand(data)? } else { self.write_entity(FileKind::Brand, "brand", data, false)? };
        // the brand into the canvas: its colours, steps and radii become the variables boards read
        if result.get("ok") == Some(&Value::Bool(true))
            && let BrandSync::Synced { variables } = sync_brand_to_canvas(&self.info.root, self.load()?.brand.as_ref())
        {
            put(&mut result, "canvasVariables", variables);
        }
        if !written.is_empty() {
            put(&mut result, "manifestWritten", true);
        }
        Ok(result)
    }

    /// A new brand in place of the current one: the old one is kept in the history first.
    fn replace_brand(&self, data: &Obj) -> Answer {
        if let Some(given) = data.get("key").filter(|k| k.as_str() != Some("brand")) {
            return Ok(fail(format!("data.key \"{}\" does not match key \"brand\"; leave key out of data", js_string(given))));
        }
        let mut whole = data.clone();
        put(&mut whole, "key", "brand");
        let body = match serialize_design_file(FileKind::Brand, &Value::Object(whole)) {
            Ok((body, _)) => body,
            Err(refused) => return Ok(invalid("brand", &refused)),
        };
        if body.len() > limits::FILE_BYTES {
            return Ok(fail(format!("The brand would be larger than {} bytes; make it shorter", limits::FILE_BYTES)));
        }
        let loaded = self.load()?;
        let kept = if loaded.file("brand.json") == Some(body.as_str()) { None } else { archive_brand(&self.info.root, &loaded, self.now)? };
        let mut result = self.write_entity(FileKind::Brand, "brand", data, true)?;
        if let Some(kept) = kept {
            put(&mut result, "archived", kept.archived);
            if !kept.evicted.is_empty() {
                put(&mut result, "evicted", kept.evicted);
            }
        }
        Ok(result)
    }

    fn set_entity(&self, kind: FileKind) -> Answer {
        let name = kind.name();
        let Some(key) = self.args.text("key") else { return Ok(fail(format!("set_{name} needs key"))) };
        if file_kind_of_key(key) != Some(kind) {
            return Ok(fail(format!("\"{key}\" is not a {name} key")));
        }
        let Some(data) = self.args.object("data") else { return Ok(fail(format!("set_{name} needs data (the {name} fields)"))) };
        if self.task_agent() {
            if kind != FileKind::Screen {
                return Ok(fail(format!("Action set_{name} is not available to a task agent")));
            }
            if let Some(own) = self.own_copy_error() {
                return Ok(own);
            }
            if !self.claimed_by_me(key) {
                return Ok(fail(format!("Claim {key} first (claim keys: [\"{key}\"]); a task agent writes only a screen it holds")));
            }
            let extra: Vec<&str> = data.keys().map(String::as_str).filter(|k| !TASK_FIELDS.contains(k)).collect();
            if !extra.is_empty() {
                return Ok(fail(format!(
                    "A task agent may change only {} of a screen (not {}); ask the orchestrator for schema changes",
                    TASK_FIELDS.join(" and "),
                    extra.join(", ")
                )));
            }
            if entity_of(&self.load()?, FileKind::Screen, key).is_none() {
                return Ok(fail(format!("{key} is not in your working copy; a task agent cannot create screens")));
            }
        }
        self.write_entity(kind, key, data, false)
    }

    /// The structure view's endpoint for a reference an agent wrote, plus a few look-alikes to pick from.
    fn endpoint_match(&self, reference: &str) -> (Option<String>, Vec<String>) {
        let Ok(view) = self.host.structure_view(self.project(), self.now) else { return (None, Vec::new()) };
        let exact = resolve_endpoint_ref(&view, reference);
        let squashed = js::squash_spaces(js::trim(reference));
        let probe = jsre!(r"^(?:endpoint:)?(?:[a-z0-9-]+\/)?([A-Z]+) (\S+)$").captures(&squashed);
        let last = probe.and_then(|m| {
            m[2].split('/').rfind(|s| !s.is_empty() && !s.starts_with(':') && !s.starts_with('{')).map(str::to_lowercase)
        });
        let Some(last) = last else { return (exact, Vec::new()) };
        let candidates = view
            .get("items")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|i| text(i, "kind") == "endpoint" && text(i, "key").to_lowercase().contains(&last))
            .map(|i| text(i, "key").to_owned())
            .filter(|k| Some(k) != exact.as_ref())
            .collect();
        (exact, candidates)
    }

    fn bind(&self) -> Answer {
        let Some(key) = self.args.text("key") else {
            return Ok(fail("bind needs key (an action key screen:...@id, or a screen key with dataId) and endpoint"));
        };
        let Some(endpoint) = self.args.text("endpoint") else {
            return Ok(fail("bind needs endpoint (\"POST /api/orders/:id/cancel\" or an endpoint key)"));
        };
        let parts = parse_design_key(key);
        let (screen_key, action_id) = match &parts {
            Some(KeyParts::Action { screen }) => (screen.clone(), js::trim(key).split_once('@').map(|(_, a)| a)),
            Some(KeyParts::Screen) => (js::trim(key).to_owned(), None),
            _ => return Ok(fail("bind key must be an action key (screen:web/orders.list@cancel) or a screen key with dataId")),
        };
        let data_id = self.args.text("dataId");
        if action_id.is_none() && data_id.is_none() {
            return Ok(fail("bind on a screen needs dataId (the id of the data read to tie)"));
        }
        if self.task_agent() {
            if let Some(own) = self.own_copy_error() {
                return Ok(own);
            }
            if !self.claimed_by_me(&screen_key) {
                return Ok(fail(format!("Claim {screen_key} first; a task agent binds only on a screen it holds")));
            }
        }
        let loaded = self.load()?;
        let Some(screen) = loaded.screens.iter().find(|s| text(s, "key") == screen_key) else {
            return Ok(fail(format!("No screen {screen_key}")));
        };
        let mut action = None;
        if let Some(id) = action_id {
            let Some(found) = items(screen, "actions").iter().find(|a| text(a, "id") == id) else {
                return Ok(fail(format!("{screen_key} has no action \"{id}\"")));
            };
            let kind = text(found, "kind");
            if kind != "mutate" {
                return Ok(fail(format!("Action {key} is {kind}, not a request: only a mutate action is bound (change it with set_screen first)")));
            }
            action = Some(found);
        } else if !items(screen, "data").iter().any(|d| Some(text(d, "id")) == data_id) {
            return Ok(fail(format!("{screen_key} has no data read \"{}\"", data_id.unwrap_or(""))));
        }

        let reference = js::trim(endpoint);
        let (exact, candidates) = self.endpoint_match(reference);
        let exact = exact.filter(|e| !e.is_empty());
        let canon = canonical_endpoint_ref(reference).or_else(|| canonical_endpoint_ref(&format!("endpoint:{reference}")));
        let planned = exact.is_none();
        let summary = js::take(action.and_then(|a| opt_text(a, "label")).unwrap_or_else(|| text(screen, "purpose")), 120);
        let target = match exact {
            Some(exact) => exact,
            None => match canon.as_ref().filter(|_| self.args.flag("planned") == Some(true)) {
                Some(canon) => canon.clone(),
                None => {
                    let squashed = js::squash_spaces(reference);
                    let probe = jsre!(r"^(?:endpoint:)?(?:[a-z0-9-]+\/)?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\S+)$").captures(&squashed);
                    let mut out = obj([("ok", true.into()), ("bound", false.into())]);
                    put(&mut out, "candidates", candidates.into_iter().take(8).collect::<Vec<_>>());
                    if let Some(canon) = &canon {
                        let mut proposal = obj([("kind", "endpoint".into()), ("key", canon.clone().into())]);
                        if let Some(probe) = probe {
                            put(&mut proposal, "method", &probe[1]);
                            put(&mut proposal, "path", &probe[2]);
                        }
                        put(&mut proposal, "summary", summary);
                        put(&mut out, "proposal", proposal);
                    }
                    let note = if canon.is_some() {
                        "No exact request in the code or the server plan. Pick a candidate, or call bind again with planned:true to store it as planned and add a card for it to the server plan (structure propose_plan)."
                    } else {
                        "The request is not recognised: write it as \"METHOD /path\"."
                    };
                    put(&mut out, "note", note);
                    return Ok(out);
                }
            },
        };
        let (list, id, field) = match action_id {
            Some(id) => ("actions", Some(id), "calls"),
            None => ("data", data_id, "reads"),
        };
        let changed: Vec<Value> = items(screen, list)
            .iter()
            .map(|item| {
                let mut item = item.as_object().cloned().unwrap_or_default();
                if item.get("id").and_then(Value::as_str) == id {
                    put(&mut item, field, target.clone());
                    if planned {
                        put(&mut item, "planned", true);
                    } else {
                        item.shift_remove("planned");
                    }
                }
                item.into()
            })
            .collect();
        let patch = obj([(list, changed.into())]);
        let mut result = self.write_entity(FileKind::Screen, &screen_key, &patch, false)?;
        if result.get("ok") == Some(&Value::Bool(false)) {
            return Ok(result);
        }
        put(&mut result, "bound", target.clone());
        put(&mut result, "planned", planned);
        if planned {
            put(&mut result, "proposal", json!({ "kind": "endpoint", "key": target, "summary": summary }));
        }
        Ok(result)
    }

    fn remove(&self) -> Answer {
        let Some(key) = self.args.text("key") else { return Ok(fail("remove needs key (a component, screen, journey or brand-option key)")) };
        let kind = match file_kind_of_key(key) {
            Some(FileKind::Brand) => return Ok(fail("The brand cannot be removed; replace it with set_brand")),
            Some(kind) => kind,
            None => return Ok(fail(format!("\"{key}\" is not a component, screen, journey or brand-option key"))),
        };
        let rel = design_file_path(key).ok_or_else(|| DesignError::plain(format!("\"{key}\" is not a key with a file of its own")))?;
        let loaded = self.load()?;
        let before = self.stages(&loaded);
        let mut refs: Vec<String> = Vec::new();
        for l in derive_links(&loaded.model()).into_iter().filter(|l| l.to == key) {
            let from = l.via.unwrap_or(l.from);
            if !refs.contains(&from) {
                refs.push(from);
            }
        }
        js::sort_strings(&mut refs);
        if !delete_design_file(&self.info.root, &rel)? {
            return Ok(fail(format!("No design entity \"{key}\"")));
        }
        if kind == FileKind::Screen {
            let keys = [key.to_owned()];
            drop_claims(self.host.kv(), self.project(), &keys, self.now)?;
            drop_screen_state(self.host.kv(), self.project(), &keys)?;
            drop_shots(self.host, self.project(), &keys)?;
        }
        let after = self.load()?;
        let unreferenced = refs.is_empty();
        refs.truncate(60);
        let mut extra = obj([("ok", true.into()), ("removed", key.into()), ("referencedBy", refs.into())]);
        spread(&mut extra, self.approval_note(&before, &after));
        let note = if unreferenced { WRITE_NOTE } else { "Those references now point at nothing: fix them or they are reported as violations." };
        put(&mut extra, "note", note);
        self.report(&after, None, extra, Code::Stored)
    }
}
