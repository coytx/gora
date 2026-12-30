//! One test for every defect an independent check found: what cannot be drawn is listed, a call ends in time, and what was
//! drawn differently from Chromium. The expected figures were taken from Chromium.
use gora_canvas::format::parse_board;
use gora_canvas::model::Board;
use gora_canvas::render::{Child, Library, Props, RNode, RenderOptions, Tag};
use gora_canvas::tokens::CanvasTheme;
use gora_paint::{BandEvent, FontLibrary, Measure, Options, PaintError, Renderer, SheetItem};
use skia_safe::{AlphaType, ColorType, Data, Image, ImageInfo};
use std::ops::ControlFlow;
use std::sync::Arc;
use std::time::{Duration, Instant};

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

fn image(src: &str) -> RNode {
    RNode { tag: Tag::Img, attrs: Props::from([("src", src.to_string()), ("data-id", "i".to_string())]), style: Props::from([("width", "20px".to_string()), ("height", "20px".to_string())]), children: None, html: None }
}

fn plain(scale: f32) -> Options {
    Options { scale, band: None, no_png: false }
}

fn draw(r: &mut Renderer, tree: &RNode, width: u32, height: f64, scale: f32) -> Measure {
    r.measure_tree(tree, width, Some(height), plain(scale)).unwrap()
}

fn said(m: &[gora_paint::Unsupported]) -> String {
    m.iter().map(|u| format!("{}: {}; ", u.node, u.what)).collect()
}

