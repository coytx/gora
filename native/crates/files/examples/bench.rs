//! The operations of `bench.ts` (original code) on the same inputs. Usage: bench index|big|drive|png
use gora_files::catalog::NameCatalog;
use gora_files::drive::{Drive, DriveOptions, ListInput, SearchInput, SortKey, folder_count};
use gora_files::hash::hash_file;
use gora_files::index::{IndexOptions, SharedFileIndex, SharedRoot, Store};
use gora_files::png::{crop_png_rows, decode_png_bitmap, diff_regions};
use gora_files::rules::{SHARED_FILES_IGNORED_DIRECTORIES as IGNORED, shared_files_ignored_paths};
use gora_files::service::{Service, ServiceOptions, start_server_shared_files};
use gora_files::{NameQuery, SharedFileChange};
use std::hint::black_box;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

const B: &str = "/golden/files/bench";
const OUT: &str = "/rust/w/gora-files/bench";

fn report(what: &str, times: &[f64], extra: &str) {
    let mut sorted = times.to_vec();
    sorted.sort_by(f64::total_cmp);
    let all: Vec<String> = times.iter().map(|t| format!("{t:.1}")).collect();
    println!("BENCH {what} | {:.2} ms | {} {extra}", sorted[sorted.len() / 2], all.join(" "));
}

fn timed<T>(what: &str, mut run: impl FnMut() -> T) -> T {
    let mut times = Vec::new();
    let mut last = None;
    for _ in 0..5 {
        let began = Instant::now();
        last = Some(black_box(run()));
        times.push(began.elapsed().as_secs_f64() * 1000.0);
    }
    report(what, &times, "");
    last.unwrap()
}

fn rss() -> String {
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    status.lines().find(|l| l.starts_with("VmRSS")).map_or(String::new(), |l| l.split_whitespace().skip(1).collect::<Vec<_>>().join(" "))
}

fn start(profile: &str, files: &str, watch: bool) -> Service {
    let mut options = ServiceOptions::new(profile, files, Box::new(|_: &[SharedFileChange]| Ok(())));
    options.watch = watch;
    options.log = Arc::new(|_| {});
    start_server_shared_files(options).unwrap()
}

fn index() {
    let files = format!("{B}/files");
    let mut n = 0;
    timed("first pass + persist, 40k files", || {
        n += 1;
        start(&format!("{OUT}/profile-{n}"), &files, false).stop();
    });
    let service = start(&format!("{OUT}/profile-{n}"), &files, false);
    timed("unchanged pass, 40k files", || service.index.lock().unwrap().reconcile_quiet().unwrap());
    let (heap, records) = {
        let index = service.index.lock().unwrap();
        (index.memory_bytes(), index.size())
    };
    println!("record heap {heap} bytes for {records} records");
    service.stop();
    timed("start: load + unchanged pass, 40k files", || start(&format!("{OUT}/profile-{n}"), &files, false).stop());
    let design = || {
        SharedFileIndex::new(
            IndexOptions {
                roots: vec![SharedRoot { id: "design".into(), path: "/data/sample-design".into(), writable: false }],
                ignored_directory_names: IGNORED.iter().map(|s| (*s).to_owned()).collect(),
                ignored_paths: shared_files_ignored_paths(None),
                ..IndexOptions::default()
            },
            Store::in_memory().unwrap(),
        )
        .unwrap()
    };
    let mut held = design();
    held.reconcile_quiet().unwrap();
    timed("first pass (hashing), design folder", || {
        held = design();
        held.reconcile_quiet().unwrap();
    });
    timed("unchanged pass, design folder", || held.reconcile_quiet().unwrap());
}

