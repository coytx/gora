//! `files.*`: the shared-file index and the read side of the drive.
//!
//! The index belongs to this process; the main database belongs to Node. What a change means for that database goes out as the
//! event `files.metadata {seq, updates}` and the index keeps the old records until Node answers `files.ack {seq, ok}`.
mod drive;
mod index;
mod sink;

use crate::registry::{Plan, Service};
use crate::reply::{Reply, Request, fail, no_method, params};
use crate::sched::Lane;
use crate::wire::{Out, log};
use gora_files::drive::{Drive, DriveOptions, HiddenPaths};
use gora_files::index::{DB_FILE, SharedFileIndex};
use gora_files::{Catalog, NameCatalog, NameCatalogHit, NameQuery};
use gora_files::rules::SHARED_FILES_IGNORED_DIRECTORIES;
use gora_files::service::{Service as IndexService, ServiceOptions, start_server_shared_files};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};
use std::time::Duration;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What the calls use while the index runs.
struct Running {
    index: Arc<Mutex<SharedFileIndex>>,
    catalog: Arc<Catalog>,
    drive: Drive,
    reads: index::Reads,
    /// Absolute paths the drive must not list (Node's pre-save copies that wait to be removed).
    hidden: Arc<Mutex<HashSet<String>>>,
}

/// The names of an index another process writes: a search that finds a gone folder leaves its row.
struct ReadOnly(Catalog);

impl NameCatalog for ReadOnly {
    fn ready(&self) -> bool {
        NameCatalog::ready(&self.0)
    }
    fn search_names(&self, query: &NameQuery<'_>) -> gora_files::Result<Vec<NameCatalogHit>> {
        self.0.search_names(query)
    }
}

fn drive_of(files_root: String, catalog: Option<Arc<dyn NameCatalog>>, hidden_paths: Option<HiddenPaths>) -> Drive {
    Drive::new(DriveOptions {
        files_root,
        roots: vec!["library".into(), "workspaces".into()],
        ignored_directory_names: SHARED_FILES_IGNORED_DIRECTORIES.iter().map(|s| (*s).to_owned()).collect(),
        catalog,
        hidden_paths,
    })
}

pub struct Files {
    out: Out,
    acks: Arc<sink::Acks>,
    running: RwLock<Option<Arc<Running>>>,
    /// Owns the watcher and the background work; taken to stop them.
    service: Mutex<Option<IndexService>>,
    /// Shadow mode: listings only, beside the index Node still keeps. Nothing is written.
    beside: RwLock<Option<Arc<Drive>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Start {
    profile_root: String,
    files_root: String,
    extra_ignored_paths: Option<String>,
    max_scanned_files: Option<usize>,
    max_directory_entries: Option<usize>,
    purge_delay_ms: Option<u64>,
    watch: Option<bool>,
    #[serde(default)]
    shadow: bool,
}

#[derive(Deserialize)]
struct Hidden {
    paths: Vec<String>,
}

impl Files {
    pub fn new(out: Out) -> Files {
        Files { out, acks: Arc::default(), running: RwLock::new(None), service: Mutex::new(None), beside: RwLock::new(None) }
    }

    fn running(&self) -> anyhow::Result<Arc<Running>> {
        self.running.read().unwrap_or_else(PoisonError::into_inner).clone().ok_or_else(|| fail("NOT_STARTED", "the file index is not running"))
    }

