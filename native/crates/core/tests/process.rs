//! The real binary over its pipes. The ignored tests use the goldens of the TypeScript code and time the same calls.
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

struct Core {
    child: Child,
    input: Option<ChildStdin>,
    frames: Receiver<(Value, Vec<u8>)>,
    /// Events seen while waiting for an answer.
    events: VecDeque<Value>,
    next: u64,
}

fn read_one(out: &mut impl Read) -> Option<(Value, Vec<u8>)> {
    let mut lens = [0u8; 8];
    out.read_exact(&mut lens).ok()?;
    let mut head = vec![0; u32::from_le_bytes(lens[..4].try_into().unwrap()) as usize];
    let mut body = vec![0; u32::from_le_bytes(lens[4..].try_into().unwrap()) as usize];
    out.read_exact(&mut head).ok()?;
    out.read_exact(&mut body).ok()?;
    // as Node reads it: half a surrogate pair may be in there
    Some((gora_canvas::json::parse(std::str::from_utf8(&head).unwrap()).unwrap(), body))
}

impl Core {
    fn start() -> Core {
        let mut child = Command::new(env!("CARGO_BIN_EXE_gora-core")).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let (sender, frames) = channel();
        std::thread::spawn(move || {
            while let Some(frame) = read_one(&mut out) {
                if sender.send(frame).is_err() {
                    return;
                }
            }
        });
        let input = child.stdin.take();
        let mut core = Core { child, input, frames, events: VecDeque::new(), next: 1 };
        let hello = core.receive().0;
        assert_eq!((hello["t"].as_str(), hello["version"].as_u64()), (Some("hello"), Some(2)));
        core
    }

    fn receive(&mut self) -> (Value, Vec<u8>) {
        self.frames.recv_timeout(Duration::from_secs(120)).expect("a frame")
    }

    fn send(&mut self, head: &[u8], body: &[u8]) {
        let input = self.input.as_mut().unwrap();
        input.write_all(&(head.len() as u32).to_le_bytes()).unwrap();
        input.write_all(&(body.len() as u32).to_le_bytes()).unwrap();
        input.write_all(head).unwrap();
        input.write_all(body).unwrap();
        input.flush().unwrap();
    }

    fn post(&mut self, method: &str, params: Value, body: &[u8]) -> u64 {
        let id = self.next;
        self.next += 1;
        self.send(&serde_json::to_vec(&json!({ "t": "call", "id": id, "m": method, "p": params })).unwrap(), body);
        id
    }

    /// The answer of `id`: `Ok(value, body)` or the error code. Metadata events are acknowledged, as Node does.
    fn answer(&mut self, id: u64) -> Result<(Value, Vec<u8>), String> {
        loop {
            let (head, body) = self.receive();
            match head["t"].as_str() {
                Some("event") => {
                    if head["name"] == "files.metadata" {
                        let seq = head["p"]["seq"].clone();
                        self.post("files.ack", json!({ "seq": seq, "ok": true }), &[]);
                    }
                    self.events.push_back(head);
                }
                Some("ok") if head["id"] == id => return Ok((head["r"].clone(), body)),
                Some("err") if head["id"] == id => return Err(head["code"].as_str().unwrap().to_owned()),
                _ => {}
            }
        }
    }

    fn call(&mut self, method: &str, params: Value, body: &[u8]) -> Result<(Value, Vec<u8>), String> {
        let id = self.post(method, params, body);
        self.answer(id)
    }

    /// The next `host` or `hostCancel` frame.
    fn asked(&mut self) -> (Value, Vec<u8>) {
        loop {
            let (head, body) = self.receive();
            if head["t"].as_str().is_some_and(|t| t.starts_with("host")) {
                return (head, body);
            }
        }
    }

    fn reply(&mut self, head: Value, body: &[u8]) {
        self.send(&serde_json::to_vec(&head).unwrap(), body);
    }

