//! Cases of render.test.ts, check.test.ts and lint.test.ts that need no golden files, and hostile boards.
use gora_canvas::format::parse_board;
use gora_canvas::geometry::{Rect, model_boxes};
use gora_canvas::render::{self, Child, DocRef, RNode, RenderError, RenderOptions};
use gora_canvas::review::{self, CheckInput, Issue, LintInput, PageBoard, Rule};
use gora_canvas::write::to_json;
use gora_canvas::{Board, VariablesFile};
use serde_json::{Value, json};
use std::sync::Arc;

/// A board whose first node is the root; a node without `p` hangs under it.
fn mini(nodes: Vec<Value>) -> Board {
    let mut lines = vec![json!({ "v": 2, "kind": "board", "id": "r", "name": "r", "page": "p", "x": 0, "y": 0 }).to_string()];
    for (i, mut n) in nodes.into_iter().enumerate() {
        let o = n.as_object_mut().expect("a node");
        if !o.contains_key("name") {
            o.insert("name".into(), o["id"].clone());
        }
        if i > 0 && !o.contains_key("p") {
            o.insert("p".into(), "r".into());
        }
        lines.push(n.to_string());
    }
    parse_board(&lines.join("\n")).board.expect("a board")
}

fn find<'a>(n: &'a RNode, id: &str) -> Option<&'a RNode> {
    if n.attrs.get("data-id") == Some(id) {
        return Some(n);
    }
    n.children.iter().flatten().find_map(|c| match c {
        Child::Node(c) => find(c, id),
        Child::Text(_) => None,
    })
}

fn issues(board: &Board) -> Vec<Issue> {
    let boards = [Arc::new(board.clone())];
    let variables = VariablesFile::default();
    let boxes = model_boxes(board);
    review::check_board(&CheckInput { boxes: Some(&boxes), ..CheckInput::new(&boards[0], DocRef { boards: &boards, variables: &variables }) })
}

#[test]
fn an_absolute_child_keeps_its_constraint() {
    let b = mini(vec![
        json!({ "id": "r", "type": "FRAME", "w": 100, "h": 100 }),
        json!({ "id": "a", "type": "RECTANGLE", "x": 10, "y": 20, "w": 30, "h": 40, "constraints": { "horizontal": "CENTER", "vertical": "STRETCH" } }),
        json!({ "id": "b", "type": "RECTANGLE", "x": 10, "y": 20, "w": 30, "h": 40, "constraints": { "horizontal": "SCALE", "vertical": "BOTTOM" } }),
    ]);
    let t = render::render_board(&b, &RenderOptions::default()).expect("drawn");
    let a = find(&t, "a").expect("a");
    assert_eq!([a.style.get("left"), a.style.get("width"), a.style.get("top"), a.style.get("bottom")], [Some("calc(50% + -40px)"), Some("30px"), Some("20px"), Some("40px")]);
    let b = find(&t, "b").expect("b");
    assert_eq!([b.style.get("left"), b.style.get("width"), b.style.get("bottom"), b.style.get("height")], [Some("10%"), Some("30%"), Some("40px"), Some("40px")]);
}

#[test]
fn text_is_escaped_and_boards_that_draw_nothing_are_errors() {
    let b = mini(vec![json!({ "id": "r", "type": "FRAME", "w": 100, "h": 100 }), json!({ "id": "t", "type": "TEXT", "characters": "<img onerror=1>&\"", "w": 90, "h": 20 })]);
    let html = render::node_to_html(&render::render_board(&b, &RenderOptions::default()).expect("drawn"));
    assert!(html.contains("&lt;img onerror=1&gt;&amp;") && !html.contains("<img"));
    let slice = mini(vec![json!({ "id": "r", "type": "SLICE" })]);
    assert_eq!(render::render_board(&slice, &RenderOptions::default()).err(), Some(RenderError::NothingToDraw));
    let empty = Board { header: b.header.clone(), nodes: Vec::new() };
    assert_eq!(render::render_board(&empty, &RenderOptions::default()).err(), Some(RenderError::EmptyBoard));
    assert!(review::lint_board(&LintInput { board: &empty, boxes: None, text: None }).is_empty());
}

#[test]
fn contrast_touch_overflow_and_dead_taps() {
    assert_eq!(review::contrast_ratio([0.0; 3], [255.0; 3]), 21.0);
    assert!(review::contrast_ratio([150.0; 3], [255.0; 3]) < 4.5);
    let b = mini(vec![
        json!({ "id": "r", "type": "FRAME", "w": 390, "h": 844 }),
        json!({ "id": "pale", "type": "TEXT", "characters": "pale", "x": 16, "y": 16, "w": 100, "h": 20, "fills": [{ "type": "SOLID", "color": "#dddddd" }] }),
        json!({ "id": "small", "type": "FRAME", "x": 16, "y": 60, "w": 30, "h": 30, "gora": { "role": "button" } }),
        json!({ "id": "out", "type": "RECTANGLE", "x": 370, "y": 200, "w": 60, "h": 20 }),
    ]);
    let found = issues(&b);
    let of = |rule: Rule, id: &str| found.iter().find(|i| i.rule == rule && i.id == id);
    assert!(of(Rule::Contrast, "pale").is_some_and(|i| i.fix.is_some()));
    assert!(of(Rule::Touch, "small").is_some_and(|i| i.message == "touch target 30x30: at least 44x44" && i.fix.is_some()));
    assert!(of(Rule::Overflow, "out").is_some_and(|i| i.message.starts_with("outside the screen by 40px sideways (box 370,200 60x20, parent 390x844)")));
    assert!(of(Rule::TapDead, "small").is_some());
    assert!(found.windows(2).all(|w| w[0].severity <= w[1].severity));
    let mut after = b.clone();
    let fixed = review::apply_safe_fixes(&mut after, &found);
    assert!(fixed.len() >= 2);
    assert!(!issues(&after).iter().any(|i| i.rule == Rule::Contrast));
}

