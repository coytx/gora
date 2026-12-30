//! Every scenario recorded from the TypeScript (`/golden/design/*.json`) replayed: each answer, the profile store, the
//! written files and the tasks made must be byte for byte the same.
use gora_design::host::{Assets, ChatInfo, CommitState, ExistingTask, Host, MadeTask, ServerGroup, TaskSpec};
use gora_design::pipeline::accept::{Accept, Screen, accept_screen_now, comment_screen_now, unaccept_screen_now};
use gora_design::profile::{Kv, claim_screens};
use gora_design::store::read_design_model;
use gora_design::tool_args::Role;
use gora_design::tool_run::{Context, run_design_tool};
use gora_scan::design::facts::EndpointFact;
use regex::Regex;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::sync::Mutex;

const BASE: i64 = 1_000_000;
const PNG: &[u8] = b"\x89PNG\r\n\x1a\npng";

#[derive(Default)]
struct World {
    kv: BTreeMap<String, String>,
    now: i64,
    assets: HashMap<String, ()>,
    asset_n: usize,
    tasks: HashMap<String, (String, String, String, String)>,
    created: Vec<Value>,
}

struct TestHost {
    world: Mutex<World>,
    root: String,
    project_path: String,
    preview: String,
    view: Map<String, Value>,
    groups: Vec<ServerGroup>,
    commit: CommitState,
}

impl TestHost {
    fn w(&self) -> std::sync::MutexGuard<'_, World> {
        self.world.lock().unwrap()
    }

    fn make(&self, key: &str, title: &str) -> MadeTask {
        let mut w = self.w();
        if let Some((id, chat, _, status)) = w.tasks.get(key).cloned() {
            return MadeTask { task_id: id, task_chat_id: chat, created: false, status };
        }
        let n = w.tasks.len() + 1;
        let (id, chat) = (format!("task-{n}"), format!("taskchat-{n}"));
        w.tasks.insert(key.to_owned(), (id.clone(), chat.clone(), title.to_owned(), "queued".into()));
        MadeTask { task_id: id, task_chat_id: chat, created: true, status: "queued".into() }
    }
}

impl Kv for TestHost {
    fn get(&self, key: &str) -> Option<String> {
        self.w().kv.get(key).cloned()
    }
    fn set(&self, key: &str, json: &str) -> Result<(), String> {
        self.w().kv.insert(key.to_owned(), json.to_owned());
        Ok(())
    }
}

impl Assets for TestHost {
    fn create(&self, _kind: &str, _owner_type: &str, _owner_id: &str, data: &[u8], _name: &str, _mime: &str) -> Result<(String, u64, Option<String>), String> {
        let mut w = self.w();
        w.asset_n += 1;
        let id = format!("asset{:06}", w.asset_n);
        w.assets.insert(id.clone(), ());
        Ok((id, data.len() as u64, Some(Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect())))
    }
    fn exists(&self, id: &str) -> Result<bool, String> {
        Ok(self.w().assets.contains_key(id))
    }
    fn remove(&self, id: &str) {
        self.w().assets.remove(id);
    }
}