    fn json(&mut self, method: &str, params: Value) -> Value {
        let (_, body) = self.call(method, params, &[]).unwrap_or_else(|code| panic!("{method}: {code}"));
        serde_json::from_slice(&body).unwrap()
    }

    fn end(mut self) {
        drop(self.input.take());
        let started = Instant::now();
        while self.child.try_wait().unwrap().is_none() {
            assert!(started.elapsed() < Duration::from_secs(10), "gora-core outlives its stdin");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn write(root: &Path, rel: &str, text: &str) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

#[test]
fn ping_errors_and_a_bad_head() {
    let mut core = Core::start();
    let (value, body) = core.call("ping", json!({ "a": 1 }), b"bytes").unwrap();
    assert_eq!((value, body.as_slice()), (json!({ "a": 1 }), b"bytes".as_slice()));
    assert_eq!(core.call("no.such", Value::Null, &[]).unwrap_err(), "NO_METHOD");
    assert_eq!(core.call("canvas.nope", Value::Null, &[]).unwrap_err(), "NO_METHOD");
    assert_eq!(core.call("canvas.doc", json!({}), &[]).unwrap_err(), "BAD_REQUEST");
    assert_eq!(core.call("files.size", Value::Null, &[]).unwrap_err(), "NOT_STARTED");
    let deep = format!(r#"{{"t":"call","id":900,"m":"ping","p":{}{}}}"#, "[".repeat(100_000), "]".repeat(100_000));
    core.send(deep.as_bytes(), &[]);
    assert_eq!(core.answer(900).unwrap_err(), "BAD_REQUEST");
    core.call("ping", Value::Null, &[]).unwrap();
    core.end();
}

#[test]
fn canvas_reads_and_writes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_str().unwrap().to_owned();
    write(dir.path(), ".gora/design/canvas/index.json", r#"{"v":2,"pages":[{"id":"p1","name":"Main","dir":"main","backgroundColor":""}]}"#);
    let mut core = Core::start();
    let board = "{\"v\":2,\"kind\":\"board\",\"id\":\"b1\",\"name\":\"Home\",\"page\":\"p1\",\"x\":0,\"y\":0}\n{\"id\":\"n1\",\"type\":\"FRAME\",\"x\":0,\"y\":0,\"w\":390,\"h\":844}\n";
    let written = core.call("canvas.writeBoard", json!({ "root": root, "page": "main", "id": "b1" }), board.as_bytes());
    let (value, text) = written.unwrap_or_else(|code| panic!("writeBoard: {code}"));
    let doc = core.json("canvas.doc", json!({ "root": root }));
    assert_eq!(doc["index"], json!({ "v": 2, "pages": [{ "id": "p1", "name": "Main", "dir": "main", "backgroundColor": "" }] }));
    assert_eq!(doc["boards"][0]["text"].as_str().unwrap().as_bytes(), text);
    assert_eq!(doc["boards"][0]["path"], value["path"]);
    assert_eq!(doc["paths"][0], value["path"]);
    // a board whose key the caller holds does not come again
    let known = json!({ value["path"].as_str().unwrap(): doc["boards"][0]["key"] });
    assert_eq!(core.json("canvas.doc", json!({ "root": root, "known": known }))["boards"], json!([]));
    assert_eq!(core.json("canvas.boards", json!({ "root": root, "ids": ["b1", "zz"] }))["boards"].as_array().unwrap().len(), 1);
    assert_eq!(core.json("canvas.revision", json!({ "root": root }))["rev"], doc["rev"]);
    let media = core.call("canvas.writeMedia", json!({ "root": root, "ext": "png" }), b"not really").unwrap().0;
    let found = core.json("canvas.media", json!({ "root": root, "refs": [media["ref"]] }));
    assert!(found["media"][media["ref"].as_str().unwrap()].as_str().unwrap().starts_with("data:image/png;base64,"));
    let placed = core.json("canvas.place", json!({ "root": root, "moves": [{ "id": "b1", "x": 40, "y": 0, "section": "A" }] }));
    assert_eq!(placed["moved"], 1);
    assert_eq!(core.call("canvas.writeBoard", json!({ "root": root, "page": "main" }), b"nonsense").unwrap_err(), "INVALID");
    assert_eq!(core.call("canvas.writeDesignFile", json!({ "root": root, "rel": "../x", "maxBytes": 10 }), b"x").unwrap_err(), "UNSAFE");
    let deleted = core.call("canvas.deleteBoard", json!({ "root": root, "page": "main", "id": "b1", "name": "Home" }), &[]).unwrap().0;
    assert_eq!(deleted, json!({ "deleted": true }));
    core.end();
}

#[test]
fn scan_graph_and_raster() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_str().unwrap().to_owned();
    write(dir.path(), "package.json", r#"{"name":"a","dependencies":{"hono":"4"}}"#);
    write(dir.path(), "src/index.ts", "import { Hono } from 'hono'\nconst app = new Hono()\napp.get('/a', (c) => c.text('x'))\nexport default app\n");
    let mut core = Core::start();
    let result = core.json("scan.project", json!({ "root": root }));
    assert_eq!(result["items"][0]["key"], "endpoint:GET /a");
    assert_eq!(core.json("scan.detect", json!({ "root": root }))["units"].as_array().unwrap().len(), 1);

    let layout = json!({ "nodes": [{ "id": "a", "width": 100, "height": 50 }, { "id": "b", "width": 100, "height": 50 }], "edges": [{ "id": "e", "source": "a", "target": "b" }] });
    let layout = serde_json::to_vec(&layout).unwrap();
    let direct = gora_graph::api::call("layout_structure", std::str::from_utf8(&layout).unwrap());
    let over = core.call("graph.layout_structure", Value::Null, &layout);
    match direct {
        Ok(out) => assert_eq!(over.unwrap().1, out.into_bytes()),
        Err(_) => assert_eq!(over.unwrap_err(), "GRAPH"),
    }

    let picture = gora_canvas::raster::encode_png(&gora_canvas::raster::Raster { width: 800, height: 400, data: vec![200; 800 * 400 * 4] }).unwrap();
    let (size, small) = core.call("raster.thumbnail", json!({}), &picture).unwrap();
    assert_eq!(size, json!({ "width": 320, "height": 160 }));
    assert_eq!(core.call("raster.decode", Value::Null, &small).unwrap().1.len(), 320 * 160 * 4);
    let both = [picture.as_slice(), &picture].concat();
    let (diff, _) = core.call("raster.diff", json!({ "aLen": picture.len() }), &both).unwrap();
    assert_eq!(diff["match"], 1.0);
    let (_, cut) = core.call("raster.crop", json!({ "top": 10, "height": 20 }), &picture).unwrap();
    assert_eq!(gora_files::png::png_size(&cut), Some((800, 20)));
    assert_eq!(core.call("raster.decode", Value::Null, b"no").unwrap_err(), "BAD_IMAGE");
    core.end();
}

#[test]
fn files_index_and_drive() {
    let dir = tempfile::tempdir().unwrap();
    let (profile, files) = (dir.path().join("profile"), dir.path().join("files"));
    write(&files, "workspaces/p/a.txt", "one");
    let mut core = Core::start();
    core.call("files.start", json!({ "profileRoot": profile, "filesRoot": files, "watch": false }), &[]).unwrap();
    assert_eq!(core.call("files.size", Value::Null, &[]).unwrap().0, json!({ "size": 1 }));
    let record = core.json("files.getByPath", json!({ "rootId": "workspaces", "relativePath": "p/a.txt" }));
    assert_eq!(core.json("files.get", json!({ "id": record["id"] })), record);
    assert_eq!(core.json("files.page", json!({ "offset": 0, "limit": 10, "prefix": "p" }))["total"], 1);

    // a change reaches Node's database before the index keeps it
    write(&files, "workspaces/p/a.txt", "another text");
    core.call("files.refresh", json!({ "paths": [["workspaces", "p/a.txt"]] }), &[]).unwrap();
    let event = core.events.iter().find(|e| e["name"] == "files.metadata").expect("metadata event");
    assert_eq!(event["p"]["updates"][0]["update"], "status");
    assert_eq!(event["p"]["updates"][0]["status"], "pending");

    let (version, data) = core.call("files.readVersion", json!({ "id": record["id"] }), &[]).unwrap();
    assert_eq!(data, b"another text");
    assert_eq!(core.json("files.list", json!({ "path": "workspaces/p" }))["total"], 1);
    assert_eq!(core.call("files.sizeOf", json!({ "path": "workspaces" }), &[]).unwrap().0, json!({ "size": 12 }));
    assert_eq!(core.json("files.folderCount", json!({ "path": "workspaces" }))["files"], 1);
    assert_eq!(core.call("files.stat", json!({ "path": "workspaces/../.." }), &[]).unwrap_err(), "OUTSIDE_ROOT");
    assert!(version["version"].is_string());
    core.call("files.stop", Value::Null, &[]).unwrap();
    assert_eq!(core.call("files.size", Value::Null, &[]).unwrap_err(), "NOT_STARTED");
    core.end();
}

#[test]
fn calls_back_to_node() {
    let mut core = Core::start();
    let id = core.post("ping.host", json!({ "m": "look", "p": { "n": 1 } }), b"sent");
    let (asked, body) = core.asked();
    assert_eq!((asked["m"].as_str(), &asked["p"], asked["of"].as_u64(), body.as_slice()), (Some("look"), &json!({ "n": 1 }), Some(id), b"sent".as_slice()));
    core.reply(json!({ "t": "hostOk", "id": asked["id"], "r": [1, 2] }), b"back");
    let (value, body) = core.answer(id).unwrap();
    assert_eq!((value, body.as_slice()), (json!([1, 2]), b"back".as_slice()));

    let id = core.post("ping.host", json!({ "m": "no" }), &[]);
    let asked = core.asked().0;
    core.reply(json!({ "t": "hostErr", "id": asked["id"], "code": "NOT_FOUND", "message": "no such chat" }), &[]);
    assert_eq!(core.answer(id).unwrap_err(), "NOT_FOUND");

    // an answer that cannot be read ends the wait instead of running into its time
    let id = core.post("ping.host", json!({ "m": "deep" }), &[]);
    let asked = core.asked().0;
    let deep = format!(r#"{{"t":"hostOk","id":{},"r":{}{}}}"#, asked["id"], "[".repeat(100_000), "]".repeat(100_000));
    core.send(deep.as_bytes(), &[]);
    assert_eq!(core.answer(id).unwrap_err(), "BAD_ANSWER");

    let id = core.post("ping.host", json!({ "m": "slow", "timeoutMs": 20 }), &[]);
    let asked = core.asked().0;
    assert_eq!(core.asked().0, json!({ "t": "hostCancel", "id": asked["id"] }));
    assert_eq!(core.answer(id).unwrap_err(), "TIMEOUT");

    let id = core.post("ping.host", json!({ "m": "left" }), &[]);
    let asked = core.asked().0;
    core.reply(json!({ "t": "cancel", "id": id }), &[]);
    assert_eq!(core.asked().0, json!({ "t": "hostCancel", "id": asked["id"] }));
    core.call("ping", Value::Null, &[]).unwrap();
    core.end();
}

/// More waiting requests than the lane has threads, each answered only after a call back into the same lane and key.
#[test]
fn waiting_requests_hold_neither_their_lane_nor_their_key() {
    let mut core = Core::start();
    let outer: Vec<u64> = (0..20).map(|i| core.post("ping.host", json!({ "m": "outer", "key": format!("k{}", i % 3) }), &[])).collect();
    // one waiting request per key: the others queue behind it
    let mut waiting: VecDeque<Value> = (0..3).map(|_| core.asked().0).collect();
    while let Some(asked) = waiting.pop_front() {
        let index = outer.iter().position(|id| asked["of"] == *id).unwrap();
        let inner = core.next;
        core.next += 1;
        core.reply(json!({ "t": "call", "id": inner, "m": "ping.host", "p": { "m": "inner", "key": format!("k{}", index % 3) }, "u": asked["id"] }), &[]);
        let nested = core.asked().0;
        assert_eq!(nested["of"].as_u64(), Some(inner));
        core.reply(json!({ "t": "hostOk", "id": nested["id"], "r": 1 }), &[]);
        core.answer(inner).unwrap();
        core.reply(json!({ "t": "hostOk", "id": asked["id"], "r": 2 }), &[]);
        core.answer(outer[index]).unwrap();
        if index + 3 < outer.len() {
            waiting.push_back(core.asked().0);
        }
    }

    // without keys: all of them wait at once, though the lane has at most 8 threads
    let all: Vec<u64> = (0..40).map(|_| core.post("ping.host", json!({ "m": "all" }), &[])).collect();
    let asked: Vec<Value> = all.iter().map(|_| core.asked().0).collect();
    for head in asked.iter().rev() {
        core.reply(json!({ "t": "hostOk", "id": head["id"], "r": 1 }), &[]);
        core.answer(head["of"].as_u64().unwrap()).unwrap();
    }
    core.end();
}

/// Killed or left without its server while a request waits for Node: the process goes.
#[test]
fn ends_while_a_request_waits() {
    let mut core = Core::start();
    core.post("ping.host", json!({ "m": "never" }), &[]);
    core.asked();
    core.end();
}

#[test]
fn half_a_pair_and_a_big_body_come_back_unchanged() {
    let mut core = Core::start();
    let head = r#"{"t":"call","id":50,"m":"ping","p":{"a\udc00":"x\ud83d y"}}"#;
    core.send(head.as_bytes(), &[]);
    let (value, _) = core.answer(50).unwrap();
    assert_eq!(gora_canvas::json::stringify(&value), r#"{"a\udc00":"x\ud83d y"}"#);
    let body: Vec<u8> = (0..96 << 20).map(|i: u32| (i % 251) as u8).collect();
    assert!(core.call("ping", Value::Null, &body).unwrap().1 == body);
    core.end();
}

/// A copy with the times kept: the keys and the revision of a canvas are made of them.
fn copy_of(design: &Path) -> Option<(tempfile::TempDir, PathBuf)> {
    if !design.join("canvas").is_dir() {
        return None;
    }
    let dir = tempfile::tempdir().unwrap();
    let to = dir.path().join(".gora");
    std::fs::create_dir_all(&to).unwrap();
    assert!(Command::new("cp").arg("-a").arg(design).arg(to.join("design")).status().unwrap().success());
    let root = dir.path().to_path_buf();
    Some((dir, root))
}

fn median(mut ms: Vec<f64>) -> f64 {
    ms.sort_by(f64::total_cmp);
    ms[ms.len() / 2]
}

/// The whole paths of two JSON values that differ.
fn differences(a: &Value, b: &Value, at: &str, out: &mut Vec<String>) {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            for key in x.keys().chain(y.keys().filter(|k| !x.contains_key(*k))) {
                differences(x.get(key).unwrap_or(&Value::Null), y.get(key).unwrap_or(&Value::Null), &format!("{at}.{key}"), out);
            }
            if !x.keys().filter(|k| y.contains_key(*k)).eq(y.keys().filter(|k| x.contains_key(*k))) {
                out.push(format!("{at}: order of keys"));
            }
        }
        (Value::Array(x), Value::Array(y)) if x.len() == y.len() => {
            for (i, (x, y)) in x.iter().zip(y).enumerate() {
                differences(x, y, &format!("{at}[{i}]"), out);
            }
        }
        _ if a.as_f64().is_some() && a.as_f64() == b.as_f64() => {}
        _ if a == b => {}
        _ => out.push(at.to_owned()),
    }
}

#[test]
#[ignore = "needs /golden/core from the TypeScript code"]
fn canvas_doc_like_typescript() {
    let Ok(golden) = std::fs::read_to_string("/golden/core/canvas-doc.json") else { return eprintln!("skipped: no /golden/core/canvas-doc.json") };
    let Some((_dir, root)) = copy_of(Path::new("/data/sample-design")) else { return eprintln!("skipped: no /data/sample-design/canvas") };
    let mut core = Core::start();
    let root = root.to_str().unwrap();
    let started = Instant::now();
    let (_, body) = core.call("canvas.doc", json!({ "root": root }), &[]).unwrap();
    let cold = started.elapsed().as_secs_f64() * 1000.0;
    let mut ours: Value = serde_json::from_slice(&body).unwrap();
    let mut theirs: Value = serde_json::from_str(&golden).unwrap();
    let same_bytes = String::from_utf8_lossy(&body).replacen(ours["rev"].as_str().unwrap(), theirs["rev"].as_str().unwrap(), 1) == golden;
    // the copies were made apart: their revisions are compared through the keys below
    ours["rev"] = Value::Null;
    theirs["rev"] = Value::Null;
    let mut found = Vec::new();
    differences(&ours, &theirs, "", &mut found);
    let warm = median((0..5).map(|_| {
        let started = Instant::now();
        core.call("canvas.doc", json!({ "root": root }), &[]).unwrap();
        started.elapsed().as_secs_f64() * 1000.0
    }).collect());
    let revision = median((0..5).map(|_| {
        let started = Instant::now();
        core.call("canvas.revision", json!({ "root": root }), &[]).unwrap();
        started.elapsed().as_secs_f64() * 1000.0
    }).collect());
    println!("canvas.doc: {} boards, {} bytes, cold {cold:.1} ms, warm {warm:.1} ms, revision {revision:.2} ms, bytes equal but for rev: {same_bytes}, {} differences", ours["boards"].as_array().unwrap().len(), body.len(), found.len());
    assert!(found.is_empty(), "{:#?}", &found[..found.len().min(20)]);
    core.end();
}

#[test]
#[ignore = "needs /golden/core from the TypeScript code"]
fn scan_like_typescript() {
    let Ok(golden) = std::fs::read_to_string("/golden/core/scan.json") else { return eprintln!("skipped: no /golden/core/scan.json") };
    if !Path::new("/data/sample-code").is_dir() {
        return eprintln!("skipped: no /data/sample-code");
    }
    let mut core = Core::start();
    let mut times = Vec::new();
    let mut body = Vec::new();
    for _ in 0..5 {
        let started = Instant::now();
        body = core.call("scan.project", json!({ "root": "/data/sample-code", "budgetMs": 600_000 }), &[]).unwrap().1;
        times.push(started.elapsed().as_secs_f64() * 1000.0);
    }
    // while a scan runs, a short call is not held
    let scan = core.post("scan.project", json!({ "root": "/data/sample-code", "budgetMs": 600_000 }), &[]);
    let started = Instant::now();
    let ping = core.post("ping", Value::Null, &[]);
    core.answer(ping).unwrap();
    let waited = started.elapsed().as_secs_f64() * 1000.0;
    core.answer(scan).unwrap();
    let mut ours: Value = serde_json::from_slice(&body).unwrap();
    let mut theirs: Value = serde_json::from_str(&golden).unwrap();
    for v in [&mut ours, &mut theirs] {
        v["durationMs"] = 0.into();
        v["logic"]["extractedAt"] = 0.into();
    }
    let mut found = Vec::new();
    differences(&ours, &theirs, "", &mut found);
    println!(
        "scan.project: {} files, {} items, {} bytes, median {:.0} ms, ping during a scan {waited:.2} ms, {} progress events, {} differences",
        ours["filesScanned"], ours["items"].as_array().unwrap().len(), body.len(), median(times), core.events.iter().filter(|e| e["name"] == "progress").count(), found.len()
    );
    assert!(found.is_empty(), "{:#?}", &found[..found.len().min(20)]);
    core.end();
}
