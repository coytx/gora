//! Files nested as deep as TypeScript can still edit are kept whole; beyond the cap the board says so and is not written over.
use gora_canvas::format::{parse_board, serialize_board};
use gora_canvas::fs_write::CanvasWriter;
use gora_canvas::json::{MAX_JSON_DEPTH, parse};
use std::path::PathBuf;

/// As deep as the threads of `gora-core` have it.
fn on_core_stack(f: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new().stack_size(16 << 20).spawn(f).expect("thread").join().expect("no overflow");
}

/// A board with a root, a node with an unknown field nested `levels` deep inside the node's line, and a text.
fn board(levels: usize) -> String {
    let deep = format!("{}1{}", "{\"a\":".repeat(levels), "}".repeat(levels));
    format!(
        "{}\n{}\n{}\n{}\n",
        r#"{"v":2,"kind":"board","id":"1:1","name":"B","page":"0:1","x":0,"y":0}"#,
        r#"{"id":"1:1","type":"FRAME","name":"B","w":100,"h":100}"#,
        format_args!(r#"{{"id":"d","p":"1:1","type":"FRAME","name":"d","unknownThing":{deep}}}"#),
        r#"{"id":"t","p":"1:1","type":"TEXT","name":"t","characters":"x"}"#,
    )
}

struct Root(PathBuf);

impl Root {
    fn new(name: &str) -> Root {
        let dir = std::env::temp_dir().join(format!("gora-depth-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("temp");
        Root(dir)
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_deep_field_survives_an_edit_of_another_node() {
    on_core_stack(|| {
        for levels in [130, 4500] {
            let parsed = parse_board(&board(levels));
            assert!(parsed.ok, "{levels}: {:?}", parsed.errors.first().map(|e| &e.message));
            let mut edited = parsed.board.expect("a board");
            edited.nodes.iter_mut().find(|n| n.id == "t").expect("text").name = "renamed".into();
            let text = serialize_board(&edited.clone());
            assert!(text.contains(&"{\"a\":".repeat(levels)) && text.contains("renamed"), "{levels}");
        }
    });
}

#[test]
fn beyond_the_cap_a_board_says_so_and_is_not_written_over() {
    on_core_stack(|| {
        let text = board(MAX_JSON_DEPTH);
        let parsed = parse_board(&text);
        assert!(parsed.board.is_none());
        assert_eq!(parsed.errors[0].line, 3);
        assert!(parsed.errors[0].message.contains("nested deeper than 5000 levels"), "{}", parsed.errors[0].message);
        assert!(parse(&format!("{}{}", "[".repeat(100_000), "]".repeat(100_000))).is_none());

        let root = Root::new("over");
        let writer = CanvasWriter::new();
        let small = parse_board(&board(1)).board.expect("a board");
        let written = writer.write_parsed_board(&root.0, "screens", small.clone(), Vec::new()).expect("written");
        let file = root.0.join(".gora/design").join(written.path.split(".gora/design/").last().expect("path"));
        std::fs::write(&file, &text).expect("made deep");
        let refused = writer.write_parsed_board(&root.0, "screens", small, Vec::new());
        assert!(refused.is_err_and(|e| e.message.contains("is not written over")));
        assert_eq!(std::fs::read_to_string(&file).expect("kept"), text);
    });
}
