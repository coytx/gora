//! Saves through the shared-file index: `IndexCommit` under the file manager.
use gora_files::hash::sha256_hex;
use gora_files::index::{IndexOptions, PosixCommitter, SharedRoot, Store};
use gora_files::SharedFileIndex;
use gora_jobs::drive::{IndexCommit, Manager, ManagerOptions};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[test]
fn a_save_of_an_indexed_file_leaves_no_copy_behind() {
    let dir = tempfile::tempdir().expect("temp");
    let base = std::fs::canonicalize(dir.path()).expect("canonical");
    let files = base.join("files");
    let library = files.join("library");
    std::fs::create_dir_all(&library).expect("mkdir");
    std::fs::create_dir_all(base.join("state")).expect("mkdir");
    std::fs::write(library.join("a.txt"), "one\n").expect("write");
    let root = library.to_str().expect("utf8").to_owned();
    let options = IndexOptions { roots: vec![SharedRoot { id: "library".into(), path: root.clone(), writable: true }], committer: Box::new(PosixCommitter), ..IndexOptions::default() };
    let mut index = SharedFileIndex::new(options, Store::open(&base.join("state")).expect("store")).expect("index");
    index.reconcile().expect("reconcile");
    let index = Arc::new(Mutex::new(index));

    let mut options = ManagerOptions::new(files.to_str().expect("utf8"), &["library"]);
    let commit = IndexCommit::new(index.clone(), HashMap::from([("library".to_owned(), root)])).with_grace(Duration::from_millis(2000));
    options.commit = Some(Arc::new(commit));
    let manager = Manager::new(options).expect("manager");

    let written = manager.write_text("library/a.txt", "two\n", &sha256_hex(b"one\n")).expect("save");
    assert_eq!(written.revision, sha256_hex(b"two\n"));
    assert_eq!(std::fs::read_to_string(library.join("a.txt")).expect("read"), "two\n");
    let copies = || gora_jobs::fsx::names(&library).expect("list").into_iter().filter(|n| n.starts_with("Gora-conflict-")).count();
    assert_eq!(copies(), 1, "the replaced inode is kept for the grace time");
    let listed = gora_jobs::fsx::names(&library).expect("list");
    let kept = listed.iter().find(|n| n.starts_with("Gora-conflict-")).expect("copy");
    assert_eq!(std::fs::read_to_string(library.join(kept)).expect("copy"), "one\n");
    assert!(manager.write_text("library/a.txt", "three\n", &sha256_hex(b"one\n")).is_err(), "a stale base is a conflict");
    assert_eq!(std::fs::read_to_string(library.join("a.txt")).expect("read"), "two\n");
    std::thread::sleep(Duration::from_millis(4000));
    assert_eq!(copies(), 0);
    // a file the index does not know is written by the manager itself
    std::fs::write(library.join("new.txt"), "n").expect("write");
    manager.write_text("library/new.txt", "m", &sha256_hex(b"n")).expect("save unindexed");
    assert_eq!(std::fs::read_to_string(library.join("new.txt")).expect("read"), "m");
}
