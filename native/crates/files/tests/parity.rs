//! Compares with dumps of the original TypeScript made by its own code (`golden.ts`, in /golden/files).
//! Each test is skipped with a message when the dumps are absent.
use gora_files::catalog::{Catalog, HitKind, NameCatalog, NameQuery};
use gora_files::drive::{Drive, DriveError, DriveOptions, ListInput, SearchInput, compare_names, file_category, file_version, folder_count, mime_from_name, permission_string};
use gora_files::index::{Committer, IndexOptions, Limit, Observer, SharedFileIndex, SharedRoot, Store, read_version_shared, reconcile_shared};
use gora_files::jsutil::{extname, js_trim};
use gora_files::purge::Purge;
use gora_files::record::{Error, SharedFileChange};
use gora_files::rules::{self, PathIgnore, SHARED_FILES_IGNORED_DIRECTORIES as IGNORED};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, mpsc};
use std::time::Duration;

/// Where `golden.ts` wrote; another folder when `GORA_FILES_GOLDEN` names one.
static GOLDEN: LazyLock<String> = LazyLock::new(|| std::env::var("GORA_FILES_GOLDEN").unwrap_or_else(|_| "/golden/files".into()));

fn golden(name: &str) -> Option<Value> {
    let path = format!("{}/{name}", *GOLDEN);
    match std::fs::read(&path) {
        Ok(bytes) => Some(serde_json::from_slice(&bytes).expect("golden JSON")),
        Err(_) => {
            eprintln!("skipped: {path} is absent");
            None
        }
    }
}

fn list(value: &Value) -> &Vec<Value> {
    value.as_array().expect("array")
}

fn text(value: &Value) -> &str {
    value.as_str().expect("string")
}

/// Collects differences so one run reports all of them.
#[derive(Default)]
struct Diff {
    compared: usize,
    failed: usize,
    shown: Vec<String>,
}

impl Diff {
    fn check(&mut self, what: impl FnOnce() -> String, ours: &Value, theirs: &Value) {
        self.compared += 1;
        if ours != theirs {
            self.failed += 1;
            if self.shown.len() < 12 {
                let cut = |v: &Value| v.to_string().chars().take(400).collect::<String>();
                // For long lists show where they part, not their equal beginnings.
                if let (Some(a), Some(b)) = (ours.as_array(), theirs.as_array())
                    && a.len() + b.len() > 8
                {
                    let at = a.iter().zip(b).position(|(x, y)| x != y).unwrap_or(a.len().min(b.len()));
                    let near = |v: &[Value]| cut(&json!(v.iter().skip(at).take(3).collect::<Vec<_>>()));
                    self.shown.push(format!("{}: lengths {} and {}, first difference at {at}\n   rust: {}\n   ts:   {}", what(), a.len(), b.len(), near(a), near(b)));
                    return;
                }
                self.shown.push(format!("{}\n   rust: {}\n   ts:   {}", what(), cut(ours), cut(theirs)));
            }
        }
    }

    fn finish(self, name: &str) {
        eprintln!("parity {name}: {} compared, {} differ", self.compared, self.failed);
        assert!(self.failed == 0, "{}", self.shown.join("\n"));
    }
}

