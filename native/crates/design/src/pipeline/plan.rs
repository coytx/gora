//! `pipeline/plan.ts`: which tasks «build what is missing» makes, in which order, with which scope and prerequisites. Pure: the
//! same facts always give the same plan and the same idempotency keys.
use super::briefs::{BaseBrief, CodegenText, ScreenBrief, TaskText, base_brief, screen_brief};
use crate::js;
use crate::keys::sha256_hex;
use crate::model::text;
use crate::profile::{DESIGN_BUILD_PREFIX, pipeline_limits};
use indexmap::IndexMap;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;

/// Where a request a screen binds to stands.
#[derive(Clone, Debug)]
pub enum Stands {
    InCode,
    /// The structure plan holds the approved card with no code: a server task builds it.
    ServerTask { key: String, part: Option<String>, task_id: Option<String>, title: Option<String> },
    CardNotApproved,
    Missing,
    /// The server structure is not known: nothing can be said, nothing blocks.
    Unchecked,
}

#[derive(Clone, Debug)]
pub struct Codegen {
    pub hash: String,
    pub text: CodegenText,
}

pub struct ScreenFacts<'a> {
    pub screen: &'a Value,
    /// "approved", "changed" or "unapproved".
    pub approval: &'static str,
    /// The scan found the screen's code.
    pub built: bool,
    pub scope_paths: Vec<String>,
    pub endpoints: Vec<Stands>,
    /// The owner's notes on the card.
    pub notes: Vec<String>,
    pub codegen: Option<Codegen>,
    /// The canvas mockup of the screen: "approved", "partial" or "unapproved".
    pub mockup: Option<String>,
    pub existing_task_id: Option<String>,
}

pub struct BaseFacts {
    pub tokens_missing: bool,
    pub components_missing: Vec<String>,
    pub scope_paths: Vec<String>,
    /// Hash of the brand stage content: a changed brand makes a new base task.
    pub brand_hash: String,
    pub brand_text: String,
    pub components_text: String,
    pub stacks: Vec<String>,
    pub existing_task_id: Option<String>,
}