impl Host for TestHost {
    fn kv(&self) -> &dyn Kv {
        self
    }
    fn now(&self) -> i64 {
        self.w().now
    }
    fn resolve_chat(&self, chat_id: &str) -> Option<ChatInfo> {
        (chat_id != "no-project").then(|| ChatInfo { project_id: "p1".into(), root: self.root.clone(), project_path: self.project_path.clone() })
    }
    fn enabled(&self, _project_id: &str) -> bool {
        true
    }
    fn endpoints(&self, _project_id: &str, _now: i64) -> (Vec<EndpointFact>, bool) {
        let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
        let items = self.view.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
        let endpoints = items
            .iter()
            .filter(|i| text(i, "kind") == "endpoint" && !text(i, "method").is_empty())
            .map(|i| EndpointFact {
                key: text(i, "key"),
                method: text(i, "method"),
                path: i.get("path").and_then(Value::as_str).map_or_else(|| text(i, "name"), str::to_owned),
                in_code: i.get("inCode").and_then(Value::as_bool).unwrap_or(false),
                approved: text(i, "planState") == "approved",
            })
            .collect();
        let known = self.view.get("enabled") == Some(&Value::Bool(true)) && self.view.get("code").and_then(|c| c.get("hasSnapshot")) == Some(&Value::Bool(true));
        (endpoints, known)
    }
    fn structure_view(&self, _project_id: &str, _now: i64) -> Result<Map<String, Value>, String> {
        Ok(self.view.clone())
    }
    fn server_groups(&self, _view: &Map<String, Value>) -> Vec<ServerGroup> {
        self.groups.clone()
    }
    fn commit_state(&self, _project_path: &str, _files: usize) -> CommitState {
        self.commit
    }
    fn orchestrator_chat(&self, _project_id: &str) -> Option<String> {
        Some("orch".into())
    }
    fn task_by_key(&self, _chat_id: &str, key: &str) -> Option<ExistingTask> {
        self.w().tasks.get(key).map(|(id, chat, title, status)| ExistingTask { id: id.clone(), task_chat_id: chat.clone(), title: title.clone(), status: status.clone() })
    }
    fn create_task(&self, _project_id: &str, spec: &TaskSpec) -> Result<MadeTask, String> {
        self.w().created.push(json!({ "kind": "design", "spec": spec }));
        Ok(self.make(&spec.idempotency_key, &spec.title))
    }
    fn create_server_task(&self, _project_id: &str, group: &ServerGroup) -> Result<MadeTask, String> {
        self.w().created.push(json!({ "kind": "server", "key": group.key }));
        Ok(self.make(&group.key, group.spec.get("title").and_then(Value::as_str).unwrap_or("")))
    }
    fn assets(&self) -> Option<&dyn Assets> {
        Some(self)
    }
    fn preview_roots(&self) -> Vec<String> {
        vec![self.preview.clone()]
    }
}

struct Normalizer {
    root: String,
    ids: HashMap<String, String>,
    id: Regex,
    nonce: Regex,
    duration: Regex,
}

