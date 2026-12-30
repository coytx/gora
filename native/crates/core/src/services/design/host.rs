//! `gora_design::Host` over calls to Node (src/main/lib/design/native-host.ts): the profile store, the stored structure
//! layers, tasks, commits, assets and the browser. Files, git reads, scans and code generation happen here.
use crate::host::{Host as Node, HostError};
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::render::RenderOptions;
use gora_codegen::{FactsOptions, FrameRender, FrameRenderer, codegen_acceptance_findings, codegen_facts_for};
use gora_design::host::{
    Assets, ChatInfo, CodegenRun, CodegenScreen, CodegenView, ExistingTask, Host, MadeTask, ServerGroup, TaskSpec,
};
use gora_design::keys::sha256_hex;
use gora_design::profile::{KV_CONFLICT, Kv};
use gora_scan::design::facts::EndpointFact;
use gora_scan::design::report::Finding;
use gora_scan::structure::view::{ProjectState, Stored};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

const KV_TIMEOUT: Duration = Duration::from_secs(30);
const WORK_TIMEOUT: Duration = Duration::from_secs(150);
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(90);
/// The records Node also writes: a write of one says which text it was made from.
const SHARED: [&str; 5] = ["design.approvals.", "design.claims.", "design.shots.", "design.pipeline.", "design.tasks."];

#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub project_id: String,
    /// The working copy: the chat's own, else the project's main copy.
    pub root: String,
    pub project_path: String,
}

/// What Node knows about the call before it makes it.
#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Ctx {
    /// `None`: the chat has no project.
    pub info: Option<Info>,
    pub enabled: bool,
    pub preview_roots: Vec<String>,
    /// Whether Node has a headless browser for the frame pictures.
    pub browser: bool,
    /// Tests: a fixed clock.
    pub now: Option<i64>,
    /// The shadow run: nothing is written and nothing is created.
    pub dry: bool,
}

type Obj = Map<String, Value>;

/// The stored structure layers and the chats whose claims are alive.
type Layers = Arc<(ProjectState, HashSet<String>)>;