pub struct PlanInput<'a> {
    /// The project is new (nothing of it is in the code yet).
    pub project_new: bool,
    pub brand_approved: bool,
    pub ux_ever_approved: bool,
    pub base: Option<&'a BaseFacts>,
    pub screens: &'a [ScreenFacts<'a>],
    /// Only these screens; empty = all.
    pub only: &'a [String],
    /// "yes", "no" or "unknown".
    pub design_committed: &'a str,
    pub create: bool,
    pub with_server: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PlannedTask {
    pub kind: &'static str,
    pub key: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screen: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    pub scope_paths: Vec<String>,
    pub depends_on: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Skipped {
    pub screen: String,
    pub code: &'static str,
    pub reason: &'static str,
}

#[derive(Serialize, Clone, Debug)]
pub struct Blocked {
    pub code: &'static str,
    pub message: String,
}

#[derive(Serialize, Clone, Copy, Debug, Default)]
pub struct PlanCounts {
    pub base: usize,
    pub screens: usize,
    pub server: usize,
    pub skipped: usize,
}

#[derive(Clone, Debug)]
pub struct PlanView {
    pub blocked: Option<Blocked>,
    pub warnings: Vec<String>,
    pub tasks: Vec<PlannedTask>,
    pub skipped: Vec<Skipped>,
    pub deferred: usize,
    pub counts: PlanCounts,
}

/// A task of the plan with what creation needs.
pub struct DesignTask {
    pub key: String,
    pub text: TaskText,
    pub scope_paths: Vec<String>,
    pub depends_on: Vec<String>,
    pub screen: Option<String>,
    pub task_id: Option<String>,
}

pub struct ServerNeed {
    pub key: String,
    pub part: Option<String>,
    pub task_id: Option<String>,
    pub title: Option<String>,
}

pub struct BuildPlan {
    pub view: PlanView,
    pub base: Option<DesignTask>,
    pub screens: Vec<DesignTask>,
    pub server: Vec<ServerNeed>,
}

fn short_hash(content: &str) -> String {
    let mut hash = sha256_hex(content);
    hash.truncate(10);
    hash
}

pub fn base_task_key(brand_hash: &str) -> String {
    format!("{DESIGN_BUILD_PREFIX}base:{}", js::take(brand_hash, 10))
}

pub fn screen_task_key(screen_key: &str, file_hash: &str) -> String {
    let mut slug = String::new();
    let mut gap = false;
    for c in screen_key.strip_prefix("screen:").unwrap_or(screen_key).chars() {
        if c.is_ascii_alphanumeric() || c == '.' {
            slug.push(c);
            gap = false;
        } else if !gap {
            slug.push('-');
            gap = true;
        }
    }
    slug.truncate(120);
    format!("{DESIGN_BUILD_PREFIX}screen:{slug}:{}", js::take(file_hash, 10))
}

/// The screen's key and what the screen says now: an edited screen is a new task.
pub fn screen_key_of(screen: &Value, codegen_hash: Option<&str>) -> String {
    let content = format!("{}{}", gora_jsval::stringify(screen), codegen_hash.unwrap_or(""));
    screen_task_key(text(screen, "key"), &short_hash(&content))
}

/// The first fixed segment of the route (`/orders/:id` is `orders`, `/` is `root`).
pub fn section_of_route(route: &str) -> String {
    route
        .split('/')
        .find(|s| !s.is_empty() && !s.starts_with(':') && !s.starts_with('[') && !s.starts_with('{'))
        .map_or_else(|| "root".to_owned(), str::to_lowercase)
}

fn skip_text(code: &str) -> &'static str {
    match code {
        "not-approved" => "the owner has not approved this screen yet (the ux stage is approved in the Схема tab)",
        "changed-after-approval" => "the screen was changed after the owner approved it: it needs a new approval",
        "already-built" => "the code already has this screen",
        "request-missing" => "it binds a request that is neither in the code nor in the server plan",
        "request-not-approved" => "it binds a request whose server card the owner has not approved yet",
        _ => "the server task for its requests does not exist and withServer is off",
    }
}

fn blocked(code: &'static str, message: &str, warnings: Vec<String>) -> BuildPlan {
    let view = PlanView {
        blocked: Some(Blocked { code, message: message.to_owned() }),
        warnings,
        tasks: Vec::new(),
        skipped: Vec::new(),
        deferred: 0,
        counts: PlanCounts::default(),
    };
    BuildPlan { view, base: None, screens: Vec::new(), server: Vec::new() }
}

fn planned(kind: &'static str, task: &DesignTask, section: Option<String>) -> PlannedTask {
    PlannedTask {
        kind,
        key: task.key.clone(),
        title: task.text.title.clone(),
        screen: task.screen.clone(),
        section,
        scope_paths: task.scope_paths.clone(),
        depends_on: task.depends_on.clone(),
        task_id: task.task_id.clone(),
        created: task.task_id.as_ref().map(|_| false),
        error: None,
    }
}

