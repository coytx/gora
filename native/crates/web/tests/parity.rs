//! The editor's sequences of tests/golden/editor_golden.ts, run natively: saved files, drawings, `outdated` and drag frames
//! against the TypeScript. The same file is replayed through the built module by tests/node/editor.mjs.
use std::collections::{BTreeMap, HashMap};
use std::io::BufRead;

use gora_canvas::format::serialize_board;
use gora_canvas::geometry::Rect;
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::write::to_json;
use gora_web::doc::{CanvasDoc, Keys};
use gora_web::tree_ops::{self, Align, ShapeKind};
use serde_json::Value;
use sha1::{Digest, Sha1};

const CASES: &str = "/golden/wasm/editor.jsonl";

fn sha(s: &str) -> String {
    Sha1::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// mulberry32, as the golden script seeds `Math.random`.
fn generator(mut seed: i32) -> impl FnMut() -> f64 {
    move || {
        seed = seed.wrapping_add(0x6d2b_79f5);
        let s = seed as u32;
        let mut t = (s ^ (s >> 15)).wrapping_mul(1 | s);
        t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t)) ^ t;
        f64::from(t ^ (t >> 14)) / 4_294_967_296.0
    }
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or(f64::NAN)
}

fn list(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(|s| s.as_str().map(str::to_owned)).collect()
}

fn rect(v: &Value) -> Rect {
    Rect { x: num(&v["x"]), y: num(&v["y"]), w: num(&v["w"]), h: num(&v["h"]) }
}

fn theme(v: &Value) -> CanvasTheme {
    if v == "dark" { CanvasTheme::Dark } else { CanvasTheme::Light }
}

#[derive(Default)]
struct Report {
    total: BTreeMap<&'static str, usize>,
    differ: BTreeMap<&'static str, usize>,
    shown: usize,
}

impl Report {
    fn case(&mut self, kind: &'static str, same: bool, detail: impl FnOnce() -> String) {
        *self.total.entry(kind).or_default() += 1;
        if !same {
            *self.differ.entry(kind).or_default() += 1;
            if self.shown < 12 {
                self.shown += 1;
                eprintln!("DIFFERS {kind}: {}", detail());
            }
        }
    }
}

/// `applyPatch` of the JavaScript wrapper: kept subtrees, attributes and styles stay as they were.
fn apply(old: Option<&Value>, mut new: Value) -> Value {
    if new == 0 {
        return old.expect("a tree to keep").clone();
    }
    for key in ["attrs", "style"] {
        if new[key] == 1 {
            new[key] = old.expect("a tree to keep")[key].clone();
        }
    }
    if let Some(children) = new.get_mut("children").and_then(Value::as_array_mut) {
        for (i, child) in children.iter_mut().enumerate() {
            if child.is_object() || *child == 0 {
                let was = old.and_then(|o| o["children"].get(i));
                *child = apply(was, child.take());
            }
        }
    }
    new
}

struct Run {
    /// The trees the window would hold.
    held: HashMap<String, Value>,
    doc: CanvasDoc,
    clip: Option<tree_ops::Clip>,
    report: Report,
}

impl Run {
    /// Draws as the wrapper does, and gives the hash of the tree the window then holds.
    fn draw(&mut self, id: &str, theme: CanvasTheme) -> Result<String, String> {
        let answer = self.doc.draw_patch(id, theme, self.held.contains_key(id))?;
        let patch = gora_canvas::json::parse(&answer).ok_or("not JSON")?;
        let tree = apply(self.held.get(id), patch);
        let hash = sha(&gora_canvas::json::stringify(&tree));
        self.held.insert(id.to_owned(), tree);
        Ok(hash)
    }