#[test]
fn pure_functions() {
    let Some(g) = golden("pure.json") else { return };
    let mut d = Diff::default();
    for case in list(&g["ordinary"]) {
        let path = text(&case[0]);
        d.check(|| format!("ordinary {path:?}"), &json!(rules::is_ordinary_shared_path(path)), &case[1]);
    }
    let patterns: Vec<&str> = list(&g["patterns"]).iter().map(text).collect();
    let ignore = PathIgnore::new(&patterns);
    let names = IGNORED.iter().map(|s| (*s).to_owned()).collect();
    for case in list(&g["ignores"]) {
        let (root, path) = (text(&case[0]), text(&case[1]));
        let ours = json!([
            root,
            path,
            ignore.directory(root, path),
            ignore.file(root, path),
            rules::is_ignored_index_path(root, path, &names, &ignore),
            rules::is_ignored_index_directory(root, path, &names, &ignore)
        ]);
        d.check(|| format!("ignore {root} {path:?}"), &ours, case);
    }
    let strings = |v: &Value| list(v).iter().map(|s| text(s).to_owned()).collect::<Vec<_>>();
    for case in list(&g["signatures"]) {
        let ours = rules::path_ignore_signature(&strings(&case["names"]), &strings(&case["patterns"]));
        d.check(|| "signature".into(), &json!(ours), &case["signature"]);
    }
    for case in list(&g["env"]) {
        d.check(|| format!("env {}", case[0]), &json!(rules::shared_files_ignored_paths(case[0].as_str())), &case[1]);
    }
    let mut ours: Vec<&str> = list(&g["unsorted"]).iter().map(text).collect();
    ours.sort_by(|a, b| compare_names(a, b));
    let theirs = list(&g["sorted"]);
    for (i, name) in ours.iter().enumerate() {
        d.check(|| format!("collator position {i}"), &json!(name), &theirs[i]);
    }
    for (i, tie) in list(&g["ties"]).iter().enumerate() {
        let (a, b) = (text(&theirs[i]), text(&theirs[i + 1]));
        d.check(|| format!("collator tie {a:?} {b:?}"), &json!(i32::from(compare_names(a, b).is_eq())), tie);
    }
    for case in list(&g["lower"]) {
        let s = text(&case[0]);
        d.check(|| format!("lower {s:?}"), &json!(s.to_lowercase()), &case[1]);
    }
    for case in list(&g["trims"]) {
        d.check(|| format!("trim {}", case[0]), &json!(js_trim(text(&case[0]))), &case[1]);
    }
    for case in list(&g["kinds"]) {
        let name = text(&case[0]);
        let ours = json!([name, mime_from_name(name), file_category(name, false), extname(name)]);
        d.check(|| format!("kind {name:?}"), &ours, case);
    }
    for (mode, expected) in list(&g["modes"]).iter().enumerate() {
        d.check(|| format!("mode {mode:o}"), &json!(permission_string(mode as u32)), expected);
    }
    for case in list(&g["versions"]) {
        let ours = file_version(case[0].as_i64().unwrap(), case[1].as_f64().unwrap());
        d.check(|| format!("version {case}"), &json!(ours), &case[2]);
    }
    d.finish("pure");
}

// ---- scenario -----------------------------------------------------------------

fn apply(base: &str, op: &Value) {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    let at = |root: &str, path: &str| PathBuf::from(format!("{base}/{root}/{}", path.trim_start_matches('/')));
    let field = |key: &str| op[key].as_str().unwrap_or_default();
    let target = || at(field("root"), field("path"));
    let _ = (|| -> std::io::Result<()> {
        match text(&op["op"]) {
            "write" => {
                fs::create_dir_all(target().parent().unwrap())?;
                fs::write(target(), field("data"))?;
            }
            "replace" => {
                let tmp = PathBuf::from(format!("{}.tmp~", target().display()));
                fs::write(&tmp, field("data"))?;
                fs::rename(&tmp, target())?;
            }
            "rename" => {
                let to = at(field("toRoot"), field("to"));
                fs::create_dir_all(to.parent().unwrap())?;
                fs::rename(target(), to)?;
            }
            // Node's rmSync tries rmdir first, which removes an empty folder even without read permission.
            "remove" => {
                if !fs::symlink_metadata(target())?.is_dir() {
                    fs::remove_file(target())?
                } else if fs::remove_dir(target()).is_err() {
                    fs::remove_dir_all(target())?
                }
            }
            "link" => fs::hard_link(target(), at(field("root"), field("to")))?,
            "symlink" => std::os::unix::fs::symlink(field("target"), target())?,
            "mkdir" => fs::create_dir_all(target())?,
            "touch" => {
                use rustix::fs::{AtFlags, CWD, Timespec, Timestamps, utimensat};
                let time = Timespec { tv_sec: 1_700_000_000, tv_nsec: 0 };
                utimensat(CWD, target(), &Timestamps { last_access: time, last_modification: time }, AtFlags::empty())?;
            }
            "chmod" => fs::set_permissions(target(), fs::Permissions::from_mode(op["mode"].as_u64().unwrap() as u32))?,
            _ => {}
        }
        Ok(())
    })();
}

struct Notes(Arc<Mutex<Vec<Value>>>, usize);

impl Observer for Notes {
    fn unreadable(&mut self, path: &str, _code: &str) {
        self.0.lock().unwrap().push(json!(["unreadable", &path[self.1..]]));
    }
    fn limit(&mut self, limit: &Limit) {
        self.0.lock().unwrap().push(json!([limit.kind.as_str(), &limit.path[self.1..]]));
    }
}

fn error_code(error: &Error) -> String {
    match error {
        Error::Shared { code, .. } => code.as_str().into(),
        Error::Io(error) => gora_files::stat::code(error).to_string(),
        other => other.to_string(),
    }
}

