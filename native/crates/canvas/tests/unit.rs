//! The important cases of the TypeScript tests (model, format, qa, editing), which need no golden files.
use gora_canvas::*;
use serde_json::{Value, json};

fn board_text(lines: &[Value]) -> String {
    lines.iter().map(|l| l.as_str().map_or_else(|| l.to_string(), str::to_string)).collect::<Vec<_>>().join("\n") + "\n"
}

fn head() -> Value {
    json!({ "v": 2, "kind": "board", "id": "1:1", "name": "B", "page": "0:1", "x": 0, "y": 0 })
}

fn root() -> Value {
    json!({ "id": "1:1", "type": "FRAME", "name": "B", "w": 100, "h": 100 })
}

fn parse(lines: &[Value]) -> format::ParsedBoard {
    format::parse_board(&board_text(lines))
}

#[test]
fn every_error_is_reported_and_the_rest_of_the_node_is_kept() {
    let mut bad = root();
    for (k, v) in [("w", json!("abc")), ("opacity", json!(2.5)), ("layoutMode", json!("DIAGONAL")), ("fills", json!("no"))] {
        bad[k] = v;
    }
    let r = parse(&[head(), bad, json!("{not json"), json!({ "id": "a b", "type": "TEXT", "name": "x" }), json!({ "id": "t", "type": "TEXT", "name": "t", "p": "1:1", "characters": 5 })]);
    assert!(!r.ok);
    let found: Vec<String> = r.errors.iter().map(|e| format!("{}:{}", e.line, e.field.as_deref().unwrap_or(""))).collect();
    for want in ["2:w", "2:layoutMode", "2:fills", "3:", "4:id", "5:characters"] {
        assert!(found.iter().any(|f| f == want), "{want} not in {found:?}");
    }
    let board = r.board.unwrap();
    assert_eq!(board.nodes[0].opacity, Some(2.5));
    assert_eq!(board.nodes[0].w, None);
    assert_eq!(board.nodes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), ["1:1", "t"]);
}

#[test]
fn numbers_as_strings_are_accepted_and_rounded() {
    let mut r_node = root();
    r_node["w"] = json!("390");
    r_node["h"] = json!(12.345678);
    r_node["x"] = json!(0.00004);
    let r = parse(&[head(), r_node]);
    assert!(r.ok);
    let n = &r.board.unwrap().nodes[0];
    assert_eq!((n.w, n.h, n.x), (Some(390.0), Some(12.3457), Some(0.0)));
}