fn big() {
    let profile = format!("{OUT}/million");
    std::fs::create_dir_all(format!("{profile}/data")).unwrap();
    std::fs::copy(format!("{B}/million/data/shared-files-index.db"), format!("{profile}/data/shared-files-index.db")).unwrap();
    let empty = format!("{OUT}/million-files");
    let roots = ["workspaces", "library"].map(|r| format!("{empty}/{r}"));
    for root in &roots {
        std::fs::create_dir_all(root).unwrap();
        std::fs::set_permissions(root, std::fs::Permissions::from_mode(0o000)).unwrap();
    }
    let before = rss();
    let began = Instant::now();
    let service = start(&profile, &empty, true);
    report("load 1,000,000 rows", &[began.elapsed().as_secs_f64() * 1000.0], &format!("rss {} (was {before})", rss()));
    let index = || service.index.lock().unwrap();
    index().reconcile_quiet().unwrap();
    timed("full pass over 1,000,000 records (no disk)", || index().reconcile_quiet().unwrap());
    println!("rss after passes {}; record heap {} bytes", rss(), index().memory_bytes());
    let id = "00000000-0000-4000-8000-0000000c3500";
    timed("get by id x100", || (0..100).filter(|_| index().get(id).unwrap().is_some()).count());
    let found = timed("get by path x100", || {
        (0..100).filter(|_| index().get_by_path("workspaces", "project-99/src/module-9/component-999999.png").unwrap().is_some()).count()
    });
    println!("found {found}");
    timed("page of 20000 records at offset 500000", || index().page(500_000, 20_000, None).unwrap().records.len());
    timed("scoped refresh of one folder", || index().refresh(&[("workspaces", "project-7/src/module-3")]).unwrap());
    for needle in ["component-99999", "module-3", "onent-123", "zzzzzz"] {
        let hits = timed(&format!("catalog search \"{needle}\" (limit 2000)"), || {
            service.catalog.search_names(&NameQuery { needle, limit: 2000, ..NameQuery::default() }).unwrap().len()
        });
        println!("hits {hits}");
    }
    service.stop();
    for root in &roots {
        std::fs::set_permissions(root, std::fs::Permissions::from_mode(0o770)).unwrap();
    }
}

fn drive() {
    let make = |files_root: &str, roots: &[&str]| {
        Drive::new(DriveOptions {
            files_root: files_root.into(),
            roots: roots.iter().map(|s| (*s).to_owned()).collect(),
            ignored_directory_names: IGNORED.iter().map(|s| (*s).to_owned()).collect(),
            catalog: None,
            hidden_paths: None,
        })
    };
    let fm = make(&format!("{B}/files"), &["workspaces", "library"]);
    for (sort, label) in [(SortKey::Name, "name"), (SortKey::Mtime, "mtime")] {
        let input = ListInput { path: "workspaces/wide".into(), sort, limit: Some(500), ..ListInput::default() };
        timed(&format!("list 20000 entries, sort {label}"), || fm.list(&input).unwrap().total);
    }
    let count = |drive: &Drive, path: &str| {
        let (target, _) = drive.locate(path).unwrap();
        folder_count(Path::new(&target.abs), &mut |_| true)
    };
    println!("{:?}", timed("folder size, 40k files", || count(&fm, "workspaces")));
    let sample = make("/", &["sample"]);
    for needle in ["zzqqzz", "readme"] {
        let input = SearchInput { query: needle.into(), ..SearchInput::default() };
        let hits = timed(&format!("walk search \"{needle}\" over /data/sample-code"), || sample.search(&input).unwrap().len());
        println!("hits {hits}");
    }
    let target = std::env::args().nth(2).unwrap_or_else(|| "tmp".into());
    println!("{:?}", timed("folder size, sample subfolder", || count(&sample, &format!("sample-code/{target}"))));
}

fn png() {
    fn walk(dir: &Path, files: &mut Vec<std::path::PathBuf>) {
        let mut entries: Vec<_> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap()).collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            if entry.file_type().unwrap().is_dir() {
                walk(&path, files);
            } else if path.extension().is_some_and(|x| x.eq_ignore_ascii_case("png")) {
                files.push(path);
            }
        }
    }
    let mut files = Vec::new();
    walk(Path::new("/data/sample-design"), &mut files);
    let pictures: Vec<Vec<u8>> = files.iter().step_by(9).map(|f| std::fs::read(f).unwrap()).collect();
    let what = format!("{} design pictures", pictures.len());
    let bitmaps = timed(&format!("decode {what}"), || pictures.iter().map(|p| decode_png_bitmap(p).unwrap()).collect::<Vec<_>>());
    let bytes = timed(&format!("crop {what}"), || pictures.iter().filter_map(|p| crop_png_rows(p, 100.0, 800.0)).map(|c| c.len()).sum::<usize>());
    println!("crop output bytes {bytes}");
    timed(&format!("diff {} pairs", bitmaps.len() - 1), || bitmaps.windows(2).map(|w| diff_regions(&w[0], &w[1]).after.len()).sum::<usize>());
    println!("{}", timed("sha256 of a 256 MB file (cached)", || hash_file(Path::new(&format!("{B}/big.bin"))).unwrap()));
}

fn main() {
    std::fs::create_dir_all(OUT).unwrap();
    match std::env::args().nth(1).as_deref() {
        Some("index") => {
            let _ = std::fs::remove_dir_all(OUT);
            index();
            let _ = std::fs::remove_dir_all(OUT);
        }
        Some("big") => {
            big();
            let _ = std::fs::remove_dir_all(OUT);
        }
        Some("drive") => drive(),
        Some("png") => png(),
        _ => eprintln!("usage: bench index|big|drive|png"),
    }
}