pub struct NodeHost {
    node: Node,
    pub ctx: Ctx,
    canvas: &'static CanvasStore,
    /// The first failure of the store or the assets: the answer of the call cannot be trusted and nothing more is written.
    broken: Mutex<Option<HostError>>,
    /// The hash of each shared record as last seen; `None` = absent.
    seen: Mutex<HashMap<String, Option<String>>>,
    structure: Mutex<Option<Layers>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn flag(v: &Value, key: &str) -> bool {
    v.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn made(v: &Value) -> MadeTask {
    MadeTask { task_id: text(v, "taskId").into(), task_chat_id: text(v, "taskChatId").into(), created: flag(v, "created"), status: text(v, "status").into() }
}

impl NodeHost {
    pub fn new(node: Node, ctx: Ctx) -> NodeHost {
        NodeHost { node, ctx, canvas: gora_design::brand_canvas::canvas_store(), broken: Mutex::default(), seen: Mutex::default(), structure: Mutex::default() }
    }

    pub fn info(&self) -> Info {
        self.ctx.info.clone().unwrap_or_default()
    }

    /// The failure that makes the whole call fail, when there was one.
    pub fn failure(&self) -> Option<HostError> {
        lock(&self.broken).clone()
    }

    fn broke(&self, e: HostError) -> String {
        let message = e.message.clone();
        lock(&self.broken).get_or_insert(e);
        message
    }

    fn ask(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        self.node.call(method, &params, &[], timeout).map(|r| r.value).map_err(|e| e.message)
    }

    /// The stored layers of the main copy, parsed once per call, and the chats whose claims count.
    fn layers(&self, project: &str, now: i64) -> Result<Arc<(ProjectState, HashSet<String>)>, String> {
        let mut cached = lock(&self.structure);
        if let Some(state) = cached.as_ref() {
            return Ok(state.clone());
        }
        let reply = self
            .node
            .call("design.structureStored", &json!({ "projectId": project, "now": now }), &[], KV_TIMEOUT)
            .map_err(|e| self.broke(e))?;
        // `parts`: [name, byte length] in the order the strings lie in the body
        let mut at = 0usize;
        let mut parts: Vec<(String, &str)> = Vec::new();
        for part in reply.value.get("parts").and_then(Value::as_array).into_iter().flatten() {
            let name = part.get(0).and_then(Value::as_str).unwrap_or("");
            let len = part.get(1).and_then(Value::as_u64).unwrap_or(0) as usize;
            let bytes = reply.body.get(at..at + len).ok_or("the structure layers are cut short")?;
            parts.push((name.to_owned(), std::str::from_utf8(bytes).map_err(|e| e.to_string())?));
            at += len;
        }
        let one = |name: &str| parts.iter().find(|(n, _)| n == name).map(|p| p.1);
        let stored = Stored {
            source: "main",
            mode: one("mode"),
            plan: one("plan"),
            snapshot: one("snapshot"),
            logic: one("logic"),
            code_index: one("codeIndex"),
            overlays: parts.iter().filter_map(|(n, v)| n.strip_prefix("overlay:").map(|s| (s, *v))).collect(),
            reported: one("reported"),
            claims: one("claims"),
            groups: one("groups"),
            notes: one("notes"),
            processes: one("processes"),
        };
        let active = reply.value.get("activeChats").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
        let state = Arc::new((ProjectState::parse(&stored), active));
        *cached = Some(state.clone());
        Ok(state)
    }

    pub fn view(&self, project: &str, now: i64) -> Result<Obj, String> {
        let layers = self.layers(project, now)?;
        Ok(layers.0.view(now as f64, &|chat| layers.1.contains(chat)))
    }

    /// The view and the structure's map, as the links layer reads them.
    pub fn view_and_map(&self, project: &str, now: i64) -> Result<(Obj, Option<Value>), String> {
        let view = self.view(project, now)?;
        if view.get("enabled") != Some(&Value::Bool(true)) {
            return Ok((view, None));
        }
        let layers = self.layers(project, now)?;
        let map = layers.0.map(&layers.0.query_view(now as f64, &|chat| layers.1.contains(chat)));
        Ok((view, Some(Value::Object(map))))
    }
}

impl Kv for NodeHost {
    fn get(&self, key: &str) -> Option<String> {
        let reply = match self.node.call("design.kvGet", &json!({ "key": key }), &[], KV_TIMEOUT) {
            Ok(reply) => reply,
            Err(e) => {
                self.broke(e);
                return None;
            }
        };
        let value = flag(&reply.value, "found").then(|| String::from_utf8_lossy(&reply.body).into_owned());
        if SHARED.iter().any(|p| key.starts_with(p)) {
            lock(&self.seen).insert(key.to_owned(), value.as_deref().map(sha256_hex));
        }
        value
    }

    fn set(&self, key: &str, json: &str) -> Result<(), String> {
        // a read that failed reads as empty: writing over what was not read would drop records
        if let Some(e) = self.failure() {
            return Err(e.message);
        }
        if self.ctx.dry {
            return Ok(());
        }
        let mut params = json!({ "key": key });
        if let Some(expect) = lock(&self.seen).get(key) {
            params["expect"] = expect.clone().into();
        }
        match self.node.call("design.kvSet", &params, json.as_bytes(), KV_TIMEOUT) {
            Ok(_) => {
                if let Some(seen) = lock(&self.seen).get_mut(key) {
                    *seen = Some(sha256_hex(json));
                }
                Ok(())
            }
            Err(e) if e.code == "CONFLICT" => Err(KV_CONFLICT.to_owned()),
            Err(e) => Err(self.broke(e)),
        }
    }
}

impl Assets for NodeHost {
    fn create(&self, kind: &str, owner_type: &str, owner_id: &str, data: &[u8], name: &str, mime: &str) -> Result<(String, u64, Option<String>), String> {
        if self.ctx.dry {
            return Err("nothing is stored in a shadow run".into());
        }
        let params = json!({ "kind": kind, "ownerType": owner_type, "ownerId": owner_id, "name": name, "mime": mime });
        let v = self.node.call("design.assetCreate", &params, data, WORK_TIMEOUT).map_err(|e| e.message)?.value;
        Ok((text(&v, "id").into(), v.get("size").and_then(Value::as_u64).unwrap_or(0), v.get("sha256").and_then(Value::as_str).map(str::to_owned)))
    }

    fn exists(&self, id: &str) -> Result<bool, String> {
        self.ask("design.assetExists", json!({ "id": id }), KV_TIMEOUT).map(|v| flag(&v, "exists"))
    }

    fn remove(&self, id: &str) {
        if !self.ctx.dry {
            let _ = self.ask("design.assetRemove", json!({ "id": id }), KV_TIMEOUT);
        }
    }
}

impl FrameRenderer for NodeHost {
    /// The page is built here; only the picture of it is taken by Node's browser.
    fn render_board_png(&self, frame: &FrameRender<'_>) -> Result<Vec<u8>, String> {
        let media = |src: &str| frame.media.get(src).cloned();
        let options = RenderOptions { doc: Some(frame.doc), media: Some(&media), fonts: frame.fonts, ..RenderOptions::default() };
        let request = gora_media::canvas_png::capture_request(frame.board, &options, frame.extra_font_css)?;
        let params = json!({ "width": request.width, "height": request.height, "timeoutMs": request.timeout_ms });
        let mode = self.node.ask::<String>("paint.mode", &json!({}), KV_TIMEOUT).map(|m| crate::services::paint::Mode::of(&m)).unwrap_or_default();
        let css = format!("{}{}", gora_media::canvas_fonts::canvas_font_css(), frame.extra_font_css);
        crate::services::paint::stored_size(mode, frame.board, &options, &css, || {
            self.node.call("design.capture", &params, request.html.as_bytes(), CAPTURE_TIMEOUT).map(|r| r.body).map_err(|e| e.message)
        })
    }
}

impl Host for NodeHost {
    fn kv(&self) -> &dyn Kv {
        self
    }

    fn now(&self) -> i64 {
        self.ctx.now.unwrap_or_else(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64))
    }

    fn resolve_chat(&self, _chat_id: &str) -> Option<ChatInfo> {
        self.ctx.info.clone().map(|i| ChatInfo { project_id: i.project_id, root: i.root, project_path: i.project_path })
    }

    fn enabled(&self, _project_id: &str) -> bool {
        self.ctx.enabled
    }

    fn endpoints(&self, project_id: &str, now: i64) -> (Vec<EndpointFact>, bool) {
        let Ok(view) = self.view(project_id, now) else { return (Vec::new(), false) };
        let endpoints = view
            .get("items")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|i| text(i, "kind") == "endpoint" && !text(i, "method").is_empty())
            .map(|i| EndpointFact {
                key: text(i, "key").into(),
                method: text(i, "method").into(),
                path: i.get("path").and_then(Value::as_str).unwrap_or_else(|| text(i, "name")).into(),
                in_code: flag(i, "inCode"),
                approved: text(i, "planState") == "approved",
            })
            .collect();
        let known = view.get("enabled") == Some(&Value::Bool(true)) && view.get("code").is_some_and(|c| flag(c, "hasSnapshot"));
        (endpoints, known)
    }

