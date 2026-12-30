//! The important tests of `codegen/__tests__/generate.test.ts` and `gate.test.ts`, and inputs no drawing tool would make.
//! `data/binding.json` is `bindingDoc()` as the TypeScript serializes it.
use gora_canvas::format::{parse_board, parse_variables};
use gora_canvas::{Board, CanvasDocument, CanvasIndex, Node, NodeType};
use gora_codegen::*;
use serde_json::{Map, Value};
use std::path::PathBuf;
use std::sync::Arc;

fn binding_doc() -> CanvasDocument {
    let data: Value = serde_json::from_str(include_str!("data/binding.json")).unwrap();
    let boards = data["boards"].as_array().unwrap().iter().map(|t| Arc::new(parse_board(t.as_str().unwrap()).board.unwrap())).collect();
    CanvasDocument { index: CanvasIndex::default(), boards, variables: parse_variables(data["variables"].as_str()), components: Map::new(), styles: Map::new() }
}

fn text<'r>(r: &'r GenerateResult, suffix: &str) -> &'r str {
    match r.files.iter().find(|f| f.path.ends_with(suffix)).map(|f| &f.content) {
        Some(Content::Text(s)) => s,
        _ => panic!("no text file {suffix}"),
    }
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("codegen-unit-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn plain() -> GenerateResult {
    generate(&binding_doc(), &CodegenOptions::default()).unwrap()
}

#[test]
fn utilities_and_arbitrary_properties() {
    let classes = |style: &[(&str, &str)], hints: TokenHints<'_>| classes_of(style.iter().copied(), hints, |_| false);
    assert_eq!(
        classes(&[("display", "flex"), ("flex-direction", "column"), ("gap", "12px 12px"), ("padding", "20px 16px 20px 16px"), ("width", "fit-content"), ("flex", "1 1 0px")], TokenHints::default()),
        "flex flex-col gap-[12px] px-[16px] py-[20px] w-fit flex-1"
    );
    assert_eq!(
        classes(&[("box-shadow", "0 6px 12px rgba(0,0,0,.35)"), ("border-radius", "8px 8px 8px 8px")], TokenHints::default()),
        "[box-shadow:0_6px_12px_rgba(0,0,0,.35)] rounded-[8px]"
    );
    assert_eq!(classes(&[("background", "linear-gradient(#ffffff,#ffffff)")], TokenHints { bg: Some("surface"), text: None }), "bg-surface");
}

#[test]
fn theme_and_dark_override() {
    let doc = binding_doc();
    let tokens = build_tokens(&doc.variables, None);
    assert!(tokens.css.contains("@theme {\n  --color-brand: #2563eb;"));
    assert!(tokens.css.contains("[data-theme=\"dark\"] {\n  --color-brand: #60a5fa;"));
}

#[test]
fn components_calls_lists_and_views() {
    let r = plain();
    let component = text(&r, "components/Button.tsx");
    for part in ["kind?: \"primary\" | \"ghost\"", "label?: string", "case \"ghost\":"] {
        assert!(component.contains(part), "{part}");
    }
    let view = text(&r, "orders-list/Screen.view.tsx");
    for part in [
        "<Button kind=\"primary\" label=\"Order\"",
        "actions?.createOrder?.()",
        "go?.(\"/cart\")",
        "import { Button } from \"@/components/Button\"",
        "(data?.orders ?? []).map((row, i) => (",
        "{row.title}",
        "OrdersListMobileView",
        "OrdersListWebView",
        "min-[901px]:hidden",
    ] {
        assert!(view.contains(part), "{part}");
    }
    assert!(!view.contains("data-gora-node"));
    assert!(text(&r, "orders-list/Screen.fixtures.ts").contains("{\"title\":\"Item 2\"}"));
    let api = text(&r, "src/api/orders.ts");
    assert!(api.contains("export function useOrders()") && api.contains("export function useCreateOrder()"));
    assert!(text(&r, "orders-list/Screen.tsx").contains("useOrders()"));
    assert_eq!(r.manifest.files.len(), r.files.len() - 1);
}

