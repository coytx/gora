//! Deleting, copying and linking on real trees in the temp folder: links, races, hostile names, cancel and turns.
use gora_jobs::control::{Control, DiskGate, SLICE};
use gora_jobs::error::Error;
use gora_jobs::git::LineCounts;
use gora_jobs::janitor::scan::{clear_cache, regenerable_folders, remove_artifact, remove_path, strip_regenerable, worktree_is_clean};
use gora_jobs::node_modules::{Mode, break_shared_links, find_node_modules_folders, provision_node_modules};
use gora_jobs::remove::{remove_all, remove_below};
use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

fn put(path: impl AsRef<Path>, data: &str) {
    let path = path.as_ref();
    fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    fs::write(path, data).expect("write");
}

struct Ground {
    _dir: tempfile::TempDir,
    root: PathBuf,
}

/// A temp folder with a "victim" tree that nothing may ever touch.
fn ground() -> Ground {
    let dir = tempfile::tempdir().expect("temp");
    let root = fs::canonicalize(dir.path()).expect("canonical");
    put(root.join("victim/keep.txt"), "keep");
    put(root.join("victim/deep/also.txt"), "also");
    Ground { _dir: dir, root }
}

impl Ground {
    fn at(&self, rel: &str) -> PathBuf {
        self.root.join(rel)
    }

    fn victim_is_whole(&self) {
        assert_eq!(fs::read_to_string(self.at("victim/keep.txt")).expect("victim"), "keep");
        assert_eq!(fs::read_to_string(self.at("victim/deep/also.txt")).expect("victim"), "also");
    }

    fn str(&self, rel: &str) -> String {
        self.at(rel).to_str().expect("utf8").to_owned()
    }
}

#[test]
fn delete_never_follows_links_or_trips_on_names() {
    let g = ground();
    let tree = g.at("tree");
    for name in [&b"a\nb"[..], b"-rf", b"...", b"..a", b"sp ace ", b"\xff\xfe", "фото".as_bytes(), &[b'x'; 255]] {
        put(tree.join(OsStr::from_bytes(name)), "n");
        put(tree.join("dirs").join(OsStr::from_bytes(name)).join("f"), "n");
    }
    symlink(g.at("victim"), tree.join("to-victim")).expect("link");
    symlink(g.at("victim/keep.txt"), tree.join("to-file")).expect("link");
    symlink("..", tree.join("up")).expect("link");
    symlink("/nowhere", tree.join("dangling")).expect("link");
    fs::hard_link(g.at("victim/keep.txt"), tree.join("hard")).expect("hard");
    remove_all(&tree, &Control::new()).expect("remove");
    assert!(!tree.exists());
    g.victim_is_whole();
    // A link as the thing to delete goes alone, and an absent path is not an error.
    symlink(g.at("victim"), g.at("alias")).expect("link");
    remove_all(&g.at("alias"), &Control::new()).expect("unlink");
    remove_all(&g.at("nothing"), &Control::new()).expect("absent");
    g.victim_is_whole();
}

#[test]
fn delete_of_a_tree_deeper_than_a_path_may_be() {
    use rustix::fs::{CWD, Mode as FsMode, OFlags, mkdirat, openat};
    let g = ground();
    let top = g.at("deep");
    fs::create_dir(&top).expect("mkdir");
    let flags = OFlags::RDONLY | OFlags::DIRECTORY;
    let mut folder = openat(CWD, &top, flags, FsMode::empty()).expect("open");
    for _ in 0..3000 {
        mkdirat(&folder, "d", FsMode::from_raw_mode(0o700)).expect("mkdirat");
        folder = openat(&folder, "d", flags, FsMode::empty()).expect("openat");
    }
    drop(folder);
    remove_all(&top, &Control::new()).expect("remove");
    assert!(!top.exists());
}

