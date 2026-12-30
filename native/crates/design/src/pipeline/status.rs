//! `pipeline/status.ts`: every screen's build status (planned, in progress, built, drifted, accepted) and the counts.
//! Cheap: it reads only the profile store.
use crate::approval::screen_approvals;
use crate::checks::{RuleReport, belongs_to, flatten_findings};
use crate::host::Host;
use crate::keys::{design_file_path, sha256_hex};
use crate::model::{Model, text};
use crate::profile::{
    Acceptance, Note, RUNNING_TASK_STATUSES, latest_task_by_screen, load_approvals, load_claims, load_design_tasks, load_pipeline_state, notes_of,
};
use crate::shots::{live_shots, shot_url, thumbnail_shot};
use crate::store::LoadedDesign;
use gora_scan::design::matching::match_routes_to_screens;
use gora_scan::design::service::load_scan;
use gora_scan::design::types::{DesignScan, ScanDrift};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

/// Drift statuses that say a built screen no longer matches its design.
const SCREEN_DRIFT: [&str; 3] = ["unplanned-call", "binding-without-call", "request-gone"];

/// The screens the scan found code for.
pub fn screens_found_in_code(model: &Model, scan: &DesignScan) -> HashSet<String> {
    let keys: HashSet<&str> = model.screens.iter().map(|s| text(s, "key")).collect();
    let mut found = HashSet::new();
    let mut unset = Vec::new();
    for r in &scan.routes {
        match r.screen_key.as_deref().filter(|k| keys.contains(k)) {
            Some(k) => {
                found.insert(k.to_owned());
            }
            None => unset.push(r.clone()),
        }
    }
    let model = model.to_scan();
    found.extend(match_routes_to_screens(&unset, &model.screens).into_values());
    found
}

/// The drift facts of one screen.
pub fn screen_drift<'a>(drift: &'a [ScanDrift], screen: &str) -> impl Iterator<Item = &'a ScanDrift> {
    drift.iter().filter(move |d| {
        SCREEN_DRIFT.contains(&d.status.as_str())
            && d.probable != Some(true)
            && d.subject.strip_prefix(screen).is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
    })
}

#[derive(Serialize, Clone, Debug)]
pub struct TaskRef {
    pub id: String,
    pub status: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ScreenView {
    pub key: String,
    pub status: &'static str,
    /// "none", "valid", "design-changed" or "shots-changed".
    pub acceptance: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accepted_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<TaskRef>,
    pub shots: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<String>,
    pub notes: Vec<Note>,
    pub notes_total: usize,
}

#[derive(Serialize, Clone, Copy, Debug, Default)]
pub struct Counts {
    pub planned: usize,
    pub in_progress: usize,
    pub built: usize,
    pub drifted: usize,
    pub accepted: usize,
    pub total: usize,
    pub unbuilt: usize,
    pub awaiting: usize,
}

pub fn pipeline_counts<'a>(statuses: impl Iterator<Item = &'a str>) -> Counts {
    let mut out = Counts::default();
    for s in statuses {
        out.total += 1;
        match s {
            "planned" => out.planned += 1,
            "in_progress" => out.in_progress += 1,
            "built" => out.built += 1,
            "drifted" => out.drifted += 1,
            "accepted" => out.accepted += 1,
            _ => {}
        }
    }
    out.unbuilt = out.planned + out.in_progress;
    out.awaiting = out.built;
    out
}

#[derive(Serialize, Clone, Debug)]
pub struct PipelineView {
    pub screens: Vec<ScreenView>,
    pub counts: Counts,
    /// Approved screens with no code yet.
    pub buildable: usize,
}

pub fn acceptance_state(acceptance: Option<&Acceptance>, screen_hash: &str, shot_ids: &[&str]) -> &'static str {
    let Some(a) = acceptance else { return "none" };
    if a.hash != screen_hash {
        return "design-changed";
    }
    let mut was: Vec<&str> = a.shot_ids.iter().map(String::as_str).collect();
    let mut now = shot_ids.to_vec();
    was.sort_unstable();
    now.sort_unstable();
    if was == now { "valid" } else { "shots-changed" }
}

/// What the verdicts are computed from.
pub struct PipelineInput<'a> {
    pub loaded: &'a LoadedDesign,
    pub project_id: &'a str,
    pub now: i64,
    /// The model rules' reports.
    pub reports: &'a [RuleReport],
}

/// Every screen's view, in the order of the screens.
pub fn screen_views(host: &dyn Host, input: &PipelineInput) -> Vec<ScreenView> {
    let PipelineInput { loaded, project_id, now, reports } = *input;
    let kv = host.kv();
    let model = loaded.model();
    let scan = load_scan(kv, project_id, None);
    let found = screens_found_in_code(&model, &scan);
    let claimed: HashSet<String> = load_claims(kv, project_id, now).into_iter().filter(|c| c.expires_at > now).map(|c| c.key).collect();
    let tasks = latest_task_by_screen(&load_design_tasks(kv, project_id));
    let state = load_pipeline_state(kv, project_id);
    let shots = live_shots(host, project_id);
    let blocking: Vec<_> = flatten_findings(reports).into_iter().filter(|f| f.severity == "block").collect();
    let contents: HashMap<&str, &str> = loaded.file_pairs().collect();
    loaded
        .screens
        .iter()
        .map(|s| {
            let key = text(s, "key");
            let content = design_file_path(key).and_then(|p| contents.get(p.as_str()).copied()).unwrap_or("");
            let own: Vec<_> = shots.iter().filter(|x| x.screen == key).cloned().collect();
            let task = tasks.get(key);
            let accepted = state.acceptances.iter().find(|a| a.screen == key);
            let ids: Vec<&str> = own.iter().map(|x| x.id.as_str()).collect();
            let acceptance = acceptance_state(accepted, &sha256_hex(content), &ids);
            let running = task.is_some_and(|t| RUNNING_TASK_STATUSES.contains(&t.status.as_str()));
            let status = if claimed.contains(key) || running {
                "in_progress"
            } else if !found.contains(key) {
                "planned"
            } else if blocking.iter().any(|f| belongs_to(&f.at, key)) || screen_drift(&scan.drift, key).next().is_some() {
                "drifted"
            } else if acceptance == "valid" {
                "accepted"
            } else {
                "built"
            };
            let notes = notes_of(&state, key);
            ScreenView {
                key: key.to_owned(),
                status,
                acceptance,
                accepted_at: accepted.filter(|_| acceptance == "valid").map(|a| a.at),
                task: task.map(|t| TaskRef { id: t.task_id.clone(), status: t.status.clone() }),
                shots: own.len(),
                thumbnail: thumbnail_shot(&own, key).map(shot_url),
                notes_total: notes.len(),
                notes: notes[notes.len().saturating_sub(3)..].to_vec(),
            }
        })
        .collect()
}

/// The pipeline of the whole design.
pub fn compute_pipeline(host: &dyn Host, input: &PipelineInput) -> PipelineView {
    let screens = screen_views(host, input);
    let approvals = screen_approvals(input.loaded, &load_approvals(host.kv(), input.project_id));
    let buildable = screens.iter().filter(|v| v.status == "planned" && approvals.get(&v.key).copied() == Some("approved")).count();
    let counts = pipeline_counts(screens.iter().map(|v| v.status));
    PipelineView { screens, counts, buildable }
}
