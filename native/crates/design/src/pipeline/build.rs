//! `pipeline/build.ts`: gather what the planner needs and, when asked, create the tasks through the project orchestrator.
use super::briefs::CodegenText;
use super::impact::TaskBuilds;
use super::plan::{BaseFacts, BuildPlan, Codegen, DesignTask, PlanInput, PlanView, ScreenFacts, Stands, base_task_key, plan_build, screen_key_of};
use super::status::screens_found_in_code;
use crate::approval::{screen_approvals, stage_states};
use crate::error::Result;
use crate::host::{CodegenRun, ExistingTask, Host, ServerGroup, TaskSpec};
use crate::js;
use gora_scan::jsre;
use crate::keys::rest_of;
use crate::model::{items, opt_text, text};
use crate::profile::{TaskEntry, load_approvals, load_design_tasks, load_pipeline_state, notes_of, register_design_task};
use crate::stage3::ensure;
use crate::store::LoadedDesign;
use gora_scan::design::service::ScanRoots;
use gora_scan::design::types::DesignScan;
use gora_scan::structure::view::resolve_endpoint_ref;
use indexmap::IndexMap;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

fn norm_path(p: &str) -> String {
    let p = js::trim(p).replace('\\', "/");
    let mut rest = p.as_str();
    while let Some(r) = rest.strip_prefix("./") {
        rest = r;
    }
    rest.trim_start_matches('/').to_owned()
}

fn slug_of(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).collect()
}

fn source_file(v: &Value) -> Option<&str> {
    v.get("source").and_then(|s| opt_text(s, "file")).filter(|f| !f.is_empty())
}

/// `(^|/)page.(tsx|jsx|ts|js|md|mdx)`
fn is_page_file(file: &str) -> bool {
    jsre!(r"(^|\/)page\.(?:[tj]sx?|mdx?)$").is_match(file)
}

/// The missing endpoint cards with the structure plan's group that builds each.
fn server_groups(host: &dyn Host, view: Option<&Map<String, Value>>) -> IndexMap<String, ServerGroup> {
    let mut out = IndexMap::new();
    for g in view.map(|v| host.server_groups(v)).unwrap_or_default() {
        out.insert(g.endpoint.clone(), g);
    }
    out
}

fn scope_of(screen: &Value) -> Vec<String> {
    let file = source_file(screen).map(norm_path).unwrap_or_default();
    if file.is_empty() {
        return Vec::new();
    }
    // a Next page is a folder: its loading, error and template files sit beside it
    match file.rsplit_once('/') {
        Some((dir, _)) if is_page_file(&file) => vec![file.clone(), dir.to_owned()],
        _ => vec![file],
    }
}

fn stands_of(reference: &str, view: Option<&Map<String, Value>>, groups: &IndexMap<String, ServerGroup>, task_of: &dyn Fn(&str) -> Option<ExistingTask>) -> Stands {
    let flag = |v: Option<&Value>| v.and_then(Value::as_bool).unwrap_or(false);
    let Some(view) = view else { return Stands::Unchecked };
    let plan_exists = flag(view.get("plan").and_then(|p| p.get("exists")));
    let snapshot = flag(view.get("code").and_then(|c| c.get("hasSnapshot")));
    if !flag(view.get("enabled")) || (!plan_exists && !snapshot) {
        return Stands::Unchecked;
    }
    let key = resolve_endpoint_ref(view, reference).filter(|k| !k.is_empty());
    let nodes = view.get("items").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    let Some(item) = key.and_then(|k| nodes.iter().find(|i| text(i, "key") == k)) else { return Stands::Missing };
    if flag(item.get("inCode")) || !flag(item.get("planned")) {
        return Stands::InCode;
    }
    if text(item, "planState") != "approved" {
        return Stands::CardNotApproved;
    }
    // approved, no code, but not a draft (an agent holds it): somebody is building it already
    let Some(group) = groups.get(text(item, "key")) else { return Stands::InCode };
    let task = task_of(&group.key);
    Stands::ServerTask { key: group.key.clone(), part: group.part.clone(), task_id: task.as_ref().map(|t| t.id.clone()), title: task.map(|t| t.title) }
}

fn endpoints_of(screen: &Value, view: Option<&Map<String, Value>>, groups: &IndexMap<String, ServerGroup>, task_of: &dyn Fn(&str) -> Option<ExistingTask>) -> Vec<Stands> {
    let mut seen = HashSet::new();
    let reads = items(screen, "data").iter().map(|d| text(d, "reads"));
    let calls = items(screen, "actions").iter().filter_map(|a| opt_text(a, "calls").filter(|c| !c.is_empty()));
    reads.chain(calls).filter(|r| seen.insert(*r)).map(|r| stands_of(r, view, groups, task_of)).collect()
}

