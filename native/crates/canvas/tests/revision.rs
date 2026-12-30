//! A rewrite that leaves the `mtime-size` key of a board as it was is still seen by the shared read and the revision.
#![cfg(feature = "native")]
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::fs_write::CanvasWriter;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

fn project(name: &str) -> (PathBuf, PathBuf) {
    let root = std::env::temp_dir().join(format!("gora-revision-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let page = root.join(".gora/design/canvas/pages/p1");
    fs::create_dir_all(&page).unwrap();
    fs::write(root.join(".gora/design/canvas/index.json"), r#"{"v":2,"pages":[{"id":"0:1","name":"P","dir":"p1"}]}"#).unwrap();
    let file = page.join("b.1-1.jsonl");
    fs::write(&file, board("aaaa")).unwrap();
    (root, file)
}

fn board(name: &str) -> String {
    format!("{{\"v\":2,\"kind\":\"board\",\"id\":\"1:1\",\"name\":\"{name}\",\"page\":\"0:1\",\"x\":0,\"y\":0}}\n{{\"id\":\"1:1\",\"type\":\"FRAME\",\"name\":\"{name}\",\"w\":100,\"h\":100}}\n")
}

fn read(store: &CanvasStore, root: &Path) -> (String, String, String) {
    let (rev, loaded) = store.read_canvas_shared(root).unwrap();
    assert_eq!(rev, store.canvas_revision(root).unwrap().rev);
    (rev, loaded.doc.boards[0].header.name.clone(), loaded.files[0].key.clone())
}

/// Rewrites the file with the same length and puts its modification time back.
fn rewrite(file: &Path, name: &str, by_rename: bool) {
    // past one tick of the kernel's file times, so that the change time differs
    std::thread::sleep(Duration::from_millis(30));
    let before = fs::metadata(file).unwrap().modified().unwrap();
    let target = if by_rename { file.with_extension("tmp") } else { file.to_path_buf() };
    fs::write(&target, board(name)).unwrap();
    fs::File::options().write(true).open(&target).unwrap().set_modified(before).unwrap();
    if by_rename {
        fs::rename(&target, file).unwrap();
    }
}

#[test]
fn a_rewrite_with_the_same_key_changes_the_revision() {
    for by_rename in [true, false] {
        let (root, file) = project(if by_rename { "rename" } else { "in-place" });
        let store = CanvasStore::new();
        let (rev, name, key) = read(&store, &root);
        assert_eq!((name.as_str(), rev.len()), ("aaaa", 16));
        assert_eq!(read(&store, &root).0, rev, "nothing changed");
        rewrite(&file, "bbbb", by_rename);
        let (next, name, same_key) = read(&store, &root);
        assert_eq!(same_key, key, "the case under test: the client's key does not see it");
        assert_eq!(name, "bbbb", "by rename: {by_rename}");
        assert_ne!(next, rev);
        assert_eq!(read(&store, &root).0, next, "it stays until the next change");
        rewrite(&file, "cccc", by_rename);
        let (third, name, _) = read(&store, &root);
        assert_eq!(name, "cccc");
        assert!(third != next && third != rev);
        let _ = fs::remove_dir_all(&root);
    }
}

#[test]
fn quick_writes_of_this_process_are_all_seen() {
    let (root, _) = project("writer");
    let (store, writer) = (CanvasStore::new(), CanvasWriter::new());
    let path = ".gora/design/canvas/pages/p1/b.1-1.jsonl";
    let mut seen = vec![read(&store, &root).0];
    // no pause: inode numbers come back and the file times do not move within a tick
    for i in 0..200 {
        let name = format!("{i:04}");
        writer.write_design_atomic(&root, path.trim_start_matches(".gora/design/"), board(&name).as_bytes(), 1 << 20).unwrap();
        let (rev, got, _) = read(&store, &root);
        assert_eq!(got, name);
        assert_ne!(Some(&rev), seen.last(), "write {i}");
        seen.push(rev);
    }
    let _ = fs::remove_dir_all(&root);
}