    fn drag(&mut self, op: &Value) -> Result<(), String> {
        let id = text(&op["id"]);
        let flat = |v: &Value| [num(&v["x"]), num(&v["y"]), num(&v["w"]), num(&v["h"])];
        let others: Vec<f64> = op["others"].as_array().into_iter().flatten().flat_map(flat).collect();
        self.doc.begin_drag(id, text(&op["mode"]), &to_json(&op["items"]), &flat(&op["frame"]), &others, op["plain"] == true)?;
        if op["alt"] == true {
            let mut random = generator(num(&op["seed"]) as i32);
            let ids = self.doc.duplicate_drag(&mut random)?;
            self.report.case("alt drag ids", ids == list(&op["dup"]), || format!("{ids:?}"));
        }
        for m in op["moves"].as_array().into_iter().flatten() {
            let keys = Keys { meta: m["meta"] == true, shift: m["shift"] == true, alt: m["alt"] == true };
            let got = self.doc.move_drag(num(&m["dx"]), num(&m["dy"]), num(&m["zoom"]), keys)?;
            let mut want = vec![num(&m["box"]["x"]), num(&m["box"]["y"]), num(&m["box"]["w"]), num(&m["box"]["h"]), num(&m["header"]["x"]), num(&m["header"]["y"])];
            let guides = m["guides"].as_array().cloned().unwrap_or_default();
            want.push(guides.len() as f64);
            for g in &guides {
                want.extend([f64::from(u8::from(g["axis"] == "y")), num(&g["at"]), num(&g["from"]), num(&g["to"])]);
            }
            let marks = m["marks"].as_array().cloned().unwrap_or_default();
            want.push(marks.len() as f64);
            for k in &marks {
                want.extend([num(&k["x1"]), num(&k["y1"]), num(&k["x2"]), num(&k["y2"]), text(&k["label"]).parse().unwrap_or(f64::NAN)]);
            }
            self.report.case("drag frame", got == want, || format!("{id} {got:?} | {want:?}"));
            let tree = self.draw(id, theme(&op["theme"]))?;
            self.report.case("drag tree", tree == text(&m["tree"]), || id.to_owned());
        }
        self.doc.end_drag_with(op["commit"] == true)?;
        Ok(())
    }

    fn operate(&mut self, op: &Value) -> Result<(), String> {
        let id = text(&op["id"]);
        let kind = text(&op["kind"]);
        let mut random = generator(num(&op["seed"]) as i32);
        let prev = self.doc.board(id).ok_or("no board")?;
        let ids = list(&op["ids"]);
        let offset = (num(&op["offset"]["x"]), num(&op["offset"]["y"]));
        let structural = match kind {
            "copy" => {
                let clip = tree_ops::copy_nodes(&prev, &ids);
                self.report.case("copy", clip.is_some() == (op["copied"] == true), || id.to_owned());
                self.clip = clip.or(self.clip.take());
                return Ok(());
            }
            "drag" => {
                self.drag(op)?;
                None
            }
            "position" => {
                self.doc.set_position(id, num(&op["x"]), num(&op["y"])).map_err(|_| "position")?;
                None
            }
            "fields" => {
                self.doc.apply_patches(id, &to_json(&op["patches"]))?;
                None
            }
            "text" => {
                self.doc.set_text(id, text(&op["node"]), text(&op["value"])).map_err(|_| "text")?;
                None
            }
            "fill" => {
                let current = op.get("current").map(to_json);
                self.doc.set_solid_fill(id, text(&op["node"]), text(&op["value"]), current).map_err(|_| "fill")?;
                None
            }
            "delete" => tree_ops::delete_nodes(&prev, &ids).map(|b| (b, None)),
            "duplicate" => tree_ops::duplicate_nodes(&prev, &ids, offset, &mut random).map(|(b, m)| (b, Some(m))),
            "paste" => self.clip.as_ref().and_then(|c| tree_ops::paste_nodes(&prev, c, op["parent"].as_str(), offset, &mut random)).map(|(b, m)| (b, Some(m))),
            "move" => {
                let abs = op["abs"].as_array().map(|a| a.iter().map(|p| (text(&p[0]).to_owned(), rect(&p[1]))).collect());
                tree_ops::move_nodes(&prev, &ids, text(&op["parent"]), op["index"].as_f64(), abs.as_ref()).map(|b| (b, None))
            }
            "order" => tree_ops::shift_order(&prev, &ids, num(&op["direction"]) > 0.0).map(|b| (b, None)),
            "group" => tree_ops::group_nodes(&prev, &ids, text(&op["name"]), &mut random).map(|(b, g)| (b, Some(vec![g]))),
            "ungroup" => tree_ops::ungroup_node(&prev, text(&op["node"])).map(|(b, m)| (b, Some(m))),
            "insert" => {
                let shape = ShapeKind::from_name(text(&op["shape"])).ok_or("shape")?;
                let new = tree_ops::new_id(&prev, &Default::default(), &mut random);
                let node = tree_ops::make_node(shape, rect(&op["box"]), text(&op["name"]), &new, text(&op["parent"]));
                tree_ops::insert_node(&prev, node).map(|b| (b, Some(vec![new])))
            }
            "rename" => tree_ops::rename_node(&prev, text(&op["node"]), text(&op["value"])).map(|b| (b, None)),
            "align" => tree_ops::align_nodes(&prev, &ids, Align::from_name(text(&op["how"]))).map(|b| (b, None)),
            other => return Err(format!("unknown op {other}")),
        };
        if let Some((next, made)) = structural {
            self.doc.commit(&prev, next, true, &[]);
            if let Some(made) = made {
                self.report.case("made ids", made == list(&op["made"]), || format!("{kind} {made:?} {}", op["made"]));
            }
        }
        let file = serialize_board(&*self.doc.board(id).ok_or("no board")?);
        self.report.case("saved file", sha(&file) == text(&op["board"]), || format!("{kind} {id} {op}"));
        Ok(())
    }
}

