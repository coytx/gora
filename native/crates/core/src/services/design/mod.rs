//! `design.*`: the agents' `design` tool, the design tab, the links layer and the checks around tasks (crate `gora_design`).
//! Every call carries what Node knows about it ([`host::Ctx`]); answers are ready JSON in the body.
mod host;

use crate::registry::{Plan, Service};
use crate::reply::{Reply, Request, fail, no_method, params};
use crate::sched::Lane;
use gora_design::approval::{Approve, approve_stage, stage_states};
use gora_design::brand_canvas::{ColorEdit, edit_brand_color};
use gora_design::error::DesignError;
use gora_design::host::Host as _;
use gora_design::lifecycle::{design_closing_block, design_context_section};
use gora_design::links::{LinksSources, build_links};
use gora_design::pipeline::accept::{Accept, Screen, accept_screen_now, comment_screen_now, unaccept_screen_now};
use gora_design::pipeline::build::{RunBuild, impact_task_entries, run_plan_build};
use gora_design::pipeline::impact::{ImpactInput, compute_impact};
use gora_design::profile::load_approvals;
use gora_design::read_cache::rev_answer;
use gora_design::snapshot::snapshot_of;
use gora_design::stage3;
use gora_design::store::{LoadedDesign, read_design_model, read_design_model_shared};
use gora_design::tool_args::Role;
use gora_design::tool_run::{Context, run_design_tool};
use gora_scan::design::service::{ScanRoots, load_scan};
use host::{Ctx, NodeHost};
use serde::Deserialize;
use serde_json::{Value, json};