/// Components with no code found: no `source.file` and no scanned component of the same name.
fn missing_components(loaded: &LoadedDesign, scan: &DesignScan) -> Vec<String> {
    let names: HashSet<String> = scan.components.iter().map(|c| slug_of(&c.name)).collect();
    loaded
        .components
        .iter()
        .filter(|c| source_file(c).is_none() && !names.contains(&slug_of(rest_of(text(c, "key")))))
        .map(|c| text(c, "key").to_owned())
        .collect()
}

fn clip(v: &Value, n: usize) -> String {
    let content = gora_jsval::stringify(v);
    if js::len(&content) > n { format!("{}…", js::take(&content, n - 1)) } else { content }
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// The fields of `from` in this order; the optional ones only when truthy.
fn pick(from: &Value, fields: &[(&str, bool)]) -> Map<String, Value> {
    let mut out = Map::new();
    for &(key, optional) in fields {
        if let Some(v) = from.get(key).filter(|v| !optional || truthy(v)) {
            out.insert(key.into(), v.clone());
        }
    }
    out
}

fn base_facts(loaded: &LoadedDesign, scan: &DesignScan, brand_hash: &str) -> Option<BaseFacts> {
    let brand = loaded.brand.as_ref()?;
    // the brand's tokens count as present when the scan found any token of the project at all
    let tokens_missing = !items(brand, "tokens").is_empty() && scan.tokens.is_empty();
    let components_missing = missing_components(loaded, scan);
    let mut scope: Vec<String> = Vec::new();
    let from_tokens = scan.tokens.iter().map(|t| norm_path(&t.source.file));
    let from_components =
        loaded.components.iter().filter(|c| components_missing.iter().any(|k| k == text(c, "key"))).filter_map(|c| source_file(c).map(norm_path));
    for path in from_tokens.chain(from_components) {
        if !scope.contains(&path) {
            scope.push(path);
        }
    }
    scope.truncate(20);
    let mut b = pick(brand, &[("essence", false), ("tone", false), ("prohibitions", false), ("summary", true)]);
    let tokens: Vec<Value> = items(brand, "tokens")
        .iter()
        .map(|t| Value::Object(pick(t, &[("key", false), ("type", false), ("role", true), ("value", true), ("themes", true), ("alias", true)])))
        .collect();
    b.insert("tokens".into(), tokens.into());
    b.extend(pick(brand, &[("typeScale", false), ("spacing", false), ("radii", false)]));
    b.insert("rules".into(), items(brand, "rules").iter().map(|r| r.get("text").cloned().unwrap_or(Value::Null)).collect());
    let components: Vec<Value> = loaded
        .components
        .iter()
        .filter(|c| tokens_missing || components_missing.iter().any(|k| k == text(c, "key")))
        .map(|c| {
            let mut out = pick(c, &[("key", false), ("purpose", false), ("uses", false), ("variants", false)]);
            let states: Vec<Value> = items(c, "states").iter().map(|s| Value::Object(pick(s, &[("id", false), ("note", true)]))).collect();
            out.insert("states".into(), states.into());
            if let Some(source) = c.get("source").filter(|s| s.is_object()) {
                out.extend(source.get("file").map(|f| ("source".to_owned(), f.clone())));
            }
            Value::Object(out)
        })
        .collect();
    Some(BaseFacts {
        tokens_missing,
        components_missing,
        scope_paths: scope,
        brand_hash: brand_hash.to_owned(),
        brand_text: clip(&Value::Object(b), 6_000),
        components_text: clip(&Value::Array(components), 6_000),
        stacks: scan.stacks.clone(),
        existing_task_id: None,
    })
}

pub struct RunBuild<'a> {
    pub project_id: &'a str,
    /// The working copy the design is read from.
    pub root: &'a str,
    /// The project's main copy (where tasks start from).
    pub project_path: &'a str,
    pub loaded: &'a LoadedDesign,
    /// False = a dry run: the plan, nothing created.
    pub create: bool,
    pub with_server: bool,
    pub only: &'a [String],
}

fn view_fields(view: &PlanView) -> Map<String, Value> {
    let mut out = Map::new();
    out.insert("ok".into(), true.into());
    if let Some(blocked) = &view.blocked {
        out.insert("blocked".into(), json!(blocked));
    }
    out.insert("warnings".into(), json!(view.warnings));
    out.insert("tasks".into(), json!(view.tasks));
    out.insert("skipped".into(), json!(view.skipped));
    out.insert("deferred".into(), view.deferred.into());
    out.insert("counts".into(), json!(view.counts));
    out
}

