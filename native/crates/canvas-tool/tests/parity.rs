//! Replays the tool calls recorded from the TypeScript (`/golden/canvas-tool/cases.json`) with the same fake host and compares
//! every answer, everything the host was asked to draw or review, and every file of the working copy.
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use gora_canvas::figma::FontUse;
use gora_canvas::raster::decode_png;
use gora_canvas_tool::bind::{SyncOptions, sync_canvas_screens};
use gora_canvas_tool::pick::PickOptions;
use gora_canvas_tool::{CanvasTool, ChatInfo, Claim, ClaimResult, Context, Host, Options, Page, Rejected, Role};
use serde_json::{Map, Value, json};
use sha1::{Digest, Sha1};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const NOW: f64 = 1_766_000_000_000.0;
const GOLDEN: &str = "/golden/canvas-tool/cases.json";

fn sha(data: &[u8]) -> String {
    Sha1::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}

fn crc(data: &[u8]) -> u32 {
    !data.iter().fold(!0u32, |mut c, b| {
        c ^= u32::from(*b);
        for _ in 0..8 {
            c = if c & 1 == 1 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 };
        }
        c
    })
}

fn chunk(out: &mut Vec<u8>, kind: &str, data: &[u8]) {
    out.extend((data.len() as u32).to_be_bytes());
    let mut body = kind.as_bytes().to_vec();
    body.extend(data);
    out.extend(&body);
    out.extend(crc(&body).to_be_bytes());
}

fn fake_png(seed: &[u8], w: u32, h: u32) -> Vec<u8> {
    let (w, h) = (w as usize, h as usize);
    let stride = w * 4 + 1;
    let mut raw = vec![0u8; stride * h];
    for y in 0..h {
        for x in 0..w * 4 {
            raw[y * stride + 1 + x] = if x % 4 == 3 { 255 } else { seed[(x + y * 3) % seed.len()] };
        }
    }
    let mut data = vec![0x78, 0x01];
    let parts = raw.len().div_ceil(65535);
    for (i, part) in raw.chunks(65535).enumerate() {
        data.push(u8::from(i + 1 == parts));
        data.extend((part.len() as u16).to_le_bytes());
        data.extend((part.len() as u16 ^ 0xffff).to_le_bytes());
        data.extend(part);
    }
    let (a, b) = raw.iter().fold((1u32, 0u32), |(a, b), x| {
        let a = (a + u32::from(*x)) % 65521;
        (a, (b + a) % 65521)
    });
    data.extend(((b << 16) | a).to_be_bytes());
    let mut head = Vec::new();
    head.extend((w as u32).to_be_bytes());
    head.extend((h as u32).to_be_bytes());
    head.extend([8, 6, 0, 0, 0]);
    let mut out = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    chunk(&mut out, "IHDR", &head);
    chunk(&mut out, "IDAT", &data);
    chunk(&mut out, "IEND", &[]);
    out
}

fn pixels_hash(png: &[u8]) -> String {
    match decode_png(png) {
        Ok(r) => {
            let mut all = format!("{}x{}|", r.width, r.height).into_bytes();
            all.extend(&r.data);
            sha(&all)
        }
        Err(e) => format!("not a png: {e}"),
    }
}

#[derive(Default)]
struct Fake {
    root: PathBuf,
    project_is_root: bool,
    claims: Mutex<Vec<Claim>>,
    pictures: Mutex<Vec<String>>,
    critic: Mutex<Vec<Value>>,
    browser: Mutex<bool>,
}

struct FakePage {
    html: String,
    ids: Vec<String>,
    width: u32,
    scale: f64,
    height: u32,
}

impl Page for FakePage {
    fn evaluate(&mut self, _script: &str) -> Result<Value, String> {
        let mut boxes = Map::new();
        let mut text = Map::new();
        for (i, id) in self.ids.iter().enumerate() {
            let b = [(i * 7) % 300, (i * 13) % 2000, 100 + ((i * 17) % 200), 20 + ((i * 11) % 60)];
            boxes.insert(id.clone(), json!(b));
            if i % 3 == 0 {
                text.insert(id.clone(), json!([b[2] as i64 + (i % 5) as i64 * 30 - 60, b[3], b[2], b[3]]));
            }
        }
        if let Some(first) = self.ids.first() {
            boxes.insert(first.clone(), json!([0, 0, self.width, self.height]));
        }
        Ok(json!({ "boxes": boxes, "text": text }))
    }
    fn resize(&mut self, height: u32) -> Result<(), String> {
        self.height = height;
        Ok(())
    }
    fn screenshot(&mut self) -> Result<Vec<u8>, String> {
        let scale = gora_jsval::number_to_string(self.scale);
        let seed = Sha1::digest(format!("{}|{}|{}|{scale}", self.html, self.width, self.height).as_bytes());
        Ok(fake_png(&seed, self.width.div_ceil(25).max(1), self.height.div_ceil(25).max(1)))
    }
}

