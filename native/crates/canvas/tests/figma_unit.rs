//! `figma` and `fs_write` without golden files: the behaviour of the TypeScript tests that matters, and what a hostile file or tree
//! must not be able to do.
use gora_canvas::figma::*;
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::fs_write::{BoardMove, CanvasWriter};
use std::path::{Path, PathBuf};

struct Temp(PathBuf);

impl Temp {
    fn new(name: &str) -> Temp {
        let dir = std::env::temp_dir().join(format!("gora-figma-unit-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("root")).expect("temp dir");
        Temp(dir)
    }
    fn root(&self) -> PathBuf {
        self.0.join("root")
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn import(text: &str) -> ImportResult {
    import_figma_file(&parse_json(text).expect("json"), &ImportOptions::default()).expect("import")
}

fn files(dir: &Path) -> Vec<String> {
    fn walk(dir: &Path, base: &Path, out: &mut Vec<String>) {
        for e in std::fs::read_dir(dir).into_iter().flatten().filter_map(Result::ok) {
            let path = e.path();
            if path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                walk(&path, base, out);
            } else {
                out.push(path.strip_prefix(base).expect("below").display().to_string());
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, dir, &mut out);
    out.sort();
    out
}

const SMALL: &str = r#"{"name":"F","document":{"children":[{"id":"0:1","type":"CANVAS","name":"Page","children":[
  {"id":"1:1","type":"FRAME","name":"Home","absoluteBoundingBox":{"x":0,"y":0,"width":390,"height":844},"children":[
    {"id":"1:2","type":"TEXT","name":"t","characters":"a","style":{"fontFamily":"Inter","fontWeight":700,"italic":true}}]}]}]}}"#;

#[test]
fn import_merge_and_fonts() {
    let r = import(SMALL);
    assert_eq!((r.report.boards, r.report.nodes), (1, 2));
    assert_eq!(r.doc.boards[0].board.header.dev.as_deref(), Some("m390"));
    assert_eq!(r.report.fonts_substituted, ["Inter"]);
    let boards: Vec<_> = r.doc.boards.iter().map(|b| b.board.clone()).collect();
    let fonts = collect_font_usage(&boards);
    assert_eq!((fonts[0].family.as_str(), fonts[0].weights.as_slice(), fonts[0].italic), ("Inter", &[700.0][..], true));
    let mut old = r.doc.to_document();
    let first = std::sync::Arc::make_mut(&mut old.boards[0]);
    first.header.screen = Some("app/home".into());
    let (_, stats) = merge_import(Some(&old), import(SMALL).doc);
    assert_eq!((stats.boards_updated, stats.links_kept, stats.boards_new), (1, 1, 0));
    assert!(is_figma_id("I12:34;56:78") && is_figma_id("1:2~board") && !is_figma_id("mine-1") && !is_figma_id("1:2x"));
}

#[test]
fn figma_links() {
    let u = parse_figma_url("https://www.figma.com/design/ABCDEFGHIJ/x?node-id=1-2").expect("link");
    assert_eq!((u.file_key.as_str(), u.node_id.as_deref()), ("ABCDEFGHIJ", Some("1:2")));
    assert!(parse_figma_url("https://figma.com.evil.com/file/ABCDEFGHIJ").is_none());
}

#[test]
fn a_deep_file_does_not_overflow_a_small_stack() {
    let nest = |n: usize| format!("{}1{}", "{\"children\":[".repeat(n), "]}".repeat(n));
    let text = format!("{{\"document\":{{\"type\":\"CANVAS\",\"children\":[{}]}}}}", {
        let mut s = String::from("{\"id\":\"9:9\",\"type\":\"FRAME\"}");
        for i in 0..400 {
            s = format!("{{\"id\":\"1:{i}\",\"type\":\"SECTION\",\"children\":[{s}]}}");
        }
        s
    });
    let thread = std::thread::Builder::new().stack_size(512 << 10).spawn(move || {
        let file = parse_json(&text).expect("json");
        let r = import_figma_file(&file, &ImportOptions::default()).expect("import");
        let o = outline_of(&file).expect("outline");
        (r.report.boards, o.frames)
    });
    assert_eq!(thread.expect("spawn").join().expect("no overflow"), (1, 1));
    // frames of any depth are read (the importer says where it cut them); any other value has a cap
    assert!(parse_json(&nest(100_000)).is_ok());
    let other = |n: usize| format!("{{\"a\":{}1{}}}", "[".repeat(n), "]".repeat(n));
    assert!(parse_json(&other(MAX_JSON_DEPTH)).is_err());
}

#[test]
fn an_id_cannot_leave_the_page_folder() {
    let temp = Temp::new("traversal");
    let text = SMALL.replace("\"1:1\"", "\"../../../../../escaped\"");
    let r = import(&text);
    let writer = CanvasWriter::new();
    let e = writer.write_canvas_document(&temp.root(), &r.doc.to_document(), false).expect_err("refused");
    assert_eq!(e.code, "UNSAFE");
    assert!(files(&temp.0).is_empty(), "{:?}", files(&temp.0));
    let e = writer.write_design_atomic(&temp.root(), "../../x", b"x", 10).expect_err("refused");
    assert_eq!(e.code, "UNSAFE");
    for dir in [".", ".."] {
        assert_eq!(writer.delete_canvas_board(&temp.root(), dir, "1:1", "x").expect_err("refused").code, "UNSAFE");
    }
}

