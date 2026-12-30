//! Compares this crate with the TypeScript it was ported from, case by case, on the dump of `tests/golden/dump.ts`.
//! Skipped with a message when `/golden/canvas-core` is absent.
#![cfg(feature = "native")]
use gora_canvas::brand_bridge as brand;
use gora_canvas::geometry::{self as geo, Handle, Point, Rect};
use gora_canvas::links::{self, ArrowGeometry};
use gora_canvas::sections::{self, Placement, SectionBoard};
use gora_canvas::write::to_value;
use gora_canvas::*;
use serde_json::{Map, Value, json};
use sha1::{Digest, Sha1};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const GOLDEN: &str = "/golden/canvas-core";
const DATA: &str = "/data/sample-design";

type Case = (String, Value, Value);

fn cases(name: &str) -> Option<Vec<Case>> {
    let path = format!("{GOLDEN}/cases-{name}.json");
    let Ok(text) = std::fs::read_to_string(&path) else {
        eprintln!("SKIPPED: {path} is absent");
        return None;
    };
    let Some(Value::Array(all)) = json::parse(&text) else { panic!("{path} is not a JSON array") };
    Some(all.into_iter().map(|c| (c["op"].as_str().unwrap().to_string(), c["in"].clone(), c["out"].clone())).collect())
}

/// Numbers in one form (`5.0` as `5`, non-finite as `null`), key order kept.
fn canon(v: &Value) -> String {
    json::stringify(v)
}

fn normal(v: &Value) -> Value {
    json::parse(&canon(v)).unwrap()
}

#[derive(Default)]
struct Tally {
    total: BTreeMap<String, usize>,
    order: BTreeMap<String, usize>,
    different: BTreeMap<String, usize>,
    shown: BTreeMap<String, usize>,
}

impl Tally {
    fn check(&mut self, op: &str, input: &Value, expected: &Value, actual: &Value) {
        *self.total.entry(op.into()).or_default() += 1;
        let (e, a) = (canon(expected), canon(actual));
        if e == a {
            return;
        }
        if normal(expected) == normal(actual) {
            *self.order.entry(op.into()).or_default() += 1;
        } else {
            *self.different.entry(op.into()).or_default() += 1;
        }
        let shown = self.shown.entry(op.into()).or_default();
        if *shown < 3 {
            *shown += 1;
            let at = e.bytes().zip(a.bytes()).position(|(x, y)| x != y).unwrap_or(e.len().min(a.len()));
            let part = |s: &str| {
                let from = (0..=at.saturating_sub(120)).rev().find(|&i| s.is_char_boundary(i)).unwrap_or(0);
                s[from..].chars().take(300).collect::<String>()
            };
            let inp: String = canon(input).chars().take(400).collect();
            eprintln!("--- {op} differs at byte {at}\n  in: {inp}\n  ts: {}\n  rs: {}", part(&e), part(&a));
        }
    }

    fn finish(self, name: &str) {
        let total: usize = self.total.values().sum();
        let order: usize = self.order.values().sum();
        let different: usize = self.different.values().sum();
        eprintln!("PARITY {name}: {total} cases, {different} differ, {order} differ only in key order");
        for (op, n) in &self.total {
            eprintln!("PARITY   {op}: {n} cases, {} differ, {} order", self.different.get(op).unwrap_or(&0), self.order.get(op).unwrap_or(&0));
        }
        assert_eq!(different + order, 0, "{name}: output differs from TypeScript");
    }
}

