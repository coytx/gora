//! Times of the heavy jobs on the inputs `ts/bench.ts` uses: warm, median of 5.
//! `cargo run --release --example bench -p gora-jobs -- install /rust/golden/jobs/bench-bin`, then
//! `ts.sh ts/bench.ts rust`: both sides run one after the other in one container.
use gora_jobs::archive::{FileJobs, JobAccess, JobLimits, JobState};
use gora_jobs::control::{Control, DiskGate};
use gora_jobs::drive::{Manager, ManagerOptions};
use gora_jobs::janitor::scan::{disk_usage, scan_artifact};
use gora_jobs::verify::fingerprint::{self, FingerprintRequest, Memo, TreeSnapshot};
use gora_jobs::{node_modules, remove, search};
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

const SETUP: &str = r#"
set -e
rm -rf /tmp/b; mkdir -p /tmp/b/tree /tmp/b/repo /tmp/b/diff
cd /tmp/b/tree
for d in $(seq 1 200); do mkdir d$d; for f in $(seq 1 100); do echo "line $d $f" > d$d/f$f; done; done
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
cd /tmp/b/repo; git init -q .
for d in $(seq 1 50); do mkdir d$d; for f in $(seq 1 100); do echo "export const v$f = $d" > d$d/f$f.ts; done; done
git add -A; git commit -qm one
for d in $(seq 1 50); do echo changed >> d$d/f1.ts; echo changed >> d$d/f2.ts; echo new > d$d/untracked.ts; done
cd /tmp/b/diff; git init -q .; echo base > base; git add -A; git commit -qm one
for f in $(seq 100 299); do seq 1 20 > u$f.txt; done
"#;

fn time(what: &str, mut before: impl FnMut(), mut run: impl FnMut()) {
    let mut all = Vec::new();
    for i in 0..6 {
        before();
        let at = Instant::now();
        run();
        if i > 0 {
            all.push(at.elapsed().as_secs_f64() * 1e3);
        }
    }
    all.sort_by(f64::total_cmp);
    println!("BENCH {what} {:.2}", all[2]);
}

fn sh(script: &str) {
    assert!(Command::new("sh").args(["-c", script]).status().expect("sh").success());
}

struct Deps(HashMap<String, String>);

impl fingerprint::Deps for Deps {
    fn git(&self, cwd: &str, args: &[&str], input: Option<Vec<u8>>) -> gora_jobs::Result<String> {
        let mut command = Command::new("git");
        command.args(["-c", "core.quotepath=off"]).args(args).current_dir(cwd);
        gora_jobs::git::output_text(&mut command, input, Default::default(), &Control::new())
    }
    fn probe(&self, _command: &str, _cwd: &str) -> Option<String> {
        None
    }
    fn docker_image_id(&self, _image: &str) -> Option<String> {
        None
    }
    fn now(&self) -> i64 {
        1
    }
    fn env(&self) -> &HashMap<String, String> {
        &self.0
    }
}