fn codegen_of(run: &CodegenRun, key: &str) -> Option<Codegen> {
    run.facts.get(key).map(|f| Codegen {
        hash: f.hash.clone(),
        text: CodegenText { text: f.text.clone(), view_path: f.view_path.clone(), container_path: f.container_path.clone() },
    })
}

fn fence_nonce(host: &dyn Host) -> impl Fn() -> String + '_ {
    move || host.random_hex(4)
}

/// The plan (and, with `create`, the tasks). A plan that cannot be made is `blocked`, not an error.
pub fn run_plan_build(host: &dyn Host, input: &RunBuild) -> Result<Value> {
    let now = host.now();
    let (loaded, project) = (input.loaded, input.project_id);
    let roots = ScanRoots { project_id: project.to_owned(), root: input.root.to_owned(), project_path: input.project_path.to_owned() };
    let mut scan_warnings = Vec::new();
    let scan = match ensure(host, &roots, loaded) {
        Ok(outcome) => outcome.scan,
        Err(e) => {
            scan_warnings.push(format!("The code could not be scanned ({}): no screen is treated as already built.", js::take(&e.message, 120)));
            DesignScan::empty(0)
        }
    };
    let approvals = load_approvals(host.kv(), project);
    let [brand_stage, _] = stage_states(loaded, &approvals);
    let found = screens_found_in_code(&loaded.model(), &scan);
    let project_new = match loaded.manifest.as_ref().and_then(|m| opt_text(m, "project")) {
        Some(kind) => kind == "new",
        None => scan.routes.len() + scan.tokens.len() + scan.components.len() == 0,
    };
    let view = host.structure_view(project, now).ok();
    let groups = server_groups(host, view.as_ref());
    let chat = host.orchestrator_chat(project);
    let task_by_key = |key: &str| chat.as_deref().and_then(|chat| host.task_by_key(chat, key));
    // the code the approved frames generate: its hash is part of each screen task's key
    let routes: HashMap<String, String> = loaded.screens.iter().map(|s| (text(s, "key").to_owned(), text(s, "route").to_owned())).collect();
    let keys: Vec<String> = loaded.screens.iter().map(|s| text(s, "key").to_owned()).collect();
    let mut codegen = host.codegen(input.project_path, &keys, false, &routes).unwrap_or_default();

    // the tasks that already exist under the keys the plan would use, asked once each
    let mut existing: HashMap<String, Option<ExistingTask>> = HashMap::new();
    let mut want = |key: String| {
        existing.entry(key).or_insert_with_key(|k| task_by_key(k));
    };
    for g in groups.values() {
        want(g.key.clone());
    }
    want(base_task_key(&brand_stage.hash));
    for screen in &loaded.screens {
        want(screen_key_of(screen, codegen.facts.get(text(screen, "key")).map(|f| f.hash.as_str())));
    }
    let existing_task = |key: &str| existing.get(key).cloned().flatten();

    let approval_of = screen_approvals(loaded, &approvals);
    let pipeline = load_pipeline_state(host.kv(), project);
    let screen_facts = |codegen: &CodegenRun| -> Vec<ScreenFacts> {
        loaded
            .screens
            .iter()
            .map(|screen| {
                let key = text(screen, "key");
                let task_key = screen_key_of(screen, codegen.facts.get(key).map(|f| f.hash.as_str()));
                ScreenFacts {
                    screen,
                    approval: approval_of.get(key).copied().unwrap_or("unapproved"),
                    built: found.contains(key),
                    scope_paths: scope_of(screen),
                    endpoints: endpoints_of(screen, view.as_ref(), &groups, &existing_task),
                    notes: notes_of(&pipeline, key).into_iter().filter(|n| n.kind != "accepted").map(|n| n.text).collect(),
                    codegen: codegen_of(codegen, key),
                    mockup: codegen.mockups.get(key).cloned(),
                    existing_task_id: existing_task(&task_key).map(|t| t.id),
                }
            })
            .collect()
    };
    let mut base = base_facts(loaded, &scan, &brand_stage.hash);
    if let Some(base) = &mut base {
        base.existing_task_id = existing_task(&base_task_key(&brand_stage.hash)).map(|t| t.id);
    }
    let design_committed = host.commit_state(input.project_path, loaded.files.len());
    let make_plan = |codegen: &CodegenRun| {
        let screens = screen_facts(codegen);
        let plan_input = PlanInput {
            project_new,
            brand_approved: brand_stage.approved && brand_stage.files > 0,
            ux_ever_approved: approvals.contains_key("ux"),
            base: base.as_ref(),
            screens: &screens,
            only: input.only,
            design_committed,
            create: input.create,
            with_server: input.with_server,
        };
        plan_build(&plan_input, &fence_nonce(host))
    };
    let mut plan = make_plan(&codegen);
    let mut notes = Vec::new();
    let generates = plan.screens.iter().any(|t| t.task_id.is_none() && t.screen.as_ref().is_some_and(|s| codegen.facts.contains_key(s)));
    if plan.view.blocked.is_none() && generates {
        if !input.create {
            notes.push("Creating the tasks writes the code of the approved mockups into the project and commits those files.".to_owned());
        } else {
            // the tasks start from the main copy's branch: the generated files are written there and committed first
            let wanted: Vec<String> = plan.screens.iter().filter_map(|t| t.screen.clone()).collect();
            match write_generated(host, input.project_path, &wanted, &routes) {
                Ok((mut wrote, held)) => {
                    let written = wrote.written.len();
                    for (key, facts) in std::mem::take(&mut wrote.facts) {
                        codegen.facts.insert(key, facts);
                    }
                    plan = make_plan(&codegen);
                    if held && written > 0 {
                        notes.push(format!("Committed the code generated from the approved mockups ({written} files)."));
                    }
                    notes.extend(wrote.conflicts.iter().map(|p| format!("{p} was changed by hand and was not generated again.")));
                }
                Err(error) => {
                    let message = format!("The code generated from the mockups could not be committed, so no task was made: a task would not see it. Commit src, public and .gora/design/codegen, then plan again. ({})", js::take(&error, 200));
                    let mut out = view_fields(&plan.view);
                    out.insert("dryRun".into(), true.into());
                    out.insert("blocked".into(), json!({ "code": "code-uncommitted", "message": message }));
                    out.insert("tasks".into(), Value::Array(Vec::new()));
                    out.insert("counts".into(), json!({ "base": 0, "screens": 0, "server": 0, "skipped": plan.view.skipped.len() }));
                    let mut warnings = scan_warnings.clone();
                    warnings.extend(plan.view.warnings.iter().cloned());
                    out.insert("warnings".into(), json!(warnings));
                    return Ok(Value::Object(out));
                }
            }
        }
    }
    let mut warnings = scan_warnings;
    warnings.append(&mut plan.view.warnings);
    warnings.extend(notes);
    plan.view.warnings = warnings;

    let dry = !input.create || plan.view.blocked.is_some();
    if !dry {
        create_tasks(host, project, &mut plan, &groups, chat.as_deref());
    }
    let mut out = view_fields(&plan.view);
    out.insert("dryRun".into(), dry.into());
    Ok(Value::Object(out))
}

