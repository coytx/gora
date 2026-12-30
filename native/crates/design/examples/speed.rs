//! Median of five warm runs of the design operations on a copy of `/data/sample-design` (or the folder given).
use gora_design::host::{Assets, ChatInfo, ExistingTask, Host, MadeTask, ServerGroup, TaskSpec};
use gora_design::profile::Kv;
use gora_design::tool_args::Role;
use gora_design::tool_run::{Context, run_design_tool};
use gora_scan::design::facts::EndpointFact;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

struct Speed {
    kv: Mutex<HashMap<String, String>>,
    root: String,
}

impl Kv for Speed {
    fn get(&self, key: &str) -> Option<String> {
        self.kv.lock().ok()?.get(key).cloned()
    }
    fn set(&self, key: &str, json: &str) -> Result<(), String> {
        self.kv.lock().map_err(|e| e.to_string())?.insert(key.to_owned(), json.to_owned());
        Ok(())
    }
}

fn view() -> Map<String, Value> {
    json!({ "enabled": false, "items": [], "plan": { "exists": false }, "code": { "hasSnapshot": false } }).as_object().cloned().unwrap_or_default()
}

impl Host for Speed {
    fn kv(&self) -> &dyn Kv {
        self
    }
    fn now(&self) -> i64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
    }
    fn resolve_chat(&self, _chat_id: &str) -> Option<ChatInfo> {
        Some(ChatInfo { project_id: "p1".into(), root: self.root.clone(), project_path: "/project-main".into() })
    }
    fn enabled(&self, _project_id: &str) -> bool {
        true
    }
    fn endpoints(&self, _project_id: &str, _now: i64) -> (Vec<EndpointFact>, bool) {
        (Vec::new(), false)
    }
    fn structure_view(&self, _project_id: &str, _now: i64) -> Result<Map<String, Value>, String> {
        Ok(view())
    }
    fn orchestrator_chat(&self, _project_id: &str) -> Option<String> {
        None
    }
    fn task_by_key(&self, _chat_id: &str, _key: &str) -> Option<ExistingTask> {
        None
    }
    fn create_task(&self, _project_id: &str, _spec: &TaskSpec) -> Result<MadeTask, String> {
        Err("not here".into())
    }
    fn create_server_task(&self, _project_id: &str, _group: &ServerGroup) -> Result<MadeTask, String> {
        Err("not here".into())
    }
    fn assets(&self) -> Option<&dyn Assets> {
        None
    }
    fn preview_roots(&self) -> Vec<String> {
        Vec::new()
    }
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else if entry.file_type()?.is_file() {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

fn median(what: &str, mut run: impl FnMut(usize)) {
    run(0);
    let mut times: Vec<f64> = (1..=5)
        .map(|i| {
            let start = Instant::now();
            run(i);
            start.elapsed().as_secs_f64() * 1000.0
        })
        .collect();
    times.sort_by(f64::total_cmp);
    println!("SPEED\t{what}\t{:.2}", times[2]);
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let real = std::env::args().nth(1).unwrap_or_else(|| "/data/sample-design".into());
    let real = Path::new(&real);
    let from = [real.join(".gora/design"), real.join("design")].into_iter().find(|p| p.is_dir()).unwrap_or_else(|| real.to_path_buf());
    // the second argument names the folder to work in (a tmpfs, to leave the disk out of the figures)
    let dir = std::env::args().nth(2).map_or_else(std::env::temp_dir, Into::into).join("gora-design-speed");
    let _ = fs::remove_dir_all(&dir);
    // only the layout files (the canvas and the pictures are not read by these operations), so that the copy fits a memory disk
    let design = dir.join("root/.gora/design");
    fs::create_dir_all(&design)?;
    for name in ["design.json", "brand.json", "brand.options", "components", "journeys", "screens"] {
        let path = from.join(name);
        if path.is_dir() {
            copy_dir(&path, &design.join(name))?;
        } else if path.is_file() {
            fs::copy(path, design.join(name))?;
        }
    }
    let root = fs::canonicalize(dir.join("root"))?.to_string_lossy().into_owned();
    let host = Speed { kv: Mutex::default(), root: root.clone() };
    let loaded = gora_design::store::read_design_model(&root)?;
    let screen = loaded.screens.first().and_then(|s| s["key"].as_str()).ok_or("no screen")?.to_owned();
    let context = Context { chat_id: "c", role: Role::Orchestrator, short: false };
    let tool = |args: Value| {
        let r = run_design_tool(&host, &args, &context);
        if r["ok"] != Value::Bool(true) {
            println!("refused {}", gora_jsval::stringify(&r));
        }
        r
    };
    let answer = gora_jsval::stringify(&tool(json!({ "action": "get" })));
    println!("answers {} {} {} {} {screen}", answer.len(), loaded.screens.len(), loaded.components.len(), loaded.files.len());
    median("read the design model", |_| {
        std::hint::black_box(gora_design::store::read_design_model(&root).ok());
    });
    median("run the model checks", |_| {
        std::hint::black_box(gora_design::checks::run_model_checks(&loaded.model(), None));
    });
    median("design get (overview)", |_| {
        tool(json!({ "action": "get" }));
    });
    median("design get (one screen)", |_| {
        tool(json!({ "action": "get", "key": screen }));
    });
    median("design check", |_| {
        tool(json!({ "action": "check" }));
    });
    median("design impact (a token)", |_| {
        tool(json!({ "action": "impact", "key": "token:color.accent" }));
    });
    median("design set_screen (write)", |i| {
        tool(json!({ "action": "set_screen", "key": screen, "data": { "purpose": format!("speed {i}") } }));
    });
    median("design plan_build (dry run)", |_| {
        tool(json!({ "action": "plan_build" }));
    });
    median("tab snapshot", |_| {
        std::hint::black_box(gora_design::snapshot::build_snapshot(&host, "p1", &root).ok().map(|(l, s)| s.to_value(&l)));
    });
    let view = view();
    median("links layer", |_| {
        let scan = gora_scan::design::service::load_scan(&host, "p1", None);
        std::hint::black_box(gora_design::links::build_links(&loaded, &gora_design::links::LinksSources { view: &view, map: None, scan: Some(&scan) }));
    });
    let _ = fs::remove_dir_all(dir);
    Ok(())
}