fn wait(jobs: &FileJobs, id: &str) {
    loop {
        let job = jobs.get(id).expect("job");
        if job.state != JobState::Running {
            assert_eq!(job.state, JobState::Done);
            return;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn main() {
    // `-- install <path>` copies this program out, so that it can run in the container of the TypeScript
    // bench, whose /tmp is in memory like the one the TypeScript measures on.
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).is_some_and(|a| a == "install") {
        let to = Path::new(&args[2]);
        std::fs::create_dir_all(to.parent().expect("parent")).expect("mkdir");
        let _ = std::fs::remove_file(to);
        std::fs::copy(std::env::current_exe().expect("exe"), to).expect("copy");
        return;
    }
    sh(SETUP);
    let design = Path::new("/data/sample-design");
    time("du", || {}, || {
        disk_usage(design, Duration::from_secs(30), &Control::new()).expect("du");
    });
    time("scan", || {}, || {
        scan_artifact(design, &Control::new()).expect("scan");
    });
    time("delete", || sh("rm -rf /tmp/b/copy; cp -a /tmp/b/tree /tmp/b/copy"), || {
        remove::remove_all(Path::new("/tmp/b/copy"), &Control::new()).expect("remove");
    });
    // the same hard-linked tree as `cp -al`, through node_modules provisioning
    sh("mkdir -p /tmp/b/nm/root /tmp/b/nm/wt && cp -a /tmp/b/tree /tmp/b/nm/root/node_modules");
    time("hardlink", || sh("rm -rf /tmp/b/nm/wt/node_modules"), || {
        node_modules::provision_node_modules(Path::new("/tmp/b/nm/wt"), Path::new("/tmp/b/nm/root"), &Control::new()).expect("copy");
    });

    std::fs::create_dir_all("/tmp/b/fm/library").expect("mkdir");
    sh("cp -a /data/sample-design/canvas /tmp/b/fm/library/canvas");
    let manager = Arc::new(Manager::new(ManagerOptions::new("/tmp/b/fm", &["library"])).expect("manager"));
    let jobs = FileJobs::new(manager.clone(), JobLimits { free_bytes: Some(100 << 30), ..JobLimits::default() }, DiskGate::new(2));
    let compress = || {
        let job = jobs.compress(&["library/canvas".to_owned()], None, Some("a"), JobAccess::default(), "Archive").expect("compress");
        wait(&jobs, &job.id);
    };
    time("zip", || {
        let _ = std::fs::remove_file("/tmp/b/fm/library/a.zip");
    }, compress);
    println!("zip size {}", std::fs::metadata("/tmp/b/fm/library/a.zip").expect("zip").len());
    time("unzip", || sh("rm -rf /tmp/b/fm/library/out; mkdir /tmp/b/fm/library/out"), || {
        let job = jobs.extract("library/a.zip", Some("library/out"), JobAccess::default(), "Archive").expect("extract");
        wait(&jobs, &job.id);
    });

    let options = search::SearchOptions {
        ignored_directory_names: vec!["node_modules".into()],
        tools: vec![(search::Tool::Grep, "/usr/bin/grep".into())],
        ..Default::default()
    };
    let query: search::ContentQuery = serde_json::from_value(serde_json::json!({ "query": "button" })).expect("query");
    time("search", || {}, || {
        search::search_content(&manager, &options, &query, &Control::new()).expect("search");
    });

    let deps = Deps(HashMap::from([("PATH".to_owned(), "/usr/bin:/bin".to_owned())]));
    let request = FingerprintRequest {
        command: "npm test".into(),
        inputs: vec!["d1*/**".into()],
        env: vec![],
        images: vec![],
        cwd: ".".into(),
        extra_env: Default::default(),
        toolchain: vec![],
    };
    time("fingerprint", || {}, || {
        let snapshot = fingerprint::snapshot_tree("/tmp/b/repo", &deps).expect("snapshot");
        fingerprint::compute_fingerprint(&snapshot, &request, None, &deps, &Memo::default()).expect("fingerprint");
    });

    let listed = Command::new("git").args(["-C", "/data/sample-code", "ls-files", "-s", "-z"]).output().expect("git");
    let text = String::from_utf8_lossy(&listed.stdout);
    let blobs = text
        .split('\0')
        .filter_map(|line| line.split_once('\t').map(|(info, path)| (path.to_owned(), info.split(' ').nth(1).unwrap_or("").to_owned())))
        .collect();
    let snapshot = TreeSnapshot { root: "/data/sample-code".into(), blobs, head: Some("x".into()), dirty: Default::default(), untracked: Default::default() };
    println!("sample paths {}", snapshot.blobs.len());
    let inputs: Vec<String> = ["docs/**/*.{ts,tsx,sol,md}", "**/*.rs", "backend/**", "**/*.json", "package.json"].map(String::from).into();
    time("select", || {}, || {
        fingerprint::select_inputs(&snapshot, &inputs, ".");
    });
    println!("selected {}", fingerprint::select_inputs(&snapshot, &inputs, ".").files.len());

    let mut names: Vec<String> = std::fs::read_dir("/tmp/b/diff")
        .expect("dir")
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| n.starts_with('u'))
        .collect();
    names.sort();
    time("untracked", || {}, || {
        let out = gora_jobs::git::untracked_diff(Path::new("/tmp/b/diff"), &names, &Control::new()).expect("diff");
        assert_eq!(out.matches("diff --git ").count(), 200);
    });
}