fn str_of(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

fn f(v: &Value) -> f64 {
    v.as_f64().unwrap_or(f64::NAN)
}

fn n(x: f64) -> Value {
    serde_json::Number::from_f64(x).map_or(Value::Null, Value::Number)
}

fn list<T: write::WriteJson>(items: &[T]) -> Value {
    Value::Array(items.iter().map(to_value).collect())
}

/// An object without the keys whose value is absent.
fn obj(pairs: Vec<(&str, Option<Value>)>) -> Value {
    Value::Object(pairs.into_iter().filter_map(|(k, v)| v.map(|v| (k.to_string(), v))).collect())
}

fn text(s: &str) -> Value {
    Value::String(s.to_string())
}

fn maybe(s: &Option<String>) -> Value {
    s.as_deref().map_or(Value::Null, text)
}

// ---- boards ----
fn gate_value(g: &qa::Gate) -> Value {
    json!({ "ok": g.ok, "reasons": g.reasons })
}

fn board_out(source: &str) -> Value {
    let r = format::parse_board(source);
    let b = r.board.as_ref();
    json!({
        "ok": r.ok,
        "errors": list(&r.errors),
        "warnings": list(&r.warnings),
        "s": b.map(format::serialize_board),
        "rev": b.map(qa::qa_rev),
        "file": b.map(|b| format::board_file_name(&b.header)),
        "comps": b.map(|b| to_value(&uikit::component_revs(b, |nodes| qa::nodes_rev(nodes.iter().copied())))),
        "gate": b.map(|b| gate_value(&qa::review_gate(b))),
    })
}

fn parse(source: &str) -> Board {
    format::parse_board(source).board.expect("a board of the dump parses")
}

fn sample_board(rel: &str) -> Board {
    parse(&std::fs::read_to_string(format!("{DATA}/{rel}")).expect("a file of the real project"))
}

#[test]
fn boards() {
    let Some(mut all) = cases("sample-boards") else { return };
    all.extend(cases("fixtures").unwrap());
    all.extend(cases("mutations").unwrap());
    let mut t = Tally::default();
    for (op, input, out) in &all {
        let actual = match op.as_str() {
            "boardFile" => board_out(&std::fs::read_to_string(format!("{DATA}/{}", str_of(input))).unwrap()),
            "board" => board_out(str_of(input)),
            "boardObject" => {
                let b = parse(str_of(input));
                json!({ "s": format::serialize_board(&b), "rev": qa::qa_rev(&b) })
            }
            "media" => {
                let boards: Vec<Board> = input.as_array().unwrap().iter().map(|s| parse(str_of(s))).collect();
                json!(media::media_refs_of(&boards))
            }
            other => panic!("unknown op {other}"),
        };
        t.check(op, input, out, &actual);
    }
    t.finish("boards");
}

// ---- v1 ----
#[test]
fn v1_frames() {
    let Some(all) = cases("v1") else { return };
    let mut t = Tally::default();
    for (op, input, out) in &all {
        let r = format_v1::parse_frame(str_of(input));
        let actual = json!({
            "ok": r.ok,
            "errors": list(&r.errors),
            "warnings": list(&r.warnings),
            "s": r.frame.as_ref().map(format_v1::serialize_frame),
            "board": r.frame.as_ref().map(|frame| format::serialize_board(&migrate_v1::migrate_v1_frame(frame))),
        });
        t.check(op, input, out, &actual);
    }
    t.finish("v1");
}

#[test]
fn metadata() {
    let Some(all) = cases("meta") else { return };
    let mut t = Tally::default();
    for (op, input, out) in &all {
        let source = input.as_str();
        let actual = match op.as_str() {
            "index" => format::serialize_index(&format::parse_index(source)),
            "variables" => format::serialize_variables(&format::parse_variables(source)).unwrap_or_else(|_| "throws".into()),
            _ => format::serialize_record(&format::parse_record(source)),
        };
        t.check(op, input, out, &text(&actual));
    }
    t.finish("metadata");
}

// ---- sections ----
fn section_board(v: &Value) -> SectionBoard {
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    SectionBoard { id: s("id").unwrap(), name: s("name").unwrap(), x: f(&v["x"]), y: f(&v["y"]), w: f(&v["w"]), h: f(&v["h"]), section: s("section"), screen: s("screen") }
}

fn boards_of(v: &Value) -> Vec<SectionBoard> {
    v.as_array().unwrap().iter().map(section_board).collect()
}

fn placements(list: &[Placement]) -> Value {
    Value::Array(list.iter().map(|p| obj(vec![("id", Some(text(&p.id))), ("x", Some(n(p.x))), ("y", Some(n(p.y))), ("section", p.section.as_deref().map(text))])).collect())
}

fn rect(r: &Rect) -> Value {
    json!({ "x": n(r.x), "y": n(r.y), "w": n(r.w), "h": n(r.h) })
}

#[test]
fn section_layout() {
    let Some(all) = cases("sections") else { return };
    let mut t = Tally::default();
    for (op, input, out) in &all {
        let actual = match op.as_str() {
            "sectionNameOf" => text(&sections::section_name_of(str_of(input))),
            "sectionsFor" => json!(sections::sections_for(&boards_of(input)).into_iter().collect::<Vec<_>>()),
            "sectionFrames" => Value::Array(sections::section_frames(&boards_of(input)).iter().map(|(name, r)| json!([name, rect(r)])).collect()),
            "arrangeSections" => placements(&sections::arrange_sections(&boards_of(input))),
            "sectionAt" => maybe(&sections::section_at(&boards_of(&input["boards"]), &section_board(&input["moved"]))),
            "placeInSection" => placements(&sections::place_in_section(&boards_of(&input["boards"]), str_of(&input["id"]), str_of(&input["section"]))),
            "tidySection" => placements(&sections::tidy_section(&boards_of(&input["boards"]), str_of(&input["section"]))),
            "placeNewBoard" => {
                let p = sections::place_new_board(&boards_of(&input["boards"]), &section_board(&input["board"]));
                obj(vec![("x", Some(n(p.x))), ("y", Some(n(p.y))), ("section", p.section.as_deref().map(text)), ("moves", Some(placements(&p.moves)))])
            }
            other => panic!("unknown op {other}"),
        };
        // structural values: the order of keys carries nothing
        t.check(op, input, &sorted(out), &sorted(&actual));
    }
    t.finish("sections");
}

fn sorted(v: &Value) -> Value {
    json::sort_keys(v)
}

// ---- geometry ----
fn rect_of(v: &Value) -> Rect {
    Rect { x: f(&v["x"]), y: f(&v["y"]), w: f(&v["w"]), h: f(&v["h"]) }
}

fn rects(v: &Value) -> Vec<Rect> {
    v.as_array().unwrap().iter().map(rect_of).collect()
}

fn handle(v: &Value) -> Handle {
    geo::HANDLES.into_iter().find(|h| h.as_str() == str_of(v)).expect("a handle")
}

fn resize_options(v: &Value) -> geo::ResizeOptions {
    geo::ResizeOptions { min: v.get("min").and_then(Value::as_f64), keep_ratio: v["keepRatio"] == json!(true), from_center: v["fromCenter"] == json!(true) }
}

fn snap_options(v: &Value) -> geo::SnapOptions {
    geo::SnapOptions { threshold: v.get("threshold").and_then(Value::as_f64), grid: v.get("grid").and_then(Value::as_f64).unwrap_or(0.0), disabled: v["disabled"] == json!(true) }
}

fn point(p: Point) -> Value {
    json!({ "x": n(p.x), "y": n(p.y) })
}

fn snapped((b, guides): (Rect, Vec<geo::Guide>)) -> Value {
    let guides: Vec<Value> = guides.iter().map(|g| json!({ "axis": if g.axis == geo::Axis::X { "x" } else { "y" }, "at": n(g.at), "from": n(g.from), "to": n(g.to) })).collect();
    json!({ "box": rect(&b), "guides": guides })
}

fn view(v: geo::View) -> Value {
    json!({ "x": n(v.x), "y": n(v.y), "zoom": n(v.zoom) })
}

fn nums(list: &[f64]) -> Value {
    Value::Array(list.iter().map(|x| n(*x)).collect())
}

fn flip_of(v: &Value) -> Option<Flip> {
    v.as_str().and_then(Flip::from_str)
}

fn affine_value(a: transform::Affine) -> Value {
    Value::Array(a.iter().map(|row| nums(row)).collect())
}

fn affine_of(v: &Value) -> transform::Affine {
    transform::parse_transform(v).expect("a matrix")
}

#[test]
fn canvas_maths() {
    let Some(all) = cases("geometry") else { return };
    let mut t = Tally::default();
    for (op, i, out) in &all {
        let actual = match op.as_str() {
            "zoomAt" => view(geo::zoom_at(geo::View { x: f(&i[0]["x"]), y: f(&i[0]["y"]), zoom: f(&i[0]["zoom"]) }, f(&i[1]), Point { x: f(&i[2]["x"]), y: f(&i[2]["y"]) })),
            "fitView" => view(geo::fit_view(rect_of(&i[0]), f(&i[1]), f(&i[2]), f(&i[3]), f(&i[4]))),
            "boundsOf" => geo::bounds_of(&rects(i)).map_or(Value::Null, |r| rect(&r)),
            "resizeBox" => rect(&geo::resize_box(rect_of(&i[0]), handle(&i[1]), f(&i[2]), f(&i[3]), resize_options(&i[4]))),
            "snapMove" => snapped(geo::snap_move(rect_of(&i[0]), rect_of(&i[1]), &rects(&i[2]), f(&i[3]), snap_options(&i[4]))),
            "snapResize" => snapped(geo::snap_resize(rect_of(&i[0]), handle(&i[1]), rect_of(&i[2]), &rects(&i[3]), f(&i[4]), snap_options(&i[5]))),
            "dragGesture" => {
                let mode = if str_of(&i[1]) == "move" { geo::DragMode::Move } else { geo::DragMode::Resize(handle(&i[1])) };
                let o = geo::DragOptions { snap: snap_options(&i[7]), resize: resize_options(&i[7]) };
                snapped(geo::drag_gesture(rect_of(&i[0]), mode, f(&i[2]), f(&i[3]), f(&i[4]), rect_of(&i[5]), &rects(&i[6]), o))
            }
            "resizeRotated" => rect(&geo::resize_rotated(rect_of(&i[0]), f(&i[1]), handle(&i[2]), f(&i[3]), f(&i[4]), f(&i[5]), resize_options(&i[6]))),
            "hitHandle" => geo::hit_handle(rect_of(&i[0]), Point { x: f(&i[1]["x"]), y: f(&i[1]["y"]) }, f(&i[2]), f(&i[3])).map_or(Value::Null, |h| text(h.as_str())),
            "roundBox" => rect(&geo::round_box(rect_of(i))),
            "linOf" => nums(&transform::lin_of(Some(f(&i[0])), flip_of(&i[1]))),
            "lin" => {
                let m = |v: &Value| [f(&v[0]), f(&v[1]), f(&v[2]), f(&v[3])];
                let (m1, m2, dx, dy) = (m(&i[0]), m(&i[1]), f(&i[2]), f(&i[3]));
                let (x, y) = transform::apply_lin(m1, dx, dy);
                json!({ "mul": nums(&transform::mul_lin(m1, m2)), "inv": nums(&transform::inv_lin(m1)), "apply": point(Point { x, y }), "id": transform::is_identity(m1), "parent": point(geo::parent_space_delta(m2, dx, dy)) })
            }
            "affine" => {
                let (a, q) = (affine_of(&i[0]), affine_of(&i[1]));
                let d = transform::decompose_transform(a);
                let d = obj(vec![("x", Some(n(d.x))), ("y", Some(n(d.y))), ("rotation", Some(n(d.rotation))), ("flip", d.flip.map(|f| text(f.as_str())))]);
                json!({ "d": d, "mul": affine_value(transform::affine_mul(a, q)), "inv": affine_value(transform::affine_inv(a)), "parse": affine_value(a) })
            }
            "parseTransform" => transform::parse_transform(i).map_or(Value::Null, affine_value),
            "modelBoxes" => {
                let b = sample_board(str_of(&i[0]));
                let boxes = geo::model_boxes(&b);
                let hit = geo::hit_test(&b, &boxes, Point { x: f(&i[1]["x"]), y: f(&i[1]["y"]) });
                json!({ "boxes": boxes.iter().map(|(id, r)| json!([id, rect(r)])).collect::<Vec<_>>(), "hit": hit.map(|h| h.id.clone()) })
            }
            other => panic!("unknown op {other}"),
        };
        t.check(op, i, &sorted(out), &sorted(&actual));
    }
    t.finish("geometry");
}

// ---- text ----
#[test]
fn names_and_keys() {
    let Some(all) = cases("text") else { return };
    let mut t = Tally::default();
    for (op, i, out) in &all {
        let actual = match op.as_str() {
            "translit" => text(&translit::translit(str_of(i))),
            "boardFileName" => text(&format::file_name_for(str_of(&i[0]), str_of(&i[1]))),
            "endpoint" => maybe(&design_keys::canonical_endpoint_ref(str_of(i))),
            other => panic!("unknown op {other}"),
        };
        t.check(op, i, out, &actual);
    }
    t.finish("text");
}

// ---- colour ----
fn string_map(m: &indexmap::IndexMap<String, String>) -> Value {
    to_value(m)
}

fn number_map(m: &indexmap::IndexMap<String, f64>) -> Value {
    Value::Object(m.iter().map(|(k, v)| (k.clone(), n(*v))).collect())
}

fn brand_out(input: &Value, vars: &VariablesFile) -> Value {
    let applied = brand::apply_brand_to_variables(vars, input);
    let scales = brand::scales_of(Some(&applied));
    let tokens = brand::brand_color_tokens(input);
    let holders: Vec<Value> = brand::role_holders(input).into_iter().map(|(role, t)| json!([role, t["key"]])).collect();
    json!({
        "collection": brand::brand_collection(input).as_ref().map(to_value),
        "applied": format::serialize_variables(&applied).unwrap_or_else(|_| "throws".into()),
        "scales": { "space": number_map(&scales.space), "radius": number_map(&scales.radius) },
        "tokens": { "light": string_map(&tokens.light), "dark": string_map(&tokens.dark) },
        "holders": holders,
    })
}

#[test]
fn colour_tokens_and_brand() {
    let Some(all) = cases("colour") else { return };
    let real = format::parse_variables(std::fs::read_to_string(format!("{DATA}/canvas/variables.json")).ok().as_deref());
    let doc_vars = r##"{"collections":[{"id":"a","name":"A","defaultModeId":"1","modes":[{"modeId":"1","name":" Светлая"},{"modeId":"2","name":"Ночная тема"},{"modeId":"3","name":"Day"}],"variables":[{"id":"1","name":"accent","type":"COLOR","values":{"1":"#112233","2":"#445566aa"}},{"id":"2","name":"link","type":"COLOR","values":{"1":"$accent","2":"$missing"}},{"id":"3","name":"loop","type":"COLOR","values":{"1":"$loop"}},{"id":"4","name":"w","type":"FLOAT","values":{"1":4}},{"id":"5","name":"half","type":"COLOR","values":{"1":"$accent/0.5"}},{"id":"6","name":"onlydark","type":"COLOR","values":{"2":"#010101"}}]}]}"##;
    let doc_vars = format::parse_variables(Some(doc_vars));
    let mut t = Tally::default();
    for (op, i, out) in &all {
        let actual = match op.as_str() {
            "oklchToHex" => maybe(&brand::oklch_to_hex(str_of(i))),
            "hexToOklch" => text(&brand::hex_to_oklch(str_of(i))),
            "mixHex" => text(&brand::mix_hex(str_of(&i[0]), str_of(&i[1]), f(&i[2]))),
            "onColor" => text(brand::on_color(str_of(i))),
            "cssColor" => text(&variables::css_color(str_of(&i[0]), f(&i[1]))),
            "tokenNameOf" => text(&brand::token_name_of(str_of(i))),
            "brand" => brand_out(i, &real),
            "resolver" => {
                let (token, theme) = (str_of(&i[0]), if str_of(&i[1]) == "dark" { tokens::CanvasTheme::Dark } else { tokens::CanvasTheme::Light });
                let r = variables::ColorResolver::new(Some(&doc_vars), theme);
                let bare = variables::ColorResolver::new(None, theme);
                json!({ "hex": r.hex(Some(token)), "bare": bare.hex(Some(token)), "has": r.has(token.strip_prefix('$').unwrap_or(token)), "base": variables::token_base(token) })
            }
            "defaultVariables" => text(&format::serialize_variables(&variables::default_variables()).unwrap()),
            "parseTokens" => {
                let tk = tokens::parse_tokens(i.as_str());
                let list = ["$accent", "$link", "$loop", "$w", "$half", "$onlydark", "$bg", "$fg", "$muted", "$nope", "$accent/0.4", "$bg/1.5", "$bg/.25", "$bg/x", "$link/0.333", "#fff", "#FFFFFF", "#11223344", "red", "", "$", "$brand.accent", "$half/0.5", "$accentFg"];
                let resolved: Vec<Value> = list.iter().map(|v| json!([tokens::resolve_color(Some(v), tokens::CanvasTheme::Light, &tk), tokens::resolve_color(Some(v), tokens::CanvasTheme::Dark, &tk)])).collect();
                json!({ "tk": { "light": string_map(&tk.light), "dark": string_map(&tk.dark) }, "resolved": resolved })
            }
            "suggestToken" => maybe(&tokens::suggest_token(str_of(i), tokens::default_token_keys())),
            other => panic!("unknown op {other}"),
        };
        if op == "brand" {
            // `collection` is an in-memory object (its key order reaches no file); `applied` is the written text, order and all
            let (mut out, mut actual) = (out.clone(), actual);
            out["collection"] = sorted(&out["collection"]);
            actual["collection"] = sorted(&actual["collection"]);
            t.check(op, i, &out, &actual);
            continue;
        }
        t.check(op, i, out, &actual);
    }
    t.finish("colour");
}

// ---- uikit, edits, records ----
struct SampleBoards(HashMap<String, Board>);

impl SampleBoards {
    fn get(&mut self, rel: &str) -> &Board {
        self.0.entry(rel.to_string()).or_insert_with(|| sample_board(rel))
    }
}

fn rel_list(v: &Value) -> Vec<&str> {
    v.as_array().unwrap().iter().map(str_of).collect()
}

#[test]
fn ui_kit() {
    let Some(all) = cases("uikit") else { return };
    let mut sample = SampleBoards(HashMap::new());
    let mut t = Tally::default();
    for (op, i, out) in &all {
        let actual = match op.as_str() {
            "arrangeKit" => {
                let items: Vec<uikit::KitItem> = i.as_array().unwrap().iter().map(|v| uikit::KitItem { id: str_of(&v["id"]).into(), name: str_of(&v["name"]).into(), w: f(&v["w"]), h: f(&v["h"]), sheet: v["sheet"] == json!(true) }).collect();
                Value::Array(uikit::arrange_kit(&items).iter().map(|(id, (x, y))| json!([id, { "x": n(*x), "y": n(*y) }])).collect())
            }
            "kitBoards" => json!(rel_list(i).iter().map(|r| uikit::is_ui_kit_board(sample.get(r))).collect::<Vec<_>>()),
            "rawElements" => {
                let board = sample.get(str_of(&i[0])).clone();
                let ids: HashSet<&str> = rel_list(&i[1]).into_iter().collect();
                let fresh: Vec<Node> = board.nodes.iter().filter(|x| ids.contains(x.id.as_str())).cloned().collect();
                Value::Array(uikit::raw_elements(&board, &fresh).iter().map(|e| json!({ "id": e.id, "name": e.name, "why": e.why })).collect())
            }
            "unseen" => {
                let boards: Vec<Board> = rel_list(&i["boards"]).iter().map(|r| sample.get(r).clone()).collect();
                let nodes: Vec<Node> = rel_list(&i["nodes"]).iter().map(|line| {
                    let Some(Value::Object(raw)) = json::parse(line) else { panic!("a node line") };
                    format::parse_node_object(&raw, 1, &mut Vec::new(), &mut Vec::new()).expect("a node")
                }).collect();
                let found = uikit::unseen_components(&boards, &nodes, |id| id.starts_with("kit"), |ns| qa::nodes_rev(ns.iter().copied()));
                Value::Array(found.iter().map(|u| json!([u.id, u.name, u.board.header.id])).collect())
            }
            other => panic!("unknown op {other}"),
        };
        t.check(op, i, &sorted(out), &sorted(&actual));
    }
    t.finish("uikit");
}

fn apply_edit(board: &mut Board, id: &str, op: &str, args: &Value) {
    match op {
        "move" => {
            edit::move_node(board, id, f(&args[0]), f(&args[1]));
        }
        "resize" => {
            let r = rect_of(&args[0]);
            edit::resize_node(board, id, r.x, r.y, r.w, r.h);
        }
        "text" => {
            edit::set_text(board, id, str_of(&args[0]));
        }
        "fill" => {
            let current: Option<Vec<Paint>> = args[1].as_array().map(|list| {
                let Ok(FieldValue::Fills(fills)) = parse_field(Field::Fills, &Value::Array(list.clone())) else { panic!("fills") };
                fills
            });
            edit::set_solid_fill(board, id, str_of(&args[0]), current.as_deref());
        }
        _ => {
            let patch: Vec<(Field, Option<Value>)> = args[0].as_object().unwrap().iter().map(|(k, v)| (Field::from_name(k).expect("a field"), Some(v.clone()))).collect();
            edit::set_fields(board, id, &patch);
        }
    }
}

#[test]
fn edits_and_records() {
    let Some(all) = cases("edit") else { return };
    let mut sample = SampleBoards(HashMap::new());
    let mut t = Tally::default();
    for (op, i, out) in &all {
        let mut board = parse(&format::serialize_board(sample.get(str_of(&i["board"]))));
        let actual = match op.as_str() {
            "edit" => {
                apply_edit(&mut board, str_of(&i["id"]), str_of(&i["op"]), &i["args"]);
                text(&format::serialize_board(&board))
            }
            "records" => {
                let mut dim = false;
                for step in i["steps"].as_array().unwrap() {
                    let (a, now) = (&step["arg"], f(&step["now"]));
                    match str_of(&step["kind"]) {
                        // made after the record that follows it in the list
                        "dim" => {
                            dim = true;
                            continue;
                        }
                        "check" => qa::record_check(&mut board, qa::CheckResult { errors: f(&a["errors"]), warns: f(&a["warns"]), measured: a["measured"] == json!(true) }, now),
                        "shot" => qa::record_shot(&mut board, if str_of(&a["theme"]) == "dark" { tokens::CanvasTheme::Dark } else { tokens::CanvasTheme::Light }, f(&a["scale"]), now),
                        _ => qa::record_critic(&mut board, qa::CriticResult { blockers: f(&a["blockers"]), majors: f(&a["majors"]), summary: str_of(&a["summary"]) }, now),
                    }
                    if std::mem::take(&mut dim) {
                        board.nodes[0].opacity = Some(0.5);
                    }
                }
                json!({ "header": format::header_line(&board.header), "gate": gate_value(&qa::review_gate(&board)) })
            }
            other => panic!("unknown op {other}"),
        };
        t.check(op, i, out, &actual);
    }
    t.finish("edit");
}

// ---- links ----
struct Geo<'a>(&'a CanvasDocument);