#[test]
fn symbolic_links_are_refused_and_nothing_is_written_through_them() {
    let temp = Temp::new("links");
    let root = temp.root();
    let outside = temp.0.join("outside");
    std::fs::create_dir_all(&outside).expect("mkdir");
    let writer = CanvasWriter::new();
    let doc = import(SMALL).doc.to_document();
    writer.write_canvas_document(&root, &doc, false).expect("write");
    let pages = root.join(".gora/design/canvas/pages");
    // a linked page folder: TypeScript's merge would follow it, this refuses
    std::fs::remove_dir_all(pages.join("page")).expect("rm");
    std::os::unix::fs::symlink(&outside, pages.join("page")).expect("link");
    assert_eq!(writer.write_canvas_document(&root, &doc, false).expect_err("refused").code, "UNSAFE");
    assert!(files(&outside).is_empty());
    assert!(files(&root).iter().all(|f| !f.contains(".stage-")), "the stage folder is gone");
    assert_eq!(writer.delete_canvas_board(&root, "page", "1:1", "Home").expect_err("refused").code, "UNSAFE");
    // a replace swaps the whole pages folder: the link goes, its target stays untouched
    writer.write_canvas_document(&root, &doc, true).expect("replace");
    assert!(files(&outside).is_empty());
    // a linked media folder
    std::os::unix::fs::symlink(&outside, root.join(".gora/design/canvas/media")).expect("link");
    assert_eq!(writer.write_canvas_media(&root, b"png", "png").expect_err("refused").code, "UNSAFE");
    // a linked canvas folder
    std::fs::rename(root.join(".gora/design/canvas"), temp.0.join("moved")).expect("mv");
    std::os::unix::fs::symlink(temp.0.join("moved"), root.join(".gora/design/canvas")).expect("link");
    assert_eq!(writer.place_canvas_boards(&CanvasStore::new(), &root, &[BoardMove::default()]).expect_err("refused").code, "UNSAFE");
    assert!(files(&outside).is_empty());
}

#[test]
fn a_refused_document_leaves_the_old_canvas() {
    let temp = Temp::new("refused");
    let root = temp.root();
    let writer = CanvasWriter::new();
    let mut doc = import(SMALL).doc.to_document();
    writer.write_canvas_document(&root, &doc, false).expect("write");
    let before = files(&root);
    // metadata over its limit: nothing is swapped in, the stage folder is removed
    doc.components.insert("big".into(), "x".repeat(3 << 20).into());
    assert_eq!(writer.write_canvas_document(&root, &doc, true).expect_err("too large").code, "LIMIT");
    assert_eq!(files(&root), before);
    assert!(!root.join(".gora/design/canvas").read_dir().expect("dir").filter_map(Result::ok).any(|e| e.file_name().to_string_lossy().starts_with(".stage-")));
}

#[test]
fn writers_of_one_copy_take_turns() {
    let temp = Temp::new("queue");
    let root = temp.root();
    let writer = CanvasWriter::new();
    let doc = import(SMALL).doc.to_document();
    std::thread::scope(|s| {
        for i in 0..8u8 {
            let (writer, root, doc) = (&writer, &root, &doc);
            s.spawn(move || {
                for k in 0..10u8 {
                    writer.write_canvas_media(root, &[i, k], "png").expect("media");
                    writer.write_canvas_document(root, doc, k % 2 == 0).expect("document");
                }
            });
        }
    });
    let all = files(&root);
    assert_eq!(all.iter().filter(|f| f.ends_with(".png")).count(), 80);
    assert_eq!(all.iter().filter(|f| f.ends_with(".jsonl")).count(), 1);
    assert!(all.iter().all(|f| !f.ends_with(".tmp") && !f.contains(".stage-")));
}

#[test]
fn the_inbox_takes_only_its_own_shape() {
    let temp = Temp::new("inbox");
    let root = temp.root();
    let cache = InboxCache::default();
    // as in TypeScript, whatever is wrong with the folder, the answer is that the file is not there
    for stamp in ["../x", "20260101-000000"] {
        assert_eq!(cache.read(&root, stamp).expect_err("missing"), "The export file is not there");
    }
    let dir = root.join(".gora/design/import/20260101-000000");
    std::fs::create_dir_all(&dir).expect("mkdir");
    std::fs::write(temp.0.join("secret"), "{\"document\":{}}").expect("write");
    std::os::unix::fs::symlink(temp.0.join("secret"), dir.join("export.json")).expect("link");
    assert_eq!(cache.read(&root, "20260101-000000").expect_err("a link"), "The export file is not there");
    assert!(list_inbox(&root).expect("list").is_empty());
}

#[test]
fn hostile_bytes_do_not_panic() {
    let texts = ["", "{", "\"\\ud800\"", "{\"document\":{\"children\":[{\"type\":\"CANVAS\",\"children\":[{\"type\":\"INSTANCE\",\"componentId\":\"x\",\"children\":\"y\",\"relativeTransform\":[[1,2,3]]}]}]}}", "[1,", "{\"a\":1e999999}"];
    for t in texts {
        if let Ok(v) = parse_json(t) {
            let _ = import_figma_file(&v, &ImportOptions { variables: Some(v.clone()), ..ImportOptions::default() });
            let _ = outline_of(&v);
            let _ = parse_plugin_export(v);
        }
        let _ = parse_figma_url(t);
    }
}
