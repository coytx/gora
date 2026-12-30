//! Full passes beside the lock, the merge with what happened meanwhile, the cap on vanished files, batched persist
//! and the yield hook.
use gora_files::index::watch::{WatchOptions, start_watching};
use gora_files::index::{IndexOptions, PERSIST_BATCH, Reader, SharedFileIndex, SharedRoot, Store, read_version_shared, reconcile_shared};
use gora_files::record::{ChangeKind, Error, SharedFileChange, State};
use std::fs;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

struct Tree(tempfile::TempDir);

impl Tree {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("workspaces")).unwrap();
        Self(dir)
    }
    fn path(&self, path: &str) -> std::path::PathBuf {
        self.0.path().canonicalize().unwrap().join("workspaces").join(path)
    }
    fn put(&self, path: &str, data: &str) {
        let path = self.path(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, data).unwrap();
    }
    fn options(&self) -> IndexOptions {
        IndexOptions {
            roots: vec![SharedRoot { id: "workspaces".into(), path: self.path("").display().to_string().trim_end_matches('/').into(), writable: true }],
            ..IndexOptions::default()
        }
    }
    fn index(&self, options: IndexOptions) -> SharedFileIndex {
        SharedFileIndex::new(options, Store::in_memory().unwrap()).unwrap()
    }
}

/// Stops a walk when it has listed the directory "slow", once per `arm`.
#[derive(Clone)]
struct Gate {
    armed: Arc<AtomicBool>,
    entered: Sender<()>,
    release: Arc<Mutex<Receiver<()>>>,
}

fn gate() -> (Gate, Receiver<()>, Sender<()>) {
    let (entered, entering) = mpsc::channel();
    let (release, released) = mpsc::channel();
    (Gate { armed: Arc::default(), entered, release: Arc::new(Mutex::new(released)) }, entering, release)
}

impl Gate {
    fn options(&self, mut options: IndexOptions) -> IndexOptions {
        let gate = self.clone();
        options.on_directory = Some(Box::new(move |_, path| {
            if path.ends_with("slow") && gate.armed.swap(false, Ordering::SeqCst) {
                gate.entered.send(()).unwrap();
                gate.release.lock().unwrap().recv().unwrap();
            }
        }));
        options
    }
    fn arm(&self) {
        self.armed.store(true, Ordering::SeqCst);
    }
}

