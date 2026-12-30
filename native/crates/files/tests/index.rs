//! The important cases of `shared-files*.test.ts`, `shared-files-runtime.test.ts` and `posix-commit.test.ts`.
use gora_files::catalog::{Catalog, HitKind, NameCatalog, NameQuery};
use gora_files::index::watch::{WatchOptions, start_watching};
use gora_files::index::{IndexOptions, PosixCommitter, SharedFileIndex, SharedRoot, Store};
use gora_files::record::{ChangeKind, Error, SharedCode, SharedFileChange, State};
use gora_files::service::{MetadataUpdate, ServiceOptions, metadata_updates, start_server_shared_files};
use std::fs;
use std::io::{Seek, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct Tree {
    dir: tempfile::TempDir,
    changes: Arc<Mutex<Vec<SharedFileChange>>>,
}

impl Tree {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        for root in ["workspaces", "library"] {
            fs::create_dir(dir.path().join(root)).unwrap();
        }
        Self { dir, changes: Arc::default() }
    }
    fn path(&self, path: &str) -> std::path::PathBuf {
        self.dir.path().canonicalize().unwrap().join(path)
    }
    fn put(&self, path: &str, data: &str) {
        let path = self.path(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, data).unwrap();
    }
    fn options(&self) -> IndexOptions {
        let changes = self.changes.clone();
        IndexOptions {
            roots: [("workspaces", true), ("library", false)]
                .iter()
                .map(|(id, writable)| SharedRoot { id: (*id).into(), path: self.path(id).display().to_string(), writable: *writable })
                .collect(),
            committer: Box::new(PosixCommitter),
            sink: Box::new(move |found: &[SharedFileChange]| {
                changes.lock().unwrap().extend_from_slice(found);
                Ok(())
            }),
            ..IndexOptions::default()
        }
    }
    fn index(&self) -> SharedFileIndex {
        SharedFileIndex::new(self.options(), Store::in_memory().unwrap()).unwrap()
    }
    fn kinds(&self) -> Vec<(ChangeKind, String)> {
        self.changes.lock().unwrap().drain(..).map(|c| (c.kind, c.after.relative_path)).collect()
    }
}

fn code<T: std::fmt::Debug>(result: Result<T, Error>) -> SharedCode {
    match result {
        Err(Error::Shared { code, .. }) => code,
        other => panic!("expected a shared-file error, got {other:?}"),
    }
}

#[test]
fn identity_follows_a_move_and_a_deletion_keeps_the_record() {
    let tree = Tree::new();
    tree.put("workspaces/a.txt", "one");
    let mut index = tree.index();
    let first = index.reconcile().unwrap().remove(0);
    fs::rename(tree.path("workspaces/a.txt"), tree.path("workspaces/b.txt")).unwrap();
    index.reconcile_quiet().unwrap();
    let moved = index.get_by_path("workspaces", "b.txt").unwrap().unwrap();
    assert_eq!(moved.id, first.id);
    assert!(index.get_by_path("workspaces", "a.txt").unwrap().is_none());
    fs::remove_file(tree.path("workspaces/b.txt")).unwrap();
    index.reconcile_quiet().unwrap();
    assert_eq!(index.get(&first.id).unwrap().unwrap().state, State::Missing);
    assert_eq!(index.size(), 1);
    let kinds: Vec<ChangeKind> = tree.kinds().into_iter().map(|(kind, _)| kind).collect();
    assert_eq!(kinds, [ChangeKind::Added, ChangeKind::Renamed, ChangeKind::Missing]);
}

#[test]
fn a_move_into_another_root_is_not_the_same_document() {
    let tree = Tree::new();
    tree.put("workspaces/a.txt", "one");
    let mut index = tree.index();
    let first = index.reconcile().unwrap().remove(0);
    fs::rename(tree.path("workspaces/a.txt"), tree.path("library/a.txt")).unwrap();
    index.reconcile_quiet().unwrap();
    assert_ne!(index.get_by_path("library", "a.txt").unwrap().unwrap().id, first.id);
    assert_eq!(index.get(&first.id).unwrap().unwrap().state, State::Missing);
}

