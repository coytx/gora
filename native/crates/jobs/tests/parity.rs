//! Compares with the goldens `ts/golden.ts` wrote from the TypeScript. Skipped where /golden/jobs is absent.
use gora_jobs::archive::{FileJobs, JobAccess, JobLimits, JobState};
use gora_jobs::control::{Control, DiskGate};
use gora_jobs::drive::{ConflictMode, Hooks, ImportInput, Manager, ManagerOptions, note_file_stem, numbered_name, retained_suffix, validate_name, validate_relative_dir};
use gora_jobs::error::{Code, Error};
use gora_jobs::verify::{command, fingerprint, glob, select};
use gora_jobs::zip::{ZipLimits, ZipWriter, read_directory, safe_entry_path};
use gora_jobs::{janitor, procs, search};
use serde_json::{Value, json};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const GOLDEN: &str = "/golden/jobs";

fn golden(name: &str) -> Option<Value> {
    let path = Path::new(GOLDEN).join(name);
    let Ok(text) = std::fs::read(&path) else {
        eprintln!("skipped: {} is absent", path.display());
        return None;
    };
    Some(serde_json::from_slice(&text).expect("golden json"))
}

/// Numbers as floats, so that 5 and 5.0 are equal.
fn norm(value: &Value) -> Value {
    match value {
        Value::Number(n) => json!(n.as_f64()),
        Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), norm(v))).collect()),
        other => other.clone(),
    }
}

/// Collects differences and fails once with all of them.
#[derive(Default)]
struct Diffs {
    compared: usize,
    found: Vec<String>,
}

impl Diffs {
    fn eq(&mut self, what: impl std::fmt::Display, rust: &Value, ts: &Value) {
        self.compared += 1;
        if norm(rust) != norm(ts) {
            self.found.push(format!("{what}\n    rust {rust}\n    ts   {ts}"));
        }
    }

    fn done(self, name: &str) {
        println!("PARITY {name}: {} compared, {} differ", self.compared, self.found.len());
        let shown: Vec<String> = self.found.iter().take(25).map(|d| d.chars().take(900).collect()).collect();
        assert!(self.found.is_empty(), "{name}: {} differences\n{}", self.found.len(), shown.join("\n"));
    }
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_owned)).collect()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

struct Messages(HashMap<String, String>);

impl Messages {
    fn load() -> Self {
        Self(serde_json::from_value(golden("messages.json").unwrap_or_else(|| json!({}))).expect("messages"))
    }