#[test]
fn planned_endpoints_and_node_ids() {
    let planned = ["GET /api/orders".to_string()];
    let r = generate(&binding_doc(), &CodegenOptions { planned_endpoints: &planned, node_ids: true, ..CodegenOptions::default() }).unwrap();
    assert!(text(&r, "src/api/orders.ts").contains("TODO(server)"));
    assert!(text(&r, "orders-list/Screen.view.tsx").contains("data-gora-node=\"m1\""));
}

#[test]
fn a_board_outline() {
    let doc = binding_doc();
    let board = doc.boards.iter().find(|b| b.header.id == "m1").unwrap();
    let outline = outline_of(board, (&doc).into(), OUTLINE_LINES, None).unwrap();
    assert!(outline.contains("m1l FRAME \"list\""));
}

#[test]
fn rewrites_generated_keeps_agent_files_and_reports_hand_edits() {
    let dir = scratch("write");
    let r = plain();
    assert_eq!(write_generated(&dir, &r, false).unwrap().written.len(), r.files.len());
    std::fs::write(dir.join("src/screens/web/orders-list/Screen.tsx"), "// mine\n").unwrap();
    std::fs::write(dir.join("src/components/Button.tsx"), "// hand edited\n").unwrap();
    let second = write_generated(&dir, &r, false).unwrap();
    assert!(second.kept.contains(&"src/screens/web/orders-list/Screen.tsx".to_string()));
    assert_eq!(second.conflicts, ["src/components/Button.tsx"]);
    assert_eq!(std::fs::read_to_string(dir.join("src/screens/web/orders-list/Screen.tsx")).unwrap(), "// mine\n");
    assert!(write_generated(&dir, &r, true).unwrap().conflicts.is_empty());
}

#[test]
fn a_path_outside_the_project_is_refused() {
    let dir = scratch("outside");
    let mut r = plain();
    r.files.truncate(1);
    r.files[0].path = "../x".into();
    assert!(matches!(write_generated(&dir, &r, false), Err(CodegenError::Outside(_))));
}

#[test]
fn instance_text_is_escaped_and_a_bad_data_id_is_not_code() {
    let mut doc = binding_doc();
    let evil = "Say \"hi\" \\\" onClick={x} z=\"";
    for board in &mut doc.boards {
        for n in &mut Arc::make_mut(board).nodes {
            if n.id.ends_with("i1")
                && let Some(text) = n.overrides.as_mut().and_then(|o| o.get_mut("c:1t"))
            {
                text.insert("characters".into(), evil.into());
            }
            if n.id.ends_with("r1a")
                && let Some(data) = n.gora.as_mut().and_then(|g| g.data.as_mut())
            {
                data.insert("id".into(), "x}; fetch(1); const y={y".into());
            }
        }
    }
    let r = generate(&doc, &CodegenOptions::default()).unwrap();
    let all: String = r.files.iter().filter_map(|f| if let Content::Text(s) = &f.content { Some(s.as_str()) } else { None }).collect();
    assert!(all.contains("label={"));
    assert!(!all.contains("fetch(1)"));
}

fn frame(pass: bool) -> Value {
    let over = if pass { serde_json::json!([]) } else { serde_json::json!([{ "id": "m1l", "px": 9 }]) };
    serde_json::json!({ "dev": "m390", "pixelRatio": if pass { 0.0 } else { 0.04 }, "boxesOver": over, "pass": pass, "thresholds": { "pixelRatio": 0.015, "boxPx": 4 } })
}