impl ArrowGeometry for Geo<'_> {
    fn board(&self, id: &str) -> Option<Rect> {
        let b = self.0.boards.iter().rev().find(|b| b.header.id == id)?;
        let size = |v: Option<f64>| v.unwrap_or(0.0);
        Some(Rect { x: b.header.x, y: b.header.y, w: size(b.nodes.first().and_then(|r| r.w)), h: size(b.nodes.first().and_then(|r| r.h)) })
    }
    fn node(&self, board_id: &str, node_id: &str) -> Option<Rect> {
        let b = self.0.boards.iter().rev().find(|b| b.header.id == board_id)?;
        let r = geo::model_boxes(b).get(node_id).copied()?;
        Some(Rect { x: r.x + b.header.x, y: r.y + b.header.y, ..r })
    }
    fn all(&self) -> Vec<Rect> {
        self.0.boards.iter().filter_map(|b| ArrowGeometry::board(self, &b.header.id)).collect()
    }
    fn unit(&self) -> f64 {
        1.5
    }
}

fn doc_of(v: &Value) -> CanvasDocument {
    CanvasDocument { index: format::parse_index(v["index"].as_str()), boards: v["boards"].as_array().unwrap().iter().map(|s| Arc::new(parse(str_of(s)))).collect(), ..Default::default() }
}