/// Write the generated code and commit it; false in the second place = not a repository (tasks work in the folder itself).
fn write_generated(host: &dyn Host, project_path: &str, screens: &[String], routes: &HashMap<String, String>) -> std::result::Result<(CodegenRun, bool), String> {
    let mut wrote = host.codegen(project_path, screens, true, routes)?;
    let Some(held) = host.commit_generated(project_path, &wrote.written)? else { return Ok((wrote, false)) };
    let lost = wrote
        .written
        .iter()
        .filter(|p| p.starts_with("src/"))
        .chain(wrote.facts.values().map(|f| &f.view_path))
        .find(|p| !held.contains(*p));
    if let Some(lost) = lost {
        return Err(format!("git does not hold {lost}"));
    }
    // a brief must not point at a picture the task cannot open
    for facts in wrote.facts.values_mut() {
        for view in &facts.views {
            if let Some(png) = view.png_path.as_ref().filter(|p| !p.is_empty() && !held.contains(*p)) {
                facts.text = facts.text.replacen(&format!(", picture {png}"), "", 1);
            }
        }
    }
    Ok((wrote, true))
}

/// Server tasks, the base task and the screen tasks in dependency order; one that cannot be made is reported and its
/// dependents are not made.
fn create_tasks(host: &dyn Host, project: &str, plan: &mut BuildPlan, groups: &IndexMap<String, ServerGroup>, chat: Option<&str>) {
    let mut ids: HashMap<String, String> = HashMap::new();
    let BuildPlan { view, base, screens, server } = plan;
    let tasks = &mut view.tasks;
    let fail = |tasks: &mut Vec<super::plan::PlannedTask>, key: &str, error: &str| {
        if let Some(t) = tasks.iter_mut().rfind(|t| t.key == key) {
            t.error = Some(js::take(error, 200));
        }
    };
    // the structure plan's own tasks: the same specs and keys its own button uses
    let specs: HashMap<&str, &ServerGroup> = groups.values().map(|g| (g.key.as_str(), g)).collect();
    for s in server.iter() {
        if let Some(id) = &s.task_id {
            ids.insert(s.key.clone(), id.clone());
            continue;
        }
        let made = specs.get(s.key.as_str()).ok_or_else(|| "the server card is no longer in the plan".to_owned()).and_then(|g| host.create_server_task(project, g));
        match made {
            Ok(made) => {
                ids.insert(s.key.clone(), made.task_id.clone());
                if let Some(t) = tasks.iter_mut().rfind(|t| t.key == s.key) {
                    t.task_id = Some(made.task_id);
                    t.created = Some(made.created);
                }
            }
            Err(e) => fail(tasks, &s.key, &e),
        }
    }
    let made_tasks = base.iter().map(|t| ("base", t)).chain(screens.iter().map(|t| ("screen", t)));
    for (kind, task) in made_tasks {
        let entry = |task_id: String, task_chat_id: String, status: String| TaskEntry {
            key: task.key.clone(),
            task_id,
            task_chat_id,
            kind: kind.to_owned(),
            screen: task.screen.clone().filter(|_| kind == "screen"),
            status,
            title: Some(js::take(&task.text.title, 200)),
            at: host.now(),
        };
        if let Some(id) = &task.task_id {
            ids.insert(task.key.clone(), id.clone());
            // a task found under its key is registered too (what «in progress» and the closing gate read)
            if let Some(have) = chat.and_then(|chat| host.task_by_key(chat, &task.key)) {
                // the plan is still right without the registry entry
                let _ = register_design_task(host.kv(), project, entry(id.clone(), have.task_chat_id, have.status));
            }
            continue;
        }
        if let Some(lost) = task.depends_on.iter().find(|k| !ids.contains_key(*k)) {
            fail(tasks, &task.key, &format!("waits for {lost}, which could not be created"));
            continue;
        }
        match host.create_task(project, &spec_of(task, &ids)) {
            Ok(made) => {
                ids.insert(task.key.clone(), made.task_id.clone());
                if let Some(t) = tasks.iter_mut().rfind(|t| t.key == task.key) {
                    t.task_id = Some(made.task_id.clone());
                    t.created = Some(made.created);
                }
                if let Err(e) = register_design_task(host.kv(), project, entry(made.task_id, made.task_chat_id, made.status)) {
                    fail(tasks, &task.key, &e.message);
                }
            }
            Err(e) => fail(tasks, &task.key, &e),
        }
    }
}

