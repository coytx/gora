//! `task-lifecycle.ts`, `orchestrator-context.ts` and `closing.ts`: what the design layer does around tasks and turns.
use crate::approval::stage_states;
use crate::checks::{Finding, belongs_to, flatten_findings, ru_plural, run_model_checks};
use crate::error::Result;
use crate::host::Host;
use crate::model::text;
use crate::pipeline::status::{PipelineInput, compute_pipeline};
use crate::profile::{DESIGN_BUILD_PREFIX, load_approvals, load_claims, load_design_tasks, release_screens, screens_of_task_chat, set_design_task_status};
use crate::stage3::{Stage3Options, run_stage3};
use crate::store::{LoadedDesign, read_design_model};
use gora_scan::design::service::ScanRoots;
use std::collections::HashSet;

pub struct TaskStatusEvent<'a> {
    pub project_id: &'a str,
    pub task_id: &'a str,
    /// The task's own chat: a claim made by the task agent has this id in `by`.
    pub task_chat_id: &'a str,
    pub idempotency_key: &'a str,
    pub status: &'a str,
}

pub const TASK_ENDED_STATUSES: [&str; 3] = ["done", "failed", "cancelled"];

/// An ended task lets go of its screens, and the registry keeps the status. Returns the screens released; never fails.
pub fn design_task_status_changed(host: &dyn Host, event: &TaskStatusEvent) -> Vec<String> {
    let changed = || -> Result<Vec<String>> {
        if event.idempotency_key.starts_with(DESIGN_BUILD_PREFIX) {
            set_design_task_status(host.kv(), event.project_id, event.task_id, event.status)?;
        }
        if !TASK_ENDED_STATUSES.contains(&event.status) {
            return Ok(Vec::new());
        }
        release_screens(host.kv(), event.project_id, event.task_chat_id, None, host.now())
    };
    changed().unwrap_or_default()
}

fn status_word(files: usize, approved: bool, words: [&'static str; 3]) -> &'static str {
    match (files, approved) {
        (0, _) => words[2],
        (_, true) => words[0],
        _ => words[1],
    }
}

/// «дизайн: бренд утверждён, …»; empty when there are no design files.
pub fn design_context_for(host: &dyn Host, loaded: &LoadedDesign, project: &str) -> String {
    if !loaded.exists || loaded.files.is_empty() {
        return String::new();
    }
    let [brand, ux] = stage_states(loaded, &load_approvals(host.kv(), project));
    let reports = run_model_checks(&loaded.model(), None);
    let violations = flatten_findings(&reports).iter().filter(|f| f.severity != "hint").count();
    let counts = compute_pipeline(host, &PipelineInput { loaded, project_id: project, now: host.now(), reports: &reports }).counts;
    let parts = [
        status_word(brand.files, brand.approved, ["бренд утверждён", "бренд на утверждении", "бренда нет"]).to_owned(),
        status_word(ux.files, ux.approved, ["UX-схема утверждена", "UX-схема на утверждении", "UX-схемы нет"]).to_owned(),
        ru_plural(loaded.screens.len(), "экран", "экрана", "экранов"),
        if counts.unbuilt == 1 { "1 не построен".to_owned() } else { format!("{} не построены", counts.unbuilt) },
        if counts.awaiting == 1 { "1 ждёт приёмки".to_owned() } else { format!("{} ждут приёмки", counts.awaiting) },
        ru_plural(violations, "нарушение", "нарушения", "нарушений"),
    ];
    format!("дизайн: {}", parts.join(", "))
}

/// The section the project's main agent is told; empty on any failure.
pub fn design_context_section(host: &dyn Host, project: &str, root: &str) -> String {
    if !host.enabled(project) {
        return String::new();
    }
    let line = read_design_model(root).map(|loaded| design_context_for(host, &loaded, project)).unwrap_or_default();
    if line.is_empty() { line } else { format!("# Design\n{line}") }
}

/// The refusal to report «completed».
#[derive(serde::Serialize)]
pub struct ClosingBlock {
    pub ok: bool,
    pub error: String,
    /// At most 20.
    pub violations: Vec<Finding>,
    pub screens: Vec<String>,
}

const SHOWN: usize = 8;

/// `None` when the chat holds no screen or its screens have no blocking violation. A failure here lets the task report.
pub fn design_closing_block(host: &dyn Host, chat_id: &str) -> Option<ClosingBlock> {
    let info = host.resolve_chat(chat_id).filter(|i| host.enabled(&i.project_id))?;
    let held: Vec<String> = load_claims(host.kv(), &info.project_id, host.now()).into_iter().filter(|c| c.by == chat_id).map(|c| c.key).collect();
    // a task plan_build made for a screen is held to that screen even if the agent never claimed it
    let assigned = screens_of_task_chat(&load_design_tasks(host.kv(), &info.project_id), chat_id);
    if held.is_empty() && assigned.is_empty() {
        return None;
    }
    let loaded = read_design_model(&info.root).ok()?;
    let exists: HashSet<&str> = loaded.screens.iter().map(|s| text(s, "key")).collect();
    let mut claimed: Vec<String> = Vec::new();
    for key in held.into_iter().chain(assigned.into_iter().filter(|k| exists.contains(k.as_str()))) {
        if !claimed.contains(&key) {
            claimed.push(key);
        }
    }
    if claimed.is_empty() {
        return None;
    }
    // the schema rules, and the code rules over a fresh scan (the claimed screens' files block, the rest only warn)
    let roots = ScanRoots { project_id: info.project_id.clone(), root: info.root.clone(), project_path: info.project_path.clone() };
    let options = Stage3Options { fresh: true, only: None, claimed: claimed.iter().cloned().collect(), lint: claimed.clone() };
    let stage3 = run_stage3(host, &roots, &loaded, &options);
    let mut reports = run_model_checks(&loaded.model(), None);
    reports.extend(stage3.reports);
    let mut hits: Vec<Finding> = flatten_findings(&reports)
        .into_iter()
        .filter(|f| f.severity == "block" && claimed.iter().any(|k| belongs_to(&f.at, k)))
        .collect();
    // the generated code of a screen must match its frame
    hits.extend(host.codegen_findings(&info.root, &claimed));
    if hits.is_empty() {
        return None;
    }
    let lines: Vec<String> = hits.iter().take(SHOWN).map(|f| format!("- [{}] {}: {}. Fix: {}", f.rule, f.at, f.message, f.fix)).collect();
    let more = if hits.len() > SHOWN { format!("\n(+{} more)", hits.len() - SHOWN) } else { String::new() };
    let error = format!(
        "{} is yours (claimed by you or assigned to this task) and you cannot report completed while it has {} blocking design violation{}. Fix them (design check shows them), then report again; if you cannot, report status partial or blocked and say why.\n{}{more}",
        claimed.join(", "),
        hits.len(),
        if hits.len() == 1 { "" } else { "s" },
        lines.join("\n"),
    );
    hits.truncate(20);
    Some(ClosingBlock { ok: false, error, violations: hits, screens: claimed })
}