    fn structure_view(&self, project_id: &str, now: i64) -> Result<Obj, String> {
        self.view(project_id, now)
    }

    /// The structure plan's task texts live in Node (plan-build.ts). Without an approved plan there are none.
    fn server_groups(&self, view: &Obj) -> Vec<ServerGroup> {
        let approved = view.get("plan").and_then(|p| p.get("approvedRev")).is_some_and(|r| !r.is_null());
        if view.get("enabled") != Some(&Value::Bool(true)) || !approved {
            return Vec::new();
        }
        let params = json!({ "projectId": self.info().project_id, "now": self.now() });
        let answer = match self.node.call("design.serverGroups", &params, &[], WORK_TIMEOUT) {
            Ok(reply) => reply.value,
            Err(e) => {
                self.broke(e);
                return Vec::new();
            }
        };
        answer
            .as_array()
            .into_iter()
            .flatten()
            .map(|g| ServerGroup {
                endpoint: text(g, "endpoint").into(),
                key: text(g, "key").into(),
                part: g.get("part").and_then(Value::as_str).map(str::to_owned),
                spec: g.get("spec").cloned().unwrap_or(Value::Null),
            })
            .collect()
    }

    fn orchestrator_chat(&self, project_id: &str) -> Option<String> {
        let v = self.ask("design.orchestratorChat", json!({ "projectId": project_id }), KV_TIMEOUT).ok()?;
        v.as_str().map(str::to_owned)
    }