#[test]
fn unknown_fields_and_types_come_back_verbatim() {
    let mut first = root();
    first["shiny"] = json!({ "a": [1, { "b": 2 }] });
    first["cornerRadius"] = json!("not a number");
    let r = parse(&[head(), first, json!({ "id": "w", "type": "STICKY", "name": "w", "p": "1:1" })]);
    let board = r.board.unwrap();
    assert_eq!(board.nodes[1].node_type, NodeType::Unsupported);
    let text = format::serialize_board(&board);
    assert!(text.contains(r#""shiny":{"a":[1,{"b":2}]}"#), "{text}");
    assert!(text.contains("STICKY"), "{text}");
    let again = format::parse_board(&text).board.unwrap();
    assert_eq!(format::serialize_board(&again), text);
}

#[test]
fn duplicate_ids_missing_parents_and_loops_are_repaired() {
    let node = |id: &str, p: Option<&str>| {
        let mut v = json!({ "id": id, "type": "FRAME", "name": id });
        if let Some(p) = p {
            v["p"] = json!(p);
        }
        v
    };
    let r = parse(&[head(), root(), node("a", Some("b")), node("b", Some("a")), node("a", Some("nowhere")), node("c", None)]);
    assert!(r.ok, "{:?}", r.errors);
    let board = r.board.unwrap();
    assert_eq!(board.nodes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), ["1:1", "a", "b", "a~2", "c"]);
    assert_eq!(board.node("a~2").unwrap().p.as_deref(), Some("1:1"));
    assert_eq!(board.node("c").unwrap().p.as_deref(), Some("1:1"));
    for n in &board.nodes {
        let mut at = n;
        for _ in 0..board.nodes.len() {
            if let Some(p) = &at.p {
                at = board.node(p).unwrap();
            }
        }
        assert_eq!(at.id, "1:1");
    }
    assert!(r.warnings.len() >= 3);
}

#[test]
fn files_that_are_not_boards_are_refused() {
    assert_eq!(format::parse_board("").errors[0].line, 1);
    assert!(!format::parse_board("[1]\n").ok);
    let mut v1 = head();
    v1["v"] = json!(1);
    assert!(!parse(&[v1]).ok);
    assert!(parse(&[head()]).errors[0].message.contains("no nodes"));
}

#[test]
fn limits() {
    let mut lines = vec![head(), root()];
    lines.extend((0..format::limits::NODES + 5).map(|i| json!({ "id": format!("n{i}"), "type": "RECTANGLE", "name": "n", "p": "1:1" })));
    let r = parse(&lines);
    assert!(!r.ok);
    assert!(r.errors[0].message.contains("more than 5000 nodes"), "{}", r.errors[0].message);
    assert!(r.board.unwrap().nodes.len() <= format::limits::NODES);
    assert!(!format::parse_board(&"x".repeat(format::limits::FILE_BYTES + 1)).ok);
}

#[test]
fn hostile_input_does_not_panic() {
    let deep = "[".repeat(100_000);
    for text in [deep.as_str(), "\u{feff}", "{\"v\":2", "null\nnull", "{}\n\\u", "\"\\ud800\""] {
        format::parse_board(text);
        format_v1::parse_frame(text);
        format::parse_index(Some(text));
        format::parse_variables(Some(text));
        format::parse_record(Some(text));
    }
}

#[test]
fn colours_are_normalised() {
    let mut r_node = root();
    r_node["fills"] = json!([{ "type": "SOLID", "color": "#ABC" }, { "type": "SOLID", "color": { "r": 1, "g": 0, "b": 0.5, "a": 1 } }]);
    let r = parse(&[head(), r_node.clone()]);
    let fills = r.board.unwrap().nodes[0].fills.clone().unwrap();
    assert_eq!(fills.iter().map(|f| f.color.as_deref().unwrap()).collect::<Vec<_>>(), ["#aabbcc", "#ff0080"]);
    r_node["fills"] = json!([{ "type": "SOLID", "color": "red; background:url(x)" }]);
    assert_eq!(parse(&[head(), r_node]).errors[0].field.as_deref(), Some("fills"));
}

fn qa_board() -> Board {
    parse(&[
        json!({ "v": 2, "kind": "board", "id": "r", "name": "r", "page": "p", "x": 0, "y": 0 }),
        json!({ "id": "r", "type": "FRAME", "name": "r", "w": 390, "h": 844 }),
        json!({ "id": "t", "type": "TEXT", "name": "t", "p": "r", "characters": "hi" }),
    ])
    .board
    .unwrap()
}

fn ready(mut b: Board) -> Board {
    qa::record_check(&mut b, qa::CheckResult { errors: 0.0, warns: 3.0, measured: true }, 1.0);
    qa::record_shot(&mut b, tokens::CanvasTheme::Light, 2.0, 2.0);
    qa::record_shot(&mut b, tokens::CanvasTheme::Dark, 2.0, 3.0);
    b
}

#[test]
fn the_review_gate_opens_on_a_checked_board_and_closes_on_an_edit() {
    let b = qa_board();
    let mut moved = b.clone();
    moved.header.x = 500.0;
    assert_eq!(qa::qa_rev(&moved), qa::qa_rev(&b));
    assert!(!qa::review_gate(&b).ok);
    let mut done = ready(b.clone());
    assert_eq!(qa::qa_rev(&done), qa::qa_rev(&b));
    assert!(qa::review_gate(&done).ok);
    let back = format::parse_board(&format::serialize_board(&done)).board.unwrap();
    assert!(qa::review_gate(&back).ok);
    qa::record_critic(&mut done, qa::CriticResult { blockers: 1.0, majors: 0.0, summary: "cut off" }, 4.0);
    assert!(qa::review_gate(&done).reasons[0].contains("blocker"));
    let mut edited = ready(b);
    edited.nodes[1].characters = Some("ho".into());
    assert_eq!(qa::review_gate(&edited).reasons.len(), 3);
}

#[test]
fn the_colour_picker_edits_the_top_fill_and_keeps_alpha() {
    let mut b = parse(&[head(), root(), json!({ "id": "x", "type": "RECTANGLE", "name": "x", "p": "1:1", "fills": [{ "type": "SOLID", "color": "#ff000080", "opacity": 0.5 }, { "type": "SOLID", "color": "#00ff00cc" }] })]).board.unwrap();
    assert!(edit::set_solid_fill(&mut b, "x", "#112233", None));
    let fills = b.node("x").unwrap().fills.clone().unwrap();
    assert_eq!(fills.iter().map(|f| f.color.as_deref().unwrap()).collect::<Vec<_>>(), ["#ff000080", "#112233cc"]);
}

#[test]
fn media_refs_are_found_once_each() {
    let img = |r: &str| json!({ "type": "IMAGE", "imageRef": r });
    let b = parse(&[head(), root(), json!({ "id": "a", "type": "RECTANGLE", "name": "a", "p": "1:1", "fills": [img("media/a.png"), img("fig:zzz")], "strokes": [img("media/b.png")] }), json!({ "id": "i", "type": "INSTANCE", "name": "i", "p": "1:1", "overrides": { "x": { "fills": [img("media/a.png"), img("media/c.png")] } } })]).board.unwrap();
    let mut refs = media::media_refs_of(&[b]);
    refs.sort();
    assert_eq!(refs, ["media/a.png", "media/b.png", "media/c.png"]);
}

#[test]
fn turns_and_flips_survive_a_decomposition() {
    for deg in [0.0, 30.0, 90.0, 135.0, -45.0, 180.0] {
        for flip in [None, Some(Flip::X), Some(Flip::Y)] {
            let m = transform::lin_of(Some(deg), flip);
            let d = transform::decompose_transform([[m[0], m[2], 7.0], [m[1], m[3], 9.0]]);
            let back = transform::lin_of(Some(d.rotation), d.flip);
            for (a, b) in m.iter().zip(back) {
                assert!((a - b).abs() < 1e-6, "{deg} {flip:?}");
            }
            assert_eq!((d.x, d.y), (7.0, 9.0));
        }
    }
}