fn data_url(mime: &str, bytes: &[u8]) -> String {
    use base64::Engine;
    format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// The colour of a pixel of a PNG.
fn pixel(png: &[u8], x: i32, y: i32) -> [u8; 4] {
    let image = Image::from_encoded(Data::new_copy(png)).unwrap();
    let info = ImageInfo::new((1, 1), ColorType::RGBA8888, AlphaType::Unpremul, None);
    let mut out = [0u8; 4];
    assert!(image.read_pixels(&info, &mut out, 4, (x, y), skia_safe::image::CachingHint::Allow));
    out
}

#[test]
fn characters_no_font_draws_are_listed() {
    let tree = node("r", &[("width", "200px"), ("height", "40px")], vec![Child::Node(node("t", &[("font-size", "14px")], vec![Child::Text("ok \u{10ff00}\u{ad}\u{200b}".into())]))]);
    let m = draw(&mut renderer(), &tree, 200, 40.0, 1.0);
    assert_eq!(said(&m.unsupported), "t: characters no font draws: \u{10ff00}; ");
}

#[test]
fn pictures_are_listed_without_a_png_too() {
    let foreign = data_url("image/svg+xml", br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject></svg>"#);
    let broken = data_url("image/png", b"no picture");
    for (src, want) in [(&foreign, "foreignObject"), (&broken, "cannot be decoded")] {
        let tree = node("r", &[("width", "40px"), ("height", "40px")], vec![Child::Node(image(src))]);
        for no_png in [false, true] {
            let m = renderer().measure_tree(&tree, 40, Some(40.0), Options { scale: 1.0, band: None, no_png }).unwrap();
            assert!(said(&m.unsupported).contains(want), "{no_png} {}", said(&m.unsupported));
        }
    }
    let mask = node("m", &[("width", "10px"), ("height", "10px"), ("mask-image", &format!("url(\"{broken}\")"))], vec![]);
    let m = renderer().measure_tree(&node("r", &[], vec![Child::Node(mask)]), 40, Some(40.0), Options { scale: 1.0, band: None, no_png: true }).unwrap();
    assert!(said(&m.unsupported).contains("mask"), "{}", said(&m.unsupported));
}

fn board(lines: &[&str]) -> Board {
    let parsed = parse_board(&lines.iter().map(|l| format!("{l}\n")).collect::<String>());
    parsed.board.unwrap_or_else(|| panic!("{:?}", parsed.errors.iter().map(|e| format!("{e:?}")).collect::<Vec<_>>()))
}

fn tall(height: u32) -> Board {
    let root = format!(r##"{{"id":"t","type":"FRAME","name":"tall","w":120,"h":{height},"fills":[{{"type":"SOLID","color":"#ffffff"}}]}}"##);
    board(&[r#"{"v":2,"kind":"board","id":"t","name":"tall","page":"p","x":0,"y":0}"#, &root, r##"{"id":"a","type":"RECTANGLE","name":"a","p":"t","w":120,"h":20,"fills":[{"type":"IMAGE","imageRef":"media/a.png","scaleMode":"FILL"}]}"##])
}

#[test]
fn bands_say_what_is_not_supported_before_the_first_and_stop_when_told() {
    let library = Library::new::<Board>(&[]);
    let media = |_: &str| Some(data_url("image/png", b"no picture"));
    let options = RenderOptions { theme: CanvasTheme::Light, doc: None, media: Some(&media), fonts: &[], library: Some(&library) };
    let mut seen = Vec::new();
    let done = renderer()
        .bands(&tall(300), &options, 1.0, 100.0, |e| {
            match e {
                BandEvent::Start { total, count, unsupported } => seen.push(format!("start {total} {count} {}", said(unsupported))),
                BandEvent::Band { index, .. } => seen.push(format!("band {index}")),
            }
            if seen.len() == 2 { ControlFlow::Break(()) } else { ControlFlow::Continue(()) }
        })
        .unwrap();
    assert_eq!(seen, ["start 300 3 a: a picture that cannot be decoded; ", "band 0"]);
    assert!(done.stopped && done.unsupported.len() == 1);
}

#[test]
fn a_contact_sheet_lists_a_picture_it_cannot_read() {
    let item = SheetItem { png: b"no picture", width: 10, height: 10, label: "x" };
    let sheet = renderer().contact_sheet(&[item], CanvasTheme::Light).unwrap();
    assert!(said(&sheet.unsupported).contains("cannot be decoded"));
}

#[test]
fn a_damaged_font_is_a_problem_and_its_text_is_listed() {
    let mut cut = vec![0, 1, 0, 0, 0, 9];
    cut.extend([7u8; 40]);
    for data in [Vec::new(), vec![7u8; 5000], cut] {
        let css = format!("@font-face{{font-family:'Broken';src:url({});}}", data_url("font/ttf", &data));
        let library = FontLibrary::from_css(&css);
        assert_eq!((library.faces.len(), library.problems.len()), (0, 1), "{:?}", library.problems);
        let tree = node("r", &[("width", "200px"), ("height", "40px")], vec![Child::Node(node("t", &[("font-family", "Broken")], vec![Child::Text("text".into())]))]);
        let m = draw(&mut Renderer::new(Arc::new(library)), &tree, 200, 40.0, 1.0);
        assert!(said(&m.unsupported).contains("is damaged"), "{}", said(&m.unsupported));
    }
}

#[test]
fn a_call_ends_at_its_time_limit() {
    let mut r = renderer();
    r.set_time_limit(Duration::from_millis(300));
    // shadows, long text broken a character at a time, and very many bands
    let shadows = (0..20_000).map(|_| Child::Node(node("", &[("width", "300px"), ("height", "1px"), ("box-shadow", "0px 0px 500px 100px #000000")], vec![]))).collect();
    let text = (0..8).map(|_| Child::Node(node("", &[("width", "1px"), ("white-space", "pre-wrap"), ("overflow-wrap", "break-word")], vec![Child::Text("a".repeat(100_000))]))).collect();
    for kids in [shadows, text] {
        let tree = node("r", &[("width", "400px"), ("height", "400px"), ("display", "flex"), ("flex-direction", "column")], kids);
        let start = Instant::now();
        assert!(matches!(r.measure_tree(&tree, 400, Some(400.0), plain(1.0)), Err(PaintError::Deadline)));
        assert!(start.elapsed() < Duration::from_secs(5), "{:?}", start.elapsed());
    }
    let library = Library::new::<Board>(&[]);
    let options = RenderOptions { theme: CanvasTheme::Light, doc: None, media: None, fonts: &[], library: Some(&library) };
    let start = Instant::now();
    assert!(matches!(r.bands(&tall(10_000_000), &options, 1.0, 1000.0, |_| ControlFlow::Continue(())), Err(PaintError::Deadline)));
    assert!(start.elapsed() < Duration::from_secs(5), "{:?}", start.elapsed());
}

#[test]
fn many_text_sizes_do_not_fill_memory() {
    let mut r = renderer();
    for round in 0..4 {
        let kids = (0..1000).map(|i| Child::Node(node("", &[("font-size", &format!("{}px", 8.0 + f64::from(round * 1000 + i) * 0.003))], vec![Child::Text("Абв".into())]))).collect();
        draw(&mut r, &node("r", &[("width", "400px"), ("height", "400px")], kids), 400, 400.0, 1.0);
        assert!(r.fonts_kept() < 8, "{}", r.fonts_kept());
    }
}

#[test]
fn a_finished_picture_is_kept_and_told_apart() {
    let mut r = renderer();
    let tree = |colour: &str| node("r", &[("width", "8px"), ("height", "8px"), ("background", &format!("linear-gradient({colour},{colour})"))], vec![]);
    let first = draw(&mut r, &tree("#ff0000"), 8, 8.0, 1.0);
    assert_eq!(draw(&mut r, &tree("#ff0000"), 8, 8.0, 1.0).png, first.png);
    assert_eq!(pixel(&draw(&mut r, &tree("#0000ff"), 8, 8.0, 1.0).png, 4, 4), [0, 0, 255, 255]);
    assert_ne!(draw(&mut r, &tree("#ff0000"), 8, 8.0, 2.0).png, first.png);
}

#[test]
fn boxes_and_the_board_edge_at_half_scale() {
    let dark = "linear-gradient(#000000,#000000)";
    let bar = node("", &[("width", "10px"), ("height", "3px"), ("margin", "0"), ("background", "linear-gradient(#ff0000,#ff0000)")], vec![]);
    let m = draw(&mut renderer(), &node("r", &[("width", "20px"), ("height", "7px"), ("padding", "1px 0px 0px 0px"), ("background", dark)], vec![Child::Node(bar)]), 20, 7.0, 0.5);
    // a box keeps its place between device pixels: css rows 1..4 half cover the first device row
    assert!((100..160).contains(&pixel(&m.png, 2, 0)[0]), "{:?}", pixel(&m.png, 2, 0));
    // the last device row is half outside the board and still its colour
    assert_eq!(pixel(&m.png, 8, 3), [0, 0, 0, 255]);
}

#[test]
fn spaces_before_a_forced_break_count_when_text_is_aligned_right() {
    let block = |text: &str| node("t", &[("width", "100px"), ("font-size", "20px"), ("text-align", "right"), ("white-space", "pre-wrap"), ("color", "#000000")], vec![Child::Text(text.into())]);
    let right_edge = |text: &str| {
        let m = draw(&mut renderer(), &node("r", &[("width", "100px"), ("height", "30px")], vec![Child::Node(block(text))]), 100, 30.0, 1.0);
        (0..100).rev().find(|&x| (0..30).any(|y| pixel(&m.png, x, y)[0] < 128)).unwrap()
    };
    let plain = right_edge("HH");
    assert!(plain - right_edge("HH   ") >= 12, "{plain} {}", right_edge("HH   "));
}

#[test]
fn backdrop_blur_fades_with_its_element() {
    let bar = node("", &[("position", "absolute"), ("left", "20px"), ("top", "0px"), ("width", "2px"), ("height", "40px"), ("background", "linear-gradient(#000000,#000000)")], vec![]);
    let glass = node("g", &[("position", "absolute"), ("left", "0px"), ("top", "0px"), ("width", "40px"), ("height", "40px"), ("opacity", "0.5"), ("backdrop-filter", "blur(8px)")], vec![]);
    let m = draw(&mut renderer(), &node("r", &[("width", "40px"), ("height", "40px"), ("position", "relative")], vec![Child::Node(bar), Child::Node(glass)]), 40, 40.0, 1.0);
    // half of the sharp bar still shows through
    let at = pixel(&m.png, 20, 20)[0];
    assert!((90..150).contains(&at), "{at}");
}

#[test]
fn a_tiled_svg_without_a_size_is_fitted_to_the_box() {
    // left half red, a view box of 2 x 1: fitted into 40 x 40 it is one tile of 40 x 20, centred
    let svg = data_url("image/svg+xml", br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 1"><rect width="1" height="1" fill="#ff0000"/></svg>"##);
    let tree = node("r", &[("width", "40px"), ("height", "40px"), ("background-image", &format!("url(\"{svg}\")"))], vec![]);
    let m = draw(&mut renderer(), &tree, 40, 40.0, 1.0);
    assert_eq!(said(&m.unsupported), "");
    for (x, y, red) in [(5, 20, true), (30, 20, false), (5, 5, true), (30, 5, false), (25, 35, false)] {
        assert_eq!(pixel(&m.png, x, y)[1] == 0, red, "{x} {y}");
    }
}

/// The heights Chromium gives this text in blocks 40, 45, .. 335 px wide: it breaks at soft hyphens only where the hyphen
/// fits too. Needs the fonts of `/golden/paint`.
#[test]
fn soft_hyphens_break_where_chromium_breaks() {
    let Ok(css) = std::fs::read_to_string("/golden/paint/fonts.css") else {
        println!("skipped: no /golden/paint/fonts.css");
        return;
    };
    let text = "Пе\u{ad}ре\u{ad}но\u{ad}сы сло\u{ad}ва в\u{ad}ну\u{ad}три стро\u{ad}ки. Inter\u{ad}natio\u{ad}nali\u{ad}zation of ex\u{ad}traor\u{ad}di\u{ad}nary words";
    let chromium = [440, 380, 300, 280, 260, 260, 200, 200, 200, 160, 160, 140, 140, 140, 120, 120, 120, 120, 120, 100, 100, 100, 100, 80, 80, 80, 80, 80, 80, 80, 80, 80, 80, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60, 40, 40, 40, 40, 40, 40, 40, 40, 40];
    let mut r = Renderer::new(Arc::new(FontLibrary::from_css(&css)));
    let mut ours = Vec::new();
    for i in 0..chromium.len() {
        let width = format!("{}px", 40 + i * 5);
        let block = node("t", &[("width", &width), ("font-family", "Onest"), ("font-size", "16px"), ("line-height", "20px"), ("white-space", "pre-wrap"), ("overflow-wrap", "break-word")], vec![Child::Text(text.into())]);
        let m = r.measure_tree(&node("r", &[("width", "400px")], vec![Child::Node(block)]), 400, None, Options { scale: 1.0, band: None, no_png: true }).unwrap();
        ours.push(m.boxes["t"].h as i32);
    }
    assert_eq!(ours, chromium);
}

/// A `lines=N` text in DejaVu Sans 15/22 as the board renderer styles it, `width` px wide, under a 400 px root.
fn clamped(text: &str, width: u32, align: &str, lines: u32, more: &[(&'static str, &str)]) -> RNode {
    let (width, lines) = (format!("{width}px"), lines.to_string());
    let mut style = vec![("width", width.as_str()), ("font-family", "'DejaVu Sans'"), ("font-size", "15px"), ("line-height", "22px"), ("color", "#000000"), ("white-space", "pre-wrap"),
        ("overflow-wrap", "break-word"), ("text-align", align), ("display", "-webkit-box"), ("-webkit-box-orient", "vertical"), ("-webkit-line-clamp", lines.as_str()), ("overflow", "hidden")];
    style.extend_from_slice(more);
    let mut text_node = node("t", &style, vec![Child::Text(text.into())]);
    text_node.attrs.set("data-text", "1");
    node("r", &[("width", "400px"), ("background", "#ffffff")], vec![Child::Node(node("b", &[], vec![Child::Node(text_node)]))])
}

/// Whether a column of `x` has anything dark between the rows.
fn ink(png: &[u8], x: std::ops::Range<i32>, y: std::ops::Range<i32>) -> bool {
    x.into_iter().any(|x| y.clone().any(|y| pixel(png, x, y)[0] < 128))
}

const BREAD: &str = "Свежий хлеб каждое утро, доставим за 30 минут";

#[test]
fn a_clamped_line_is_aligned_before_the_ellipsis_joins_it() {
    // `scrollWidth` in Chromium: the line is aligned by its own width, the ellipsis hangs out after it
    for (text, width, align, lines, want) in [
        (BREAD, 150, "right", 1, 170.0),
        (BREAD, 201, "right", 1, 221.0),
        (BREAD, 201, "center", 1, 205.0),
        (BREAD, 201, "left", 1, 201.0),
        ("Однасплошнаястрокабезпробеловдлякрайнегослучаяобрезки", 200, "right", 1, 206.0),
        ("ab\ncd ef\ngh", 200, "right", 2, 215.0),
    ] {
        let m = draw(&mut renderer(), &clamped(text, width, align, lines, &[]), 400, 22.0, 1.0);
        assert_eq!(m.text["b"].sw, want, "{align} {width} {text}");
    }
}

#[test]
fn a_justified_clamped_line_is_stretched_and_then_cut() {
    // Chromium shows "Свежий      хл…": the space is stretched as if the line were whole
    let m = draw(&mut renderer(), &clamped(BREAD, 150, "justify", 1, &[]), 400, 22.0, 1.0);
    assert!(!ink(&m.png, 62..100, 0..22), "the space of the justified line");
    assert!(ink(&m.png, 135..150, 0..22), "the ellipsis at the right edge");
}

#[test]
fn a_clamped_box_taller_than_its_lines_shows_the_next_ones() {
    let m = draw(&mut renderer(), &clamped(BREAD, 150, "left", 1, &[("height", "80px")]), 400, 80.0, 1.0);
    assert!(ink(&m.png, 0..100, 24..42), "the second line");
    let hugging = draw(&mut renderer(), &clamped(BREAD, 150, "left", 1, &[]), 400, 80.0, 1.0);
    assert_eq!((hugging.boxes["t"].h, m.boxes["t"].h), (22.0, 80.0));
}

#[test]
fn spaces_hang_after_a_word_broken_anywhere() {
    // 1 px wide: "a b" is two lines in Chromium, the space stays with its "a"
    let m = draw(&mut renderer(), &clamped("ab cd", 1, "left", 99, &[]), 400, 100.0, 1.0);
    assert_eq!(m.boxes["t"].h, 4.0 * 22.0);
}

#[test]
fn a_soft_hyphen_takes_no_letter_spacing() {
    let spaced = |text: &str| draw(&mut renderer(), &clamped(text, 400, "right", 9, &[("letter-spacing", "4px")]), 400, 22.0, 1.0).png;
    assert!(spaced("мно\u{ad}го") == spaced("много"), "the same picture with and without it");
}

#[test]
fn a_wrapping_column_is_as_wide_as_its_longest_word() {
    let word = "длинноеслово".repeat(8);
    let text = |id: &str, content: &str| {
        let style = [("font-family", "'DejaVu Sans'"), ("font-size", "15px"), ("line-height", "22px"), ("white-space", "pre-wrap"), ("overflow-wrap", "break-word"), ("align-self", "stretch")];
        Child::Node(node(id, &style, vec![Child::Text(content.into())]))
    };
    let column = [("width", "300px"), ("display", "flex"), ("flex-direction", "column"), ("flex-wrap", "wrap"), ("align-content", "flex-start")];
    let tree = node("r", &[("width", "400px")], vec![Child::Node(node("c", &column, vec![text("w", &word)]))]);
    let m = draw(&mut renderer(), &tree, 400, 100.0, 1.0);
    assert!(m.boxes["w"].w > 700.0, "{:?}", m.boxes["w"]);
    assert_eq!((m.boxes["w"].h, m.boxes["c"].h), (22.0, 22.0));
}

#[test]
fn decorations_are_a_tenth_of_the_size_thick() {
    // Chromium at 24 px: two rows, the first two below the baseline
    let m = draw(&mut renderer(), &clamped("\u{a0}\u{a0}\u{a0}\u{a0}", 100, "left", 9, &[("font-size", "24px"), ("line-height", "29px"), ("text-decoration", "underline")]), 400, 29.0, 1.0);
    let dark: Vec<i32> = (0..29).filter(|&y| pixel(&m.png, 10, y)[0] < 128).collect();
    assert_eq!(dark, [24, 25]);
}

#[test]
fn justify_widens_a_non_breaking_space_too() {
    // Chromium spreads "a\u{a0}b" over the line like "a b"
    let m = draw(&mut renderer(), &clamped("a\u{a0}b cccccccccccccccccccccccccccccc", 200, "justify", 9, &[]), 400, 44.0, 1.0);
    assert!(ink(&m.png, 185..201, 0..22), "b at the right edge");
}

#[test]
fn a_word_broken_at_the_end_of_a_line_is_not_kerned_with_its_next_letter() {
    let Ok(fonts) = std::fs::read_to_string("/golden/paint/fonts.css") else { return };
    // Chromium, Geist 11 px in 153 px: the second line is "ющийсяпереосвидетельств", 146.87 px; one more letter does not fit
    let text = "Высокопревосходительствующийсяпереосвидетельствоваться";
    let tree = clamped(text, 153, "right", 9, &[("font-family", "'Geist'"), ("font-size", "11px"), ("line-height", "17px")]);
    let m = draw(&mut Renderer::new(Arc::new(FontLibrary::from_css(&fonts))), &tree, 400, 60.0, 1.0);
    assert!(!ink(&m.png, 0..5, 17..34), "six px are free before the second line");
    assert!(ink(&m.png, 6..12, 17..34));
}

#[test]
fn a_block_in_a_box_narrower_than_its_word_is_as_tall_as_its_lines() {
    let text: &[(&'static str, &str)] = &[("font-family", "'DejaVu Sans'"), ("font-size", "15px"), ("line-height", "22px"), ("white-space", "pre-wrap"), ("overflow-wrap", "break-word"), ("overflow", "hidden")];
    let mut word = node("t", text, vec![Child::Text("Высокопревосходительствующийся и ещё слова".into())]);
    word.attrs.set("data-text", "1");
    let tree = node("r", &[("width", "400px")], vec![Child::Node(node("b", &[("width", "90px")], vec![Child::Node(word)]))]);
    let m = draw(&mut renderer(), &tree, 400, 300.0, 1.0);
    let (b, t) = (m.boxes["t"], &m.text["b"]);
    assert_eq!((b.w, b.h), (90.0, t.sh));
}

#[test]
fn a_strike_through_is_where_chromium_puts_it() {
    let line = |kind: &str| Child::Node(node("", &[("font-family", "'DejaVu Sans'"), ("font-size", "16px"), ("line-height", "22px"), ("white-space", "pre"), ("color", "#000000"), ("text-decoration", kind)], vec![Child::Text("\u{a0}\u{a0}\u{a0}\u{a0}\u{a0}\u{a0}".into())]));
    let tree = node("r", &[("width", "100px"), ("height", "60px"), ("background", "#ffffff")], vec![line("underline"), line("line-through")]);
    let m = draw(&mut renderer(), &tree, 100, 60.0, 1.0);
    let rows: Vec<i32> = (0..60).filter(|&y| ink(&m.png, 1..20, y..y + 1)).collect();
    // ascent 15, one pixel thick: the underline starts 1 below the baseline, the strike 5.5 above it rounded down to 5
    assert_eq!(rows.len(), 2, "{rows:?}");
    assert_eq!(rows[1] - rows[0], 22 - 6);
}

#[test]
fn words_broken_apart_in_a_box_of_a_few_characters_are_left_to_the_browser() {
    let narrow = |width: &str, text: &str| {
        let style: &[(&'static str, &str)] = &[("font-family", "'DejaVu Sans'"), ("font-size", "15px"), ("line-height", "22px"), ("white-space", "pre-wrap"), ("overflow-wrap", "break-word")];
        let mut word = node("t", style, vec![Child::Text(text.into())]);
        word.style.set("width", width);
        let m = draw(&mut renderer(), &node("r", &[("width", "200px")], vec![Child::Node(word)]), 200, 300.0, 1.0);
        said(&m.unsupported).contains("words broken apart")
    };
    assert!(narrow("8px", "который много"));
    assert!(narrow("24px", "который много"));
    // one character that sticks out, and a long word broken in a box of a normal width
    assert!(!narrow("8px", "7"));
    assert!(!narrow("40px", "Высокопревосходительствующийся"));
}

#[test]
fn the_hyphen_of_a_broken_line_takes_no_letter_spacing() {
    let right = |spacing: &str| {
        let style: &[(&'static str, &str)] = &[("font-family", "'DejaVu Sans'"), ("font-size", "15px"), ("line-height", "22px"), ("color", "#000000"), ("text-align", "right"), ("white-space", "pre-wrap"), ("overflow-wrap", "break-word"), ("width", "90px")];
        let mut word = node("", style, vec![Child::Text("мно\u{ad}госложный".into())]);
        word.style.set("letter-spacing", spacing);
        let tree = node("r", &[("width", "200px"), ("height", "80px"), ("background", "#ffffff")], vec![Child::Node(word)]);
        let m = draw(&mut renderer(), &tree, 200, 80.0, 1.0);
        (0..90).rev().find(|&x| ink(&m.png, x..x + 1, 0..22)).unwrap()
    };
    // the first line is "мно‐" both times, and its hyphen ends at the edge
    assert_eq!(right("8px"), right("0px"));
}

#[test]
fn a_hyphen_that_fits_only_with_the_next_letter_kerned_does_not_fit() {
    let Ok(fonts) = std::fs::read_to_string("/golden/paint/fonts.css") else { return };
    // Chromium, Geist 16 px in 120 px: "который много-" is 120.06 px, so the first line is "который мно-" and starts at 15.7
    let style: &[(&'static str, &str)] = &[("font-family", "'Geist'"), ("font-size", "16px"), ("line-height", "22px"), ("color", "#000000"), ("text-align", "right"), ("white-space", "pre-wrap"), ("overflow-wrap", "break-word"), ("width", "120px")];
    let text = "ко\u{ad}то\u{ad}рый мно\u{ad}го\u{ad}сло\u{ad}жный";
    let tree = node("r", &[("width", "200px"), ("height", "80px"), ("background", "#ffffff")], vec![Child::Node(node("", style, vec![Child::Text(text.into())]))]);
    let m = draw(&mut Renderer::new(Arc::new(FontLibrary::from_css(&fonts))), &tree, 200, 80.0, 1.0);
    assert!(!ink(&m.png, 0..14, 0..22));
    assert!(ink(&m.png, 14..20, 0..22));
}

#[test]
fn tall_letters_of_a_line_past_the_clamp_show_inside_the_box() {
    // the box is one 8 px line; the second line starts below it, but its capitals rise into it
    let tree = clamped("i\nШШШШ", 200, "left", 1, &[("font-size", "24px"), ("line-height", "8px")]);
    let m = draw(&mut renderer(), &tree, 400, 40.0, 1.0);
    assert!(ink(&m.png, 45..80, 0..8));
}