const ENDS: [&str; 5] = ["endpoint:GET /api/orders", "endpoint:POST /api/orders", "endpoint:GET /api/products/{}", "endpoint:POST /api/zakazy", "endpoint:GET /api/items"];

fn transition_value(t: &prototype::BoardTransition) -> Value {
    let transition = t.transition.as_ref().map(|t| obj(vec![("type", Some(t.kind.clone())), ("duration", t.duration.map(n))]));
    obj(vec![
        ("fromBoard", Some(text(&t.from_board))),
        ("fromNode", Some(text(&t.from_node))),
        ("trigger", Some(text(&t.trigger))),
        ("kind", Some(text(&t.kind))),
        ("toBoard", Some(maybe(&t.to_board))),
        ("toNode", Some(maybe(&t.to_node))),
        ("url", t.url.as_deref().map(text)),
        ("transition", transition),
    ])
}

fn doc_out(doc: &CanvasDocument, screens: &Value) -> Value {
    let found = links::read_links(doc);
    let ends: Vec<String> = ENDS.iter().map(|s| s.to_string()).collect();
    let known: HashSet<String> = ends.iter().cloned().collect();
    let arrows: Vec<Value> = links::overview_arrows(&found, &Geo(doc))
        .iter()
        .map(|a| json!({ "id": a.id, "el": rect(&a.el), "a": point(a.a), "b": point(a.b), "c1": point(a.c1), "c2": point(a.c2), "mid": point(a.mid), "path": a.path }))
        .collect();
    let journeys: Vec<Value> = links::journeys_of_flows(doc).into_iter().map(|j| json!({ "journey": j.journey, "unlinked": j.unlinked })).collect();
    let labels: Vec<String> = doc.boards.iter().flat_map(|b| b.nodes.iter().map(move |x| (b, x))).take(12).map(|(b, x)| links::label_of_node(b, &x.id)).collect();
    let screens: Vec<Value> = screens
        .as_array()
        .unwrap()
        .iter()
        .map(|pair| {
            let (screen, changed) = links::project_screen(&pair[0], doc);
            json!([pair[0], { "screen": screen, "changed": changed }])
        })
        .collect();
    json!({
        "links": list(&found),
        "interactions": prototype::project_interactions(doc).iter().map(transition_value).collect::<Vec<_>>(),
        "arrows": arrows,
        "journeys": journeys,
        "binds": list(&links::read_binds(doc)),
        "suggest": list(&links::suggest_binds(doc, &ends)),
        "suggestBare": list(&links::suggest_binds(doc, &[])),
        "check": list(&links::check_links(doc, Some(&known))),
        "checkBare": list(&links::check_links(doc, None)),
        "labels": labels,
        "screens": screens,
    })
}