    fn render(&self, key: &str, params: &[(&'static str, String)]) -> String {
        let mut out = self.0.get(key).cloned().unwrap_or_else(|| key.to_owned());
        for (name, value) in params {
            out = out.replace(&format!("{{{name}}}"), value);
        }
        out
    }

    fn of(&self, error: &Error) -> String {
        match error {
            Error::Refused { key, params, .. } => self.render(key, params),
            other => other.to_string(),
        }
    }
}

fn temp() -> tempfile::TempDir {
    tempfile::tempdir().expect("temp dir")
}

fn copy_a(from: &str, to: &Path) {
    let status = std::process::Command::new("cp").args(["-a", from]).arg(to).status().expect("cp");
    assert!(status.success());
}

#[test]
fn globs() {
    let Some(g) = golden("glob.json") else { return };
    let mut diffs = Diffs::default();
    let patterns = strings(&g["patterns"]);
    let paths = strings(&g["paths"]);
    for (i, pattern) in patterns.iter().enumerate() {
        diffs.eq(format!("valid {pattern:?}"), &json!(glob::is_valid_glob(pattern)), &g["valid"][i]);
        diffs.eq(format!("braces {pattern:?}"), &json!(glob::expand_braces(pattern)), &g["braces"][i]);
        let set = glob::GlobSet::new(&[pattern]);
        let matched: Vec<usize> = (0..paths.len()).filter(|&j| set.matches(&paths[j])).collect();
        diffs.eq(format!("matches {pattern:?}"), &json!(matched), &g["matches"][i]);
    }
    let ignored = glob::GlobSet::new(glob::ALWAYS_IGNORED);
    let matched: Vec<usize> = (0..paths.len()).filter(|&j| ignored.matches(&paths[j])).collect();
    diffs.eq("ignored", &json!(matched), &g["ignored"]);
    println!("glob pairs: {} patterns x {} paths", patterns.len(), paths.len());
    diffs.done("glob");
}

#[test]
fn test_selection_rules() {
    let Some(g) = golden("select.json") else { return };
    let mut diffs = Diffs::default();
    let paths = strings(&g["paths"]);
    let test: Vec<usize> = (0..paths.len()).filter(|&i| select::is_test_file(&paths[i])).collect();
    let config: Vec<usize> = (0..paths.len()).filter(|&i| select::is_config_code(&paths[i])).collect();
    diffs.eq("test files", &json!(test), &g["test"]);
    diffs.eq("config code", &json!(config), &g["config"]);
    for (i, path) in paths.iter().enumerate() {
        diffs.eq(format!("source of {path:?}"), &json!(select::source_of_test(path)), &g["sources"][i]);
    }
    diffs.done("select rules");
}

fn parsed(p: command::ParsedCommand) -> Value {
    json!({ "command": p.command, "cwd": p.cwd, "env": p.env, "envPrefix": p.env_prefix })
}

#[test]
fn commands() {
    let Some(g) = golden("command.json") else { return };
    let mut diffs = Diffs::default();
    for case in g.as_array().expect("array") {
        let cmd = text(&case["command"]);
        let what = |field: &str| format!("{field} {cmd:?}");
        diffs.eq(what("parsed"), &parsed(command::parse_command(cmd, Some("/tmp/gj/repo"))), &case["parsed"]);
        diffs.eq(what("noRoot"), &parsed(command::parse_command(cmd, None)), &case["noRoot"]);
        diffs.eq(what("toolchain"), &json!(command::default_toolchain(cmd)), &case["toolchain"]);
        diffs.eq(what("docker"), &json!(command::is_docker_command(cmd)), &case["docker"]);
        diffs.eq(what("external"), &json!(command::is_external_command(cmd)), &case["external"]);
        let probe = command::parse_probe(cmd).map(|(bin, arg)| json!({ "bin": bin, "args": [arg] }));
        diffs.eq(what("probe"), &json!(probe), &case["probe"]);
        diffs.eq(what("kind"), &json!(procs::classify::classify_command(cmd)), &case["kind"]);
        diffs.eq(what("group"), &json!(procs::classify::classify_group(&[cmd, "npm test"], true)), &case["group"]);
        diffs.eq(what("group2"), &json!(procs::classify::classify_group(&[cmd], false)), &case["group2"]);
        diffs.eq(what("redacted"), &json!(procs::classify::redact_command(cmd)), &case["redacted"]);
    }
    diffs.done("command and classify");
}

#[test]
fn hashes_policy_names() {
    let (Some(env), Some(policy), Some(names)) = (golden("hashenv.json"), golden("policy.json"), golden("names.json")) else { return };
    let messages = Messages::load();
    let mut diffs = Diffs::default();
    let source: HashMap<String, String> = serde_json::from_value(env["source"].clone()).expect("source");
    let (hash, sorted) = command::hash_env(&strings(&env["names"]), &source);
    diffs.eq("hashEnv", &json!({ "hash": hash, "names": sorted }), &env["out"]);
    diffs.eq("sha", &json!([command::sha("x", 0), command::sha("x", 8)]), &env["sha"]);

    use janitor::policy::*;
    let cases = strings(&policy["cases"]);
    for (i, p) in cases.iter().enumerate() {
        diffs.eq(format!("strictly {p:?}"), &json!(is_strictly_inside("/w", p)), &policy["strictly"][i]);
        diffs.eq(format!("forbidden {p:?}"), &json!(is_forbidden_target(p, &["/a/b"])), &policy["forbidden"][i]);
        diffs.eq(format!("worktree {p:?}"), &json!(is_safe_worktree_path(p, "/w", &["/w/p/t/u", "/home/u", "/w/p2/x"])), &policy["worktree"][i]);
        diffs.eq(format!("worktreeHome {p:?}"), &json!(is_safe_worktree_path(p, "/w", &["/w", "/"])), &policy["worktreeHome"][i]);
        diffs.eq(format!("artifact {p:?}"), &json!(is_safe_artifact_path(p, "/w")), &policy["artifact"][i]);
    }
    diffs.eq("caches", &json!(cache_dirs_of("/home/u/")), &policy["caches"]);
    for case in policy["porcelain"].as_array().expect("array") {
        diffs.eq(format!("porcelain {}", case["line"]), &json!(porcelain_counts_as_work(text(&case["line"]))), &case["work"]);
    }

    let outcome = |r: Result<Value, Error>| match r {
        Ok(v) => ("ok", v),
        Err(e) => ("error", json!(messages.of(&e))),
    };
    let check = |diffs: &mut Diffs, what: String, rust: (&str, Value), ts: &Value| {
        diffs.eq(what, &rust.1, &ts[rust.0]);
    };
    for case in names["names"].as_array().expect("array") {
        let name = text(&case["name"]);
        check(&mut diffs, format!("name {name:?}"), outcome(validate_name(name).map(|n| json!(n))), case);
    }
    for case in names["dirs"].as_array().expect("array") {
        let raw = text(&case["raw"]);
        check(&mut diffs, format!("dir {raw:?}"), outcome(validate_relative_dir(raw).map(|n| json!(n))), case);
    }
    for case in names["titles"].as_array().expect("array") {
        let title = text(&case["title"]);
        let stem = note_file_stem(title).unwrap_or_else(|| messages.render("srvFiles.notes.untitled", &[]));
        diffs.eq(format!("title {title:?}"), &json!(stem), &case["stem"]);
    }
    for case in names["numbered"].as_array().expect("array") {
        diffs.eq(format!("numbered {}", case["name"]), &json!(numbered_name(text(&case["name"]), 3)), &case["out"]);
    }
    for case in names["retained"].as_array().expect("array") {
        diffs.eq(format!("retained {}", case["name"]), &json!(retained_suffix(text(&case["name"]))), &case["out"]);
    }
    for case in names["entries"].as_array().expect("array") {
        diffs.eq(format!("entry {}", case["name"]), &json!(safe_entry_path(text(&case["name"]))), &case["out"]);
    }
    diffs.done("hashes, policy, names");
}

struct Fake(HashMap<String, String>);

impl fingerprint::Deps for Fake {
    fn git(&self, cwd: &str, args: &[&str], input: Option<Vec<u8>>) -> gora_jobs::Result<String> {
        let mut command = std::process::Command::new("git");
        command.args(["-c", "core.quotepath=off"]).args(args).current_dir(cwd);
        gora_jobs::git::output_text(&mut command, input, Default::default(), &Control::new())
    }
    fn probe(&self, command: &str, _cwd: &str) -> Option<String> {
        (!command.starts_with("docker")).then(|| format!("version of {command}"))
    }
    fn docker_image_id(&self, image: &str) -> Option<String> {
        (image != "missing").then(|| format!("sha256:{image}"))
    }
    fn now(&self) -> i64 {
        1_000
    }
    fn env(&self) -> &HashMap<String, String> {
        &self.0
    }
}

#[test]
fn fingerprints_and_scope() {
    let Some(g) = golden("fingerprint.json") else { return };
    let mut diffs = Diffs::default();
    let dir = temp();
    let repo = dir.path().join("repo");
    copy_a(&format!("{GOLDEN}/repo"), &repo);
    let root = repo.to_str().expect("utf8");
    let deps = Fake(serde_json::from_value(g["env"].clone()).expect("env"));
    let snapshot = fingerprint::snapshot_tree(root, &deps).expect("snapshot");
    let pairs = |v: &Value| -> Value { Value::Object(v.as_array().into_iter().flatten().map(|p| (text(&p[0]).to_owned(), p[1].clone())).collect()) };
    let ts = &g["snapshot"];
    diffs.eq("blobs", &json!(snapshot.blobs), &pairs(&ts["blobs"]));
    diffs.eq("head", &json!(snapshot.head), &ts["head"]);
    diffs.eq("dirty", &json!(snapshot.dirty), &json!(strings(&ts["dirty"]).into_iter().collect::<std::collections::BTreeSet<_>>()));
    diffs.eq("untracked", &json!(snapshot.untracked), &json!(strings(&ts["untracked"]).into_iter().collect::<std::collections::BTreeSet<_>>()));
    let memo = fingerprint::Memo::default();
    for (i, case) in g["results"].as_array().expect("array").iter().enumerate() {
        let r = &case["request"];
        let extra: serde_json::Map<String, Value> = r["extraEnv"].as_object().cloned().unwrap_or_default();
        let request = fingerprint::FingerprintRequest {
            command: text(&r["command"]).to_owned(),
            inputs: strings(&r["inputs"]),
            env: strings(&r["env"]),
            images: strings(&r["images"]),
            cwd: text(&r["cwd"]).to_owned(),
            extra_env: extra.iter().map(|(k, v)| (k.clone(), text(v).to_owned())).collect(),
            toolchain: strings(&r["toolchain"]),
        };
        let selected: Vec<String> = fingerprint::select_inputs(&snapshot, &request.inputs, &request.cwd).files.into_keys().collect();
        let mut wanted = strings(&case["selected"]);
        wanted.sort();
        diffs.eq(format!("selected {i}"), &json!(selected), &json!(wanted));
        let out = fingerprint::compute_fingerprint(&snapshot, &request, None, &deps, &memo).expect("fingerprint");
        let mut expected = case["result"].clone();
        expected["files"] = pairs(&expected["files"]);
        diffs.eq(format!("result {i}"), &serde_json::to_value(&out).expect("json"), &expected);
    }
    diffs.eq("changed", &json!(select::changed_files(root, &snapshot, &deps, None)), &g["changed"]);
    let graph: select::ImportGraph = serde_json::from_value(g["graph"].clone()).expect("graph");
    for (i, case) in g["scope"].as_array().expect("array").iter().enumerate() {
        let mut graph = graph.clone();
        graph.truncated = case["truncated"].as_bool().unwrap_or(graph.truncated);
        let changed = case["changed"].is_array().then(|| strings(&case["changed"]));
        let out = select::scope_tests(&strings(&case["covers"]), &strings(&case["inputs"]), &snapshot, Some(&graph), changed.as_deref());
        diffs.eq(format!("scope {i}"), &serde_json::to_value(&out).expect("json"), &case["out"]);
    }
    diffs.done("fingerprint and scope");
}

#[test]
fn untracked_diff() {
    let Some(g) = golden("diff.json") else { return };
    let mut diffs = Diffs::default();
    let dir = temp();
    let repo = dir.path().join("diff");
    copy_a(&format!("{GOLDEN}/diff"), &repo);
    let out = gora_jobs::git::untracked_diff(&repo, &strings(&g["files"]), &Control::new()).expect("diff");
    let expected = text(&g["out"]["diff"]);
    let split = |s: &str| s.split("\ndiff --git ").map(str::to_owned).collect::<Vec<_>>();
    let (rust, ts) = (split(&out), split(expected));
    diffs.eq("patch count", &json!(rust.len()), &json!(ts.len()));
    for (i, (a, b)) in rust.iter().zip(&ts).enumerate() {
        diffs.eq(format!("patch {i}"), &json!(a), &json!(b));
    }
    diffs.done("untracked diff");
}

#[test]
fn processes() {
    let Some(g) = golden("proc.json") else { return };
    let mut diffs = Diffs::default();
    let root = Path::new(GOLDEN).join("proc");
    diffs.eq("table", &serde_json::to_value(procs::proc::read_process_table(&root)).expect("json"), &g["table"]);
    let ports = procs::proc::read_listening_ports(&[1, 20, 3, 100, 9, 555], &root);
    let expected: Value = Value::Object(g["ports"].as_array().into_iter().flatten().map(|p| (p[0].to_string(), p[1].clone())).collect());
    let rust: Value = Value::Object(ports.into_iter().map(|(pid, ports)| (pid.to_string(), json!(ports))).collect());
    diffs.eq("ports", &rust, &expected);
    for (i, dir) in ["cg1", "cg2", "cg3", "cg4"].iter().enumerate() {
        let budget = procs::proc::read_pid_budget(&Path::new(GOLDEN).join(dir));
        diffs.eq(format!("budget {dir}"), &json!(budget), &g["budgets"][i]);
    }
    diffs.done("procfs");
}

#[test]
fn sizes() {
    let Some(g) = golden("sizes.json") else { return };
    let mut diffs = Diffs::default();
    for (name, case) in g.as_object().expect("object") {
        let path = Path::new(text(&case["path"]));
        let size = janitor::scan::disk_usage(path, Duration::from_secs(30), &Control::new()).expect("du");
        diffs.eq(format!("du {name}"), &json!(size), &case["size"]);
        let scan = janitor::scan::scan_artifact(path, &Control::new()).expect("scan");
        diffs.eq(format!("scan {name}"), &json!(scan), &case["scan"]);
    }
    diffs.done("sizes");
}

// ------------------------------------------------------------------ the scripted file manager session

#[derive(Default)]
struct Seen {
    changes: Mutex<Vec<Value>>,
    moves: Mutex<Vec<Value>>,
}

impl Hooks for Seen {
    fn mutated(&self, paths: &[String]) {
        self.changes.lock().expect("lock").push(json!(paths));
    }
    fn relocated(&self, from: &str, to: Option<&str>) {
        self.moves.lock().expect("lock").push(json!([from, to]));
    }
}

fn clear(value: Value) -> Value {
    match value {
        Value::Array(a) => Value::Array(a.into_iter().map(clear).collect()),
        Value::Object(o) => Value::Object(
            o.into_iter().filter(|(k, _)| !["mtimeMs", "id", "deletedAt", "expiresAt", "savedAt", "sizePending"].contains(&k.as_str())).collect(),
        ),
        other => other,
    }
}

fn manager(root: &Path, roots: &[&str], hooks: Arc<Seen>) -> Manager {
    let mut options = ManagerOptions::new(root.to_str().expect("utf8"), roots);
    options.hooks = hooks;
    Manager::new(options).expect("manager")
}

fn code(error: &Error) -> &'static str {
    error.code().map_or("?", Code::as_str)
}

fn sha_of(path: &Path) -> Option<String> {
    gora_files::hash::hash_file(path).ok()
}

fn token(path: &Path, base: &Value) -> Option<String> {
    match base.as_str()? {
        "current" => Some(gora_files::stat::lstat(path).map_or_else(|_| "0-0".into(), |s| gora_files::drive::file_version(s.size, s.mtime.ms()))),
        other => Some(other.to_owned()),
    }
}

fn run_op(fm: &Manager, root: &Path, op: &str, a: &[Value]) -> gora_jobs::Result<Value> {
    let s = |i: usize| a.get(i).and_then(Value::as_str).unwrap_or("");
    let n = |i: usize| a.get(i).and_then(Value::as_u64).unwrap_or(0);
    let abs = |p: &str| root.join(p);
    let control = Control::new();
    let conflict = |v: &Value| serde_json::from_value::<ConflictMode>(v.clone()).expect("mode");
    let to = |v: &dyn erased::Json| v.json();
    let revision = |p: &str, base: &str| {
        let current = if base == "current" { sha_of(&abs(p)) } else { None };
        current.unwrap_or_else(|| "0".repeat(64))
    };
    let version_id = |p: &str, index: u64, fallback: &str| -> gora_jobs::Result<String> {
        Ok(fm.versions(p)?.get(index as usize).map_or_else(|| fallback.to_owned(), |v| v.id.clone()))
    };
    let source = root.join(".source");
    Ok(match op {
        "createFile" => to(&fm.create_file(s(0), s(1), s(2))?),
        "mkdir" => to(&fm.mkdir(s(0), s(1))?),
        "mkdirp" => to(&fm.mkdirp(s(0), s(1))?),
        "createNote" => to(&fm.create_note(s(0), s(1), s(2), &Messages::load().render("srvFiles.notes.newNote", &[]), &Messages::load().render("srvFiles.notes.untitled", &[]))?),
        "writeNew" => to(&fm.write_new_file(s(0), s(1), s(2).as_bytes())?),
        "writeText" => to(&fm.write_text(s(0), s(1), &revision(s(0), s(2)))?),
        "versions" => json!(fm.versions(s(0))?.iter().map(|v| json!({ "size": v.size, "sha256": v.sha256 })).collect::<Vec<_>>()),
        "readVersion" => to(&fm.read_version(s(0), &version_id(s(0), n(1), &format!("1000000000000-{}", "0".repeat(64)))?)?),
        "restoreVersion" => to(&fm.restore_version(s(0), &version_id(s(0), n(1), "x")?)?),
        "rename" => to(&fm.rename(s(0), s(1))?),
        "copy" => to(&fm.copy_items(&strings(&a[0]), s(1), conflict(&a[2]), &control)?),
        "move" => to(&fm.move_items(&strings(&a[0]), s(1), conflict(&a[2]), &control)?),
        "symlink" => {
            std::os::unix::fs::symlink(s(1), abs(s(0)))?;
            Value::Null
        }
        "chmod" => {
            let files_mode = a.get(3).and_then(Value::as_u64).map(|m| m as u32);
            to(&fm.chmod(&strings(&a[0]), n(1) as u32, a[2].as_bool().unwrap_or(false), files_mode, &control)?)
        }
        "trash" => to(&fm.trash(&strings(&a[0]), &control)?),
        "trashList" => {
            fm.drain_sizes(&control)?;
            to(&fm.trash_list()?)
        }
        "restore" => {
            let id = fm.trash_list()?.into_iter().find(|e| e.name == s(0)).map_or_else(|| "nope".to_owned(), |e| e.id);
            to(&fm.restore(&[id])?)
        }
        "restoreBad" => to(&fm.restore(&[s(0).to_owned()])?),
        "purge" => {
            let mut ids: Vec<String> = fm.trash_list()?.into_iter().filter(|e| e.name == s(0)).map(|e| e.id).take(1).collect();
            ids.push("junk".into());
            json!({ "purged": fm.purge(Some(&ids), &control)? })
        }
        "purgeAll" => json!({ "purged": fm.purge(None, &control)? }),
        "incoming" => {
            for chunk in a[1].as_array().into_iter().flatten() {
                let data = text(&chunk[1]).as_bytes();
                fm.write_incoming(s(0), chunk[0].as_u64().unwrap_or(0), data.len() as u64, &mut &data[..])?;
            }
            Value::Null
        }
        "incomingBad" => {
            let offset = a[1].as_u64().unwrap_or(u64::MAX);
            fm.write_incoming(s(0), offset, n(2), &mut s(3).as_bytes())?;
            Value::Null
        }
        "commit" => to(&fm.commit_incoming(s(0), s(1), n(2), token(&abs(s(1)), &a[3]).as_deref())?),
        "abort" => {
            fm.abort_incoming(s(0))?;
            Value::Null
        }
        "import" => {
            let _ = std::fs::remove_file(&source);
            std::fs::write(&source, s(0))?;
            std::fs::set_permissions(&source, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
            let input = ImportInput {
                source_path: source.to_str().expect("utf8").to_owned(),
                dir: s(1).to_owned(),
                name: s(2).to_owned(),
                relative_dir: a[3].as_str().map(str::to_owned),
                on_conflict: conflict(&a[4]),
                consume: a[5].as_bool().unwrap_or(false),
            };
            let result = fm.import_file(&input);
            let _ = std::fs::remove_file(&source);
            let (entry, skipped) = result?;
            let mut value = to(&entry);
            if skipped {
                value["skipped"] = json!(true);
            }
            value
        }
        "replaceFile" => {
            let _ = std::fs::remove_file(&source);
            std::fs::write(&source, s(0))?;
            let base = token(&abs(s(1)), &a[2]).unwrap_or_default();
            let result = fm.replace_file(source.to_str().expect("utf8"), s(1), &base, false);
            let _ = std::fs::remove_file(&source);
            to(&result?)
        }
        "publishDir" => {
            let stage = abs(s(0)).join(".gora-stage");
            std::fs::create_dir_all(&stage)?;
            std::fs::write(stage.join("in"), "i")?;
            let result = fm.publish_directory(s(0), stage.to_str().expect("utf8"), s(1));
            let _ = std::fs::remove_dir_all(&stage);
            to(&result?)
        }
        other => panic!("unknown op {other}"),
    })
}

mod erased {
    pub trait Json {
        fn json(&self) -> serde_json::Value;
    }
    impl<T: serde::Serialize> Json for T {
        fn json(&self) -> serde_json::Value {
            serde_json::to_value(self).expect("json")
        }
    }
}

/// The same listing `snapshotOf` of the script makes.
fn snapshot_of(root: &Path) -> Vec<String> {
    fn masked(root: &Path, shown: String) -> String {
        let mut shown = shown;
        if let Some(rest) = shown.strip_prefix(".gora-trash/") {
            let (id, tail) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
            if id.len() == 36 {
                let meta = std::fs::read(root.join(".gora-trash").join(id).join("meta.json")).ok();
                let meta: Option<Value> = meta.and_then(|m| serde_json::from_slice(&m).ok());
                let name = meta.map_or_else(|| "<?>".to_owned(), |m| format!("<{}:{}:{}>", text(&m["originalPath"]), text(&m["kind"]), m["size"]));
                shown = format!(".gora-trash/{name}{tail}");
            }
        }
        if let Some((head, last)) = shown.rsplit_once('/')
            && let Some((at, sha)) = last.split_once('-')
            && (10..=16).contains(&at.len())
            && at.bytes().all(|b| b.is_ascii_digit())
            && sha.len() == 64
        {
            return format!("{head}/<t>-{sha}");
        }
        shown
    }
    fn walk(root: &Path, dir: &Path, rel: &str, out: &mut Vec<String>) {
        use std::os::unix::fs::MetadataExt;
        for name in std::fs::read_dir(dir).expect("readdir").map(|e| e.expect("entry").file_name()) {
            let name = name.to_string_lossy().into_owned();
            let path = dir.join(&name);
            let s = std::fs::symlink_metadata(&path).expect("lstat");
            let below = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let shown = masked(root, below.clone());
            if s.file_type().is_symlink() {
                out.push(format!("{shown} -> {}", std::fs::read_link(&path).expect("readlink").display()));
            } else if s.is_dir() {
                out.push(format!("{shown}/ {:o}", s.mode() & 0o7777));
                walk(root, &path, &below, out);
            } else if name == "meta.json" {
                let mut content = std::fs::read_to_string(&path).expect("meta");
                if let Some(at) = content.find("\"deletedAt\":") {
                    let from = at + 12;
                    let len = content[from..].find(|c: char| !c.is_ascii_digit()).unwrap_or(0);
                    content.replace_range(from..from + len, "0");
                }
                out.push(format!("{shown} {:o} {content}", s.mode() & 0o7777));
            } else {
                let data = std::fs::read(&path).expect("read");
                out.push(format!("{shown} {:o} {} {}", s.mode() & 0o7777, s.nlink(), gora_files::hash::hex(&Sha1::digest(&data))));
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, "", &mut out);
    out.sort();
    out
}

fn sorted_lines(value: &Value) -> Vec<String> {
    let mut lines = strings(value);
    lines.sort();
    lines
}

/// Arrays whose order is the locale's in the script.
fn by_text(value: Value) -> Value {
    match value {
        Value::Array(mut a) => {
            a.sort_by_key(Value::to_string);
            Value::Array(a)
        }
        other => other,
    }
}

#[test]
fn file_manager_session() {
    let Some(g) = golden("session.json") else { return };
    let messages = Messages::load();
    let mut diffs = Diffs::default();
    let dir = temp();
    let root = dir.path().join("fm");
    std::fs::create_dir_all(root.join("library")).expect("mkdir");
    std::fs::create_dir_all(root.join("workspaces")).expect("mkdir");
    let seen = Arc::new(Seen::default());
    let fm = manager(&root, &["library", "workspaces"], seen.clone());
    for (i, step) in g["ops"].as_array().expect("ops").iter().enumerate() {
        let step = step.as_array().expect("op");
        let (op, args) = (text(&step[0]), &step[1..]);
        seen.changes.lock().expect("lock").clear();
        seen.moves.lock().expect("lock").clear();
        let result = run_op(&fm, &root, op, args);
        let ts = &g["outcomes"][i];
        let what = format!("#{i} {op} {}", serde_json::to_string(args).expect("json").chars().take(120).collect::<String>());
        let mut rust = match result {
            Ok(value) => {
                let value = clear(value);
                json!({ "ok": if op == "trashList" { by_text(value) } else { value } })
            }
            Err(error) => json!({ "error": code(&error), "message": messages.of(&error) }),
        };
        rust["changes"] = json!(*seen.changes.lock().expect("lock"));
        rust["moves"] = json!(*seen.moves.lock().expect("lock"));
        let mut ts = ts.clone();
        if op == "trashList" {
            ts["ok"] = by_text(ts["ok"].take());
        }
        diffs.eq(what, &rust, &ts);
    }
    diffs.eq("tree after the session", &json!(snapshot_of(&root)), &json!(sorted_lines(&g["snapshot"])));
    diffs.done("file manager session");
}

// ------------------------------------------------------------------ ZIP

fn entries_json(path: &Path) -> Result<Value, Error> {
    Ok(Value::Array(
        read_directory(path, ZipLimits::default())?
            .into_iter()
            .map(|e| {
                json!({ "name": e.name, "method": e.method, "crc": e.crc, "compressedSize": e.compressed_size, "size": e.size,
                    "localHeaderOffset": e.local_header_offset, "mtimeMs": e.mtime_ms, "directory": e.directory, "symlink": e.symlink,
                    "encrypted": e.encrypted, "mode": e.mode })
            })
            .collect(),
    ))
}

fn wait(jobs: &FileJobs, id: &str) -> gora_jobs::archive::FileJob {
    loop {
        let job = jobs.get(id).expect("job");
        if job.state != JobState::Running {
            return job;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn jobs_over(root: &Path, limits: JobLimits) -> (Arc<Manager>, FileJobs) {
    let fm = Arc::new(manager(root, &["library"], Arc::default()));
    (fm.clone(), FileJobs::new(fm, limits, DiskGate::new(2)))
}

#[test]
fn zip_reading_and_extraction() {
    let Some(g) = golden("zips.json") else { return };
    let messages = Messages::load();
    let mut diffs = Diffs::default();
    let archive_name = messages.render("srvFiles.archiveName", &[]);
    for (name, case) in g.as_object().expect("object") {
        let dir = temp();
        let root = dir.path().join("x");
        std::fs::create_dir_all(root.join("library")).expect("mkdir");
        let from = if name == "stored.zip" || name == "text.zip" { format!("{GOLDEN}/{name}") } else { format!("{GOLDEN}/zips/{name}") };
        let archive = root.join("library").join(name);
        std::fs::write(&archive, std::fs::read(from).expect("zip")).expect("write");
        let directory = match entries_json(&archive) {
            Ok(entries) => json!({ "entries": entries }),
            Err(error) => json!({ "error": messages.of(&error) }),
        };
        diffs.eq(format!("{name} directory"), &directory, &case["directory"]);
        let (_, jobs) = jobs_over(&root, JobLimits { free_bytes: Some(100 << 30), ..JobLimits::default() });
        let run = |access: JobAccess| -> Value {
            match jobs.extract(&format!("library/{name}"), None, access, &archive_name) {
                Ok(started) => {
                    let job = wait(&jobs, &started.id);
                    let error = job.error.map(|e| messages.render(e.key, &e.params));
                    let result = job.result.map(|entry| clear(serde_json::to_value(entry).expect("json")));
                    json!({ "state": job.state, "files": job.files, "skipped": job.skipped, "total": job.total, "error": error, "result": result })
                }
                Err(error) => json!({ "thrown": messages.of(&error) }),
            }
        };
        diffs.eq(format!("{name} extract"), &run(JobAccess::default()), &case["first"]);
        if name == "onetop.zip" {
            diffs.eq(format!("{name} extract again"), &run(JobAccess::default()), &case["second"]);
        }
        if name == "onetop.zip" || name == "hostile.zip" {
            let may_write: gora_jobs::archive::Allows = Arc::new(|abs: &str| !abs.contains("/.git") && !abs.ends_with("/a"));
            let mut out = run(JobAccess { may_write: Some(may_write), ..JobAccess::default() });
            out.as_object_mut().expect("object").remove("total");
            diffs.eq(format!("{name} restricted"), &out, &case["access"]);
        }
        let tree: Vec<String> = snapshot_of(&root.join("library")).into_iter().filter(|l| !l.starts_with(name.as_str())).collect();
        diffs.eq(format!("{name} tree"), &json!(tree), &json!(sorted_lines(&case["snapshot"])));
    }
    diffs.done("zip extraction");
}

fn walk_items(abs: PathBuf, name: String, out: &mut Vec<(PathBuf, String)>) {
    out.push((abs.clone(), name.clone()));
    if abs.is_dir() {
        for child in gora_files::stat::read_dir_sorted(&abs).expect("readdir") {
            let child = child.name.to_string_lossy().into_owned();
            walk_items(abs.join(&child), format!("{name}/{child}"), out);
        }
    }
}

fn zip_of(tree: &Path, top: &str) -> Vec<u8> {
    let mut items = Vec::new();
    walk_items(tree.to_owned(), top.to_owned(), &mut items);
    let mut zip = ZipWriter::new(Vec::new(), 6);
    for (abs, name) in items {
        let info = gora_files::stat::lstat(&abs).expect("lstat");
        if info.is_dir() {
            zip.add_directory(&name, info.mtime.ms()).expect("dir");
        } else {
            let mut source = std::fs::File::open(&abs).expect("open");
            zip.add_file(&name, &mut source, info.size as u64, info.mtime.ms(), info.mode & 0o777, &mut |_| Ok(())).expect("file");
        }
    }
    zip.finish().expect("finish")
}

#[test]
fn zip_writing() {
    let Ok(stored) = std::fs::read(format!("{GOLDEN}/stored.zip")) else { return };
    let mut diffs = Diffs::default();
    let ours = zip_of(Path::new("/golden/jobs/ziptree/stored"), "stored");
    let first = ours.iter().zip(&stored).position(|(a, b)| a != b);
    diffs.eq("stored archive bytes", &json!([ours.len(), first]), &json!([stored.len(), null]));
    let dir = temp();
    let path = dir.path().join("t.zip");
    let text_zip = zip_of(Path::new("/golden/jobs/ziptree/Папка"), "Папка");
    std::fs::write(&path, &text_zip).expect("write");
    let strip = |v: Value| -> Value {
        Value::Array(v.as_array().into_iter().flatten().map(|e| {
            let mut e = e.clone();
            let o = e.as_object_mut().expect("entry");
            o.remove("compressedSize");
            o.remove("localHeaderOffset");
            e
        }).collect())
    };
    let ts = entries_json(Path::new("/golden/jobs/text.zip")).expect("ts zip");
    diffs.eq("deflated archive entries", &strip(entries_json(&path).expect("ours")), &strip(ts));
    println!("deflated archive size: rust {} ts {}", text_zip.len(), std::fs::metadata(format!("{GOLDEN}/text.zip")).expect("meta").len());
    for entry in read_directory(&path, ZipLimits::default()).expect("entries").iter().filter(|e| !e.directory) {
        let mut out = Vec::new();
        gora_jobs::zip::open_entry(&path, entry).expect("open").copy_to(&mut out, &mut |_| Ok(())).expect("unpack");
        let original = std::fs::read(Path::new("/golden/jobs/ziptree").join(&entry.name)).expect("original");
        diffs.eq(format!("content of {}", entry.name), &json!(out == original), &json!(true));
    }
    diffs.done("zip writing");
}

#[test]
fn compression_and_du() {
    let Some(g) = golden("compress.json") else { return };
    let messages = Messages::load();
    let mut diffs = Diffs::default();
    let archive_name = messages.render("srvFiles.archiveName", &[]);
    let dir = temp();
    let root = dir.path().join("cz");
    for (path, content) in [("library/sel/a.txt", "a".repeat(9000)), ("library/sel/.env", "secret".into()), ("library/sel/k.db", "x".into()), ("library/sel/.hidden", "h".into()), ("library/sel/s/b.png", "png".into()), ("library/other/sel/c", "c".into()), ("library/one.tar.gz", "g".into())] {
        let path = root.join(path);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(path, content).expect("write");
    }
    std::os::unix::fs::symlink("/etc", root.join("library/sel/etc")).expect("symlink");
    let (_, jobs) = jobs_over(&root, JobLimits::default());
    for (i, case) in g["compressions"].as_array().expect("array").iter().enumerate() {
        let input = &case["input"];
        let deny = text(&case["deny"]).to_owned();
        let may_read = (!deny.is_empty()).then(|| -> gora_jobs::archive::Allows { Arc::new(move |abs: &str| !abs.ends_with(&format!("/{deny}"))) });
        let started = jobs.compress(&strings(&input["paths"]), input["dir"].as_str(), input["name"].as_str(), JobAccess { may_read, may_write: None }, &archive_name);
        let rust = match started {
            Ok(started) => {
                let job = wait(&jobs, &started.id);
                let entries = job.result.as_ref().map(|r| {
                    let all = entries_json(&root.join(&r.path)).expect("entries");
                    Value::Array(all.as_array().into_iter().flatten().map(|e| json!({ "name": e["name"], "size": e["size"], "crc": e["crc"], "method": e["method"], "mode": e["mode"], "directory": e["directory"] })).collect())
                });
                let mut out = json!({ "input": input, "deny": case["deny"], "state": job.state, "files": job.files, "skipped": job.skipped, "total": job.total, "done": job.done, "title": job.title, "target": job.target, "entries": entries });
                if let Some(result) = job.result {
                    out["name"] = json!(result.name);
                    out["path"] = json!(result.path);
                }
                out
            }
            Err(error) => json!({ "input": input, "deny": case["deny"], "thrown": messages.of(&error) }),
        };
        diffs.eq(format!("compress {i} {input}"), &rust, case);
    }
    for (i, path) in ["library/sel", "library/one.tar.gz", "library/other"].iter().enumerate() {
        let mut size = jobs.du(path, false).expect("du");
        while size.state != gora_jobs::archive::SizeState::Done {
            std::thread::sleep(Duration::from_millis(5));
            size = jobs.du(path, false).expect("du");
        }
        let mut expected = g["du"][i].clone();
        if *path == "library/other" {
            // it holds an archive made above, and the two deflate implementations give different lengths
            expected["size"] = json!(size.size);
        }
        diffs.eq(format!("du {path}"), &json!({ "path": size.path, "state": size.state, "size": size.size, "files": size.files, "dirs": size.dirs }), &expected);
    }
    diffs.done("compression and du");
}

#[test]
fn content_search() {
    let Some(g) = golden("search.json") else { return };
    let messages = Messages::load();
    let mut diffs = Diffs::default();
    let fm = manager(&Path::new(GOLDEN).join("search"), &["library", "workspaces"], Arc::default());
    let options = search::SearchOptions {
        ignored_directory_names: vec!["node_modules".into()],
        tools: vec![(search::Tool::Grep, "/usr/bin/grep".into())],
        ..Default::default()
    };
    for case in g.as_array().expect("array") {
        let q = &case["q"];
        let input: search::ContentQuery = serde_json::from_value(q.clone()).expect("query");
        let rust = match search::search_content(&fm, &options, &input, &Control::new()) {
            Ok(mut r) => {
                r.files.sort_by(|a, b| gora_files::jsutil::utf16_cmp(&a.path, &b.path));
                json!({ "q": q, "truncated": r.truncated, "files": r.files })
            }
            Err(error) => json!({ "q": q, "error": messages.of(&error) }),
        };
        diffs.eq(format!("search {q}"), &rust, case);
    }
    diffs.done("content search");
}