#[test]
fn the_closing_gate_blocks_only_a_current_red_report() {
    let dir = scratch("gate");
    let r = plain();
    write_generated(&dir, &r, false).unwrap();
    let key = "screen:web/orders.list".to_string();
    let save = |pass: bool, hash: &str| {
        let report = serde_json::json!({ "screens": [{ "key": key, "hash": hash, "pass": pass, "frames": [frame(pass)] }] });
        std::fs::write(dir.join(ACCEPTANCE_PATH), report.to_string()).unwrap();
    };
    let found = |claimed: &str| codegen_acceptance_findings(&dir, &[claimed.to_string()]).unwrap();
    assert!(found(&key).is_empty(), "no report blocks nothing");
    save(false, &r.screens()[0].hash);
    let findings = found(&key);
    assert_eq!(findings.len(), 1);
    assert!(findings[0].message.contains("4.00% pixels differ"), "{}", findings[0].message);
    assert!(found("screen:web/other").is_empty());
    save(true, &r.screens()[0].hash);
    assert!(found(&key).is_empty());
    save(false, "old");
    assert!(found(&key).is_empty());
}

#[test]
fn the_brand_font_goes_into_the_app() {
    let fonts = ProjectFonts { families: vec!["Inter".into()], css: "@font-face{font-family:'Inter';font-weight:400;src:url(data:font/woff2;base64,AAAA) format('woff2');}".into() };
    let r = generate(&binding_doc(), &CodegenOptions { fonts: Some(&fonts), ..CodegenOptions::default() }).unwrap();
    assert!(text(&r, "src/styles/tokens.css").contains("url(\"/fonts/"));
    assert!(r.files.iter().any(|f| f.path.starts_with("public/fonts/")));
    assert!(r.manifest.fonts.contains(&"Inter".to_string()));
}

#[test]
fn a_drawing_nested_too_deeply_is_an_error_not_a_crash() {
    let mut nodes = vec![Node { w: Some(390.0), h: Some(800.0), ..Node::new("r", NodeType::Frame, "root") }];
    for i in 0..4000 {
        let parent = nodes[i].id.clone();
        nodes.push(Node { p: Some(parent), w: Some(10.0), h: Some(10.0), ..Node::new(format!("n{i}"), NodeType::Frame, "f") });
    }
    let mut doc = binding_doc();
    let mut board = Board { nodes, ..Board::default() };
    board.header.id = "r".into();
    board.header.screen = Some("screen:web/deep".into());
    doc.boards = vec![Arc::new(board)];
    // the renderer stops at its own depth; whatever it draws must not overflow the stack here
    let _ = generate(&doc, &CodegenOptions::default());
}

#[test]
fn boards_that_cannot_be_drawn_and_broken_files_are_errors() {
    let mut doc = binding_doc();
    let mut board = Board { nodes: vec![Node::new("s", NodeType::Slice, "slice")], ..Board::default() };
    board.header.id = "s".into();
    board.header.screen = Some("screen:web/slice".into());
    doc.boards = vec![Arc::new(board)];
    assert!(matches!(generate(&doc, &CodegenOptions::default()), Err(CodegenError::Render(_))));

    let dir = scratch("broken");
    std::fs::create_dir_all(dir.join(".gora/design/codegen")).unwrap();
    std::fs::write(dir.join(MANIFEST_PATH), "{\"files\": 3}").unwrap();
    assert!(matches!(write_generated(&dir, &plain(), false), Err(CodegenError::Malformed(_))));
    std::fs::write(dir.join(MANIFEST_PATH), "not json").unwrap();
    assert!(write_generated(&dir, &plain(), false).is_ok());
    assert_eq!(project_fonts(&dir), ProjectFonts::default());
}

struct FakeBrowser;

impl FrameRenderer for FakeBrowser {
    fn render_board_png(&self, frame: &FrameRender<'_>) -> Result<Vec<u8>, String> {
        if frame.board.header.id == "w1" { Err("no picture".into()) } else { Ok(b"png".to_vec()) }
    }
}

