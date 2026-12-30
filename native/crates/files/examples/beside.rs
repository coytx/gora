//! The operations of `ts/bench-beside.ts` (the fixed TypeScript) on the same inputs: passes, and what reads and saves
//! wait for meanwhile. `--locked` also measures the passes that hold the lock. Usage: beside <scratch dir> [--locked]
use gora_files::index::{IndexOptions, PosixCommitter, Reader, SharedFileIndex, SharedRoot, Store, YieldHook, read_version_shared, reconcile_shared};
use gora_files::rules::{SHARED_FILES_IGNORED_DIRECTORIES as IGNORED, shared_files_ignored_paths};
use std::collections::VecDeque;
use std::hint::black_box;
use std::io::Write;
use std::sync::{Arc, Mutex, TryLockError, mpsc};
use std::time::{Duration, Instant};

fn report(what: &str, times: &[f64], extra: &str) {
    let all: Vec<String> = times.iter().map(|t| format!("{t:.1}")).collect();
    println!("BENCH {what} | {:.2} ms | {} {extra}", median(times), all.join(" "));
}

fn median(times: &[f64]) -> f64 {
    let mut sorted = times.to_vec();
    sorted.sort_by(f64::total_cmp);
    sorted[sorted.len() / 2]
}

fn timed(what: &str, mut run: impl FnMut()) {
    let times: Vec<f64> = (0..5).map(|_| elapsed(&mut run)).collect();
    report(what, &times, "");
}

fn elapsed(run: impl FnOnce()) -> f64 {
    let began = Instant::now();
    run();
    began.elapsed().as_secs_f64() * 1000.0
}

/// Reads waiting for the lock's holder to serve them, as `gora-core` queues them.
type Queue = Arc<Mutex<VecDeque<mpsc::SyncSender<bool>>>>;

fn hook(queue: &Queue, id: Arc<Mutex<String>>) -> YieldHook {
    let queue = queue.clone();
    Box::new(move |reader: Reader<'_>| {
        loop {
            let Some(answer) = queue.lock().unwrap().pop_front() else { return };
            let _ = answer.send(reader.get(&id.lock().unwrap()).unwrap().is_some());
        }
    })
}

fn get(index: &Mutex<SharedFileIndex>, queue: &Queue, id: &Mutex<String>) {
    let (sender, answer) = mpsc::sync_channel(1);
    queue.lock().unwrap().push_back(sender);
    loop {
        let live = match index.try_lock() {
            Ok(live) => Some(live),
            Err(TryLockError::Poisoned(live)) => Some(live.into_inner()),
            Err(TryLockError::WouldBlock) => None,
        };
        if let Some(live) = live {
            while let Some(waiting) = queue.lock().unwrap().pop_front() {
                let _ = waiting.send(live.get(&id.lock().unwrap()).unwrap().is_some());
            }
        }
        if let Ok(found) = answer.recv_timeout(Duration::from_millis(2)) {
            black_box(found);
            return;
        }
    }
}

struct Case {
    index: Arc<Mutex<SharedFileIndex>>,
    queue: Queue,
    id: Arc<Mutex<String>>,
    locked: bool,
}

impl Case {
    fn new(roots: &[(&str, String)], profile: Option<&str>, locked: bool) -> Self {
        let options = IndexOptions {
            roots: roots.iter().map(|(id, path)| SharedRoot { id: (*id).into(), path: path.clone(), writable: true }).collect(),
            ignored_directory_names: IGNORED.iter().map(|s| (*s).to_owned()).collect(),
            ignored_paths: shared_files_ignored_paths(None),
            committer: Box::new(PosixCommitter),
            ..IndexOptions::default()
        };
        let store = match profile {
            Some(profile) => {
                std::fs::create_dir_all(profile).unwrap();
                Store::open(profile.as_ref()).unwrap()
            }
            None => Store::in_memory().unwrap(),
        };
        let mut index = SharedFileIndex::new(options, store).unwrap();
        let queue: Queue = Arc::default();
        let id: Arc<Mutex<String>> = Arc::default();
        index.set_yield_hook(Some(hook(&queue, id.clone())));
        Self { index: Arc::new(Mutex::new(index)), queue, id, locked }
    }

    fn pass(&self) {
        Self::run(&self.index, self.locked);
    }

    fn run(index: &Mutex<SharedFileIndex>, locked: bool) {
        if locked { index.lock().unwrap().reconcile_quiet().unwrap() } else { reconcile_shared(index).unwrap() }
    }

    fn pass_in_background(&self) -> std::thread::JoinHandle<()> {
        let (index, locked) = (self.index.clone(), self.locked);
        std::thread::spawn(move || Self::run(&index, locked))
    }

    fn id_of(&self, root: &str, path: &str) -> String {
        self.index.lock().unwrap().get_by_path(root, path).unwrap().unwrap().id
    }