fn spec_of(task: &DesignTask, ids: &HashMap<String, String>) -> TaskSpec {
    TaskSpec {
        idempotency_key: task.key.clone(),
        title: task.text.title.clone(),
        objective: task.text.objective.clone(),
        context: task.text.context.clone(),
        constraints: task.text.constraints.clone(),
        success_criteria: task.text.success_criteria.clone(),
        scope_paths: task.scope_paths.clone(),
        depends_on: task.depends_on.iter().filter_map(|k| ids.get(k).cloned()).collect(),
    }
}

/// The build tasks `impact` can name: the design's own and the structure plan's. Read only.
pub fn impact_task_entries(host: &dyn Host, project: &str, view: Option<&Map<String, Value>>) -> Vec<TaskBuilds> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for t in load_design_tasks(host.kv(), project) {
        let key = if t.kind == "base" { Some("base".to_owned()) } else { t.screen };
        let Some(key) = key.filter(|k| !k.is_empty()) else { continue };
        if seen.insert(format!("{key}:{}", t.task_id)) {
            out.push(TaskBuilds { title: t.title.unwrap_or_else(|| key.clone()), key, task_id: t.task_id, status: t.status });
        }
    }
    if let (Some(view), Some(chat)) = (view, host.orchestrator_chat(project)) {
        let mut by_group: HashMap<String, Option<ExistingTask>> = HashMap::new();
        for (endpoint, group) in server_groups(host, Some(view)) {
            let task = by_group.entry(group.key).or_insert_with_key(|k| host.task_by_key(&chat, k));
            if let Some(task) = task {
                out.push(TaskBuilds { key: endpoint, task_id: task.id.clone(), title: task.title.clone(), status: task.status.clone() });
            }
        }
    }
    out
}