/// The lock, which must be free now.
fn free(index: &Mutex<SharedFileIndex>) -> MutexGuard<'_, SharedFileIndex> {
    let began = Instant::now();
    loop {
        match index.try_lock() {
            Ok(index) => return index,
            Err(TryLockError::WouldBlock) => assert!(began.elapsed() < Duration::from_secs(5), "the walk holds the lock"),
            Err(error) => panic!("{error}"),
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn walk_in_background(index: &Arc<Mutex<SharedFileIndex>>) -> std::thread::JoinHandle<gora_files::Result<()>> {
    let index = index.clone();
    std::thread::spawn(move || reconcile_shared(&index))
}

#[test]
fn reads_and_saves_go_on_while_a_full_pass_walks_and_the_pass_does_not_undo_the_save() {
    let tree = Tree::new();
    fs::create_dir(tree.path("slow")).unwrap();
    tree.put("a.txt", "old");
    let (gate, entering, release) = gate();
    let index = Arc::new(Mutex::new(tree.index(gate.options(tree.options()))));
    let file = free(&index).reconcile().unwrap().remove(0);
    gate.arm();
    let pass = walk_in_background(&index);
    entering.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(free(&index).get(&file.id).unwrap().unwrap().sha256, file.sha256);
    let read = read_version_shared(&index, &file.id).unwrap();
    let saved = free(&index).write_if_version(&file.id, &read.version, &mut &b"saved"[..]).unwrap();
    release.send(()).unwrap();
    pass.join().unwrap().unwrap();
    assert_eq!(free(&index).snapshot().unwrap(), [saved]);
}

#[test]
fn what_a_scoped_refresh_recorded_meanwhile_is_kept_and_the_rest_of_the_pass_applies() {
    let tree = Tree::new();
    tree.put("a/first.txt", "1");
    tree.put("a/gone.txt", "gone");
    tree.put("slow/x", "x");
    let changes: Arc<Mutex<Vec<SharedFileChange>>> = Arc::default();
    let sink = changes.clone();
    let (gate, entering, release) = gate();
    let mut options = gate.options(tree.options());
    options.sink = Box::new(move |found: &[SharedFileChange]| {
        sink.lock().unwrap().extend_from_slice(found);
        Ok(())
    });
    let index = Arc::new(Mutex::new(tree.index(options)));
    free(&index).reconcile_quiet().unwrap();
    let first = free(&index).get_by_path("workspaces", "a/first.txt").unwrap().unwrap();
    changes.lock().unwrap().clear();
    fs::remove_file(tree.path("a/gone.txt")).unwrap();
    tree.put("zz/late.txt", "seen by both");
    gate.arm();
    let pass = walk_in_background(&index);
    entering.recv_timeout(Duration::from_secs(5)).unwrap();
    // The walk has seen "a": a rename in it now is news to the pass, and the refresh records it.
    fs::rename(tree.path("a/first.txt"), tree.path("a/renamed.txt")).unwrap();
    free(&index).refresh(&[("workspaces", "a/first.txt"), ("workspaces", "a/renamed.txt"), ("workspaces", "zz")]).unwrap();
    release.send(()).unwrap();
    pass.join().unwrap().unwrap();
    let live = free(&index);
    let records = live.snapshot().unwrap();
    let paths: Vec<(&str, State)> = records.iter().map(|r| (r.relative_path.as_str(), r.state)).collect();
    // One record for late.txt, and the refresh's own vanishing of gone.txt is not repeated.
    assert_eq!(paths.iter().filter(|(path, _)| *path == "zz/late.txt").count(), 1, "{paths:?}");
    assert_eq!(live.get_by_path("workspaces", "a/renamed.txt").unwrap().unwrap().id, first.id);
    assert_eq!(records.len(), 4, "{paths:?}");
    let kinds: Vec<(ChangeKind, String)> = changes.lock().unwrap().iter().map(|c| (c.kind, c.after.relative_path.clone())).collect();
    assert_eq!(kinds.iter().filter(|(_, path)| path == "zz/late.txt").count(), 1, "{kinds:?}");
}

#[test]
fn a_pass_under_the_lock_during_a_walk_beside_it_makes_the_walk_start_again() {
    let tree = Tree::new();
    tree.put("a", "1");
    tree.put("slow/x", "x");
    let (gate, entering, release) = gate();
    let mut options = gate.options(tree.options());
    options.max_missing_records = 0;
    let index = Arc::new(Mutex::new(tree.index(options)));
    free(&index).reconcile_quiet().unwrap();
    gate.arm();
    let pass = walk_in_background(&index);
    entering.recv_timeout(Duration::from_secs(5)).unwrap();
    fs::remove_file(tree.path("a")).unwrap();
    free(&index).reconcile_quiet().unwrap();
    tree.put("b", "2");
    free(&index).refresh(&[("workspaces", "b")]).unwrap();
    release.send(()).unwrap();
    pass.join().unwrap().unwrap();
    let mut paths: Vec<String> = free(&index).snapshot().unwrap().into_iter().map(|r| r.relative_path).collect();
    paths.sort();
    assert_eq!(paths, ["b", "slow/x"]);
}

#[test]
fn the_oldest_vanished_files_beyond_the_cap_are_forgotten() {
    let tree = Tree::new();
    tree.put("one", "1");
    tree.put("two", "2");
    let mut options = tree.options();
    options.max_missing_records = 1;
    let mut index = tree.index(options);
    let first = index.reconcile().unwrap();
    fs::remove_file(tree.path("one")).unwrap();
    index.reconcile_quiet().unwrap();
    fs::remove_file(tree.path("two")).unwrap();
    let left = index.reconcile().unwrap();
    assert_eq!(left.iter().map(|r| r.relative_path.as_str()).collect::<Vec<_>>(), ["two"]);
    assert!(index.get(&first[0].id).unwrap().is_none());
    // The freed slot is used again.
    tree.put("three", "3");
    index.reconcile_quiet().unwrap();
    assert_eq!(index.size(), 2);
    assert_eq!(index.get_by_path("workspaces", "three").unwrap().unwrap().state, State::Present);
    assert!(index.get(&first[0].id).unwrap().is_none());
}

/// A hook that answers `get` for the queued ids, as the sidecar does.
type Seen = Arc<Mutex<Vec<(String, u64)>>>;

fn watching(index: &mut SharedFileIndex, id: &str) -> Seen {
    let seen: Seen = Arc::default();
    let (log, id) = (seen.clone(), id.to_owned());
    index.set_yield_hook(Some(Box::new(move |reader: Reader<'_>| {
        let record = reader.get(&id).unwrap().unwrap();
        log.lock().unwrap().push((record.sha256, reader.page(0, 3, None).unwrap().records.len() as u64));
    })));
    seen
}

#[test]
fn reads_are_served_between_the_batches_of_a_commit_and_see_the_records_as_before() {
    let tree = Tree::new();
    let count = PERSIST_BATCH * 2 + 100;
    for i in 0..count {
        tree.put(&format!("d{}/f{i:05}", i % 7), "before");
    }
    let calls: Arc<Mutex<Vec<usize>>> = Arc::default();
    let sizes = calls.clone();
    let mut options = tree.options();
    options.sink = Box::new(move |found: &[SharedFileChange]| {
        sizes.lock().unwrap().push(found.len());
        Ok(())
    });
    let mut index = tree.index(options);
    index.reconcile_quiet().unwrap();
    assert_eq!(*calls.lock().unwrap(), [PERSIST_BATCH, PERSIST_BATCH, 100]);
    let file = index.get_by_path("workspaces", "d0/f00000").unwrap().unwrap();
    for i in 0..count {
        tree.put(&format!("d{}/f{i:05}", i % 7), "after, longer");
    }
    let seen = watching(&mut index, &file.id);
    index.reconcile_quiet().unwrap();
    let seen = seen.lock().unwrap();
    // Every call of the pass, also the two between written batches, saw the record as it was before the pass.
    assert!(seen.len() > 3 && seen.iter().all(|(sha256, page)| *sha256 == file.sha256 && *page == 3), "{}", seen.len());
    assert_ne!(index.get(&file.id).unwrap().unwrap().sha256, file.sha256);
}

#[test]
fn a_receiver_that_fails_on_a_later_batch_leaves_the_records_as_they_were() {
    let tree = Tree::new();
    let count = PERSIST_BATCH + 10;
    for i in 0..count {
        tree.put(&format!("f{i:05}"), "before");
    }
    let allow = Arc::new(AtomicUsize::new(usize::MAX));
    let left = allow.clone();
    let mut options = tree.options();
    options.sink = Box::new(move |_: &[SharedFileChange]| {
        if left.fetch_sub(1, Ordering::SeqCst) == 0 { Err("database is busy".into()) } else { Ok(()) }
    });
    let mut index = tree.index(options);
    let before = index.reconcile().unwrap();
    for i in 0..count {
        tree.put(&format!("f{i:05}"), "after, longer");
    }
    allow.store(1, Ordering::SeqCst);
    assert!(matches!(index.reconcile_quiet(), Err(Error::Sink(_))));
    // The first batch is in the file, the records in memory are the old ones.
    assert_eq!(index.snapshot().unwrap(), before);
    assert_eq!(index.get(&before[0].id).unwrap().unwrap(), before[0]);
    allow.store(usize::MAX, Ordering::SeqCst);
    index.reconcile_quiet().unwrap();
    let after = index.snapshot().unwrap();
    assert_eq!(after.len(), before.len());
    assert!(after.iter().zip(&before).all(|(a, b)| a.id == b.id && a.sha256 != b.sha256));
}

#[test]
fn a_large_file_is_hashed_in_pieces_with_reads_in_between() {
    let tree = Tree::new();
    tree.put("big", &"x".repeat(18 << 20));
    tree.put("small", "s");
    let mut index = tree.index(tree.options());
    index.reconcile_quiet().unwrap();
    let big = index.get_by_path("workspaces", "big").unwrap().unwrap();
    let small = index.get_by_path("workspaces", "small").unwrap().unwrap();
    let seen = watching(&mut index, &small.id);
    assert_eq!(index.read_version(&big.id).unwrap().data.len(), 18 << 20);
    // Three hashes of 18 MiB (before, of the bytes read, after), four pauses in each.
    assert!(seen.lock().unwrap().len() >= 12, "{}", seen.lock().unwrap().len());
}

#[test]
fn the_watcher_walks_beside_the_lock() {
    let tree = Tree::new();
    tree.put("slow/x", "x");
    let (gate, entering, release) = gate();
    let index = Arc::new(Mutex::new(tree.index(gate.options(tree.options()))));
    gate.arm();
    let handle = start_watching(index.clone(), WatchOptions::default()).unwrap();
    entering.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(free(&index).size(), 0);
    release.send(()).unwrap();
    let began = Instant::now();
    while free(&index).size() == 0 {
        assert!(began.elapsed() < Duration::from_secs(10), "the first pass did not commit");
        std::thread::sleep(Duration::from_millis(10));
    }
    handle.stop();
}
