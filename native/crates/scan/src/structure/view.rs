//! `view.ts`: the layers of one project, parsed once, and the answers built from them. What the TypeScript reads from
//! the key/value store comes in as [`Stored`]; the memo of `view-cache.ts` is replaced by keeping [`ProjectState`].
use super::flow_view::{Lookup, build_flow_view};
use super::i18n::Translate;
use super::map::{attach_logic_summary, build_map_model, empty_map};
use super::merge::{CLAIM_TTL_MS, MergeInput, merge_structure};
use super::processes::build_process_views;
use super::refs::{STATUSES, owner_status};
use super::shapes;
use super::{list, number, text};
use crate::groups::{GroupsState, parse_groups_state};
use crate::obj;
use rayon::prelude::*;
use serde_json::{Map, Value};

type Obj = Map<String, Value>;

pub const OVERLAY_MAX_AGE_MS: f64 = 24.0 * 3_600_000.0;
pub const OVERLAYS: usize = 6;

/// `branchSource(id)`
pub fn branch_source(branch: Option<&str>) -> String {
    match branch {
        None | Some("") | Some("main") => "main".to_owned(),
        Some(id) => format!("br:{id}"),
    }
}

/// The stored strings of one project (`hub_runtime` values), as they are.
#[derive(Default)]
pub struct Stored<'a> {
    /// "main" or "br:<id>"
    pub source: &'a str,
    pub mode: Option<&'a str>,
    pub plan: Option<&'a str>,
    /// `structure.code.v1` of `source`.
    pub snapshot: Option<&'a str>,
    /// `structure.logic.v1` of `source`.
    pub logic: Option<&'a str>,
    pub code_index: Option<&'a str>,
    /// `structure.code.v1` of the other sources of the index (chats at work): (source, value). Not needed for a branch.
    pub overlays: Vec<(&'a str, &'a str)>,
    pub reported: Option<&'a str>,
    pub claims: Option<&'a str>,
    pub groups: Option<&'a str>,
    pub notes: Option<&'a str>,
    pub processes: Option<&'a str>,
}

/// The parsed layers. Values that do not pass their schema are absent, as in the TypeScript.
pub struct ProjectState {
    pub enabled: bool,
    pub source: String,
    pub plan: Option<Obj>,
    pub snapshot: Option<Obj>,
    /// Every overlay of the index, newest first; the age limit applies per request.
    pub overlays: Vec<Obj>,
    pub reported: Option<Obj>,
    pub claims: Obj,
    pub groups: GroupsState,
    pub logic: Option<Obj>,
    pub notes: Obj,
    pub processes: Obj,
}

impl ProjectState {
    pub fn parse(stored: &Stored) -> ProjectState {
        let on_branch = stored.source != "main";
        let overlay_raws: Vec<&str> = if on_branch {
            Vec::new()
        } else {
            let index = shapes::load_index(stored.code_index);
            index
                .iter()
                .filter(|s| *s != "main" && !s.starts_with("br:"))
                .filter_map(|source| stored.overlays.iter().find(|(s, _)| s == source).map(|(_, v)| *v))
                .collect()
        };
        // the big layers are independent strings: read them side by side
        let ((snapshot, logic), (plan, mut overlays)) = rayon::join(
            || rayon::join(|| shapes::load_snapshot(stored.snapshot), || shapes::load_logic(stored.logic)),
            || {
                rayon::join(
                    || shapes::load_plan(stored.plan),
                    || overlay_raws.par_iter().filter_map(|raw| shapes::load_snapshot(Some(raw))).collect::<Vec<Obj>>(),
                )
            },
        );
        sort_overlays(&mut overlays);
        ProjectState {
            enabled: shapes::is_enabled(stored.mode),
            source: if stored.source.is_empty() { "main".to_owned() } else { stored.source.to_owned() },
            plan,
            snapshot,
            overlays,
            reported: if on_branch { None } else { shapes::load_reported(stored.reported) },
            claims: shapes::load_claims(stored.claims),
            groups: stored.groups.and_then(super::schema::parse_json).map(|v| parse_groups_state(&v)).unwrap_or_default(),
            logic,
            notes: shapes::load_notes(stored.notes),
            processes: shapes::load_processes(stored.processes),
        }
    }

    /// Claims younger than the TTL whose chat is still working.
    pub fn active_claims(&self, now: f64, is_chat_active: &dyn Fn(&str) -> bool) -> Obj {
        let claims: Vec<Value> = list(&self.claims, "claims")
            .iter()
            .filter(|c| {
                c.as_object().is_some_and(|c| now - number(c, "at").unwrap_or(f64::NAN) < CLAIM_TTL_MS && is_chat_active(text(c, "chatId").unwrap_or("")))
            })
            .cloned()
            .collect();
        obj! { "v": 1, "claims": claims }
    }

    /// The overlays the view takes: young enough and among the newest.
    pub fn current_overlays(&self, now: f64) -> Vec<&Obj> {
        self.overlays.iter().filter(|s| now - number(s, "extractedAt").unwrap_or(f64::NAN) <= OVERLAY_MAX_AGE_MS).take(OVERLAYS).collect()
    }

