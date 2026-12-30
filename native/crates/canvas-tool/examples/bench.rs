//! The same calls as the TypeScript benchmark on a copy of the real project: median of 5 after one warm call; the browser and
//! the reviewer answer at once, so the time is the tool's own.
use gora_canvas::NodeType;
use gora_canvas::figma::FontUse;
use gora_canvas_tool::host::PageWork;
use gora_canvas_tool::{CanvasTool, ChatInfo, Claim, ClaimResult, Context, Host, Options, Page, Role};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

struct Quick {
    root: PathBuf,
}

struct QuickPage {
    ids: Vec<String>,
    width: u32,
    height: u32,
}

impl Page for QuickPage {
    fn evaluate(&mut self, _script: &str) -> Result<Value, String> {
        let mut boxes = Map::new();
        for (i, id) in self.ids.iter().enumerate() {
            boxes.insert(id.clone(), json!([(i * 7) % 300, (i * 13) % 2000, 120, 40]));
        }
        if let Some(first) = self.ids.first() {
            boxes.insert(first.clone(), json!([0, 0, self.width, self.height]));
        }
        Ok(json!({ "boxes": boxes, "text": {} }))
    }
    fn resize(&mut self, _height: u32) -> Result<(), String> {
        Ok(())
    }
    fn screenshot(&mut self) -> Result<Vec<u8>, String> {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.decode(PNG).map_err(|e| e.to_string())
    }
}

impl Host for Quick {
    fn chat_info(&self, _chat: &str) -> Option<ChatInfo> {
        Some(ChatInfo { root: self.root.clone(), project_id: "p1".into(), project_path: Some("/project-main".into()) })
    }
    fn enabled(&self, _project: &str) -> bool {
        true
    }
    fn run_cancelled(&self, _run: &str) -> bool {
        false
    }
    fn now(&self) -> f64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
    }
    fn claim_on(&self, _: &str, _: &str, _: f64) -> Result<Option<Claim>, String> {
        Ok(None)
    }
    fn claim_screens(&self, _: &str, _: &str, keys: &[String], _: f64) -> ClaimResult {
        ClaimResult { claimed: keys.to_vec(), rejected: Vec::new() }
    }
    fn release_screens(&self, _: &str, _: &str, _: Option<&[String]>, _: f64) -> Vec<String> {
        Vec::new()
    }
    fn locate_file(&self, _: &str, _: &str) -> Result<PathBuf, String> {
        Err("no such file".into())
    }
    fn to_webp(&self, _: &Path, _: &Path, _: u32) -> Result<(), String> {
        Err("no ffmpeg".into())
    }
    fn browser_available(&self) -> bool {
        true
    }
    fn browser_parallel(&self) -> usize {
        4
    }
    fn picture(&self, html: &str, width: u32, height: u32, _scale: f64, work: &mut PageWork<'_>) -> Result<(), String> {
        let ids = html.split("data-id=\"").skip(1).filter_map(|p| p.split('"').next().map(str::to_string)).collect();
        work(&mut QuickPage { ids, width, height: if height == 6000 { 900 } else { height } })
    }
    fn critic(&self, _: &str, _: &str, _: &[String]) -> Result<String, String> {
        Ok(r#"{"summary":"ok","findings":[]}"#.into())
    }
    fn download_fonts(&self, _: &Path, _: &[FontUse]) {}
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::Builder::new().prefix("b-").tempdir_in("/tmp")?;
    let root = dir.path().to_path_buf();
    copy_dir(Path::new("/data/sample-design"), &root.join(".gora/design"))?;
    let tool = CanvasTool::new();
    let host = Quick { root: root.clone() };
    let context = Context { chat_id: "bench".into(), ..Context::default() };
    let options = Options { short: false, gates: false, skill: false };
    let call = |args: Value| tool.run(&host, args, &context, Role::Orchestrator, options);
    let canvas = tool.store.read_canvas(&root)?;
    let mut boards: Vec<_> = canvas.doc.boards.iter().filter(|b| b.header.page != "kit").collect();
    boards.sort_by_key(|b| std::cmp::Reverse(b.nodes.len()));
    let big = boards.first().ok_or("no boards")?;
    let id = big.header.id.clone();
    let text = big.nodes.iter().find(|n| n.node_type == NodeType::Text).ok_or("no text")?.id.clone();
    println!("boards {} nodes {}; board {id} {} nodes", canvas.doc.boards.len(), canvas.doc.boards.iter().map(|b| b.nodes.len()).sum::<usize>(), big.nodes.len());
    let n = std::cell::Cell::new(0);
    let next = || {
        n.set(n.get() + 1);
        n.get()
    };
    type Op<'a> = (&'a str, Box<dyn Fn() -> Value + 'a>);
    let ops: Vec<Op<'_>> = vec![
        ("get (all boards)", Box::new(|| json!({ "action": "get" }))),
        ("tokens", Box::new(|| json!({ "action": "tokens" }))),
        ("get {board}", Box::new(|| json!({ "action": "get", "board": id }))),
        ("get {board, map}", Box::new(|| json!({ "action": "get", "board": id, "format": "map" }))),
        ("set one text", Box::new(|| json!({ "action": "set", "id": text, "props": format!("\"bench {}\"", next()) }))),
        ("draw a screen", Box::new(|| {
            let k = next();
            json!({ "action": "draw", "scene": format!("frame #bench{k} Замер 390x844 col pad=16 gap=8\n  text \"a {k}\"\n  comp Button label=Ok") })
        })),
        ("check {board}", Box::new(|| json!({ "action": "check", "board": id }))),
        ("shot {board}", Box::new(|| json!({ "action": "shot", "board": id }))),
        ("check (40 boards)", Box::new(|| json!({ "action": "check" }))),
        ("critic {board}", Box::new(|| json!({ "action": "critic", "board": id }))),
        ("batch: set x10", Box::new(|| json!({ "action": "batch", "ops": (0..10).map(|_| json!({ "action": "set", "id": text, "props": format!("\"batch {}\"", next()) })).collect::<Vec<_>>() }))),
    ];
    for (name, args) in &ops {
        let first = call(args());
        let mut times: Vec<f64> = (0..5)
            .map(|_| {
                let a = args();
                let t = Instant::now();
                call(a);
                t.elapsed().as_secs_f64() * 1000.0
            })
            .collect();
        times.sort_by(f64::total_cmp);
        let said = if first["ok"] == false { first["error"].as_str().unwrap_or("").chars().take(80).collect() } else { "ok".to_string() };
        println!("BENCH|{name}|{:.2}|{said}|{}", times[2], gora_canvas::json::stringify(&first).encode_utf16().count());
    }
    Ok(())
}