    fn task_by_key(&self, chat_id: &str, key: &str) -> Option<ExistingTask> {
        let v = self.ask("design.taskByKey", json!({ "chatId": chat_id, "key": key }), KV_TIMEOUT).ok()?;
        v.is_object().then(|| ExistingTask { id: text(&v, "id").into(), task_chat_id: text(&v, "taskChatId").into(), title: text(&v, "title").into(), status: text(&v, "status").into() })
    }

    fn create_task(&self, project_id: &str, spec: &TaskSpec) -> Result<MadeTask, String> {
        if self.ctx.dry {
            return Err("no task is created in a shadow run".into());
        }
        self.ask("design.createTask", json!({ "projectId": project_id, "spec": spec }), WORK_TIMEOUT).map(|v| made(&v))
    }

    fn create_server_task(&self, project_id: &str, group: &ServerGroup) -> Result<MadeTask, String> {
        if self.ctx.dry {
            return Err("no task is created in a shadow run".into());
        }
        self.ask("design.createServerTask", json!({ "projectId": project_id, "spec": group.spec }), WORK_TIMEOUT).map(|v| made(&v))
    }

    fn codegen(&self, project_path: &str, screens: &[String], write: bool, routes: &HashMap<String, String>) -> Result<CodegenRun, String> {
        let route_of = |key: &str| routes.get(key).cloned();
        let renderer: Option<&dyn FrameRenderer> = if self.ctx.browser { Some(self) } else { None };
        let options = FactsOptions { write: write && !self.ctx.dry, route_of: Some(&route_of), renderer };
        let run = codegen_facts_for(self.canvas, Path::new(project_path), screens, &options).map_err(|e| e.to_string())?;
        Ok(CodegenRun {
            facts: run
                .facts
                .into_iter()
                .map(|(key, f)| {
                    let views = f.views.into_iter().map(|v| CodegenView { png_path: v.png_path }).collect();
                    (key, CodegenScreen { hash: f.hash, text: f.text, view_path: f.view_path, container_path: f.container_path, views })
                })
                .collect(),
            written: run.written,
            conflicts: run.conflicts,
            mockups: run.mockups.into_iter().map(|(k, m)| (k, m.as_str().to_owned())).collect(),
        })
    }

    fn codegen_findings(&self, root: &str, claimed: &[String]) -> Vec<Finding> {
        codegen_acceptance_findings(Path::new(root), claimed)
            .unwrap_or_default()
            .into_iter()
            .map(|f| Finding { rule: f.rule.into(), severity: f.severity.into(), at: f.location, message: f.message, fix: f.fix.into() })
            .collect()
    }

    fn commit_generated(&self, project_path: &str, paths: &[String]) -> Result<Option<HashSet<String>>, String> {
        if self.ctx.dry {
            return Ok(None);
        }
        let v = self.ask("design.commit", json!({ "projectPath": project_path, "paths": paths }), WORK_TIMEOUT)?;
        Ok(v.get("held").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect()))
    }

    fn assets(&self) -> Option<&dyn Assets> {
        Some(self)
    }

    fn preview_roots(&self) -> Vec<String> {
        self.ctx.preview_roots.clone()
    }
}