    /// `buildStructureView`
    pub fn view(&self, now: f64, is_chat_active: &dyn Fn(&str) -> bool) -> Obj {
        self.merged(now, is_chat_active, true)
    }

    fn merged(&self, now: f64, is_chat_active: &dyn Fn(&str) -> bool, with_code: bool) -> Obj {
        if !self.enabled {
            return empty_structure_view(false);
        }
        // a branch is read on its own; what chats are changing and what agents reported belong to the main checkout
        let on_branch = self.source != "main";
        let claims = (!on_branch).then(|| self.active_claims(now, is_chat_active));
        let merged = merge_structure(&MergeInput {
            plan: self.plan.as_ref(),
            main: self.snapshot.as_ref().filter(|_| with_code),
            overlays: if on_branch { Vec::new() } else { self.current_overlays(now) },
            reported: if on_branch { None } else { self.reported.as_ref() },
            claims: claims.as_ref(),
            groups: Some(&self.groups),
            now,
        });
        let mut out = obj! { "enabled": true };
        out.extend(merged);
        attach_logic_summary(&mut out, self.logic.as_ref().filter(|_| with_code), Some(&self.notes), Some(&self.processes));
        out
    }

    /// The view the flow, map and process queries read; pass it to them. `view.ts` hands its source on as a branch id,
    /// so for a branch those queries see "br:br:<id>", which has no snapshot: only the plan is left (kept as is).
    pub fn query_view(&self, now: f64, is_chat_active: &dyn Fn(&str) -> bool) -> Obj {
        self.merged(now, is_chat_active, self.source == "main")
    }

    /// `buildFlowViewFor`; `view` is what [`ProjectState::query_view`] answered for the same `now`.
    pub fn flow_view(&self, view: &Obj, key: &str, now: f64) -> Obj {
        if !self.enabled {
            return empty_flow_view(key);
        }
        build_flow_view(&Lookup::new(list(view, "items"), self.logic.as_ref(), Some(&self.notes)), key, now)
    }

    /// `buildMapFor`
    pub fn map(&self, view: &Obj) -> Obj {
        if !self.enabled { empty_map() } else { build_map_model(view, self.logic.as_ref()) }
    }

    /// `buildProcessesFor`
    pub fn process_views(&self, view: &Obj, include_hidden: bool, now: f64, t: &dyn Translate) -> Vec<Value> {
        if !self.enabled {
            return Vec::new();
        }
        let look = Lookup::new(list(view, "items"), self.logic.as_ref(), Some(&self.notes));
        let mut all = build_process_views(&look, Some(&self.processes), now, t);
        all.retain(|p| include_hidden || p.get("hidden") != Some(&Value::Bool(true)));
        all
    }
}

/// Newest first, ties by `source.localeCompare`.
fn sort_overlays(overlays: &mut [Obj]) {
    overlays.sort_by(|a, b| {
        let at = |s: &Obj| number(s, "extractedAt").unwrap_or(0.0);
        at(b).total_cmp(&at(a)).then_with(|| super::collate::locale_compare(text(a, "source").unwrap_or(""), text(b, "source").unwrap_or("")))
    });
}

/// `resolveEndpointRef(view, ref)` for callers that hold a view.
pub fn resolve_endpoint_ref(view: &Obj, reference: &str) -> Option<String> {
    super::refs::Endpoints::new(list(view, "items").iter().filter_map(Value::as_object)).resolve(reference)
}

/// "plan" drafts a structure before code exists; "describe" reports a backend the extractor could not read.
pub fn draft_mode_of(snapshot: Option<&Obj>) -> &'static str {
    let Some(s) = snapshot else { return "plan" };
    let has_code = number(s, "filesScanned").unwrap_or(0.0) > 0.0 || !list(s, "seen").is_empty() || !list(s, "units").is_empty();
    if has_code && (list(s, "stacks").is_empty() || list(s, "items").is_empty()) { "describe" } else { "plan" }
}

pub fn empty_structure_view(enabled: bool) -> Obj {
    let counts: Obj = STATUSES.iter().map(|s| ((*s).to_owned(), 0.into())).collect();
    let none = Vec::<Value>::new;
    obj! {
        "enabled": enabled,
        "plan": obj! { "exists": false, "rev": 0, "approvedRev": Value::Null, "approvedAt": Value::Null, "pendingCount": 0 },
        "code": obj! { "hasSnapshot": false, "extractedAt": Value::Null, "stale": true, "stacks": none(), "exact": false, "truncated": false, "warnings": none() },
        "counts": counts, "resources": none(), "items": none(),
        "logic": obj! { "hasLogic": false, "flows": 0, "apps": 0, "processes": 0, "autoProcesses": false },
    }
}

pub fn empty_flow_view(key: &str) -> Obj {
    let none = Vec::<Value>::new;
    obj! {
        "key": key, "endpointStatus": "found", "ownerStatus": owner_status("found"), "steps": none(), "outcomes": none(),
        "stats": obj! { "steps": 0, "exits": 0, "external": 0, "tablesRead": 0, "tablesWritten": 0, "described": 0 },
        "hasCode": false, "truncated": false, "inexact": false, "extractedAt": Value::Null, "stale": true, "orphanedNotes": 0,
    }
}