#[test]
fn a_failing_receiver_keeps_the_old_records() {
    let tree = Tree::new();
    tree.put("workspaces/a.txt", "one");
    let fail = Arc::new(Mutex::new(false));
    let switch = fail.clone();
    let mut options = tree.options();
    options.sink = Box::new(move |_: &[SharedFileChange]| if *switch.lock().unwrap() { Err("database is busy".into()) } else { Ok(()) });
    let mut index = SharedFileIndex::new(options, Store::in_memory().unwrap()).unwrap();
    let before = index.reconcile().unwrap();
    *fail.lock().unwrap() = true;
    tree.put("workspaces/a.txt", "two, longer");
    assert!(matches!(index.reconcile_quiet(), Err(Error::Sink(_))));
    assert_eq!(index.snapshot().unwrap(), before);
    *fail.lock().unwrap() = false;
    index.reconcile_quiet().unwrap();
    assert_ne!(index.snapshot().unwrap()[0].sha256, before[0].sha256);
}

#[test]
fn compare_and_swap_write() {
    let tree = Tree::new();
    tree.put("workspaces/docs/a.md", "first");
    tree.put("library/fixed.md", "managed");
    fs::set_permissions(tree.path("workspaces/docs/a.md"), fs::Permissions::from_mode(0o640)).unwrap();
    let mut index = tree.index();
    index.reconcile_quiet().unwrap();
    let id = index.get_by_path("workspaces", "docs/a.md").unwrap().unwrap().id;
    let read = index.read_version(&id).unwrap();
    assert_eq!(read.data, b"first");

    // Another writer in between: nothing is overwritten and no stage file stays.
    std::thread::sleep(Duration::from_millis(12));
    tree.put("workspaces/docs/a.md", "other");
    assert_eq!(code(index.write_if_version(&id, &read.version, &mut &b"mine"[..])), SharedCode::FileConflict);
    assert_eq!(fs::read_to_string(tree.path("workspaces/docs/a.md")).unwrap(), "other");

    // A writer that already holds the old file: its late bytes survive in the retained copy.
    let version = index.read_version(&id).unwrap().version;
    let mut held = fs::OpenOptions::new().write(true).open(tree.path("workspaces/docs/a.md")).unwrap();
    let written = index.write_if_version(&id, &version, &mut &b"mine"[..]).unwrap();
    assert_eq!((written.id.as_str(), written.state), (id.as_str(), State::Present));
    assert_eq!(fs::read_to_string(tree.path("workspaces/docs/a.md")).unwrap(), "mine");
    assert_eq!(fs::metadata(tree.path("workspaces/docs/a.md")).unwrap().permissions().mode() & 0o777, 0o640);
    held.seek(std::io::SeekFrom::Start(0)).unwrap();
    held.write_all(b"LATE!").unwrap();
    let names: Vec<String> =
        fs::read_dir(tree.path("workspaces/docs")).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    assert!(names.iter().all(|n| !n.starts_with(".gora-write-")), "{names:?}");
    let retained = names.iter().find(|n| n.starts_with("Gora-conflict-") && n.ends_with("--a.md")).unwrap();
    assert_eq!(fs::read_to_string(tree.path("workspaces/docs").join(retained)).unwrap(), "LATE!");

    let managed = index.get_by_path("library", "fixed.md").unwrap().unwrap().id;
    let version = index.read_version(&managed).unwrap().version;
    assert_eq!(code(index.write_if_version(&managed, &version, &mut &b"x"[..])), SharedCode::ReadOnly);
    assert_eq!(code(index.read_version("no-such-id")), SharedCode::SourceMissing);
}

#[test]
fn a_lock_held_by_another_writer_refuses_the_commit() {
    let tree = Tree::new();
    tree.put("workspaces/a.md", "first");
    let mut index = tree.index();
    index.reconcile_quiet().unwrap();
    let id = index.get_by_path("workspaces", "a.md").unwrap().unwrap().id;
    let version = index.read_version(&id).unwrap().version;
    let holder = fs::OpenOptions::new().read(true).write(true).open(tree.path("workspaces/a.md")).unwrap();
    let mut lock: libc::flock = unsafe { std::mem::zeroed() };
    lock.l_type = libc::F_WRLCK as _;
    // The kind of lock Samba takes.
    assert_eq!(unsafe { libc::fcntl(holder.as_raw_fd(), libc::F_OFD_SETLK, &lock) }, 0);
    assert_eq!(code(index.write_if_version(&id, &version, &mut &b"mine"[..])), SharedCode::FileConflict);
    assert_eq!(fs::read_to_string(tree.path("workspaces/a.md")).unwrap(), "first");
    drop(holder);
    index.write_if_version(&id, &version, &mut &b"mine"[..]).unwrap();
}