#[test]
fn the_tab_bar_that_stands_higher_is_the_error_of_its_board() {
    let screen = |y: i32| {
        mini(vec![
            json!({ "id": "r", "type": "FRAME", "w": 390, "h": 844 }),
            json!({ "id": "bar", "type": "FRAME", "name": "tab bar", "x": 0, "y": y, "w": 390, "h": 64 }),
            json!({ "id": "a", "p": "bar", "type": "FRAME", "w": 60, "h": 48 }),
            json!({ "id": "b", "p": "bar", "type": "FRAME", "w": 60, "h": 48 }),
            json!({ "id": "c", "p": "bar", "type": "FRAME", "w": 60, "h": 48 }),
        ])
    };
    let (low, high) = (screen(780), screen(700));
    let (bl, bh) = (model_boxes(&low), model_boxes(&high));
    let found = review::lint_page(&[PageBoard { board: &low, boxes: Some(&bl) }, PageBoard { board: &high, boxes: Some(&bh) }]);
    assert_eq!(found.len(), 1);
    assert!(found[0].issue.message.starts_with("the tab bar is 80px above the bottom here and 0 on the other boards"));
}

/// Runs on a small stack: depth of the data must not become depth of the calls. 4 MB holds the renderer's own `MAX_DEPTH`
/// levels in a debug build (2 MB holds them only in a release build); `gora-core`'s threads have 16 MB.
fn on_small_stack(f: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new().stack_size(4 * 1024 * 1024).spawn(f).expect("thread").join().expect("no overflow");
}

fn drawn(b: &Board) {
    let t = render::render_board(b, &RenderOptions::default()).expect("drawn");
    let json = to_json(&t);
    assert!(json.len() > 100);
    assert!(!render::node_to_html(&t).is_empty());
}

#[test]
fn hostile_boards_neither_overflow_nor_hang() {
    on_small_stack(|| {
        let mut nodes = vec![json!({ "id": "r", "type": "FRAME", "w": 390, "h": 844 })];
        let mut parent = "r".to_string();
        for i in 0..3000 {
            nodes.push(json!({ "id": format!("n{i}"), "p": parent, "type": "FRAME", "w": 10, "h": 10, "layoutMode": "HORIZONTAL" }));
            parent = format!("n{i}");
        }
        let deep = mini(nodes);
        drawn(&deep);
        let _ = issues(&deep);
    });
    on_small_stack(|| {
        let mut nodes = vec![json!({ "id": "r", "type": "FRAME", "w": 390, "h": 844 })];
        for i in 0..6000 {
            nodes.push(json!({ "id": format!("m{i}"), "type": "RECTANGLE", "w": 10, "h": 10, "isMask": true, "fills": [{ "type": "SOLID", "color": "#000000", "opacity": 0.5 }] }));
        }
        drawn(&mini(nodes));
    });
    // parents that form a ring (the parser would not let them in; a hand-made board can)
    let mut ring = mini(vec![json!({ "id": "r", "type": "FRAME", "w": 390, "h": 844 }), json!({ "id": "a", "type": "FRAME", "layoutMode": "HORIZONTAL" }), json!({ "id": "b", "p": "a", "type": "TEXT", "characters": "x" })]);
    ring.nodes[1].p = Some("b".into());
    ring.nodes[2].p = Some("a".into());
    drawn(&ring);
    let _ = issues(&ring);
}

#[test]
fn instances_that_multiply_are_an_error() {
    let mut nodes = vec![json!({ "id": "r", "type": "FRAME", "w": 390, "h": 844 }), json!({ "id": "i", "type": "INSTANCE", "componentId": "c0" })];
    for level in 0..4 {
        nodes.push(json!({ "id": format!("c{level}"), "type": "COMPONENT", "w": 10, "h": 10 }));
        for k in 0..40 {
            nodes.push(json!({ "id": format!("c{level}k{k}"), "p": format!("c{level}"), "type": "INSTANCE", "componentId": format!("c{}", level + 1) }));
        }
    }
    nodes.push(json!({ "id": "c4", "type": "COMPONENT", "w": 10, "h": 10 }));
    let b = mini(nodes);
    assert_eq!(render::render_board(&b, &RenderOptions::default()).err(), Some(RenderError::TooLarge));
    let _ = issues(&b);
}

#[test]
fn boxes_that_are_not_numbers_do_not_panic() {
    let b = mini(vec![json!({ "id": "r", "type": "FRAME", "w": 390, "h": 844, "layoutMode": "VERTICAL" }), json!({ "id": "a", "type": "TEXT", "characters": "x", "w": 10, "h": 10 })]);
    let boards = [Arc::new(b)];
    let variables = VariablesFile::default();
    for v in [f64::NAN, f64::INFINITY, -1e308] {
        let boxes = boards[0].nodes.iter().map(|n| (n.id.clone(), Rect { x: v, y: v, w: v, h: v })).collect();
        let _ = review::check_board(&CheckInput { boxes: Some(&boxes), ..CheckInput::new(&boards[0], DocRef { boards: &boards, variables: &variables }) });
    }
}