    fn start(&self, p: Start) -> anyhow::Result<Reply> {
        let mut service = lock(&self.service);
        if service.is_some() {
            return Err(fail("ALREADY_STARTED", "the file index is running; stop it first"));
        }
        if p.shadow {
            let database = std::path::Path::new(&p.profile_root).join("data").join(DB_FILE);
            let catalog = database.exists().then(|| Catalog::open(&database)).transpose().map_err(index::error)?;
            let drive = drive_of(p.files_root, catalog.map(|catalog| Arc::new(ReadOnly(catalog)) as _), None);
            *self.beside.write().unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(drive));
            return Ok(json!({ "shadow": true }).into());
        }
        self.acks.open();
        let reads = index::Reads::default();
        let sink = sink::NodeSink { out: self.out.clone(), acks: self.acks.clone(), files_root: p.files_root.clone() };
        let mut options = ServiceOptions::new(p.profile_root, p.files_root.clone(), Box::new(sink));
        options.extra_ignored_paths = p.extra_ignored_paths;
        options.max_scanned_files = p.max_scanned_files.filter(|n| *n > 0);
        options.max_directory_entries = p.max_directory_entries.filter(|n| *n > 0);
        options.purge_delay = p.purge_delay_ms.map(Duration::from_millis);
        options.watch = p.watch.unwrap_or(true);
        options.yield_hook = Some(reads.hook());
        options.log = Arc::new(log);
        let started = start_server_shared_files(options).map_err(index::error)?;
        let hidden: Arc<Mutex<HashSet<String>>> = Arc::default();
        let listed = hidden.clone();
        let drive = drive_of(p.files_root, Some(started.catalog.clone()), Some(Box::new(move |abs| lock(&listed).contains(abs))));
        *self.beside.write().unwrap_or_else(PoisonError::into_inner) = None;
        let running = Arc::new(Running { index: started.index.clone(), catalog: started.catalog.clone(), drive, reads, hidden });
        *self.running.write().unwrap_or_else(PoisonError::into_inner) = Some(running);
        *service = Some(started);
        drop(service);
        // with a watcher the first pass still runs: the records are those of the last run
        Ok(json!({ "watching": p.watch.unwrap_or(true) }).into())
    }

    fn stop(&self) -> anyhow::Result<Reply> {
        let service = lock(&self.service).take();
        *self.running.write().unwrap_or_else(PoisonError::into_inner) = None;
        *self.beside.write().unwrap_or_else(PoisonError::into_inner) = None;
        // a pass that waits for Node must not hold the stop; what it could not store the next run finds again
        self.acks.close();
        let stopped = service.is_some();
        if let Some(service) = service {
            service.stop();
        }
        Ok(json!({ "stopped": stopped }).into())
    }
}

impl Service for Files {
    fn plan(&self, method: &str, _params: &Value) -> Option<Plan> {
        let keyed = |key: &str| Some(Plan { lane: Lane::Long, key: Some(key.to_owned()) });
        match method {
            "start" | "stop" => keyed("files"),
            "refresh" => keyed("files:index"),
            "write" => Some(Plan { lane: Lane::Heavy, key: Some("files:write".to_owned()) }),
            "ack" | "hidden" => Some(Lane::Inline.into()),
            "get" | "getByPath" | "size" | "page" => Some(Lane::Index.into()),
            // full passes share themselves; a read may wait for one when a file was replaced from outside
            "reconcile" | "readVersion" => Some(Lane::Long.into()),
            "stat" => Some(Lane::Quick.into()),
            "list" | "readText" | "readNote" | "searchNames" | "totals" => Some(Lane::Heavy.into()),
            "search" | "sizeOf" | "folderCount" => Some(Lane::Long.into()),
            _ => None,
        }
    }

    fn call(&self, request: Request) -> anyhow::Result<Reply> {
        match request.method.as_str() {
            "start" => self.start(params(&request.params)?),
            "stop" => self.stop(),
            "ack" => {
                let known = self.acks.answer(params(&request.params)?);
                Ok(json!({ "known": known }).into())
            }
            "hidden" => {
                let p: Hidden = params(&request.params)?;
                *lock(&self.running()?.hidden) = p.paths.into_iter().collect();
                Ok(Value::Null.into())
            }
            "get" | "getByPath" | "size" | "page" | "refresh" | "reconcile" | "readVersion" | "write" | "searchNames" | "totals" => {
                index::call(&*self.running()?, request)
            }
            "list" | "stat" | "readText" | "readNote" | "search" | "sizeOf" | "folderCount" => {
                let beside = self.beside.read().unwrap_or_else(PoisonError::into_inner).clone();
                match beside {
                    Some(drive) => drive::call(&drive, &request),
                    None => drive::call(&self.running()?.drive, &request),
                }
            }
            other => Err(no_method(other)),
        }
    }

    fn closing(&self) {
        self.acks.close();
    }
}