#[test]
fn scenarios() {
    let Some(g) = golden("scenario.json") else { return };
    let mut d = Diff::default();
    for (run, case) in list(&g).iter().enumerate() {
        let base = format!("/tmp/gora-files-scn-{}-{run}", std::process::id());
        let _ = std::fs::remove_dir_all(&base);
        let roots: Vec<SharedRoot> =
            ["workspaces", "library"].iter().map(|id| SharedRoot { id: (*id).into(), path: format!("{base}/{id}"), writable: true }).collect();
        for root in &roots {
            std::fs::create_dir_all(&root.path).unwrap();
        }
        let batches: Arc<Mutex<Vec<Vec<SharedFileChange>>>> = Arc::default();
        let notes: Arc<Mutex<Vec<Value>>> = Arc::default();
        let sink = batches.clone();
        let mut options = IndexOptions {
            roots,
            ignored_directory_names: IGNORED.iter().map(|s| (*s).to_owned()).collect(),
            ignored_paths: rules::shared_files_ignored_paths(None),
            sink: Box::new(move |changes: &[SharedFileChange]| {
                sink.lock().unwrap().push(changes.to_vec());
                Ok(())
            }),
            observer: Box::new(Notes(notes.clone(), base.len())),
            ..IndexOptions::default()
        };
        if let Some(limit) = case["limits"]["maxDirectoryEntries"].as_u64() {
            options.max_directory_entries = limit as usize;
            options.max_depth = case["limits"]["maxDepth"].as_u64().unwrap() as usize;
            options.max_scanned_files = case["limits"]["maxScannedFiles"].as_u64().unwrap() as usize;
        }
        let mut index = SharedFileIndex::new(options, Store::in_memory().unwrap()).unwrap();
        let mut ids: HashMap<String, usize> = HashMap::new();
        let mut number = |id: &str| {
            let next = ids.len();
            *ids.entry(id.to_owned()).or_insert(next)
        };
        for (at, step) in list(&case["steps"]).iter().enumerate() {
            for op in list(&step["ops"]) {
                std::thread::sleep(std::time::Duration::from_millis(12));
                apply(&base, op);
            }
            if step["skip"].as_bool() == Some(true) {
                continue;
            }
            batches.lock().unwrap().clear();
            notes.lock().unwrap().clear();
            let result = match step["scopes"].as_array() {
                Some(scopes) => {
                    let scopes: Vec<(&str, &str)> = scopes.iter().map(|s| (text(&s["rootId"]), text(&s["relativePath"]))).collect();
                    index.refresh(&scopes)
                }
                None => index.reconcile_quiet(),
            };
            let changes: Vec<Value> = batches
                .lock()
                .unwrap()
                .iter()
                .map(|batch| {
                    Value::Array(
                        batch
                            .iter()
                            .map(|c| {
                                let before = c.before.as_ref().map(|b| json!([b.root_id, b.relative_path, b.state]));
                                json!([c.kind, number(&c.after.id), before, [c.after.root_id, c.after.relative_path, c.after.state, c.after.size, c.after.sha256]])
                            })
                            .collect(),
                    )
                })
                .collect();
            let records: Vec<Value> = index
                .page(0, 100_000, None)
                .unwrap()
                .records
                .iter()
                .map(|r| json!([number(&r.id), r.root_id, r.relative_path, r.state, r.size, r.sha256]))
                .collect();
            let label = |what: &str| format!("run {run} step {at} {what} scopes {} ops {}", step["scopes"], step["ops"]);
            d.check(|| label("error"), &json!(result.err().map(|e| error_code(&e))), &step["error"]);
            d.check(|| label("changes"), &Value::Array(changes), &step["changes"]);
            d.check(|| label("records"), &Value::Array(records), &step["records"]);
            d.check(|| label("limited"), &Value::Array(notes.lock().unwrap().clone()), &step["limited"]);
            if d.failed > 0 {
                break;
            }
        }
        drop(index);
        let _ = std::fs::remove_dir_all(&base);
        if d.failed > 0 {
            break;
        }
    }
    d.finish("scenarios");
}

// ---- the database both sides use ------------------------------------------------