fn op_out(r: Result<links::OpDone, String>, link: bool) -> Value {
    match r {
        Err(error) => json!({ "error": error }),
        Ok(done) => {
            let boards: Vec<String> = done.doc.boards.iter().map(|b| format::serialize_board(b)).collect();
            let mut out = Map::new();
            out.insert("changed".into(), json!(done.changed));
            if link {
                out.insert("link".into(), done.link.as_ref().map_or(Value::Null, to_value));
            }
            out.insert("boards".into(), json!(boards));
            Value::Object(out)
        }
    }
}

#[test]
fn links_and_bindings() {
    let Some(all) = cases("links") else { return };
    let mut t = Tally::default();
    let mut doc = CanvasDocument::default();
    for (op, i, out) in &all {
        let node = || str_of(&i["node"]).to_string();
        let link = || str_of(&i["link"]).to_string();
        let actual = match op.as_str() {
            "doc" => {
                doc = doc_of(i);
                let screens = &out["screens"];
                doc_out(&doc, screens)
            }
            "linkOp" => {
                let op = match str_of(&i["op"]) {
                    "add" => links::LinkOp::Add { node: node(), spec: links::LinkSpec::from_value(&i["spec"]) },
                    "set" => links::LinkOp::Set { link: link(), spec: links::LinkSpecPatch::from_value(&i["spec"]) },
                    "remove" => links::LinkOp::Remove { link: link() },
                    _ => links::LinkOp::Clear { node: node() },
                };
                op_out(links::apply_link_op(&doc, &op), true)
            }
            "bindOp" => {
                let by = i.get("by").and_then(Value::as_str).map(str::to_string);
                let op = match str_of(&i["op"]) {
                    "set" => links::BindOp::Set { node: node(), bind: i["bind"].clone(), by },
                    "apply" => links::BindOp::Apply { node: node(), bind: i["suggestion"]["bind"].clone(), by },
                    _ => links::BindOp::Clear { node: node() },
                };
                op_out(links::apply_bind_op(&doc, &op), false)
            }
            other => panic!("unknown op {other}"),
        };
        t.check(op, i, out, &actual);
    }
    t.finish("links");
}