    /// A read every 2 ms while a pass runs: how late each was answered.
    fn reading(&self) -> (Vec<f64>, f64) {
        let began = Instant::now();
        let pass = self.pass_in_background();
        let mut late = Vec::new();
        while !pass.is_finished() {
            let waited = elapsed(|| {
                std::thread::sleep(Duration::from_millis(2));
                get(&self.index, &self.queue, &self.id);
            });
            late.push((waited - 2.0).max(0.0));
        }
        pass.join().unwrap();
        (late, began.elapsed().as_secs_f64() * 1000.0)
    }
}

fn lateness(what: &str, runs: &[Vec<f64>]) {
    let longest: Vec<f64> = runs.iter().map(|r| r.iter().copied().fold(0.0, f64::max)).collect();
    report(&format!("{what}: longest wait of a read"), &longest, "");
    let middle: Vec<f64> = runs.iter().map(|r| median(r)).collect();
    let count: Vec<f64> = runs.iter().map(|r| r.len() as f64).collect();
    report(&format!("{what}: median wait of a read"), &middle, &format!("({} reads answered per pass)", median(&count)));
}

fn main() {
    let scratch = std::env::args().nth(1).expect("scratch dir");
    let modes: &[bool] = if std::env::args().any(|a| a == "--locked") { &[false, true] } else { &[false] };
    let _ = std::fs::remove_dir_all(&scratch);
    let (workspaces, library) = (format!("{scratch}/files/workspaces"), format!("{scratch}/files/library"));
    std::fs::create_dir_all(&library).unwrap();
    let mut made = Vec::new();
    let mut put = |path: String, data: String| {
        std::fs::write(&path, data).unwrap();
        made.push(path);
    };
    for d in 0..200 {
        let dir = format!("{workspaces}/p{}/s{d}", d % 20);
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..100 {
            put(format!("{dir}/report-{d}-{i}.txt"), "a".repeat((d * 100 + i) % 700));
        }
    }
    std::fs::create_dir(format!("{workspaces}/wide")).unwrap();
    for i in 0..20000 {
        put(format!("{workspaces}/wide/File {i}.txt"), "x".into());
    }
    let roots = [("workspaces", workspaces.clone()), ("library", library)];
    let mut n = 0;
    timed("first pass + persist, 40k files", || {
        n += 1;
        Case::new(&roots, Some(&format!("{scratch}/profile-{n}")), false).pass();
    });
    for &locked in modes {
        let tag = if locked { " [lock held by the pass]" } else { "" };
        let case = Case::new(&roots, Some(&format!("{scratch}/profile-{n}")), locked);
        timed(&format!("unchanged pass, 40k files{tag}"), || case.pass());
        *case.id.lock().unwrap() = case.id_of("workspaces", "wide/File 19999.txt");
        let unchanged: Vec<Vec<f64>> = (0..5).map(|_| case.reading().0).collect();
        lateness(&format!("during an unchanged pass, 40k{tag}"), &unchanged);
        let (mut changed, mut times) = (Vec::new(), Vec::new());
        for i in 0..5 {
            for path in made.iter().skip(i).step_by(10) {
                std::fs::OpenOptions::new().append(true).open(path).unwrap().write_all(b"more").unwrap();
            }
            let (late, took) = case.reading();
            changed.push(late);
            times.push(took);
        }
        report(&format!("pass over 4,000 changed of 40k files{tag}"), &times, "");
        lateness(&format!("during that pass{tag}"), &changed);
        let target = case.id_of("workspaces", "p0/s0/report-0-1.txt");
        let asked = |call: &dyn Fn()| {
            let pass = case.pass_in_background();
            std::thread::sleep(Duration::from_millis(5));
            let took = elapsed(call);
            pass.join().unwrap();
            took
        };
        let (mut versions, mut refreshes) = (Vec::new(), Vec::new());
        for _ in 0..5 {
            versions.push(asked(&|| {
                if locked {
                    black_box(case.index.lock().unwrap().read_version(&target).unwrap());
                } else {
                    black_box(read_version_shared(&case.index, &target).unwrap());
                }
            }));
            refreshes.push(asked(&|| case.index.lock().unwrap().refresh(&[("workspaces", "p3/s3")]).unwrap()));
        }
        report(&format!("readVersion of one file asked during a pass, 40k{tag}"), &versions, "");
        report(&format!("scoped refresh of one folder asked during a pass, 40k{tag}"), &refreshes, "");
    }
    for &locked in modes {
        let tag = if locked { " [lock held by the pass]" } else { "" };
        let real = Case::new(&[("workspaces", "/data/sample-design".into())], None, locked);
        real.pass();
        let size = real.index.lock().unwrap().size();
        println!("records in the design folder {size}");
        timed(&format!("unchanged pass, design folder{tag}"), || real.pass());
        *real.id.lock().unwrap() = real.index.lock().unwrap().page(size - 1, 1, None).unwrap().records[0].id.clone();
        let reads: Vec<Vec<f64>> = (0..5).map(|_| real.reading().0).collect();
        lateness(&format!("during an unchanged pass, design folder{tag}"), &reads);
    }
    let _ = std::fs::remove_dir_all(&scratch);
}
