//! The screen projection of a large canvas: its links are gathered once, not once per screen.
use gora_canvas::links::{ScreenProjector, project_screen};
use gora_canvas::{CanvasDocument, format::parse_board};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};

const SCREENS: usize = 200;

fn document() -> CanvasDocument {
    let mut doc = CanvasDocument::default();
    for i in 0..SCREENS {
        let id = format!("{i}:1");
        let mut lines = vec![
            json!({ "v": 2, "kind": "board", "id": id, "name": format!("S{i}"), "page": "0:1", "screen": format!("screen:web/s{i}"), "x": 0, "y": 0 }),
            json!({ "id": id, "type": "FRAME", "name": "root", "w": 100, "h": 100 }),
            json!({ "id": format!("{i}:2"), "type": "TEXT", "name": "go", "p": id, "characters": "Дальше", "interactions": [
                { "trigger": { "type": "ON_CLICK" }, "actions": [{ "type": "NODE", "navigation": "NAVIGATE", "destinationId": format!("{}:1", (i + 1) % SCREENS) }] },
            ] }),
        ];
        lines.extend((3..150).map(|n| json!({ "id": format!("{i}:{n}"), "type": "FRAME", "name": "n", "p": id, "w": 1, "h": 1 })));
        let text = lines.iter().map(Value::to_string).collect::<Vec<_>>().join("\n") + "\n";
        doc.boards.push(Arc::new(parse_board(&text).board.expect("a board")));
    }
    doc
}

fn best(mut work: impl FnMut()) -> Duration {
    (0..3).map(|_| {
        let start = Instant::now();
        work();
        start.elapsed()
    })
    .min()
    .unwrap()
}

#[test]
fn the_links_of_the_canvas_are_gathered_once_for_all_screens() {
    let doc = document();
    let screens: Vec<Value> = (0..SCREENS).map(|i| json!({ "key": format!("screen:web/s{i}"), "name": "S" })).collect();
    let mut projector = ScreenProjector::new(&doc);
    for screen in screens.iter().step_by(37) {
        let (next, changed) = projector.project(screen);
        assert!(changed);
        assert_eq!(next["actions"][0]["label"], "Дальше");
        assert_eq!((next, changed), project_screen(screen, &doc));
    }
    let one = best(|| {
        ScreenProjector::new(&doc).project(&screens[0]);
    });
    let all = best(|| {
        let mut projector = ScreenProjector::new(&doc);
        for screen in &screens {
            projector.project(screen);
        }
    });
    // reading the canvas again for each screen would make this SCREENS times one
    assert!(all < one * 20, "{SCREENS} screens took {all:?}, one takes {one:?}");
}