#[test]
fn links_and_reserved_names_are_left_alone() {
    let tree = Tree::new();
    tree.put("workspaces/a.txt", "one");
    tree.put("workspaces/.env", "secret");
    tree.put("workspaces/.ssh/key", "secret");
    tree.put("workspaces/.gora-write-leftover", "x");
    std::os::unix::fs::symlink("/etc/hostname", tree.path("workspaces/out")).unwrap();
    std::os::unix::fs::symlink(tree.path("workspaces"), tree.path("workspaces/loop")).unwrap();
    let mut index = tree.index();
    let records = index.reconcile().unwrap();
    assert_eq!(records.iter().map(|r| r.relative_path.as_str()).collect::<Vec<_>>(), ["a.txt"]);
    // The file replaced by a link after indexing is not followed.
    fs::remove_file(tree.path("workspaces/a.txt")).unwrap();
    std::os::unix::fs::symlink("/etc/hostname", tree.path("workspaces/a.txt")).unwrap();
    assert_eq!(code(index.read_version(&records[0].id)), SharedCode::SourceMissing);
}

#[test]
fn a_scoped_refresh_looks_only_at_its_paths() {
    let tree = Tree::new();
    tree.put("workspaces/a/x.txt", "x");
    tree.put("workspaces/b/y.txt", "y");
    let mut index = tree.index();
    index.reconcile_quiet().unwrap();
    tree.kinds();
    tree.put("workspaces/a/new.txt", "n");
    fs::remove_file(tree.path("workspaces/b/y.txt")).unwrap();
    index.refresh(&[("workspaces", "/a/")]).unwrap();
    assert_eq!(tree.kinds(), [(ChangeKind::Added, "a/new.txt".to_owned())]);
    index.refresh(&[("unknown", "b")]).unwrap();
    assert!(tree.kinds().is_empty());
    index.refresh(&[("workspaces", "")]).unwrap();
    assert_eq!(tree.kinds(), [(ChangeKind::Missing, "b/y.txt".to_owned())]);
}

#[test]
fn an_unreadable_folder_keeps_its_records() {
    let tree = Tree::new();
    tree.put("workspaces/locked/a.txt", "a");
    let mut index = tree.index();
    index.reconcile_quiet().unwrap();
    fs::set_permissions(tree.path("workspaces/locked"), fs::Permissions::from_mode(0o000)).unwrap();
    let result = index.reconcile_quiet();
    fs::set_permissions(tree.path("workspaces/locked"), fs::Permissions::from_mode(0o755)).unwrap();
    result.unwrap();
    assert_eq!(index.get_by_path("workspaces", "locked/a.txt").unwrap().unwrap().state, State::Present);
}

#[test]
fn roots_are_checked() {
    let tree = Tree::new();
    let fails = |change: &dyn Fn(&mut IndexOptions), expected: &str| {
        let mut options = tree.options();
        change(&mut options);
        let error = SharedFileIndex::new(options, Store::in_memory().unwrap()).err().unwrap();
        assert!(error.to_string().contains(expected), "{error}");
    };
    fails(&|o| o.roots[1].id = "workspaces".into(), "Duplicate shared root id");
    fails(&|o| o.roots[1].id = "Bad".into(), "Invalid shared root");
    fails(&|o| o.forbidden_roots = vec![tree.path("workspaces").display().to_string()], "overlaps private storage");
    fails(&|o| o.roots[1].path = o.roots[0].path.clone(), "Shared roots overlap");
    fails(&|o| o.roots[1].path = "relative".into(), "");
}

#[test]
fn the_legacy_json_index_is_imported_once() {
    let tree = Tree::new();
    let data = tree.path("data");
    fs::create_dir(&data).unwrap();
    let legacy = serde_json::json!([{
        "id": "11111111-1111-4111-8111-111111111111", "rootId": "workspaces", "relativePath": "old/name.txt", "state": "present",
        "identity": "1:2:3", "size": 3, "sha256": "a".repeat(64), "version": "b".repeat(64) }]);
    fs::write(data.join(gora_files::index::LEGACY_FILE), legacy.to_string()).unwrap();
    let index = SharedFileIndex::new(tree.options(), Store::open(&data).unwrap()).unwrap();
    assert_eq!(index.get_by_path("workspaces", "old/name.txt").unwrap().unwrap().id, "11111111-1111-4111-8111-111111111111");
    drop(index);
    fs::write(data.join(gora_files::index::LEGACY_FILE), "not read again").unwrap();
    assert_eq!(SharedFileIndex::new(tree.options(), Store::open(&data).unwrap()).unwrap().size(), 1);
}