#[test]
fn a_folder_swapped_for_a_link_while_deleting_does_not_lead_out() {
    let g = ground();
    for round in 0..40 {
        let tree = g.at(&format!("race{round}"));
        for i in 0..60 {
            put(tree.join(format!("swap/deep/f{i}")), "x");
            put(tree.join(format!("other/f{i}")), "x");
        }
        let stop = Arc::new(AtomicBool::new(false));
        let swapper = std::thread::spawn({
            let (stop, tree, victim) = (stop.clone(), tree.clone(), g.at("victim"));
            move || {
                while !stop.load(Ordering::Relaxed) {
                    // the folder becomes a link to the victim and back
                    let _ = fs::rename(tree.join("swap"), tree.join("aside"));
                    let _ = symlink(&victim, tree.join("swap"));
                    std::thread::yield_now();
                    let _ = fs::remove_file(tree.join("swap"));
                    let _ = fs::rename(tree.join("aside"), tree.join("swap"));
                }
            }
        });
        // It may fail, as the folder keeps changing; it must never reach the victim.
        let _ = remove_all(&tree, &Control::new());
        stop.store(true, Ordering::Relaxed);
        swapper.join().expect("swapper");
        g.victim_is_whole();
    }
}

#[test]
fn delete_below_refuses_a_linked_parent_and_a_way_out() {
    let g = ground();
    let root = g.at("root");
    put(root.join("a/b/c"), "c");
    symlink(g.at("victim"), root.join("alias")).expect("link");
    let control = Control::new();
    for bad in [root.join("alias/keep.txt"), root.join("alias/deep"), g.at("victim/keep.txt"), root.join("a/../../victim"), root.clone()] {
        assert!(remove_below(&root, &bad, false, &control).is_err(), "{}", bad.display());
    }
    g.victim_is_whole();
    remove_below(&root, &root.join("alias"), false, &control).expect("the link itself");
    remove_below(&root, &root.join("a/b"), false, &control).expect("a folder");
    assert!(root.join("a").exists() && !root.join("a/b").exists() && !root.join("alias").exists());
    // A root that is a link is followed only when asked.
    symlink(&root, g.at("root-link")).expect("link");
    put(root.join("a/x"), "x");
    assert!(remove_below(&g.at("root-link"), &g.at("root-link/a"), false, &control).is_err());
    remove_below(&g.at("root-link"), &g.at("root-link/a"), true, &control).expect("followed");
    assert!(!root.join("a").exists());
    g.victim_is_whole();
}

#[test]
fn cancelled_work_deletes_nothing() {
    let g = ground();
    put(g.at("tree/a/b"), "b");
    let control = Control::new();
    control.cancel();
    assert!(matches!(remove_all(&g.at("tree"), &control), Err(Error::Cancelled)));
    assert!(matches!(remove_path(&g.at("tree"), &control), Err(Error::Cancelled)));
    assert!(g.at("tree/a/b").exists());
}

#[test]
fn a_waiting_job_gets_the_disk_after_a_slice() {
    let gate = DiskGate::new(1);
    let long = Control::gated(gate.clone());
    let mut turn = long.turn().expect("first");
    let ran = Arc::new(AtomicBool::new(false));
    let short = std::thread::spawn({
        let (gate, ran) = (gate.clone(), ran.clone());
        move || {
            let control = Control::gated(gate);
            let _turn = control.turn().expect("second");
            ran.store(true, Ordering::SeqCst);
        }
    });
    while !gate.contended() {
        std::thread::yield_now();
    }
    for _ in 0..SLICE {
        assert!(!ran.load(Ordering::SeqCst));
        turn.step().expect("step");
    }
    assert!(ran.load(Ordering::SeqCst), "the other job ran before this one went on");
    drop(turn);
    short.join().expect("short");
    // A job that waits for the disk can be cancelled.
    let holder = long.turn().expect("again");
    let waiting = Control::gated(gate.clone());
    let cancel = waiting.clone();
    let thread = std::thread::spawn(move || matches!(waiting.turn(), Err(Error::Cancelled)));
    while !gate.contended() {
        std::thread::yield_now();
    }
    cancel.cancel();
    assert!(thread.join().expect("waiter"));
    drop(holder);
}