impl Host for Fake {
    fn chat_info(&self, _chat: &str) -> Option<ChatInfo> {
        let project = if self.project_is_root { self.root.clone() } else { PathBuf::from("/project-main") };
        Some(ChatInfo { root: self.root.clone(), project_id: "p1".into(), project_path: Some(project) })
    }
    fn enabled(&self, _project: &str) -> bool {
        true
    }
    fn run_cancelled(&self, _run: &str) -> bool {
        false
    }
    fn now(&self) -> f64 {
        NOW
    }
    fn claim_on(&self, _project: &str, key: &str, now: f64) -> Result<Option<Claim>, String> {
        Ok(self.claims.lock().unwrap().iter().find(|c| c.key == key && c.expires_at > now).cloned())
    }
    fn claim_screens(&self, _project: &str, by: &str, keys: &[String], now: f64) -> ClaimResult {
        let mut claims = self.claims.lock().unwrap();
        let mut result = ClaimResult::default();
        for key in keys {
            let held = claims.iter().position(|c| &c.key == key);
            if let Some(i) = held
                && claims[i].by != by
            {
                result.rejected.push(Rejected { key: key.clone(), until: claims[i].expires_at });
                continue;
            }
            let claim = Claim { key: key.clone(), by: by.into(), expires_at: now + 6.0 * 3_600_000.0 };
            match held {
                Some(i) => claims[i] = claim,
                None => claims.push(claim),
            }
            result.claimed.push(key.clone());
        }
        result
    }
    fn release_screens(&self, _project: &str, by: &str, keys: Option<&[String]>, _now: f64) -> Vec<String> {
        let mut claims = self.claims.lock().unwrap();
        let released: Vec<String> = claims.iter().filter(|c| c.by == by && keys.is_none_or(|k| k.contains(&c.key))).map(|c| c.key.clone()).collect();
        claims.retain(|c| !released.contains(&c.key));
        released
    }
    fn locate_file(&self, _chat: &str, path: &str) -> Result<PathBuf, String> {
        let real = if path.starts_with('/') { PathBuf::from(path) } else { self.root.join(path) };
        if real.is_file() { Ok(real) } else { Err("no such file".into()) }
    }
    fn to_webp(&self, _input: &Path, _output: &Path, _side: u32) -> Result<(), String> {
        Err("no ffmpeg".into())
    }
    fn browser_available(&self) -> bool {
        *self.browser.lock().unwrap()
    }
    fn browser_parallel(&self) -> usize {
        4
    }
    fn picture(&self, html: &str, width: u32, height: u32, scale: f64, work: &mut gora_canvas_tool::host::PageWork<'_>) -> Result<(), String> {
        self.pictures.lock().unwrap().push(format!("{} {width}x{height}@{}", sha(html.as_bytes()), gora_jsval::number_to_string(scale)));
        static ID: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r#"data-id="([^"]*)""#).unwrap());
        let ids: Vec<String> = ID.captures_iter(html).map(|c| c[1].to_string()).collect();
        let height = if height == 6000 { 700 + ids.len() as u32 * 9 } else { height };
        work(&mut FakePage { html: html.into(), ids, width, scale, height })
    }
    fn critic(&self, system: &str, user: &str, images: &[String]) -> Result<String, String> {
        let shots: Vec<String> = images.iter().map(|i| pixels_hash(&STANDARD.decode(i).unwrap_or_default())).collect();
        self.critic.lock().unwrap().push(json!({ "system": sha(system.as_bytes()), "user": user, "images": shots }));
        static ID: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"#([^)]+)\)").unwrap());
        let id = ID.captures(user.split('\n').next().unwrap_or("")).map_or_else(|| "x".to_string(), |c| c[1].to_string());
        Ok(match Sha1::digest(user.as_bytes())[0] % 4 {
            0 => format!(r#"{{"summary":"плохо","findings":[{{"board":"{id}","severity":"blocker","what":"overlap","fix":"move it"}},{{"board":null,"severity":"minor","what":"x","fix":"y"}}]}}"#),
            1 => "sorry, no json here".into(),
            2 => format!(r##"Here: {{"summary":"ok","findings":[{{"board":"#{id}","severity":"weird","what":"uneven","fix":7}},{{"severity":"MAJOR","what":""}},null,5]}} done"##),
            _ => return Err("model is down".into()),
        })
    }
    fn download_fonts(&self, _root: &Path, _uses: &[FontUse]) {}
}

fn walk(dir: &Path, base: &str, out: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(if base.is_empty() { dir.to_path_buf() } else { dir.join(base) }) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = if base.is_empty() { name } else { format!("{base}/{name}") };
        if dir.join(&rel).is_dir() {
            walk(dir, &rel, out);
        } else {
            out.push(rel);
        }
    }
}