/// `nonce` makes the random suffix of the briefs' fences.
pub fn plan_build(input: &PlanInput, nonce: &dyn Fn() -> String) -> BuildPlan {
    let mut warnings: Vec<String> = Vec::new();
    if input.screens.is_empty() {
        return blocked("nothing-designed", "There are no screens in the design yet: describe them with set_screen first.", warnings);
    }
    let only: HashSet<&str> = input.only.iter().map(String::as_str).collect();
    let wanted = |key: &str| only.is_empty() || only.contains(key);
    // two approvals: an approved mockup alone makes no task, which has to be said before anything stops the plan
    for f in input.screens {
        let key = text(f.screen, "key");
        let mockup = f.mockup.as_deref().is_some_and(|m| m != "unapproved");
        if wanted(key) && !f.built && f.existing_task_id.is_none() && f.approval != "approved" && mockup {
            warnings.push(format!("{key} is approved as a mockup but not as a screen: no task is made until the owner approves the screen (the screens map of the Mockups tab)."));
        }
    }
    if !input.brand_approved {
        let message = "The brand is not approved: the owner approves it in the Схема tab (Brand) before any screen is built.";
        if input.project_new {
            return blocked("brand-not-approved", message, warnings);
        }
        warnings.push(format!("{message} This is an existing project, so the plan goes on."));
    }
    if !input.ux_ever_approved {
        return blocked("ux-not-approved", "The owner has not approved the screens: they approve the UX schema in the Схема tab, then tasks can be made from it.", warnings);
    }
    if input.design_committed == "no" {
        let message = "The .gora/design files have changes that no commit holds, so a task in its own working copy would not find the screens. Commit them first (git add .gora/design && git commit), then plan again.";
        // a dry run still shows the plan; only creating is refused
        if input.create {
            return blocked("design-uncommitted", message, warnings);
        }
        warnings.push(message.to_owned());
    } else if input.design_committed == "unknown" {
        warnings.push("Could not tell whether .gora/design is committed; tasks only see screens that are in the branch they start from.".to_owned());
    }

    let mut skipped: Vec<Skipped> = Vec::new();
    let mut candidates: Vec<&ScreenFacts> = Vec::new();
    for f in input.screens {
        let key = text(f.screen, "key");
        if !wanted(key) {
            continue;
        }
        let code = if f.approval == "changed" {
            Some("changed-after-approval")
        } else if f.approval == "unapproved" {
            Some("not-approved")
        } else if f.built {
            Some("already-built")
        } else if f.endpoints.iter().any(|e| matches!(e, Stands::Missing)) {
            Some("request-missing")
        } else if f.endpoints.iter().any(|e| matches!(e, Stands::CardNotApproved)) {
            Some("request-not-approved")
        } else if !input.with_server && f.endpoints.iter().any(|e| matches!(e, Stands::ServerTask { task_id: None, .. })) {
            Some("server-task-missing")
        } else {
            None
        };
        match code {
            Some(code) => skipped.push(Skipped { screen: key.to_owned(), code, reason: skip_text(code) }),
            None => candidates.push(f),
        }
    }
    let mut seen = HashSet::new();
    for key in input.only {
        if seen.insert(key) && !input.screens.iter().any(|f| text(f.screen, "key") == key) {
            skipped.push(Skipped { screen: key.clone(), code: "not-approved", reason: "no such screen in the design" });
        }
    }
    if candidates.iter().any(|f| f.endpoints.iter().any(|e| matches!(e, Stands::Unchecked))) {
        warnings.push("The server structure is not available, so the requests the screens bind to were not checked and no screen waits for a server task.".to_owned());
    }

    // the base task: tokens and base components, once, before every screen
    let base = input
        .base
        .filter(|b| (b.tokens_missing || !b.components_missing.is_empty()) && (!candidates.is_empty() || b.existing_task_id.is_some()))
        .map(|b| {
            let brief = BaseBrief {
                tokens_missing: b.tokens_missing,
                components_missing: &b.components_missing,
                brand_text: &b.brand_text,
                components_text: &b.components_text,
                stacks: &b.stacks,
            };
            DesignTask {
                key: base_task_key(&b.brand_hash),
                text: base_brief(&brief, nonce),
                scope_paths: b.scope_paths.clone(),
                depends_on: Vec::new(),
                screen: None,
                task_id: b.existing_task_id.clone(),
            }
        });

    // screens by route section, then by route
    let route = |f: &ScreenFacts| text(f.screen, "route").to_owned();
    candidates.sort_by(|a, b| {
        let (ra, rb) = (route(a), route(b));
        let (sa, sb) = (section_of_route(&ra), section_of_route(&rb));
        (sa != "root")
            .cmp(&(sb != "root"))
            .then_with(|| js::cmp_utf16(&sa, &sb))
            .then_with(|| js::cmp_utf16(&ra, &rb))
            .then_with(|| js::cmp_utf16(text(a.screen, "key"), text(b.screen, "key")))
    });
    // a screen that already has its task costs nothing: the cap counts only the tasks this call would make
    let cap = pipeline_limits::BUILD_TASKS;
    let fresh = candidates.iter().filter(|f| f.existing_task_id.is_none()).count();
    let mut left = cap;
    candidates.retain(|f| {
        if f.existing_task_id.is_some() {
            return true;
        }
        let room = left > 0;
        left = left.saturating_sub(1);
        room
    });
    for f in candidates.iter().filter(|f| f.existing_task_id.is_none()) {
        let key = text(f.screen, "key");
        match f.mockup.as_deref() {
            Some("unapproved") => warnings.push(format!("{key} has a mockup that is not approved: the screen is built without it.")),
            Some("partial") => warnings.push(format!("{key} has a mockup only partly approved: the frames that are not approved are not used.")),
            _ => {}
        }
    }

    let mut server: IndexMap<String, ServerNeed> = IndexMap::new();
    let mut screens = Vec::new();
    let mut sections = Vec::new();
    for f in &candidates {
        let key = text(f.screen, "key");
        let section = section_of_route(&route(f));
        let mut waits: Vec<String> = Vec::new();
        if let Some(base) = &base {
            waits.push(base.key.clone());
        }
        for e in &f.endpoints {
            let Stands::ServerTask { key, part, task_id, title } = e else { continue };
            if !waits.contains(key) {
                waits.push(key.clone());
            }
            server.entry(key.clone()).or_insert_with(|| ServerNeed { key: key.clone(), part: part.clone(), task_id: task_id.clone(), title: title.clone() });
        }
        if f.scope_paths.is_empty() {
            warnings.push(format!("{key} has no source file: set source.file with set_screen so its task has a scope."));
        }
        let waits_for: Vec<&str> = waits.iter().map(String::as_str).filter(|k| base.as_ref().is_none_or(|b| b.key != *k)).collect();
        let brief = ScreenBrief {
            screen: f.screen,
            codegen: f.codegen.as_ref().map(|c| &c.text),
            section: &section,
            notes: &f.notes,
            has_base: base.is_some(),
            waits_for: &waits_for,
        };
        screens.push(DesignTask {
            key: screen_key_of(f.screen, f.codegen.as_ref().map(|c| c.hash.as_str())),
            text: screen_brief(&brief, nonce),
            scope_paths: f.scope_paths.clone(),
            depends_on: waits,
            screen: Some(key.to_owned()),
            task_id: f.existing_task_id.clone(),
        });
        sections.push(section);
    }

    let mut tasks: Vec<PlannedTask> = server
        .values()
        .map(|s| PlannedTask {
            kind: "server",
            key: s.key.clone(),
            title: s.title.clone().unwrap_or_else(|| format!("Build: {}", s.part.as_deref().unwrap_or("other"))),
            screen: None,
            section: None,
            scope_paths: Vec::new(),
            depends_on: Vec::new(),
            task_id: s.task_id.clone(),
            created: s.task_id.as_ref().map(|_| false),
            error: None,
        })
        .collect();
    tasks.extend(base.iter().map(|b| planned("base", b, None)));
    tasks.extend(screens.iter().zip(sections).map(|(t, section)| planned("screen", t, Some(section))));
    let mut unique = HashSet::new();
    warnings.retain(|w| unique.insert(w.clone()));
    let counts = PlanCounts { base: usize::from(base.is_some()), screens: screens.len(), server: server.len(), skipped: skipped.len() };
    let view = PlanView { blocked: None, warnings, tasks, skipped, deferred: fresh - cap.min(fresh), counts };
    BuildPlan { view, base, screens, server: server.into_values().collect() }
}
