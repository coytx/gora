//! What the design layer needs from the outside world: the profile store, the clock, the project and chat records, the server
//! structure, git, the task database, the code generator and the asset store. Node provides them.
use crate::profile::Kv;
use gora_scan::design::context::ScanBudget;
use gora_scan::design::facts::EndpointFact;
use indexmap::IndexMap;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub struct ChatInfo {
    pub project_id: String,
    /// The chat's working copy, else the project's main copy.
    pub root: String,
    pub project_path: String,
}

/// The managed asset store.
pub trait Assets {
    /// `(id, size, sha256)` of the stored picture.
    fn create(&self, kind: &str, owner_type: &str, owner_id: &str, data: &[u8], name: &str, mime: &str) -> Result<(String, u64, Option<String>), String>;
    /// Whether the asset's file is there; `Err` when the store cannot be asked.
    fn exists(&self, id: &str) -> Result<bool, String>;
    fn remove(&self, id: &str);
}

#[derive(Clone, Debug)]
pub struct ExistingTask {
    pub id: String,
    pub task_chat_id: String,
    pub title: String,
    pub status: String,
}

#[derive(Clone, Debug)]
pub struct MadeTask {
    pub task_id: String,
    pub task_chat_id: String,
    pub created: bool,
    pub status: String,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSpec {
    pub idempotency_key: String,
    pub title: String,
    pub objective: String,
    pub context: String,
    pub constraints: Vec<String>,
    pub success_criteria: Vec<String>,
    pub scope_paths: Vec<String>,
    /// Ids of the tasks it waits for.
    pub depends_on: Vec<String>,
}

/// The structure plan's task that builds a missing endpoint card (`serverGroupsOf`).
#[derive(Clone, Debug)]
pub struct ServerGroup {
    pub endpoint: String,
    /// The task's idempotency key.
    pub key: String,
    pub part: Option<String>,
    /// The spec as the structure layer builds it; handed back to create the task.
    pub spec: Value,
}

#[derive(Clone, Debug, Default)]
pub struct CodegenView {
    pub png_path: Option<String>,
}

#[derive(Clone, Debug)]
pub struct CodegenScreen {
    pub hash: String,
    pub text: String,
    pub view_path: String,
    pub container_path: String,
    pub views: Vec<CodegenView>,
}

#[derive(Clone, Debug, Default)]
pub struct CodegenRun {
    pub facts: IndexMap<String, CodegenScreen>,
    pub written: Vec<String>,
    pub conflicts: Vec<String>,
    /// Screen key -> "approved", "partial" or "unapproved".
    pub mockups: HashMap<String, String>,
}

/// "yes", "no" or "unknown".
pub type CommitState = &'static str;

pub trait Host: Sync {
    fn kv(&self) -> &dyn Kv;
    fn now(&self) -> i64;
    /// `n` random bytes as hex.
    fn random_hex(&self, n: usize) -> String {
        let mut bytes = vec![0u8; n];
        if getrandom::fill(&mut bytes).is_err() {
            bytes.iter_mut().zip(self.now().to_le_bytes().iter().cycle()).for_each(|(b, t)| *b = *t);
        }
        crate::keys::hex(&bytes)
    }
    fn resolve_chat(&self, chat_id: &str) -> Option<ChatInfo>;
    /// Whether the structure map is on for the project.
    fn enabled(&self, project_id: &str) -> bool;

    /// The server's requests from the structure view and whether there is a code snapshot.
    fn endpoints(&self, project_id: &str, now: i64) -> (Vec<EndpointFact>, bool);
    /// The structure view (`buildStructureView`); `Err` when it cannot be built.
    fn structure_view(&self, project_id: &str, now: i64) -> Result<Map<String, Value>, String>;
    /// The structure plan's task groups over a view.
    fn server_groups(&self, _view: &Map<String, Value>) -> Vec<ServerGroup> {
        Vec::new()
    }

    fn branch_of(&self, root: &str) -> Option<String> {
        gora_scan::design::service::current_branch(root)
    }
    fn commit_state(&self, project_path: &str, files: usize) -> CommitState {
        git_commit_state(project_path, files)
    }
    fn scan_budget(&self) -> ScanBudget {
        ScanBudget::default()
    }

    fn orchestrator_chat(&self, project_id: &str) -> Option<String>;
    fn task_by_key(&self, chat_id: &str, key: &str) -> Option<ExistingTask>;
    fn create_task(&self, project_id: &str, spec: &TaskSpec) -> Result<MadeTask, String>;
    /// Create (and start) a task of the structure plan.
    fn create_server_task(&self, project_id: &str, group: &ServerGroup) -> Result<MadeTask, String>;

    /// The code the approved frames generate, per screen; `write` puts the files into the project.
    fn codegen(&self, _project_path: &str, _screens: &[String], _write: bool, _routes: &HashMap<String, String>) -> Result<CodegenRun, String> {
        Ok(CodegenRun::default())
    }
    /// The blocking findings of the codegen acceptance run of the claimed screens (the generated page against its frame).
    fn codegen_findings(&self, _root: &str, _claimed: &[String]) -> Vec<gora_scan::design::report::Finding> {
        Vec::new()
    }
    /// Commit the generated files; the paths git then holds, `None` outside a repository.
    fn commit_generated(&self, _project_path: &str, _paths: &[String]) -> Result<Option<HashSet<String>>, String> {
        Ok(None)
    }

    fn assets(&self) -> Option<&dyn Assets>;
    /// Folders the preview tools write pictures into.
    fn preview_roots(&self) -> Vec<String>;
}

/// Standard output of a git command within `limit`; `None` when it fails.
fn git(path: &str, args: &[&str], limit: Duration) -> Option<String> {
    let mut child = Command::new("git").arg("-C").arg(path).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut std::io::Read::take(&mut out, 1 << 20), &mut bytes).map(|_| bytes)
    });
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(2)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    reader.join().ok()?.ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}

/// Is `.gora/design` as committed in the branch a task starts from: no change git does not hold, at least one tracked file.
pub fn git_commit_state(project_path: &str, files: usize) -> CommitState {
    let limit = Duration::from_secs(10);
    let run = |args: &[&str]| git(project_path, args, limit);
    let Some(dirty) = run(&["status", "--porcelain", "--untracked-files=all", "--", ".gora/design", ":(exclude).gora/design/codegen"]) else { return "unknown" };
    if !crate::js::trim(&dirty).is_empty() {
        return "no";
    }
    if files > 0 {
        let Some(tracked) = run(&["ls-files", "--", ".gora/design"]) else { return "unknown" };
        if crate::js::trim(&tracked).is_empty() {
            return "no";
        }
    }
    "yes"
}