// ---- the store ----
fn sha(s: &str) -> String {
    Sha1::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn read_out(store: &fs_store::CanvasStore, dir: &Path, refs: &Value) -> Result<Value, fs_store::StoreError> {
    let loaded = store.read_canvas(dir)?;
    let rev = store.canvas_revision(dir)?;
    let refs: Vec<String> = refs.as_array().map_or_else(|| media::media_refs_of(&loaded.doc.boards), |r| r.iter().map(|v| str_of(v).to_string()).collect());
    let media = store.media_of_refs(dir, &refs)?;
    let files: Vec<Value> = loaded.files.iter().map(|f| json!({ "id": f.id, "page": f.page, "path": f.path, "key": f.key, "errors": list(&f.errors), "warnings": list(&f.warnings), "v1": f.v1 })).collect();
    let gaps: Vec<Value> = loaded.gaps.iter().map(|g| json!({ "path": g.path, "message": g.message })).collect();
    Ok(json!({
        "files": files,
        "gaps": gaps,
        "boards": loaded.doc.boards.iter().map(|b| sha(&format::serialize_board(b))).collect::<Vec<_>>(),
        "index": format::serialize_index(&loaded.doc.index),
        "variables": format::serialize_variables(&loaded.doc.variables).unwrap_or_else(|_| "throws".into()),
        "components": format::serialize_record(&loaded.doc.components),
        "styles": format::serialize_record(&loaded.doc.styles),
        "rev": rev.rev,
        "revFiles": to_value(&rev.files),
        "refs": refs,
        "media": media.iter().map(|(k, v)| json!([k, v.len(), sha(v)])).collect::<Vec<_>>(),
    }))
}

#[test]
fn reading_from_disk() {
    let Some(all) = cases("store") else { return };
    let mut t = Tally::default();
    let store = fs_store::CanvasStore::new();
    // twice: the second reading comes from the cache of parsed files and must be the same
    for _ in 0..2 {
        for (op, i, out) in &all {
            let dir = PathBuf::from(GOLDEN).join(str_of(i));
            let refs = if str_of(i) == "hostile" { &out["refs"] } else { &Value::Null };
            let mut actual = read_out(&store, &dir, refs).unwrap_or_else(|e| json!({ "code": e.code(), "message": e.to_string() }));
            // TypeScript fills the revision's `files` as the stats come back, so their order differs from run to run (`rev` sorts them)
            let mut out = out.clone();
            for v in [&mut out, &mut actual] {
                if let Some(files) = v.get_mut("revFiles") {
                    *files = sorted(files);
                }
            }
            t.check(&format!("{op} {}", str_of(i)), i, &out, &actual);
        }
    }
    t.finish("store");
}