#[test]
fn an_older_database_gets_its_name_index_in_batches() {
    let tree = Tree::new();
    let data = tree.path("data");
    fs::create_dir(&data).unwrap();
    let database = data.join(gora_files::index::DB_FILE);
    let conn = rusqlite::Connection::open(&database).unwrap();
    conn.execute_batch(
        "CREATE TABLE shared_files (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, relative_path TEXT NOT NULL, state TEXT NOT NULL,
           identity TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, version TEXT NOT NULL, stat_token TEXT);
         CREATE TABLE shared_files_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12001)
         INSERT INTO shared_files SELECT 'id' || i, 'workspaces', 'Отчёты/deep/report-' || i || '.txt',
           CASE WHEN i % 2 = 0 THEN 'present' ELSE 'missing' END, '1:' || i || ':1', i, 's', 'v', NULL FROM n;",
    )
    .unwrap();
    drop(conn);
    drop(Store::open(&data).unwrap());
    let catalog = Catalog::open(&database).unwrap();
    assert!(!catalog.ready());
    let mut steps = 0;
    while catalog.build_step().unwrap() {
        steps += 1;
    }
    assert!(catalog.ready() && steps == 2, "{steps}");
    let search = |needle, kind| catalog.search_names(&NameQuery { needle, kind, limit: 100_000, ..NameQuery::default() }).unwrap();
    assert_eq!(search("REPORT-", Some(HitKind::File)).len(), 6000);
    assert_eq!(search("отчёт", None).len(), 1);
    assert_eq!(search("\"; DROP", None).len(), 0);
    catalog.forget_directory("workspaces", "Отчёты");
    assert_eq!(search("отчёт", None).len(), 0);
    assert!(Catalog::open(&database).unwrap().ready());
}

#[test]
fn the_service_reports_what_the_main_database_must_change() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap().display().to_string();
    let (files, profile) = (format!("{base}/files"), format!("{base}/profile"));
    let updates: Arc<Mutex<Vec<MetadataUpdate>>> = Arc::default();
    let start = || {
        let (sink, root) = (updates.clone(), files.clone());
        let mut options = ServiceOptions::new(
            profile.clone(),
            files.clone(),
            Box::new(move |changes: &[SharedFileChange]| {
                sink.lock().unwrap().extend(metadata_updates(changes, &root));
                Ok(())
            }),
        );
        options.watch = false;
        options.log = Arc::new(|_| {});
        start_server_shared_files(options).unwrap()
    };
    fs::create_dir_all(format!("{files}/workspaces")).unwrap();
    fs::write(format!("{files}/workspaces/a.txt"), "a").unwrap();
    start().stop();
    assert!(updates.lock().unwrap().is_empty());
    fs::rename(format!("{files}/workspaces/a.txt"), format!("{files}/workspaces/b.txt")).unwrap();
    let service = start();
    assert_eq!(
        *updates.lock().unwrap(),
        [MetadataUpdate::Rename { from: format!("{files}/workspaces/a.txt"), to: format!("{files}/workspaces/b.txt") }]
    );
    updates.lock().unwrap().clear();
    fs::remove_file(format!("{files}/workspaces/b.txt")).unwrap();
    service.index.lock().unwrap().reconcile_quiet().unwrap();
    assert_eq!(*updates.lock().unwrap(), [MetadataUpdate::Status { path: format!("{files}/workspaces/b.txt"), status: "missing" }]);
    service.stop();
    assert!(Path::new(&profile).join("data").join(gora_files::index::DB_FILE).exists());
}

#[test]
fn the_watcher_picks_up_a_new_file() {
    let tree = Tree::new();
    let index = Arc::new(Mutex::new(tree.index()));
    let options = WatchOptions { debounce: Duration::from_millis(100), ..WatchOptions::default() };
    let handle = start_watching(index.clone(), options).unwrap();
    std::thread::sleep(Duration::from_millis(300));
    tree.put("workspaces/new.txt", "n");
    let began = Instant::now();
    while index.lock().unwrap().size() == 0 {
        assert!(began.elapsed() < Duration::from_secs(10), "no pass after a change");
        std::thread::sleep(Duration::from_millis(50));
    }
    handle.stop();
}