fn shot_hash(data: &[u8]) -> String {
    static KNOWN: std::sync::LazyLock<Mutex<std::collections::HashMap<String, String>>> = std::sync::LazyLock::new(Mutex::default);
    let key = sha(data);
    KNOWN.lock().unwrap().entry(key).or_insert_with(|| pixels_hash(data)).clone()
}

fn tree(root: &Path, seeded: &HashSet<String>) -> BTreeMap<String, String> {
    let mut files = Vec::new();
    walk(root, "", &mut files);
    files
        .into_iter()
        .filter(|f| !(f.contains("canvas/media/") && seeded.contains(f)))
        .map(|f| {
            let data = std::fs::read(root.join(&f)).unwrap_or_default();
            let hash = if f.contains("canvas-shots/") && f.ends_with(".png") { shot_hash(&data) } else { sha(&data) };
            (f, hash)
        })
        .collect()
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().flatten() {
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn put(root: &Path, rel: &str, data: &[u8]) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, data).unwrap();
}

fn texts(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

/// Where two answers part, with some text around it.
fn around(a: &str, b: &str) -> String {
    let at = a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count();
    let cut = |s: &str| s.chars().skip(at.saturating_sub(150)).take(400).collect::<String>();
    format!("at {at}\n  ts:   {}\n  rust: {}", cut(a), cut(b))
}

fn step(tool: &CanvasTool, fake: &Fake, chat: &str, s: &Value) -> Value {
    for (rel, data) in s.get("write").and_then(Value::as_object).into_iter().flatten() {
        put(&fake.root, rel, data.as_str().unwrap_or("").as_bytes());
    }
    for pair in s.get("claims").and_then(Value::as_array).into_iter().flatten() {
        fake.claim_screens("p1", pair[1].as_str().unwrap(), &[pair[0].as_str().unwrap().to_string()], NOW);
    }
    if let Some(sync) = s.get("sync") {
        let only: Option<HashSet<String>> = sync.get("only").map(|v| texts(Some(v)).into_iter().collect());
        let create: Option<HashSet<String>> = sync.get("create").map(|v| texts(Some(v)).into_iter().collect());
        let options = SyncOptions { only: only.as_ref(), create: create.as_ref(), journeys: sync.get("journeys") != Some(&Value::Bool(false)) };
        return match sync_canvas_screens(&tool.store, &fake.root, &options) {
            Ok(r) => json!({ "screens": r.screens, "journeys": r.journeys, "skipped": r.skipped }),
            Err(e) => json!({ "error": e }),
        };
    }
    if let Some(pick) = s.get("pick") {
        let options = PickOptions { name: pick.get("name").and_then(Value::as_str).map(str::to_string), screen: pick.get("screen").and_then(Value::as_str).map(str::to_string) };
        return match tool.pick_direction(&fake.root, pick["genId"].as_str().unwrap(), pick["index"].as_f64().unwrap(), &options) {
            Ok(id) => json!({ "boardId": id }),
            Err(e) => json!({ "error": e.message, "code": e.code }),
        };
    }
    *fake.browser.lock().unwrap() = s.get("browser") != Some(&Value::Bool(false));
    let role = if s.get("role").and_then(Value::as_str) == Some("task") { Role::Task } else { Role::Orchestrator };
    let flag = |k: &str| s.get(k) == Some(&Value::Bool(true));
    let options = Options { short: flag("short"), gates: flag("gates"), skill: flag("skill") };
    let context = Context { chat_id: chat.into(), ..Context::default() };
    tool.run(fake, s.get("args").cloned().unwrap_or(Value::Null), &context, role, options)
}

#[test]
fn recorded_calls_answer_and_write_the_same() {
    let Ok(text) = std::fs::read_to_string(GOLDEN) else {
        eprintln!("skipped: no {GOLDEN}");
        return;
    };
    let cases = gora_canvas::json::parse(&text).expect("the golden is JSON");
    let only = std::env::var("CASE").ok();
    // one tool for the whole record, as one process: pictures already taken are remembered across scenarios
    let tool = CanvasTool::new();
    let (mut total, mut same, mut failed) = (0, 0, Vec::new());
    for case in cases.as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        if only.as_deref().is_some_and(|o| o != name) {
            continue;
        }
        let dir = tempfile::Builder::new().prefix("cv-").tempdir_in("/tmp").unwrap();
        let root = dir.path().to_path_buf();
        if case["seed"] == "sample" {
            if !Path::new("/data/sample-design").is_dir() {
                eprintln!("skipped {name}: no /data/sample-design");
                continue;
            }
            copy_dir(Path::new("/data/sample-design"), &root.join(".gora/design"));
        }
        let mut files = Vec::new();
        walk(&root, "", &mut files);
        let seeded: HashSet<String> = files.into_iter().collect();
        for (rel, data) in case["files"].as_object().into_iter().flatten() {
            put(&root, rel, data.as_str().unwrap().as_bytes());
        }
        for (rel, data) in case["base64"].as_object().into_iter().flatten() {
            put(&root, rel, &STANDARD.decode(data.as_str().unwrap()).unwrap());
        }
        let fake = Fake { root: root.clone(), project_is_root: case["projectIsRoot"] == true, ..Fake::default() };
        let chat = case["chat"].as_str().unwrap();
        let mut last: BTreeMap<String, String> = BTreeMap::new();
        let steps = case["steps"].as_array().unwrap();
        total += steps.len();
        let started = std::time::Instant::now();
        for (i, s) in steps.iter().enumerate() {
            fake.pictures.lock().unwrap().clear();
            fake.critic.lock().unwrap().clear();
            let answer = gora_canvas::json::stringify(&step(&tool, &fake, chat, s)).replace(root.to_str().unwrap(), "$ROOT");
            let now = tree(&root, &seeded);
            let mut changed: BTreeMap<String, String> = now.iter().filter(|(k, v)| last.get(*k) != Some(v)).map(|(k, v)| (k.clone(), v.clone())).collect();
            changed.extend(last.keys().filter(|k| !now.contains_key(*k)).map(|k| (k.clone(), String::new())));
            last = now;
            let mut pictures = fake.pictures.lock().unwrap().clone();
            pictures.sort();
            let traffic = json!({ "pictures": pictures, "critic": *fake.critic.lock().unwrap() });
            let expected_tree: BTreeMap<String, String> = case["trees"][i].as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string())).collect();
            let mut wrong = Vec::new();
            let expected = case["answers"][i].as_str().unwrap();
            if answer != expected {
                wrong.push(format!("answer {}", around(expected, &answer)));
            }
            if changed != expected_tree {
                let keys: std::collections::BTreeSet<&String> = changed.keys().chain(expected_tree.keys()).collect();
                let differ: Vec<String> = keys.into_iter().filter(|k| changed.get(*k) != expected_tree.get(*k)).take(8).map(|k| format!("{k} ts={:?} rust={:?}", expected_tree.get(k).map(|h| &h[..h.len().min(8)]), changed.get(k).map(|h| &h[..h.len().min(8)]))).collect();
                wrong.push(format!("files {differ:?}"));
                for k in changed.keys().filter(|k| !k.ends_with(".png") && changed.get(*k) != expected_tree.get(*k)).take(2) {
                    wrong.push(format!("content of {k}: {}", std::fs::read_to_string(root.join(k)).unwrap_or_default().chars().take(1500).collect::<String>()));
                }
            }
            let asked = gora_canvas::json::stringify(&traffic);
            let wanted = gora_canvas::json::stringify(&case["traffic"][i]);
            if asked != wanted {
                wrong.push(format!("host traffic {}", around(&wanted, &asked)));
            }
            if wrong.is_empty() {
                same += 1;
            } else {
                failed.push(format!("{name} step {i} {}\n{}", gora_canvas::json::stringify(s).chars().take(300).collect::<String>(), wrong.join("\n")));
                // what follows would start from another state
                break;
            }
        }
        eprintln!("case {name}: {:.1} s", started.elapsed().as_secs_f64());
    }
    eprintln!("{same} of {total} recorded calls identical, {} scenarios stopped at a difference", failed.len());
    for f in &failed {
        eprintln!("---- {f}");
    }
    assert!(failed.is_empty());
}

/// As TypeScript: a stored plan that cannot be read counts as none. Nothing is refused on its account and the check is saved.
#[test]
fn an_unreadable_plan_counts_as_none() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let fake = Fake { root: root.clone(), ..Fake::default() };
    *fake.browser.lock().unwrap() = true;
    let tool = CanvasTool::new();
    let context = Context { chat_id: "plan".into(), ..Context::default() };
    let options = Options { short: false, gates: true, skill: false };
    let call = |args: Value| tool.run(&fake, args, &context, Role::Orchestrator, options);
    put(&root, ".gora/design/canvas/plan.json", b"{ broken");
    let shown = call(json!({ "action": "plan" }));
    assert!(gora_canvas::json::stringify(&shown).contains("\"none\":true"), "{shown}");
    for action in ["check", "critic"] {
        let answer = call(json!({ "action": action }));
        assert!(!gora_canvas::json::stringify(&answer).contains("cannot be read"), "{action}: {answer}");
    }
    assert_eq!(std::fs::read(root.join(".gora/design/canvas/plan.json")).unwrap(), b"{ broken");
}