impl Normalizer {
    fn new(root: &str) -> Self {
        Normalizer {
            root: root.to_owned(),
            ids: HashMap::new(),
            id: Regex::new(r"(shot|note)-[0-9a-f]{10,12}").unwrap(),
            nonce: Regex::new(r"(design-(?:screen|owner-notes|codegen|brand|components))-[0-9a-f]{8}").unwrap(),
            duration: Regex::new(r#"(\\?"durationMs\\?":)\d+"#).unwrap(),
        }
    }
    fn run(&mut self, text: &str) -> String {
        let text = text.replace(&self.root, "$ROOT");
        let text = self.id.replace_all(&text, |c: &regex::Captures| {
            let n = self.ids.len();
            self.ids.entry(c[0].to_owned()).or_insert_with(|| format!("{}-#{n}", &c[1])).clone()
        });
        let text = self.nonce.replace_all(&text, "$1-N");
        self.duration.replace_all(&text, "${1}0").into_owned()
    }
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap().flatten() {
        let target = to.join(entry.file_name());
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            copy_dir(&entry.path(), &target);
        } else if kind.is_file() {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn tree(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            tree(root, &entry.path(), out);
        } else if kind.is_file() {
            let bytes = fs::read(entry.path()).unwrap();
            let value = if bytes.len() > 20_000 {
                format!("sha256:{}", Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect::<String>())
            } else {
                String::from_utf8_lossy(&bytes).into_owned()
            };
            out.insert(entry.path().strip_prefix(root).unwrap().to_string_lossy().into_owned(), value);
        }
    }
}

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn op(host: &TestHost, op: &str, step: &Value) -> Value {
    let loaded = read_design_model(&host.root).unwrap();
    let screen = s(step, "screen").unwrap_or("");
    let at = Screen { project_id: "p1", loaded: &loaded, screen };
    // where the TypeScript throws, both sides record `{ threw: true }`
    let threw = || gora_design::pipeline::accept::Refusal { code: "threw", message: String::new() };
    let refused = |r: gora_design::pipeline::accept::Refusal| if r.code == "threw" { json!({ "threw": true }) } else { json!({ "ok": false, "code": r.code, "message": r.message }) };
    match op {
        "approve" => match gora_design::approval::approve_stage(host.kv(), "p1", s(step, "stage").unwrap(), &loaded, host.now()).unwrap() {
            gora_design::approval::Approve::Ok { hash, .. } => json!({ "ok": true, "hash": hash }),
            gora_design::approval::Approve::Refused(error) => json!({ "ok": false, "error": error }),
        },
        "accept" => {
            let seen: Option<Vec<String>> = step.get("seen").and_then(|v| serde_json::from_value(v.clone()).ok());
            let accept = Accept { comment: s(step, "comment"), without_shots: step.get("withoutShots") == Some(&Value::Bool(true)), seen_shot_ids: seen.as_deref() };
            match accept_screen_now(host, &at, &accept).unwrap_or_else(|_| Err(threw())) {
                Ok((acceptance, view)) => json!({ "ok": true, "acceptance": acceptance, "view": view }),
                Err(r) => refused(r),
            }
        }
        "unaccept" => match unaccept_screen_now(host, &at, s(step, "comment")).unwrap_or_else(|_| Err(threw())) {
            Ok((was, view)) => json!({ "ok": true, "wasAccepted": was, "view": view }),
            Err(r) => refused(r),
        },
        "note" => match comment_screen_now(host, &at, s(step, "text").unwrap()).unwrap_or_else(|_| Err(threw())) {
            Ok(note) => json!({ "ok": true, "note": note }),
            Err(r) => refused(r),
        },
        "claim" => {
            let keys: Vec<String> = serde_json::from_value(step["keys"].clone()).unwrap();
            let r = claim_screens(host.kv(), "p1", s(step, "chat").unwrap(), &keys, None, host.now()).unwrap();
            json!({ "claimed": r.claimed.iter().map(|c| c.key.clone()).collect::<Vec<_>>() })
        }
        "closing" => json!(gora_design::lifecycle::design_closing_block(host, s(step, "chat").unwrap_or("chat-1"))),
        "context" => json!(gora_design::lifecycle::design_context_for(host, &loaded, "p1")),
        "status" => json!(gora_design::lifecycle::design_task_status_changed(
            host,
            &gora_design::lifecycle::TaskStatusEvent {
                project_id: "p1",
                task_id: s(step, "taskId").unwrap(),
                task_chat_id: s(step, "taskChatId").unwrap(),
                idempotency_key: s(step, "key").unwrap(),
                status: s(step, "status").unwrap(),
            },
        )),
        "snapshot" => gora_design::snapshot::snapshot_of(host, &loaded, "p1", host.now()).to_value(&loaded),
        "color" => {
            let edit = &step["edit"];
            let name = s(edit, "name").unwrap().to_owned();
            let edit = if edit.get("remove").is_some() {
                gora_design::brand_canvas::ColorEdit::Remove { name }
            } else {
                gora_design::brand_canvas::ColorEdit::Set { name, light: s(edit, "light").unwrap().into(), dark: s(edit, "dark").unwrap().into() }
            };
            match gora_design::brand_canvas::edit_brand_color(&host.root, &edit) {
                Ok((brand, name)) => json!({ "ok": true, "name": name, "brand": brand }),
                Err(e) => json!({ "ok": false, "error": e.message }),
            }
        }
        "links" => {
            let scan = gora_scan::design::service::load_scan(host.kv(), "p1", None);
            let map = GOLDEN_MAP.with(|m| m.borrow().clone());
            let src = gora_design::links::LinksSources { view: &host.view, map: map.as_ref(), scan: Some(&scan) };
            json!(gora_design::links::build_links(&loaded, &src))
        }
        other => panic!("unknown op {other}"),
    }
}

thread_local! {
    static GOLDEN_MAP: std::cell::RefCell<Option<Value>> = const { std::cell::RefCell::new(None) };
}

/// The first place two texts differ, with what is around it.
fn differ(ours: &str, theirs: &str) -> String {
    let at = ours.bytes().zip(theirs.bytes()).take_while(|(a, b)| a == b).count();
    let cut = |t: &str| String::from_utf8_lossy(&t.as_bytes()[at.saturating_sub(120).min(t.len())..(at + 160).min(t.len())]).into_owned();
    format!("at byte {at} of {} / {}\n   rust: {}\n     ts: {}", ours.len(), theirs.len(), cut(ours), cut(theirs))
}

fn replay(golden: &Value, failures: &mut Vec<String>) -> (usize, usize) {
    let name = s(golden, "name").unwrap();
    // the scan of a working copy is keyed by the last two folders of its path: the scenario's name and "root", as recorded
    let base = std::env::temp_dir().join(format!("gora-design-parity-{}", std::process::id())).join(name);
    let _ = fs::remove_dir_all(&base);
    fs::create_dir_all(base.join("root")).unwrap();
    let base = fs::canonicalize(base).unwrap();
    let root_path = base.join("root");
    let root = root_path.to_string_lossy().into_owned();
    if let Some(files) = golden["files"].as_object() {
        for (rel, content) in files {
            let path = root_path.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content.as_str().unwrap()).unwrap();
        }
    }
    if let Some(copy) = golden["copy"].as_object() {
        copy_dir(Path::new(copy["from"].as_str().unwrap()), &root_path.join(copy["to"].as_str().unwrap()));
    }
    let preview = base.join("preview").to_string_lossy().into_owned();
    let kv = golden["initialKv"].as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_owned())).collect()).unwrap_or_default();
    let host = TestHost {
        world: Mutex::new(World { kv, now: BASE, ..World::default() }),
        project_path: if golden["sameRoot"] == Value::Bool(true) { root.clone() } else { "/project-main".into() },
        root: root.clone(),
        preview: preview.clone(),
        view: golden["view"].as_object().cloned().unwrap_or_default(),
        groups: golden["groups"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|g| ServerGroup { endpoint: s(g, "endpoint").unwrap().into(), key: s(g, "key").unwrap().into(), part: s(g, "part").map(str::to_owned), spec: g["spec"].clone() })
            .collect(),
        commit: match s(golden, "commit") {
            Some("no") => "no",
            Some("unknown") => "unknown",
            _ => "yes",
        },
    };
    GOLDEN_MAP.with(|m| *m.borrow_mut() = Some(golden["map"].clone()).filter(|v| !v.is_null()));
    let mut normalizer = Normalizer::new(&root);
    let mut shot_n = 0;
    let (mut compared, mut differing) = (0, 0);
    // picture ids are random and an acceptance keeps them sorted: their order says nothing
    let shot_ids = Regex::new(r#""shotIds":\[([^\]]*)\]"#).unwrap();
    let ordered = |t: &str| {
        shot_ids
            .replace_all(t, |c: &regex::Captures| {
                let mut ids: Vec<&str> = c[1].split(',').collect();
                ids.sort_unstable();
                format!("\"shotIds\":[{}]", ids.join(","))
            })
            .into_owned()
    };
    let mut check = |what: String, ours: &str, theirs: &str, failures: &mut Vec<String>| {
        let (ours, theirs) = (&ordered(ours), &ordered(theirs));
        compared += 1;
        if ours != theirs {
            differing += 1;
            failures.push(format!("{name} {what}: {}", differ(ours, theirs)));
        }
    };
    for (i, step) in golden["steps"].as_array().unwrap().iter().enumerate() {
        host.w().now = BASE + (i as i64 + 1) * 1000;
        let answer = match s(step, "op") {
            None => {
                let chat = s(step, "chat").unwrap_or("chat-1");
                let mut args = step.get("args").cloned().unwrap_or(Value::Null);
                if let Some(picture) = s(step, "picture") {
                    let dir = Path::new(&preview).join(chat);
                    fs::create_dir_all(&dir).unwrap();
                    shot_n += 1;
                    let path = dir.join(format!("shot-{shot_n}.png"));
                    fs::write(&path, if picture == "png" { PNG } else { picture.as_bytes() }).unwrap();
                    args["path"] = json!(path.to_string_lossy());
                }
                let role = if s(step, "role") == Some("task") { Role::Task } else { Role::Orchestrator };
                let context = Context { chat_id: chat, role, short: step.get("short") == Some(&Value::Bool(true)) };
                run_design_tool(&host, &args, &context)
            }
            Some("file") => {
                let path = root_path.join(s(step, "path").unwrap());
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                match s(step, "content") {
                    Some(content) => fs::write(path, content).unwrap(),
                    None => {
                        let _ = fs::remove_file(path);
                    }
                }
                Value::Null
            }
            Some(name) => op(&host, name, step),
        };
        let ours = normalizer.run(&gora_jsval::stringify(&answer));
        let label = format!("step {i} {}", s(step, "op").or_else(|| step["args"]["action"].as_str()).unwrap_or("?"));
        let key = step["args"]["key"].as_str().or(s(step, "screen")).unwrap_or("");
        check(format!("{label} {key}"), &ours, s(step, "answer").unwrap(), failures);
    }
    // a scan's fingerprint covers the files' times, which differ between the two runs by construction
    let fingerprint = Regex::new(r#""fingerprint":"[0-9a-f]+""#).unwrap();
    let timeless = |t: &str| fingerprint.replace_all(t, r#""fingerprint":"*""#).into_owned();
    let kv = host.w().kv.clone();
    let their_kv = golden["kv"].as_object().unwrap();
    for (key, value) in &kv {
        let ours = timeless(&normalizer.run(value));
        check(format!("kv {key}"), &ours, &timeless(their_kv.get(key).and_then(Value::as_str).unwrap_or("<absent>")), failures);
    }
    for key in their_kv.keys().filter(|k| !kv.contains_key(*k)) {
        check(format!("kv {key}"), "<absent>", "present", failures);
    }
    let mut files = BTreeMap::new();
    tree(&root_path, &root_path.join(".gora"), &mut files);
    let theirs = golden["tree"].as_object().unwrap();
    for (rel, content) in &files {
        check(format!("file {rel}"), content, theirs.get(rel).and_then(Value::as_str).unwrap_or("<absent>"), failures);
    }
    for rel in theirs.keys().filter(|k| !files.contains_key(*k)) {
        check(format!("file {rel}"), "<absent>", "present", failures);
    }
    let created = normalizer.run(&gora_jsval::stringify(&Value::Array(host.w().created.clone())));
    check("tasks made".into(), &created, &gora_jsval::stringify(&golden["created"]), failures);
    let _ = fs::remove_dir_all(base);
    (compared, differing)
}

#[test]
fn replays_the_typescript_scenarios() {
    let Ok(dir) = fs::read_dir("/golden/design") else {
        eprintln!("skipped: /golden/design is absent");
        return;
    };
    let mut names: Vec<_> = dir.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "json")).collect();
    names.sort();
    let mut failures = Vec::new();
    let mut total = (0, 0);
    for path in names {
        let golden: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        if golden.get("steps").is_none() {
            continue;
        }
        let (compared, differing) = replay(&golden, &mut failures);
        println!("{}: {compared} compared, {differing} differ", golden["name"]);
        total = (total.0 + compared, total.1 + differing);
    }
    println!("total: {} compared, {} differ", total.0, total.1);
    assert!(failures.is_empty(), "{} differences, the first:\n{}", failures.len(), failures.iter().take(25).cloned().collect::<Vec<_>>().join("\n"));
}