#[test]
fn parity_with_typescript() {
    let Ok(file) = std::fs::File::open(CASES) else {
        eprintln!("skipped: {CASES} is not there");
        return;
    };
    let mut run = Run { held: HashMap::new(), doc: CanvasDoc::default(), clip: None, report: Report::default() };
    // the theme of the last drawing asked for, for the frames of a drag
    let mut shown = Value::Null;
    for (at, line) in std::io::BufReader::new(file).lines().enumerate() {
        let mut op: Value = gora_canvas::json::parse(&line.expect("a line")).expect("JSON");
        match text(&op["k"]) {
            "doc" => {
                run.doc = CanvasDoc::default();
                run.clip = None;
                run.held.clear();
                for board in list(&op["boards"]) {
                    run.doc.load_board(&board).expect("a board");
                }
                if let Some(v) = op["variables"].as_str() {
                    run.doc.load_variables(v);
                }
                for (src, url) in op["media"].as_object().into_iter().flatten() {
                    run.doc.put_media(src, url.as_str().map(str::to_owned));
                }
            }
            "render" => {
                shown = op["theme"].clone();
                let id = text(&op["id"]).to_owned();
                if op["error"] == true {
                    let got = run.doc.draw_patch(&id, theme(&shown), false);
                    run.report.case("render refuses", got.is_err(), || id.clone());
                    run.held.remove(&id);
                    continue;
                }
                // TypeScript also calls a board stale after an edit that changed no value; the drawing is then the same
                let stale = run.doc.outdated(&id, text(&shown));
                if stale != (op["outdated"] == true) {
                    run.report.case("outdated for the TypeScript only, same drawing", !stale && op["shared"] == "1", || format!("line {at} {id}"));
                } else {
                    run.report.case("outdated", true, String::new);
                }
                let tree = run.draw(&id, theme(&shown)).expect("a drawing");
                run.report.case("tree", tree == text(&op["tree"]), || format!("line {at} {id}"));
            }
            "op" => {
                op["theme"] = shown.clone();
                if let Err(e) = run.operate(&op) {
                    run.report.case("failed", false, || format!("line {at}: {e}"));
                }
            }
            "variables" => run.doc.load_variables(text(&op["text"])),
            "fonts" => run.doc.set_fonts(list(&op["list"])),
            "media" => run.doc.put_media(text(&op["src"]), op["url"].as_str().map(str::to_owned)),
            "text" => {
                let got = run.doc.board_file(text(&op["id"]));
                run.report.case("file text", got.as_deref() == Ok(text(&op["text"])), || at.to_string());
            }
            other => panic!("unknown line {other}"),
        }
    }
    eprintln!("compared: {:?}", run.report.total);
    eprintln!("differ: {:?}", run.report.differ);
    assert!(run.report.differ.is_empty(), "{:?}", run.report.differ);
}