pub struct Design;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tool {
    args: Value,
    chat_id: String,
    role: String,
    #[serde(default)]
    short: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", default)]
#[derive(Default)]
struct Extra {
    rev_only: bool,
    stage: String,
    key: String,
    chat_id: String,
    // plan_build
    create: bool,
    with_server: bool,
    screens: Vec<String>,
    // the owner's screen actions
    op: String,
    screen: String,
    comment: Option<String>,
    without_shots: bool,
    seen_shot_ids: Option<Vec<String>>,
    // one brand colour
    name: String,
    light: String,
    dark: String,
    remove: bool,
}

/// A `DesignStoreError` keeps its mark, so that Node answers as it did.
fn store_error(e: DesignError) -> anyhow::Error {
    if e.code.is_some() { fail("DESIGN_STORE", e.message) } else { anyhow::anyhow!(e.message) }
}

fn body(value: &Value) -> Reply {
    Reply::json(gora_jsval::stringify(value))
}

fn serialized<T: serde::Serialize>(value: &T) -> anyhow::Result<Value> {
    Ok(serde_json::to_value(value)?)
}

/// The design as `readDesignModel` hands it out, without the file texts.
fn model_value(loaded: &LoadedDesign) -> Value {
    json!({
        "exists": loaded.exists, "manifest": loaded.manifest, "brand": loaded.brand, "brandOptions": loaded.brand_options,
        "components": loaded.components, "screens": loaded.screens, "journeys": loaded.journeys,
        "gaps": loaded.gaps.iter().map(|g| g.to_value()).collect::<Vec<_>>(),
    })
}

fn answer(host: &NodeHost, method: &str, p: Extra) -> anyhow::Result<Reply> {
    let info = host.info();
    let (project, root) = (info.project_id.as_str(), info.root.as_str());
    let load = || read_design_model(root).map_err(store_error);
    let shared = || read_design_model_shared(root).map_err(store_error);
    let roots = || ScanRoots { project_id: info.project_id.clone(), root: info.root.clone(), project_path: info.project_path.clone() };
    Ok(match method {
        "get" => {
            let loaded = shared()?;
            let snapshot = snapshot_of(host, &loaded, project, host.now()).to_value(&loaded);
            body(&rev_answer(snapshot, p.rev_only))
        }
        "links" => {
            let loaded = shared()?;
            let (view, map) = host.view_and_map(project, host.now()).map_err(|e| fail("STRUCTURE", e))?;
            let scan = load_scan(host, project, None);
            let links = build_links(&loaded, &LinksSources { view: &view, map: map.as_ref(), scan: Some(&scan) });
            body(&rev_answer(serialized(&links)?, p.rev_only))
        }
        "model" => body(&model_value(&*shared()?)),
        "approve" => match approve_stage(host, project, &p.stage, &load()?, host.now()).map_err(store_error)? {
            Approve::Ok { approvals, hash } => body(&json!({ "ok": true, "hash": hash, "approvals": approvals })),
            Approve::Refused(error) => body(&json!({ "ok": false, "error": error })),
        },
        "closing" => match design_closing_block(host, &p.chat_id) {
            Some(block) => body(&serialized(&block)?),
            None => Reply::json("null".into()),
        },
        "context" => Value::from(design_context_section(host, project, root)).into(),
        "impact" => {
            let loaded = load()?;
            let view = host.view(project, host.now()).ok();
            let tasks = impact_task_entries(host, project, view.as_ref());
            match compute_impact(&p.key, &ImpactInput { model: loaded.model(), view: view.as_ref(), tasks: &tasks }) {
                Ok(impact) => body(&serialized(&impact)?),
                Err(error) => body(&json!({ "ok": false, "error": error })),
            }
        }
        "buildMissing" => {
            let loaded = load()?;
            let input = RunBuild {
                project_id: project,
                root,
                project_path: &info.project_path,
                loaded: &loaded,
                create: p.create,
                with_server: p.with_server,
                only: &p.screens,
            };
            body(&run_plan_build(host, &input).map_err(store_error)?)
        }
        "screen" => {
            let loaded = load()?;
            let at = Screen { project_id: project, loaded: &loaded, screen: &p.screen };
            let refused = |code: &str, message: String| json!({ "ok": false, "code": code, "message": message });
            let out = match p.op.as_str() {
                "accept" => {
                    let accept = Accept { comment: p.comment.as_deref(), without_shots: p.without_shots, seen_shot_ids: p.seen_shot_ids.as_deref() };
                    match accept_screen_now(host, &at, &accept).map_err(store_error)? {
                        Ok((acceptance, view)) => json!({ "ok": true, "acceptance": acceptance, "view": view }),
                        Err(r) => refused(r.code, r.message),
                    }
                }
                "unaccept" => match unaccept_screen_now(host, &at, p.comment.as_deref()).map_err(store_error)? {
                    Ok((was_accepted, view)) => json!({ "ok": true, "wasAccepted": was_accepted, "view": view }),
                    Err(r) => refused(r.code, r.message),
                },
                "note" => match comment_screen_now(host, &at, p.comment.as_deref().unwrap_or("")).map_err(store_error)? {
                    Ok(note) => json!({ "ok": true, "note": note }),
                    Err(r) => refused(r.code, r.message),
                },
                other => return Err(fail("BAD_REQUEST", format!("no screen action {other}"))),
            };
            body(&out)
        }
        // the owner's own edit of an approved brand does not ask for the approval again
        "brandColor" => {
            let [brand, _] = stage_states(&load()?, &load_approvals(host, project));
            let edit = if p.remove { ColorEdit::Remove { name: p.name } } else { ColorEdit::Set { name: p.name, light: p.light, dark: p.dark } };
            let (_, name) = edit_brand_color(root, &edit).map_err(store_error)?;
            if brand.status() == "approved" {
                approve_stage(host, project, "brand", &load()?, host.now()).map_err(store_error)?;
            }
            body(&json!({ "name": name }))
        }
        "rescan" => {
            let loaded = load()?;
            let outcome = stage3::refresh(host, &roots(), &loaded).map_err(store_error)?;
            body(&serialized(&outcome.scan)?)
        }
        other => return Err(no_method(other)),
    })
}

fn tool(host: &NodeHost, request: &Value) -> anyhow::Result<Reply> {
    let p: Tool = params(request)?;
    let role = Role::parse(&p.role).ok_or_else(|| fail("BAD_REQUEST", "role is orchestrator or task"))?;
    let result = run_design_tool(host, &p.args, &Context { chat_id: &p.chat_id, role, short: p.short });
    Ok(body(&result))
}

impl Service for Design {
    fn plan(&self, method: &str, params: &Value) -> Option<Plan> {
        let action = params.get("args").and_then(|a| a.get("action")).and_then(Value::as_str);
        let lane = match method {
            // whole scans and task creation
            "closing" | "rescan" | "buildMissing" | "brandColor" => Lane::Long,
            "tool" if matches!(action, Some("check" | "refresh" | "extract" | "plan_build")) => Lane::Long,
            "tool" | "get" | "links" | "model" | "approve" | "context" | "impact" | "screen" => Lane::Heavy,
            _ => return None,
        };
        Some(lane.into())
    }

    fn call(&self, request: Request) -> anyhow::Result<Reply> {
        let ctx: Ctx = params(request.params.get("ctx").unwrap_or(&Value::Null))?;
        let host = NodeHost::new(request.host.clone(), ctx);
        let reply = match request.method.as_str() {
            "tool" => tool(&host, &request.params),
            method => answer(&host, method, params(&request.params)?),
        };
        // a store or a handler of Node failed on the way: whatever was answered may rest on an empty read
        match host.failure() {
            Some(e) => Err(e.into()),
            None => reply,
        }
    }
}