#[test]
fn janitor_deletes_only_what_the_policy_allows() {
    let g = ground();
    let worktrees = g.str("worktrees");
    let worktree = g.str("worktrees/p/t");
    let projects = [g.str("projects/p")];
    for rel in ["node_modules/x/i.js", "src/a.ts", "ui/.next/cache", "ui/src/i.ts", "dist/tracked.js", "keep/deeper/node_modules/n"] {
        put(format!("{worktree}/{rel}"), "x");
    }
    put(format!("{worktree}/.gitignore"), "node_modules\n.next/\nbuild\n");
    symlink(g.at("victim"), format!("{worktree}/build")).expect("link");
    let git = |args: &[&str]| {
        let ok = std::process::Command::new("git").current_dir(&worktree).args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args).output().expect("git");
        assert!(ok.status.success(), "{}", String::from_utf8_lossy(&ok.stderr));
    };
    git(&["init", "-q"]);
    git(&["add", ".gitignore", "src", "ui/src", "dist"]);
    git(&["commit", "-qm", "one"]);
    let control = Control::new();
    let mut found = regenerable_folders(&worktree, &control).expect("folders");
    found.sort();
    assert_eq!(found, [format!("{worktree}/build"), format!("{worktree}/node_modules"), format!("{worktree}/ui/.next")]);
    // keep/deeper/node_modules is out of reach: only the top level and one folder below it are looked at
    assert!(worktree_is_clean(&worktree, &control).expect("status"));
    put(format!("{worktree}/.gora/note"), "n");
    assert!(worktree_is_clean(&worktree, &control).expect("status"));
    put(format!("{worktree}/new.txt"), "n");
    assert!(!worktree_is_clean(&worktree, &control).expect("status"));

    for bad in [format!("{worktree}/src"), format!("{worktree}/keep/deeper/node_modules"), worktree.clone(), g.str("victim"), format!("{worktree}/../node_modules"), format!("{worktree}//node_modules")] {
        assert!(strip_regenerable(&worktree, &bad, &worktrees, &projects, &control).is_err(), "{bad}");
    }
    // a worktree that is not under the worktrees folder
    assert!(strip_regenerable(&g.str("victim"), &g.str("victim/node_modules"), &worktrees, &projects, &control).is_err());
    for folder in &found {
        strip_regenerable(&worktree, folder, &worktrees, &projects, &control).expect("strip");
        assert!(fs::symlink_metadata(folder).is_err(), "{folder}");
    }
    g.victim_is_whole();
    assert!(Path::new(&worktree).join("src/a.ts").exists());

    let artifacts = g.str("artifacts");
    put(format!("{artifacts}/p/task/log"), "l");
    symlink(g.at("victim"), format!("{artifacts}/alias")).expect("link");
    for bad in [artifacts.clone(), format!("{artifacts}/alias"), format!("{artifacts}/alias/deep"), g.str("victim"), format!("{artifacts}/../victim")] {
        assert!(remove_artifact(&artifacts, &bad, &control).is_err(), "{bad}");
    }
    remove_artifact(&artifacts, &format!("{artifacts}/p/task"), &control).expect("artifact");
    assert!(!Path::new(&artifacts).join("p/task").exists());
    g.victim_is_whole();

    let cache = g.str("cache");
    put(format!("{cache}/a/b"), "b");
    symlink(g.at("victim"), format!("{cache}/out")).expect("link");
    clear_cache(&cache, &control).expect("clear");
    assert_eq!(fs::read_dir(&cache).expect("kept").count(), 0);
    symlink(g.at("victim"), g.at("cache-link")).expect("link");
    assert!(clear_cache(&g.str("cache-link"), &control).is_err());
    g.victim_is_whole();
}