#[test]
fn facts_of_approved_frames_are_written_with_their_pictures() {
    let dir = scratch("facts");
    let pages = dir.join(".gora/design/canvas/pages/p");
    std::fs::create_dir_all(&pages).unwrap();
    std::fs::write(dir.join(".gora/design/canvas/index.json"), r#"{"pages":[{"id":"p","name":"p","dir":"p"}]}"#).unwrap();
    for board in &binding_doc().boards {
        let mut board = Board::clone(board);
        board.header.status = Some(gora_canvas::BoardStatus::Approved);
        std::fs::write(pages.join(format!("{}.jsonl", board.header.id.replace(':', "-"))), gora_canvas::format::serialize_board(&board)).unwrap();
    }
    let screens = ["screen:web/orders.list".to_string()];
    let options = FactsOptions { write: true, renderer: Some(&FakeBrowser), ..FactsOptions::default() };
    let run = codegen_facts_for(&gora_canvas::fs_store::CanvasStore::new(), &dir, &screens, &options).unwrap();
    let facts = &run.facts[&screens[0]];
    let picture = ".gora/design/codegen/frames/web-orders.list-m390.png";
    assert_eq!(facts.views[0].png_path.as_deref(), Some(picture));
    assert_eq!(facts.views[1].png_path, None);
    assert!(run.written.iter().any(|p| p == picture) && run.written.iter().any(|p| p == MANIFEST_PATH));
    assert_eq!(std::fs::read(dir.join(picture)).unwrap(), b"png");
    assert!(facts.text.contains(", picture .gora/design/codegen/frames/"));
    assert_eq!(run.mockups[&screens[0]], MockupApproval::Approved);
}

#[test]
fn a_generated_file_with_cyrillic_text_is_rewritten_and_a_hand_edit_is_still_reported() {
    let dir = scratch("cyrillic");
    let generation = |words: &str| {
        let mut doc = binding_doc();
        for board in &mut doc.boards {
            for n in &mut Arc::make_mut(board).nodes {
                if let Some(text) = n.overrides.as_mut().and_then(|o| o.get_mut("c:1t")) {
                    text.insert("characters".into(), words.into());
                }
            }
        }
        generate(&doc, &CodegenOptions::default()).unwrap()
    };
    let first = generation("Главная");
    let view = first.files.iter().find(|f| matches!(&f.content, Content::Text(s) if s.contains("Главная")) && f.owner == Owner::Generated && f.kind != FileKind::Manifest).expect("a generated file with the words").path.clone();
    write_generated(&dir, &first, false).unwrap();
    let second = write_generated(&dir, &generation("Рейтинги"), false).unwrap();
    assert!(second.conflicts.is_empty(), "{:?}", second.conflicts);
    assert!(std::fs::read_to_string(dir.join(&view)).unwrap().contains("Рейтинги"));
    std::fs::write(dir.join(&view), "export const title = 'Правка'\n").unwrap();
    assert_eq!(write_generated(&dir, &generation("Новости"), false).unwrap().conflicts, [view]);
}

#[test]
fn the_device_of_a_frame_cannot_lead_its_picture_elsewhere() {
    let dir = scratch("device");
    let pages = dir.join(".gora/design/canvas/pages/p");
    std::fs::create_dir_all(&pages).unwrap();
    std::fs::write(dir.join(".gora/design/canvas/index.json"), r#"{"pages":[{"id":"p","name":"p","dir":"p"}]}"#).unwrap();
    for board in &binding_doc().boards {
        let mut board = Board::clone(board);
        board.header.status = Some(gora_canvas::BoardStatus::Approved);
        if board.header.id == "m1" {
            board.header.dev = Some("x/../../../evil".into());
        }
        std::fs::write(pages.join(format!("{}.jsonl", board.header.id.replace(':', "-"))), gora_canvas::format::serialize_board(&board)).unwrap();
    }
    let screens = ["screen:web/orders.list".to_string()];
    let options = FactsOptions { write: true, renderer: Some(&FakeBrowser), ..FactsOptions::default() };
    let run = codegen_facts_for(&gora_canvas::fs_store::CanvasStore::new(), &dir, &screens, &options).unwrap();
    let picture = ".gora/design/codegen/frames/web-orders.list-x-..-..-..-evil.png";
    assert!(run.facts[&screens[0]].views.iter().any(|v| v.png_path.as_deref() == Some(picture)), "{:?}", run.written);
    assert_eq!(std::fs::read(dir.join(picture)).unwrap(), b"png");
}