#[test]
fn folder_size_and_drive_paths() {
    use gora_files::drive::{Drive, DriveCode, DriveError, DriveOptions, size_of};
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap().display().to_string();
    fs::create_dir_all(format!("{base}/workspaces/a/b")).unwrap();
    fs::write(format!("{base}/workspaces/a/b/f"), "12345").unwrap();
    std::os::unix::fs::symlink("/etc", format!("{base}/workspaces/a/out")).unwrap();
    assert_eq!(size_of(Path::new(&format!("{base}/workspaces")), None).unwrap(), 5);
    assert!(size_of(Path::new(&base), Some(Instant::now() - Duration::from_millis(1))).is_err());
    let drive = Drive::new(DriveOptions {
        files_root: base.clone(),
        roots: vec!["workspaces".into()],
        ignored_directory_names: Vec::new(),
        catalog: None,
        hidden_paths: None,
    });
    let of = |path: &str| drive.drive_path_of(&format!("{base}/{path}")).unwrap();
    assert_eq!(of("workspaces/a/b"), Some("workspaces/a/b".into()));
    assert_eq!(of("workspaces"), Some("workspaces".into()));
    assert_eq!(of("elsewhere"), None);
    assert_eq!(of("workspaces/.env"), None);
    assert_eq!(drive.root_paths().unwrap(), [("workspaces".to_owned(), format!("{base}/workspaces"))]);
    for hostile in ["workspaces/../x", "workspaces/a/out/passwd", "/etc/passwd", "workspaces/a\0b"] {
        match drive.resolve(hostile, true) {
            Err(DriveError::Refused { code: DriveCode::OutsideRoot, .. }) => {}
            other => panic!("{hostile}: {other:?}"),
        }
    }
}

/// Swaps the files as a save does and then fails: the process died before the index was written.
struct DiesAfterSwap;

impl gora_files::index::Committer for DiesAfterSwap {
    fn commit(&self, root: &str, relative_path: &str, stage_name: &str, expected_version: &str) -> gora_files::Result<Option<String>> {
        PosixCommitter.commit(root, relative_path, stage_name, expected_version)?;
        Err(Error::Invalid("died here".into()))
    }
}

#[test]
fn a_save_cut_off_after_the_swap_leaves_the_id_at_the_path() {
    // the second name is longer than the 120 bytes the conflict copy keeps of it
    for name in ["a.txt".to_owned(), format!("{}.txt", "д".repeat(100))] {
        let tree = Tree::new();
        tree.put(&format!("workspaces/p/{name}"), "one");
        let database = tempfile::tempdir().unwrap();
        let options = IndexOptions { committer: Box::new(DiesAfterSwap), ..tree.options() };
        let mut index = SharedFileIndex::new(options, Store::open(database.path()).unwrap()).unwrap();
        let first = index.reconcile().unwrap().remove(0);
        let version = index.read_version(&first.id).unwrap().version;
        assert!(index.write_if_version(&first.id, &version, &mut "two".as_bytes()).is_err());
        drop(index);
        tree.kinds();

        let mut index = SharedFileIndex::new(tree.options(), Store::open(database.path()).unwrap()).unwrap();
        let records = index.reconcile().unwrap();
        assert_eq!(records.len(), 2);
        let saved = records.iter().find(|r| r.relative_path == format!("p/{name}")).unwrap();
        assert_eq!((saved.id.as_str(), saved.state), (first.id.as_str(), State::Present));
        assert_ne!(saved.sha256, first.sha256);
        let copy = records.iter().find(|r| r.relative_path.starts_with("p/Gora-conflict-")).unwrap();
        assert_eq!(copy.sha256, first.sha256);
        assert_ne!(copy.id, first.id);
        let mut kinds: Vec<ChangeKind> = tree.kinds().into_iter().map(|(kind, _)| kind).collect();
        kinds.sort_by_key(|kind| *kind != ChangeKind::Changed);
        assert_eq!(kinds, [ChangeKind::Changed, ChangeKind::Added]);

        // the document deleted after such a cut: its record stays missing, the copy does not take the id
        fs::remove_file(tree.path(&format!("workspaces/p/{name}"))).unwrap();
        let options = IndexOptions { committer: Box::new(DiesAfterSwap), ..tree.options() };
        let mut index = SharedFileIndex::new(options, Store::open(database.path()).unwrap()).unwrap();
        index.reconcile_quiet().unwrap();
        assert_eq!(index.get(&first.id).unwrap().unwrap().state, State::Missing);
    }
}