/// The cases of `project-workspace/__tests__/workspace.test.ts`.
#[test]
fn node_modules_of_a_worktree() {
    let g = ground();
    let (root, wt) = (g.at("root"), g.at("wt"));
    put(root.join("node_modules/pkg/index.js"), "x");
    put(root.join("node_modules/.cache/c"), "c");
    put(root.join("node_modules/.prisma/client/index.js"), "root-client");
    put(root.join("node_modules/.pnpm/prisma@5.0.0/node_modules/prisma/engine"), "root-engine");
    put(root.join("node_modules/pkg/node_modules/nested/n"), "n");
    put(root.join("packages/ui/node_modules/a/i"), "a");
    symlink("pkg/index.js", root.join("node_modules/link")).expect("link");
    fs::create_dir_all(wt.join("packages/ui")).expect("mkdir");
    let mut found = find_node_modules_folders(&root);
    found.sort();
    assert_eq!(found, ["node_modules", "packages/ui/node_modules"]);

    let control = Control::new();
    assert!(provision_node_modules(&root, &root, &control).expect("root itself").folders.is_empty());
    let result = provision_node_modules(&wt, &root, &control).expect("provision");
    assert_eq!(result.folders.len(), 2);
    assert!(result.folders.iter().all(|f| matches!(f.mode, Mode::Hardlink | Mode::Clone)), "{:?}", result.folders);
    let nm = wt.join("node_modules");
    assert!(fs::symlink_metadata(&nm).expect("made").is_dir());
    assert!(nm.join("pkg/index.js").exists() && !nm.join(".cache").exists() && root.join("node_modules/.cache/c").exists());
    assert_eq!(fs::read_link(nm.join("link")).expect("kept a link"), Path::new("pkg/index.js"));
    assert!(wt.join("packages/ui/node_modules/a/i").exists());
    assert!(!wt.join("node_modules.gora-tmp").exists());
    // in-place writers never reach the root
    fs::write(nm.join(".prisma/client/index.js"), "task-client").expect("write");
    fs::write(nm.join(".pnpm/prisma@5.0.0/node_modules/prisma/engine"), "task-engine").expect("write");
    assert_eq!(fs::read_to_string(root.join("node_modules/.prisma/client/index.js")).expect("root"), "root-client");
    assert_eq!(fs::read_to_string(root.join("node_modules/.pnpm/prisma@5.0.0/node_modules/prisma/engine")).expect("root"), "root-engine");
    let again = provision_node_modules(&wt, &root, &control).expect("again");
    assert!(again.folders.iter().all(|f| f.mode == Mode::Present));
    break_shared_links(&nm, &control).expect("break twice");

    // a copy that fails leaves a symlink and no staging folder; a later good one replaces the link
    let (root2, wt2) = (g.at("root2"), g.at("wt2"));
    put(root2.join("node_modules/locked/secret"), "s");
    fs::create_dir(&wt2).expect("mkdir");
    fs::set_permissions(root2.join("node_modules/locked"), fs::Permissions::from_mode(0o000)).expect("chmod");
    let failed = provision_node_modules(&wt2, &root2, &control).expect("fallback");
    fs::set_permissions(root2.join("node_modules/locked"), fs::Permissions::from_mode(0o755)).expect("chmod back");
    // the tests may run as root, to whom no folder is locked
    if rustix::process::geteuid().is_root() {
        eprintln!("skipped: the fallback cannot be provoked as root");
        return;
    }
    assert_eq!(failed.folders[0].mode, Mode::Symlink);
    assert_eq!(fs::read_link(wt2.join("node_modules")).expect("link"), root2.join("node_modules"));
    assert!(fs::symlink_metadata(wt2.join("node_modules.gora-tmp")).is_err());
    let repaired = provision_node_modules(&wt2, &root2, &control).expect("copy now");
    assert!(matches!(repaired.folders[0].mode, Mode::Hardlink | Mode::Clone));
    assert!(fs::symlink_metadata(wt2.join("node_modules")).expect("real").is_dir());
    assert!(root2.join("node_modules/locked/secret").exists());
}

#[test]
fn line_counts_of_untracked_files() {
    let g = ground();
    let tree = g.at("tree");
    put(tree.join("three"), "1\n2\n3\n");
    put(tree.join("no-end"), "1\n2");
    put(tree.join("empty"), "");
    put(tree.join("big"), &"x\n".repeat(600_000));
    symlink(g.at("victim/keep.txt"), tree.join("out")).expect("link");
    let files: Vec<String> = ["three", "no-end", "empty", "big", "out", "absent", "../victim/keep.txt"].map(String::from).into();
    let counts = LineCounts::default();
    let first = counts.count(&tree, &files, &Control::new()).expect("count");
    assert_eq!(first[3..], [None, None, None, None]);
    assert_eq!(counts.count(&tree, &files, &Control::new()).expect("cached"), first);
    put(tree.join("three"), "1\n2\n3\n4\n5\n");
    assert_ne!(counts.count(&tree, &files, &Control::new()).expect("changed")[0], first[0]);
    println!("line counts: {first:?}");
}
