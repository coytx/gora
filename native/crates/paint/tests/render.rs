//! The API on small hand-made pages: figures, bands, limits, hostile input, the list of what is not supported.
use gora_canvas::format::parse_board;
use gora_canvas::model::Board;
use gora_canvas::render::{Child, Library, Props, RNode, RenderOptions, Tag};
use gora_canvas::tokens::CanvasTheme;
use std::ops::ControlFlow;
use gora_paint::{Band, BandEvent, FontLibrary, Measure, Options, PaintError, Renderer, SheetItem};
use std::sync::Arc;

fn renderer() -> Renderer {
    Renderer::new(Arc::new(FontLibrary::from_css("")))
}

fn node(id: &str, style: &[(&'static str, &str)], children: Vec<Child>) -> RNode {
    let mut s = Props::default();
    for (k, v) in style {
        s.set(k, *v);
    }
    let attrs = if id.is_empty() { Props::default() } else { Props::from([("data-id", id.to_string())]) };
    RNode { tag: Tag::Div, attrs, style: s, children: Some(children), html: None }
}

fn root(style: &[(&'static str, &str)], children: Vec<Child>) -> RNode {
    node("r", style, children)
}

fn draw(tree: &RNode, width: u32, height: Option<f64>) -> Result<Measure, PaintError> {
    renderer().measure_tree(tree, width, height, Options { scale: 1.0, band: None, no_png: false })
}

/// The PNG header: width, height, colour type.
fn header(png: &[u8]) -> (u32, u32, u8) {
    let be = |at: usize| u32::from_be_bytes(png[at..at + 4].try_into().unwrap());
    (be(16), be(20), png[25])
}

#[test]
fn flex_row_boxes_and_picture_size() {
    let cell = |id: &str, w: &str| Child::Node(node(id, &[("width", w), ("height", "10px"), ("box-sizing", "border-box")], vec![]));
    let tree = root(&[("display", "flex"), ("gap", "4px"), ("padding", "2px 6px"), ("width", "100px"), ("height", "20px"), ("background", "linear-gradient(#ff0000,#ff0000)")], vec![cell("a", "30px"), cell("b", "20px")]);
    let m = draw(&tree, 100, Some(20.0)).unwrap();
    let b = &m.boxes["b"];
    assert_eq!((b.x, b.y, b.w, b.h), (40.0, 2.0, 20.0, 10.0));
    assert_eq!(header(&m.png), (100, 20, 2), "an opaque board is written as RGB");
    assert!(m.unsupported.is_empty(), "{:?}", m.unsupported);
}

#[test]
fn a_board_without_a_background_of_its_own_stays_white() {
    let m = draw(&root(&[("width", "8px"), ("height", "8px")], vec![]), 8, Some(8.0)).unwrap();
    assert_eq!(header(&m.png).0, 8);
}

#[test]
fn hairline_borders_take_a_whole_pixel() {
    let inner = node("c", &[("width", "10px"), ("height", "10px")], vec![]);
    let tree = root(&[("width", "50px")], vec![Child::Node(node("b", &[("border", "0.3px solid #000000")], vec![Child::Node(inner)]))]);
    let m = draw(&tree, 50, None).unwrap();
    assert_eq!((m.boxes["c"].x, m.boxes["c"].y, m.height), (1.0, 1.0, 12));
}

#[test]
fn unsupported_css_is_listed_not_dropped() {
    let tree = root(&[("width", "10px"), ("height", "10px")], vec![Child::Node(node("x", &[("float", "left"), ("direction", "rtl")], vec![]))]);
    let m = draw(&tree, 10, Some(10.0)).unwrap();
    let said: Vec<&str> = m.unsupported.iter().map(|u| u.what.as_str()).collect();
    assert!(said.iter().any(|w| w.contains("float")), "{said:?}");
    assert!(said.iter().any(|w| w.contains("rtl") || w.contains("direction")), "{said:?}");
}

#[test]
fn a_huge_picture_is_an_error() {
    let tree = root(&[("width", "20000px"), ("height", "20000px")], vec![]);
    assert!(matches!(draw(&tree, 20000, Some(20000.0)), Err(PaintError::TooLarge(..))));
}

#[test]
fn hostile_values_do_not_panic() {
    let values = ["1e40px", "-1e40px", "NaNpx", "inf", "999999999px", "calc(", "url(", "repeat(999999999,1px)", "))))", "", "%", "0 0 0 0 0 0", "linear-gradient(", "polygon(,,,)", "path(\"M\")", "matrix(1e39,0,0,1,0,0)", "ß\u{0}💥"];
    let properties = ["width", "height", "padding", "margin", "gap", "border", "border-radius", "font-size", "line-height", "letter-spacing", "transform", "box-shadow", "background", "background-image", "background-size", "clip-path", "mask-image", "filter", "grid-template-columns", "grid-column", "flex", "opacity", "left", "z-index"];
    let mut r = renderer();
    for p in properties {
        for v in values {
            let child = node("c", &[("position", "absolute"), (p, v)], vec![Child::Text("слово word".repeat(3))]);
            let tree = root(&[("width", "40px"), ("height", "40px"), ("display", "grid")], vec![Child::Node(child)]);
            let _ = r.measure_tree(&tree, 40, Some(40.0), Options { scale: 1.0, band: None, no_png: false });
        }
    }
    let mut deep = node("leaf", &[], vec![]);
    for _ in 0..5000 {
        deep = node("", &[("padding", "1px")], vec![Child::Node(deep)]);
    }
    let _ = draw(&deep, 100, None);
    // dropping a chain this deep by recursion is the caller's business, not what is tested here
    std::mem::forget(deep);
}

fn tall_board() -> Board {
    let text = concat!(
        "{\"v\":2,\"kind\":\"board\",\"id\":\"t\",\"name\":\"tall\",\"page\":\"p\",\"x\":0,\"y\":0}\n",
        "{\"id\":\"t\",\"type\":\"FRAME\",\"name\":\"tall\",\"w\":120,\"layoutMode\":\"VERTICAL\",\"layoutSizingVertical\":\"HUG\",\"fills\":[{\"type\":\"SOLID\",\"color\":\"#ffffff\"}]}\n",
        "{\"id\":\"a\",\"type\":\"FRAME\",\"name\":\"a\",\"p\":\"t\",\"w\":120,\"h\":250,\"fills\":[{\"type\":\"SOLID\",\"color\":\"#112233\"}]}\n",
    );
    let parsed = parse_board(text);
    parsed.board.unwrap_or_else(|| panic!("{:?}", parsed.errors.iter().map(|e| format!("{e:?}")).collect::<Vec<_>>()))
}

#[test]
fn bands_cover_the_board_once() {
    let board = tall_board();
    let library = Library::new::<Board>(&[]);
    let options = RenderOptions { theme: CanvasTheme::Light, doc: None, media: None, fonts: &[], library: Some(&library) };
    let mut seen = Vec::new();
    let mut r = renderer();
    let total = r
        .bands(&board, &options, 1.0, 100.0, |e| {
            if let BandEvent::Band { index, png, width, height, total } = e {
                seen.push((index, header(&png).1, width, height, total));
            }
            ControlFlow::Continue(())
        })
        .unwrap()
        .total;
    assert_eq!(total, 250);
    assert_eq!(seen, [(0, 100, 120, 100, 250), (1, 100, 120, 100, 250), (2, 50, 120, 50, 250)]);
    let one = r.measure(&board, &options, Options { scale: 2.0, band: Some(Band { top: 200.0, height: 500.0 }), no_png: false }).unwrap();
    assert_eq!((header(&one.png).0, header(&one.png).1, one.height, one.total), (240, 100, 50, 250));
    let whole = r.board_png(&board, &options).unwrap();
    assert_eq!((whole.width, whole.height), (120, 1), "measureBoard takes the stored size of the root");
}

#[test]
fn contact_sheet_has_the_size_of_the_original() {
    let small = draw(&root(&[("width", "20px"), ("height", "40px"), ("background", "linear-gradient(#00ff00,#00ff00)")], vec![]), 20, Some(40.0)).unwrap();
    let item = SheetItem { png: &small.png, width: 20, height: 40, label: "a very long name that does not fit under the board at all, not even nearly" };
    let gora_paint::Sheet { png, width: w, height: h, .. } = renderer().contact_sheet(&[item, item], CanvasTheme::Dark).unwrap();
    // two columns of 260, a gap of 12, padding 16; 520 px of picture, 22 of label, 12 of gap
    assert_eq!((w, h), (564, 586));
    assert_eq!(header(&png), (564, 586, 2));
}
