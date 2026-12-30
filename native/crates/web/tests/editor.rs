//! `tree-ops.test.ts` and `tree-cache.test.ts`, ported.
use std::collections::HashMap;

use gora_canvas::format::{parse_board, serialize_board};
use gora_canvas::geometry::Rect;
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::{Board, BoardStatus, tree_of};
use gora_web::doc::CanvasDoc;
use gora_web::measure::distance_marks;
use gora_web::tree_ops::*;

const HEADER: &str = r#"{"v":2,"kind":"board","id":"root","name":"B","page":"p","x":0,"y":0}"#;

fn line(id: &str, kind: &str, p: &str, b: [i32; 4], extra: &str) -> String {
    let p = if p.is_empty() { String::new() } else { format!(r#","p":"{p}""#) };
    format!(r#"{{"id":"{id}","type":"{kind}","name":"{id}"{p},"x":{},"y":{},"w":{},"h":{}{extra}}}"#, b[0], b[1], b[2], b[3])
}

fn board_with(f_extra: &str) -> Board {
    let text = [
        HEADER.to_owned(),
        line("root", "FRAME", "", [0, 0, 400, 400], ""),
        line("a", "RECTANGLE", "root", [10, 10, 50, 50], ""),
        line("f", "FRAME", "root", [100, 100, 200, 200], f_extra),
        line("f1", "RECTANGLE", "f", [5, 5, 20, 20], ""),
        line("f2", "TEXT", "f", [40, 5, 60, 20], r#","characters":"t""#),
        line("b", "ELLIPSE", "root", [320, 10, 40, 40], ""),
    ]
    .join("\n");
    parse_board(&text).board.expect("a board")
}

fn board() -> Board {
    board_with("")
}

fn ids(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| (*s).to_owned()).collect()
}

fn order(b: &Board) -> Vec<&str> {
    b.nodes.iter().map(|n| n.id.as_str()).collect()
}

fn kids<'a>(b: &'a Board, id: &str) -> Vec<&'a str> {
    tree_of(b).children.get(id).into_iter().flatten().map(|n| n.id.as_str()).collect()
}

fn place(b: &Board, id: &str) -> (String, f64, f64) {
    let n = b.node(id).expect("a node");
    (n.p.clone().unwrap_or_default(), n.x.unwrap_or(0.0), n.y.unwrap_or(0.0))
}

fn random() -> impl FnMut() -> f64 {
    let mut n = 0u32;
    move || {
        n += 1;
        f64::from(n) * 0.013 % 1.0
    }
}

#[test]
fn top_level_and_delete() {
    assert_eq!(top_level_ids(&board(), &ids(&["root", "a", "f", "f1", "I1:2;3:4"])), ["a", "f"]);
    assert_eq!(order(&delete_nodes(&board(), &ids(&["f"])).unwrap()), ["root", "a", "b"]);
    assert!(delete_nodes(&board(), &ids(&["root"])).is_none());
    assert_eq!(descendants_of(&board(), "f").into_iter().collect::<Vec<_>>(), ["f1", "f2"]);
}

#[test]
fn duplicate() {
    let (next, made) = duplicate_nodes(&board(), &ids(&["f"]), (10.0, 10.0), &mut random()).unwrap();
    let copy = made[0].as_str();
    assert_eq!(place(&next, copy), ("root".to_owned(), 110.0, 110.0));
    assert_eq!(kids(&next, "root")[..3], ["a", "f", copy]);
    assert_eq!(kids(&next, copy).len(), 2);
    let mut all = order(&next);
    all.sort_unstable();
    all.dedup();
    assert_eq!(all.len(), next.nodes.len());
    let flow = board_with(r#","layoutMode":"VERTICAL""#);
    let (next, made) = duplicate_nodes(&flow, &ids(&["f1"]), (10.0, 10.0), &mut random()).unwrap();
    assert_eq!(place(&next, &made[0]), ("f".to_owned(), 5.0, 5.0));
}

#[test]
fn copy_and_paste() {
    let clip = copy_nodes(&board(), &ids(&["a", "f1"])).unwrap();
    assert_eq!(clip.roots, ["a", "f1"]);
    let (into, made) = paste_nodes(&board(), &clip, Some("f"), (10.0, 10.0), &mut random()).unwrap();
    assert_eq!(made.len(), 2);
    assert_eq!(place(&into, &made[0]), ("f".to_owned(), 10.0, 10.0));
    let one = copy_nodes(&board(), &ids(&["a"])).unwrap();
    let (same, made) = paste_nodes(&board(), &one, Some("root"), (10.0, 10.0), &mut random()).unwrap();
    assert_eq!(place(&same, &made[0]), ("root".to_owned(), 20.0, 20.0));
    let (lost, made) = paste_nodes(&board(), &clip, Some("nope"), (10.0, 10.0), &mut random()).unwrap();
    assert_eq!(place(&lost, &made[0]).0, "root");
    let tree = copy_nodes(&board(), &ids(&["f"])).unwrap();
    let (next, made) = paste_nodes(&board(), &tree, Some("root"), (10.0, 10.0), &mut random()).unwrap();
    assert_eq!(kids(&next, &made[0]).len(), 2);
}

#[test]
fn move_and_order() {
    let up = move_nodes(&board(), &ids(&["a"]), "root", Some(99.0), None).unwrap();
    assert_eq!(kids(&up, "root"), ["f", "b", "a"]);
    let boxes = HashMap::from([("a".to_owned(), Rect { x: 10.0, y: 10.0, w: 50.0, h: 50.0 }), ("f".to_owned(), Rect { x: 100.0, y: 100.0, w: 200.0, h: 200.0 })]);
    let into = move_nodes(&board(), &ids(&["a"]), "f", Some(0.0), Some(&boxes)).unwrap();
    assert_eq!(place(&into, "a"), ("f".to_owned(), -90.0, -90.0));
    assert_eq!(kids(&into, "f"), ["a", "f1", "f2"]);
    for (what, to) in [("f", "f1"), ("f", "f"), ("a", "b"), ("root", "f")] {
        assert!(move_nodes(&board(), &ids(&[what]), to, None, None).is_none(), "{what} into {to}");
    }
    assert!(!can_hold(board().node("b")));
    assert_eq!(kids(&shift_order(&board(), &ids(&["a"]), true).unwrap(), "root"), ["f", "a", "b"]);
    assert_eq!(kids(&shift_order(&board(), &ids(&["b"]), false).unwrap(), "root"), ["a", "b", "f"]);
    assert!(shift_order(&board(), &ids(&["b"]), true).is_none());
}

#[test]
fn group_and_ungroup() {
    let (g, gid) = group_nodes(&board(), &ids(&["a", "b"]), "Группа", &mut random()).unwrap();
    let group = g.node(&gid).unwrap();
    assert_eq!((group.x, group.y, group.w, group.h), (Some(10.0), Some(10.0), Some(350.0), Some(50.0)));
    assert_eq!(place(&g, "a"), (gid.clone(), 0.0, 0.0));
    assert_eq!(place(&g, "b"), (gid.clone(), 310.0, 0.0));
    let (u, made) = ungroup_node(&g, &gid).unwrap();
    assert_eq!(made, ["a", "b"]);
    assert_eq!(place(&u, "b"), ("root".to_owned(), 320.0, 10.0));
    assert!(u.node(&gid).is_none());
    assert!(group_nodes(&board(), &ids(&["a", "f1"]), "G", &mut random()).is_none());
}

#[test]
fn shapes_names_and_alignment() {
    let node = make_node(ShapeKind::Rectangle, Rect { x: 1.0, y: 2.0, w: 30.0, h: 40.0 }, "Прямоугольник", "zz", "f");
    assert_eq!(kids(&insert_node(&board(), node.clone()).unwrap(), "f"), ["f1", "f2", "zz"]);
    let mut taken = node;
    taken.id = "a".to_owned();
    assert!(insert_node(&board(), taken).is_none());
    let text = make_node(ShapeKind::Text, Rect { x: 0.0, y: 0.0, w: 1.0, h: 1.0 }, "Текст", "t1", "root");
    assert_eq!((text.characters.as_deref(), text.w), (Some("Текст"), Some(8.0)));

    assert_eq!(rename_node(&board(), "a", "  Кнопка ").unwrap().nodes[1].name, "Кнопка");
    assert!(rename_node(&board(), "a", "  ").is_none());

    assert_eq!(place(&align_nodes(&board(), &ids(&["a", "f"]), Align::Left).unwrap(), "f").1, 10.0);
    assert_eq!(place(&align_nodes(&board(), &ids(&["b"]), Align::Right).unwrap(), "b").1, 360.0);
    assert_eq!(place(&align_nodes(&board(), &ids(&["a"]), Align::VCenter).unwrap(), "a").2, 175.0);
    assert!(align_nodes(&board(), &ids(&["a", "f1"]), Align::Left).is_none());

    let (made, _) = duplicate_nodes(&board(), &ids(&["f"]), (10.0, 10.0), &mut random()).unwrap();
    let (grouped, _) = group_nodes(&made, &ids(&["a", "b"]), "Группа", &mut random()).unwrap();
    let back = parse_board(&serialize_board(&grouped));
    assert!(back.ok);
    assert_eq!(order(&back.board.unwrap()), order(&grouped));
}

#[test]
fn distance_marks_reach_the_neighbour_or_the_frame() {
    let frame = Rect { x: 0.0, y: 0.0, w: 400.0, h: 400.0 };
    let others = [Rect { x: 200.0, y: 90.0, w: 40.0, h: 40.0 }, Rect { x: 100.0, y: 20.0, w: 50.0, h: 30.0 }];
    let marks = distance_marks(Rect { x: 100.0, y: 100.0, w: 50.0, h: 50.0 }, &others, frame);
    let mut lengths: Vec<f64> = marks.iter().map(|m| m.length).collect();
    lengths.sort_by(f64::total_cmp);
    assert_eq!(lengths, [50.0, 50.0, 100.0, 250.0]);
    let small = Rect { x: 0.0, y: 0.0, w: 50.0, h: 50.0 };
    let others = [Rect { x: 50.0, y: 0.0, w: 10.0, h: 10.0 }, Rect { x: 80.0, y: 200.0, w: 10.0, h: 10.0 }];
    assert!(distance_marks(small, &others, small).is_empty());
}

fn board_file(id: &str, nodes: &[String]) -> String {
    let header = format!(r#"{{"v":2,"kind":"board","id":"{id}","name":"{id}","page":"p","x":0,"y":0}}"#);
    std::iter::once(header).chain(nodes.iter().cloned()).collect::<Vec<_>>().join("\n")
}

/// A kit with one component, a screen that copies it, a screen with an image.
fn canvas() -> CanvasDoc {
    let mut doc = CanvasDoc::default();
    let kit = [line("kit", "FRAME", "", [0, 0, 200, 100], ""), line("c", "COMPONENT", "kit", [0, 0, 80, 30], ""), line("c-t", "TEXT", "c", [4, 4, 60, 20], r#","characters":"Buy""#)];
    let user = [line("user", "FRAME", "", [0, 0, 300, 300], ""), line("i", "INSTANCE", "user", [10, 10, 80, 30], r#","componentId":"c""#)];
    let other = [line("other", "FRAME", "", [0, 0, 300, 300], ""), line("img", "RECTANGLE", "other", [10, 10, 80, 30], r#","fills":[{"type":"IMAGE","imageRef":"media/a.png"}]"#)];
    for (id, nodes) in [("kit", kit.to_vec()), ("user", user.to_vec()), ("other", other.to_vec())] {
        doc.load_board(&board_file(id, &nodes)).expect("a board");
    }
    doc
}

fn draw(doc: &mut CanvasDoc, id: &str) -> String {
    doc.draw_patch(id, CanvasTheme::Light, true).expect("a drawing")
}

#[test]
fn a_drawing_is_kept_until_what_it_is_drawn_from_changes() {
    let mut doc = canvas();
    for id in ["kit", "user", "other"] {
        draw(&mut doc, id);
    }
    // a board that only moved on its page is not drawn again
    doc.set_position("kit", 5.0, 0.0).expect("moved");
    assert_eq!(draw(&mut doc, "user"), "0");
    doc.set_text("kit", "c-t", "changed in the kit").expect("edited");
    assert_eq!(draw(&mut doc, "other"), "0");
    assert!(doc.outdated("user", "light"));
    assert!(!doc.outdated("other", "light"));
    let patch = draw(&mut doc, "user");
    assert!(patch.contains("changed in the kit"), "{patch}");
    assert!(!doc.outdated("user", "light"));
    assert_eq!(draw(&mut doc, "user"), "0");
}

#[test]
fn an_image_that_arrives_draws_only_the_boards_that_show_it() {
    let mut doc = canvas();
    draw(&mut doc, "other");
    draw(&mut doc, "user");
    doc.put_media("media/a.png", Some("data:stub,a".to_owned()));
    assert_eq!(draw(&mut doc, "user"), "0");
    assert!(draw(&mut doc, "other").contains("data:stub,a"));
}

#[test]
fn an_edit_takes_an_approval_back_and_moving_does_not() {
    let mut doc = CanvasDoc::default();
    let header = r#"{"v":2,"kind":"board","id":"s","name":"s","page":"p","x":0,"y":0,"status":"approved","screen":"home"}"#;
    let text = [header.to_owned(), line("root", "FRAME", "", [0, 0, 400, 400], ""), line("a", "RECTANGLE", "root", [10, 10, 50, 50], "")].join("\n");
    doc.load_board(&text).expect("a board");
    doc.set_position("s", 50.0, 0.0).expect("moved");
    assert_eq!(doc.board("s").unwrap().header.status, Some(BoardStatus::Approved));
    let answer = doc.apply_patches("s", r#"[["a",{"x":11}]]"#).expect("edited");
    assert_eq!(doc.board("s").unwrap().header.status, Some(BoardStatus::Draft));
    assert!(answer.starts_with(r#"{"changed":true,"header":"#), "{answer}");
    assert!(answer.contains(r#""nodes":[0,{"id":"a""#), "{answer}");
}