fn scratch(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("gora-files-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&path);
    std::fs::create_dir_all(&path).unwrap();
    path
}

fn copy_db(from: &str, to: &Path) -> PathBuf {
    let target = to.join(gora_files::index::DB_FILE);
    std::fs::copy(from, &target).unwrap();
    let _ = std::fs::copy(format!("{from}-wal"), to.join(format!("{}-wal", gora_files::index::DB_FILE)));
    target
}

fn takeover_roots() -> Vec<SharedRoot> {
    ["workspaces", "library"]
        .iter()
        .map(|id| SharedRoot { id: (*id).into(), path: format!("{}/takeover/files/{id}", *GOLDEN), writable: true })
        .collect()
}

fn dump(database: &Path) -> Value {
    let conn = rusqlite::Connection::open(database).unwrap();
    let rows = |sql: &str| -> Value {
        let mut statement = conn.prepare(sql).unwrap();
        let names: Vec<String> = statement.column_names().iter().map(|s| (*s).to_owned()).collect();
        let found = statement
            .query_map([], |row| {
                let mut object = serde_json::Map::new();
                for (i, name) in names.iter().enumerate() {
                    use rusqlite::types::ValueRef;
                    let value = match row.get_ref(i)? {
                        ValueRef::Null => Value::Null,
                        ValueRef::Integer(n) => json!(n),
                        ValueRef::Real(n) => json!(n),
                        ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
                        ValueRef::Blob(_) => json!("blob"),
                    };
                    object.insert(name.clone(), value);
                }
                Ok(Value::Object(object))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        Value::Array(found)
    };
    json!({
        "files": rows("SELECT rowid AS rowid, id, root_id, relative_path, state, identity, size, sha256, version, stat_token FROM shared_files ORDER BY rowid"),
        "dirs": rows("SELECT root_id, relative_path FROM shared_dirs ORDER BY root_id, relative_path"),
        "meta": rows("SELECT key, value FROM shared_files_meta ORDER BY key"),
        "schema": rows("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name"),
    })
}

fn query<'a>(input: &'a Value) -> NameQuery<'a> {
    NameQuery {
        needle: text(&input["needle"]),
        root_id: input["rootId"].as_str(),
        prefix: input["prefix"].as_str(),
        kind: input["kind"].as_str().map(|k| if k == "dir" { HitKind::Dir } else { HitKind::File }),
        min_size: input["minSize"].as_i64(),
        max_size: input["maxSize"].as_i64(),
        limit: input["limit"].as_i64().unwrap(),
    }
}

#[test]
fn takes_over_the_database_the_typescript_wrote() {
    let Some(g) = golden("takeover.json") else { return };
    // Every ts.sh run chowns /golden, which gives every file a new ctime: then the dump no longer describes the tree.
    for record in list(&g["records"]).iter().filter(|r| r["state"] == "present") {
        let path = format!("{}/takeover/files/{}/{}", *GOLDEN, text(&record["rootId"]), text(&record["relativePath"]));
        let now = gora_files::stat::lstat(&path).map(|s| s.stat_token()).unwrap_or_default();
        if now != text(&record["statToken"]) {
            eprintln!("skipped: stale dump, {path} changed after it: run `ts.sh golden.ts drive takeover` right before this test");
            return;
        }
    }
    let mut d = Diff::default();
    let home = scratch("takeover");
    let database = copy_db(&format!("{}/takeover/profile/data/shared-files-index.db", *GOLDEN), &home);
    let changes: Arc<Mutex<Vec<SharedFileChange>>> = Arc::default();
    let sink = changes.clone();
    let mut index = SharedFileIndex::new(
        IndexOptions {
            roots: takeover_roots(),
            ignored_directory_names: IGNORED.iter().map(|s| (*s).to_owned()).collect(),
            ignored_paths: rules::shared_files_ignored_paths(None),
            sink: Box::new(move |found: &[SharedFileChange]| {
                sink.lock().unwrap().extend_from_slice(found);
                Ok(())
            }),
            ..IndexOptions::default()
        },
        Store::open(&home).unwrap(),
    )
    .unwrap();
    let records = index.reconcile().unwrap();
    d.check(|| "changes after takeover".into(), &serde_json::to_value(&*changes.lock().unwrap()).unwrap(), &json!([]));
    let theirs = list(&g["records"]);
    d.check(|| "record count".into(), &json!(records.len()), &json!(theirs.len()));
    for (ours, theirs) in records.iter().zip(theirs) {
        d.check(|| format!("record {}", ours.relative_path), &serde_json::to_value(ours).unwrap(), theirs);
    }
    drop(index);
    let catalog = Catalog::open(&database).unwrap();
    assert!(catalog.ready());
    for search in list(&g["searches"]) {
        let hits = catalog.search_names(&query(&search["input"])).unwrap();
        d.check(|| format!("catalog {}", search["input"]), &serde_json::to_value(hits).unwrap(), &search["hits"]);
    }
    d.check(|| "totals".into(), &serde_json::to_value(catalog.totals().unwrap()).unwrap(), &g["totals"]);
    let ours = dump(&database);
    for key in ["files", "dirs", "meta", "schema"] {
        d.check(|| format!("database {key}"), &ours[key], &g["db"][key]);
    }
    // A database made from nothing has the same schema.
    let fresh = scratch("fresh");
    drop(Store::open(&fresh).unwrap());
    let made = dump(&fresh.join(gora_files::index::DB_FILE));
    d.check(|| "fresh schema".into(), &made["schema"], &g["db"]["schema"]);
    d.finish("takeover");
    let _ = std::fs::remove_dir_all(home);
    let _ = std::fs::remove_dir_all(fresh);
}

#[test]
fn purges_what_the_typescript_purges() {
    let Some(g) = golden("purge.json") else { return };
    let mut d = Diff::default();
    let home = scratch("purge");
    let database = copy_db(&format!("{}/takeover/purge-input.db", *GOLDEN), &home);
    let ignored_paths = rules::shared_files_ignored_paths(None);
    let mut index = SharedFileIndex::new(
        IndexOptions {
            roots: takeover_roots(),
            ignored_directory_names: IGNORED.iter().map(|s| (*s).to_owned()).collect(),
            ignored_paths: ignored_paths.clone(),
            ..IndexOptions::default()
        },
        Store::open(&home).unwrap(),
    )
    .unwrap();
    let load = index.load_stats();
    let logged = list(&g["logs"]).iter().map(text).find(|l| l.contains("below ignored")).unwrap_or_default();
    d.check(|| "ignored rows".into(), &json!(logged.split(' ').nth(1)), &json!(Some(load.ignored_rows.to_string())));
    index.reconcile_quiet().unwrap();
    drop(index);
    let mut purge = Purge::open(&database, IGNORED, &ignored_paths, load.forget_below).unwrap();
    while purge.step().unwrap().is_some() {}
    let ours = dump(&database);
    let files: Vec<Value> = list(&ours["files"]).iter().map(|r| json!([r["id"], r["relative_path"], r["state"]])).collect();
    d.check(|| "files after purge".into(), &Value::Array(files), &g["files"]);
    d.check(|| "dirs after purge".into(), &ours["dirs"], &g["dirs"]);
    d.check(|| "meta after purge".into(), &ours["meta"], &g["meta"]);
    d.finish("purge");
    let _ = std::fs::remove_dir_all(home);
}

// ---- the drive --------------------------------------------------------------------

fn drive(files_root: &str, roots: &[&str], catalog: Option<Arc<Catalog>>) -> Drive {
    Drive::new(DriveOptions {
        files_root: files_root.into(),
        roots: roots.iter().map(|s| (*s).to_owned()).collect(),
        ignored_directory_names: IGNORED.iter().map(|s| (*s).to_owned()).collect(),
        catalog: catalog.map(|c| c as Arc<dyn NameCatalog>),
        hidden_paths: None,
    })
}

/// The dumps carry only the code of an error (its message is translated by the caller).
fn outcome<T: serde::Serialize>(result: Result<T, DriveError>) -> Value {
    match result {
        Ok(value) => serde_json::to_value(value).unwrap(),
        Err(DriveError::Refused { code, .. }) => json!({ "error": code.as_str() }),
        Err(DriveError::Io(error)) => json!({ "error": gora_files::stat::code(&error) }),
        Err(DriveError::Catalog(message)) => json!({ "error": message }),
    }
}

fn without_message(value: &Value) -> Value {
    let mut value = value.clone();
    if value.get("error").is_some()
        && let Some(object) = value.as_object_mut()
    {
        object.remove("message");
    }
    value
}

fn compare_drive(d: &mut Diff, drive: &Drive, g: &Value, name: &str) {
    for case in g["lists"].as_array().into_iter().flatten() {
        let input: ListInput = serde_json::from_value(case["input"].clone()).unwrap();
        d.check(|| format!("{name} list {}", case["input"]), &outcome(drive.list(&input)), &without_message(&case["out"]));
    }
    for case in g["searches"].as_array().into_iter().flatten() {
        let input: SearchInput = serde_json::from_value(case["input"].clone()).unwrap();
        d.check(|| format!("{name} search {}", case["input"]), &outcome(drive.search(&input)), &without_message(&case["out"]));
    }
    for case in g["stats"].as_array().into_iter().flatten() {
        d.check(|| format!("{name} stat {}", case["path"]), &outcome(drive.stat(text(&case["path"]))), &without_message(&case["out"]));
    }
    for case in g["texts"].as_array().into_iter().flatten() {
        let path = text(&case["path"]);
        let ours = if case["note"].as_bool() == Some(true) {
            outcome(drive.read_note(path))
        } else {
            outcome(drive.read_text(path, case["max"].as_i64()))
        };
        d.check(|| format!("{name} text {path} {}", case["max"]), &ours, &without_message(&case["out"]));
    }
    for case in g["sizes"].as_array().into_iter().flatten() {
        let ours = outcome(drive.locate(text(&case["path"])).map(|(target, _)| {
            let count = folder_count(Path::new(&target.abs), &mut |_| true);
            json!([count.size, count.files, count.dirs])
        }));
        d.check(|| format!("{name} du {}", case["path"]), &ours, &without_message(&case["out"]));
    }
}

#[test]
fn drive_on_the_synthetic_tree() {
    let Some(g) = golden("drive.json") else { return };
    let files = format!("{}/drive/files", *GOLDEN);
    // The dump holds modes and change times; a later chown of /golden alters both.
    for case in list(&g["stats"]).iter().filter(|c| c["out"]["changedMs"].is_i64()) {
        let path = format!("{files}/{}", text(&case["path"]));
        let now = gora_files::stat::lstat(&path).map(|s| gora_files::jsutil::js_round(s.ctime.ms()) as i64).unwrap_or_default();
        if now != case["out"]["changedMs"].as_i64().unwrap_or_default() {
            eprintln!("skipped: stale dump, {path} changed after it: run `ts.sh golden.ts drive takeover` right before this test");
            return;
        }
    }
    let mut d = Diff::default();
    let roots = ["workspaces", "library"];
    compare_drive(&mut d, &drive(&files, &roots, None), &g, "walk");
    let home = scratch("drive");
    let database = copy_db(&format!("{}/drive/profile/data/shared-files-index.db", *GOLDEN), &home);
    let catalog = Arc::new(Catalog::open(&database).unwrap());
    assert!(catalog.ready());
    let with_catalog = drive(&files, &roots, Some(catalog));
    for case in list(&g["catalogSearches"]) {
        let input: SearchInput = serde_json::from_value(case["input"].clone()).unwrap();
        d.check(|| format!("catalog search {}", case["input"]), &outcome(with_catalog.search(&input)), &without_message(&case["out"]));
    }
    d.finish("drive");
    let _ = std::fs::remove_dir_all(home);
}

// ---- real data ------------------------------------------------------------------

#[test]
fn index_of_the_real_design_folder() {
    let Some(g) = golden("real-index.json") else { return };
    if !Path::new("/data/sample-design").is_dir() {
        eprintln!("skipped: /data/sample-design is absent");
        return;
    }
    let mut index = SharedFileIndex::new(
        IndexOptions {
            roots: vec![SharedRoot { id: "design".into(), path: "/data/sample-design".into(), writable: false }],
            ignored_directory_names: IGNORED.iter().map(|s| (*s).to_owned()).collect(),
            ignored_paths: rules::shared_files_ignored_paths(None),
            ..IndexOptions::default()
        },
        Store::in_memory().unwrap(),
    )
    .unwrap();
    let mut d = Diff::default();
    let records = index.reconcile().unwrap();
    let theirs = list(&g);
    d.check(|| "record count".into(), &json!(records.len()), &json!(theirs.len()));
    for (r, theirs) in records.iter().zip(theirs) {
        let ours = json!([r.root_id, r.relative_path, r.state, r.identity, r.size, r.sha256, r.version, r.stat_token]);
        d.check(|| format!("record {}", r.relative_path), &ours, theirs);
    }
    d.finish("real index");
}

#[test]
fn drive_on_real_folders() {
    let Some(g) = golden("real-drive.json") else { return };
    let mut d = Diff::default();
    if Path::new("/data/sample-design").is_dir() {
        compare_drive(&mut d, &drive("/data", &["sample-design"], None), &g["design"], "design");
    }
    if Path::new("/data/sample-code").is_dir() {
        compare_drive(&mut d, &drive("/data", &["sample-code"], None), &g["sample"], "sample");
    }
    d.finish("real drive");
}

// ---- beside a full pass ---------------------------------------------------------

const BESIDE: &str = "/golden/files-sync/beside.json";

/// Stops the walk once it has listed "slow".
#[derive(Clone)]
struct Held {
    armed: Arc<AtomicBool>,
    entered: mpsc::Sender<()>,
    release: Arc<Mutex<mpsc::Receiver<()>>>,
}

/// The retained copy of the fake committer in `golden-beside.ts`.
struct Keeping(AtomicUsize);

impl Committer for Keeping {
    fn commit(&self, root: &str, relative_path: &str, stage_name: &str, _expected_version: &str) -> gora_files::Result<Option<String>> {
        let target = Path::new(root).join(relative_path);
        let folder = target.parent().unwrap();
        let retained = format!("kept-{}-{}", self.0.fetch_add(1, Ordering::SeqCst), target.file_name().unwrap().to_string_lossy());
        std::fs::rename(&target, folder.join(&retained))?;
        std::fs::rename(folder.join(stage_name), &target)?;
        Ok(Some(retained))
    }
}

#[derive(Default)]
struct Numbers(HashMap<String, usize>);

impl Numbers {
    fn of(&mut self, id: &str) -> usize {
        let next = self.0.len();
        *self.0.entry(id.to_owned()).or_insert(next)
    }
    fn id(&self, number: &Value) -> String {
        self.0.iter().find(|(_, n)| Some(**n as u64) == number.as_u64()).map(|(id, _)| id.clone()).unwrap_or_default()
    }
}

fn state_of(index: &Mutex<SharedFileIndex>, changes: &Mutex<Vec<SharedFileChange>>, ids: &mut Numbers) -> Value {
    let changes: Vec<Value> = std::mem::take(&mut *changes.lock().unwrap())
        .iter()
        .map(|c| {
            let before = c.before.as_ref().map(|b| json!([b.root_id, b.relative_path, b.state.as_str()]));
            json!([c.kind, ids.of(&c.after.id), before, [c.after.root_id, c.after.relative_path, c.after.state.as_str(), c.after.size, c.after.sha256]])
        })
        .collect();
    let records: Vec<Value> = index
        .lock()
        .unwrap()
        .page(0, 100_000, None)
        .unwrap()
        .records
        .iter()
        .map(|r| json!([ids.of(&r.id), r.root_id, r.relative_path, r.state.as_str(), r.size, r.sha256]))
        .collect();
    json!({ "changes": changes, "records": records })
}

/// What a read or a save answered: the record and, for a read, the bytes.
type Answer = gora_files::Result<(gora_files::SharedFileRecord, Option<String>)>;

/// A read or a save on its own thread; `true` when it has to wait for the held pass.
fn call(
    pending: &mut Vec<(usize, mpsc::Receiver<Answer>)>,
    done: &mut Vec<(usize, Answer)>,
    at: usize,
    operation: impl FnOnce() -> Answer + Send + 'static,
) -> bool {
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || drop(sender.send(operation())));
    match receiver.recv_timeout(Duration::from_secs(2)) {
        Ok(result) => {
            done.push((at, result));
            false
        }
        Err(_) => {
            pending.push((at, receiver));
            true
        }
    }
}

#[test]
fn what_happens_beside_a_full_pass() {
    let Ok(bytes) = std::fs::read(BESIDE) else { return eprintln!("skipped: {BESIDE} is absent") };
    let golden: Value = serde_json::from_slice(&bytes).unwrap();
    let mut d = Diff::default();
    let mut reordered = 0;
    for (run, g) in list(&golden).iter().enumerate() {
        // On tmpfs, as the TypeScript side ran: a save's fsync on a busy disk would look like waiting for the pass.
        let memory = Path::new("/dev/shm");
        let base = if memory.is_dir() { memory.join(format!("gora-files-beside{run}-{}", std::process::id())) } else { scratch(&format!("beside{run}")) };
        let _ = std::fs::remove_dir_all(&base);
        let base = base.to_str().unwrap().to_owned();
        for dir in ["workspaces/slow", "library"] {
            std::fs::create_dir_all(format!("{base}/{dir}")).unwrap();
        }
        let ops = |name: &str| {
            for op in list(&g[name]) {
                std::thread::sleep(Duration::from_millis(12));
                apply(&base, op);
            }
        };
        let (entered, entering) = mpsc::channel();
        let (release, released) = mpsc::channel();
        let held = Held { armed: Arc::default(), entered, release: Arc::new(Mutex::new(released)) };
        let changes: Arc<Mutex<Vec<SharedFileChange>>> = Arc::default();
        let (sink, gate) = (changes.clone(), held.clone());
        let mut options = IndexOptions {
            roots: ["workspaces", "library"].iter().map(|id| SharedRoot { id: (*id).into(), path: format!("{base}/{id}"), writable: true }).collect(),
            sink: Box::new(move |found: &[SharedFileChange]| {
                sink.lock().unwrap().extend_from_slice(found);
                Ok(())
            }),
            on_directory: Some(Box::new(move |root, path| {
                if root == "workspaces" && path == "slow" && gate.armed.swap(false, Ordering::SeqCst) {
                    gate.entered.send(()).unwrap();
                    gate.release.lock().unwrap().recv().unwrap();
                }
            })),
            max_missing_records: g["cap"].as_u64().map_or(usize::MAX, |cap| cap as usize),
            ..IndexOptions::default()
        };
        if g["retaining"].as_bool() == Some(true) {
            options.committer = Box::new(Keeping(AtomicUsize::new(0)));
        }
        let index = Arc::new(Mutex::new(SharedFileIndex::new(options, Store::in_memory().unwrap()).unwrap()));
        let mut ids = Numbers::default();
        ops("setup");
        reconcile_shared(&index).unwrap();
        ops("second");
        reconcile_shared(&index).unwrap();
        d.check(|| format!("run {run} started"), &state_of(&index, &changes, &mut ids), &g["started"]);
        ops("before");

        held.armed.store(true, Ordering::SeqCst);
        let pass = {
            let index = index.clone();
            std::thread::spawn(move || reconcile_shared(&index))
        };
        entering.recv_timeout(Duration::from_secs(20)).unwrap();
        let (mut pending, mut done) = (Vec::new(), Vec::new());
        for (at, action) in list(&g["actions"]).iter().enumerate() {
            if let Some(op) = action.get("external") {
                std::thread::sleep(Duration::from_millis(12));
                apply(&base, op);
            } else if let Some(scopes) = action.get("refresh") {
                let scopes: Vec<(String, String)> =
                    list(scopes).iter().map(|s| (text(&s["rootId"]).to_owned(), text(&s["relativePath"]).to_owned())).collect();
                // The changes of a refresh number new records as they arrive, in both.
                index.lock().unwrap().refresh(&scopes).unwrap();
                for change in changes.lock().unwrap().iter() {
                    ids.of(&change.after.id);
                }
            } else {
                let number = |ids: &mut Numbers| {
                    for change in changes.lock().unwrap().iter() {
                        ids.of(&change.after.id);
                    }
                };
                number(&mut ids);
                let shared = index.clone();
                let waited = if let Some(read) = action.get("read") {
                    let id = ids.id(&read["id"]);
                    call(&mut pending, &mut done, at, move || {
                        let read = read_version_shared(&shared, &id)?;
                        Ok((read.record, Some(String::from_utf8_lossy(&read.data).into_owned())))
                    })
                } else {
                    let id = ids.id(&action["save"]["id"]);
                    let (stale, data) = (action["stale"].as_bool() == Some(true), text(&action["data"]).to_owned());
                    call(&mut pending, &mut done, at, move || {
                        let version = if stale { "0".repeat(64) } else { read_version_shared(&shared, &id)?.version };
                        let saved = shared.lock().unwrap().write_if_version(&id, &version, &mut data.as_bytes())?;
                        Ok((saved, None))
                    })
                };
                number(&mut ids);
                d.check(|| format!("run {run} action {at} waits"), &json!(waited), &action["waited"]);
            }
        }
        release.send(()).unwrap();
        pass.join().unwrap().unwrap();
        let waiting: Vec<usize> = pending.iter().map(|(at, _)| *at).collect();
        for (at, receiver) in pending {
            done.push((at, receiver.recv_timeout(Duration::from_secs(20)).unwrap()));
        }
        let merged = state_of(&index, &changes, &mut ids);
        d.check(|| format!("run {run} merged records"), &merged["records"], &g["merged"]["records"]);
        d.check(|| format!("run {run} merged changes"), &merged["changes"], &g["merged"]["changes"]);
        for (at, result) in done {
            let ours = match result {
                Ok((r, data)) => {
                    let record = json!({ "id": ids.of(&r.id), "path": r.relative_path, "state": r.state.as_str(), "sha256": r.sha256 });
                    match data {
                        Some(data) => json!({ "record": record, "data": data }),
                        None => record,
                    }
                }
                Err(error) => json!({ "error": error_code(&error) }),
            };
            // Callers that waited for the same pass go on in any order here, in arrival order in Node: a read may see a save
            // that was waiting beside it.
            let saw_a_waiting_save = ours != g["results"][at]
                && waiting.contains(&at)
                && waiting.iter().any(|&other| g["actions"][other]["data"].is_string() && g["actions"][other]["data"] == ours["data"]);
            if saw_a_waiting_save {
                reordered += 1;
            } else {
                d.check(|| format!("run {run} result {at}"), &ours, &g["results"][at]);
            }
        }
        reconcile_shared(&index).unwrap();
        let settled = state_of(&index, &changes, &mut ids);
        d.check(|| format!("run {run} settled"), &settled, &g["settled"]);
        std::fs::remove_dir_all(&base).unwrap();
    }
    eprintln!("beside a full pass: {reordered} reads ran after a save that waited with them (before it in Node)");
    d.finish("beside a full pass");
}
