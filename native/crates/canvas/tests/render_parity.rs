//! Parity of `render` and `review` with the TypeScript: tests/render_golden.ts writes the cases, this reads and compares them.
use gora_canvas::format::{parse_board, parse_variables, serialize_board};
use gora_canvas::geometry::Rect;
use gora_canvas::render::{self, DocRef, Library, RenderOptions};
use gora_canvas::review::{self, Boxes, CheckInput, PageBoard, TextMetric, TextMetrics};
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::write::to_json;
use gora_canvas::{Board, VariablesFile};
use serde_json::Value;
use sha1::{Digest, Sha1};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::BufRead;
use std::sync::Arc;

const CASES: &str = "/golden/canvas-render/cases.jsonl";
const REAL: &str = "/data/sample-design/canvas";

struct Doc {
    boards: Vec<Arc<Board>>,
    variables: VariablesFile,
    names: HashSet<String>,
    map: HashMap<String, String>,
}

impl Doc {
    fn media(&self, src: &str) -> Option<String> {
        self.map.get(src).cloned().or_else(|| self.names.contains(src).then(|| format!("data:stub,{src}")))
    }
}

fn sha(s: &str) -> String {
    Sha1::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn theme(v: &Value) -> CanvasTheme {
    if v == "dark" { CanvasTheme::Dark } else { CanvasTheme::Light }
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(|s| s.as_str().map(str::to_string)).collect()
}

fn boxes(v: &Value) -> Option<Boxes> {
    let f = |b: &Value, k: &str| b.get(k).and_then(Value::as_f64).unwrap_or(f64::NAN);
    v.as_object().map(|m| m.iter().map(|(id, b)| (id.clone(), Rect { x: f(b, "x"), y: f(b, "y"), w: f(b, "w"), h: f(b, "h") })).collect())
}

fn metrics(v: &Value) -> Option<TextMetrics> {
    let f = |b: &Value, k: &str| b.get(k).and_then(Value::as_f64).unwrap_or(f64::NAN);
    v.as_object().map(|m| m.iter().map(|(id, b)| (id.clone(), TextMetric { sw: f(b, "sw"), sh: f(b, "sh"), cw: f(b, "cw"), ch: f(b, "ch") })).collect())
}

fn load_doc(c: &Value) -> Doc {
    let texts: Vec<String> = match c.get("files") {
        Some(files) => strings(files).iter().map(|f| std::fs::read_to_string(format!("{REAL}/{f}")).expect("a board of the real project")).collect(),
        None => strings(&c["boards"]),
    };
    let boards = texts.iter().filter_map(|t| parse_board(t).board).map(Arc::new).collect();
    let map = c.get("mediaMap").and_then(Value::as_object).map(|m| m.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string()))).collect()).unwrap_or_default();
    Doc { boards, variables: parse_variables(c["variables"].as_str()), names: strings(&c["media"]).into_iter().collect(), map }
}

/// Where two texts part, with what stands around.
fn parting(want: &str, got: &str) -> String {
    let at = want.bytes().zip(got.bytes()).take_while(|(a, b)| a == b).count();
    let cut = |s: &str| {
        let (mut from, mut to) = (at.saturating_sub(150).min(s.len()), (at + 150).min(s.len()));
        while !s.is_char_boundary(from) {
            from -= 1;
        }
        while !s.is_char_boundary(to) {
            to += 1;
        }
        s[from..to].to_string()
    };
    format!("at byte {at}\n  ts  : {}\n  rust: {}", cut(want), cut(got))
}

#[derive(Default)]
struct Report {
    total: BTreeMap<String, usize>,
    differ: BTreeMap<String, usize>,
    shown: usize,
}

impl Report {
    fn case(&mut self, kind: &str, same: bool, detail: impl FnOnce() -> String) {
        *self.total.entry(kind.into()).or_default() += 1;
        if !same {
            *self.differ.entry(kind.into()).or_default() += 1;
            if self.shown < 12 {
                self.shown += 1;
                eprintln!("DIFFERS {kind}: {}", detail());
            }
        }
    }
}

#[test]
fn parity_with_typescript() {
    let Ok(file) = std::fs::File::open(CASES) else {
        eprintln!("skipped: {CASES} is not there");
        return;
    };
    let mut docs: HashMap<String, Doc> = HashMap::new();
    let mut report = Report::default();
    for line in std::io::BufReader::new(file).lines() {
        let c: Value = gora_canvas::json::parse(&line.expect("a line")).expect("JSON");
        let kind = c["k"].as_str().expect("kind");
        if kind == "doc" {
            docs.insert(c["id"].as_str().expect("id").to_string(), load_doc(&c));
            continue;
        }
        if kind == "lin" {
            let want: Vec<f64> = c["out"].as_array().expect("out").iter().filter_map(Value::as_f64).collect();
            let got: Vec<f64> = (0..256)
                .flat_map(|v| {
                    let v = f64::from(v);
                    [review::contrast_ratio([v, v, v], [0.0; 3]), review::contrast_ratio([v, 0.0, 0.0], [0.0, v, 255.0 - v])]
                })
                .collect();
            let off = want.iter().zip(&got).filter(|(a, b)| a.to_bits() != b.to_bits()).count();
            report.case(kind, off == 0 && want.len() == got.len(), || format!("{off} contrast ratios"));
            continue;
        }
        let doc = &docs[c["doc"].as_str().expect("doc")];
        let dref = DocRef { boards: &doc.boards, variables: &doc.variables };
        let media = |s: &str| doc.media(s);
        let library = Library::new(&doc.boards);
        let at = |i: &Value| doc.boards[i.as_u64().expect("index") as usize].as_ref();
        let name = || format!("doc {} board {} theme {} fonts {}", c["doc"], c["board"], c["theme"], c["fonts"]);
        match kind {
            "render" => {
                let fonts = strings(&c["fonts"]);
                let board = at(&c["board"]);
                let options = RenderOptions { theme: theme(&c["theme"]), doc: Some(dref), media: Some(&media), fonts: &fonts, library: Some(&library) };
                let got = render::render_board(board, &options).map(|t| (to_json(&t), render::board_document_html(board, &options, "/*f*/").expect("html")));
                match (c.get("error"), got) {
                    (Some(_), Err(_)) => report.case("render: both refuse", true, String::new),
                    (Some(e), Ok(_)) => report.case(kind, false, || format!("{} TypeScript failed with {e}, Rust drew", name())),
                    (None, Err(e)) => report.case(kind, false, || format!("{} Rust failed: {e}", name())),
                    (None, Ok((tree, html))) => {
                        report.case("render tree", c["tree"] == sha(&tree), || format!("{} {}", name(), c["treeText"].as_str().map_or_else(|| "(hash only)".into(), |w| parting(w, &tree))));
                        report.case("render html", c["html"] == sha(&html), || format!("{} {}", name(), c["htmlText"].as_str().map_or_else(|| "(hash only)".into(), |w| parting(w, &html))));
                    }
                }
            }
            "node" => {
                let options = RenderOptions { theme: theme(&c["theme"]), media: Some(&media), ..RenderOptions::default() };
                let got = render::render_node_root(dref, c["node"].as_str().expect("node"), &options);
                match (c.get("error"), got) {
                    (Some(_), _) => report.case("node: TypeScript failed", true, String::new),
                    (None, Ok(r)) => {
                        let got = r.map(|(t, _)| sha(&to_json(&t)));
                        report.case(kind, c["tree"].as_str() == got.as_deref(), || format!("doc {} node {}", c["doc"], c["node"]));
                    }
                    (None, Err(e)) => report.case(kind, false, || format!("doc {} node {}: {e}", c["doc"], c["node"])),
                }
            }
            "check" => {
                let board = at(&c["board"]);
                let (bx, tx) = (boxes(&c["boxes"]), metrics(&c["text"]));
                let themes: Option<Vec<CanvasTheme>> = c["themes"].as_array().map(|a| a.iter().map(theme).collect());
                let fonts = strings(&c["fonts"]);
                let input = CheckInput { boxes: bx.as_ref(), text: tx.as_ref(), themes: themes.as_deref(), fonts: &fonts, library: Some(&library), ..CheckInput::new(board, dref) };
                if c.get("error").is_some() {
                    report.case("check: TypeScript failed", true, String::new);
                    continue;
                }
                let issues = review::check_board(&input);
                let got = review::issues_json(&issues);
                let want = c["out"].as_str().expect("out");
                report.case(kind, want == got, || format!("{} {}", name(), parting(want, &got)));
                let mut after = board.clone();
                let fixed = review::apply_safe_fixes(&mut after, &issues);
                report.case("fixed list", c["fixed"] == sha(&review::issues_json(&fixed)), name);
                report.case("board after fixes", c["after"] == sha(&serialize_board(&after)), name);
            }
            "page" => {
                let list: Vec<(&Board, Option<Boxes>)> = c["boards"].as_array().expect("boards").iter().map(|b| (at(&b["board"]), boxes(&b["boxes"]))).collect();
                let pages: Vec<PageBoard<'_>> = list.iter().map(|(b, bx)| PageBoard { board: b, boxes: bx.as_ref() }).collect();
                let got = review::issues_json(&review::lint_page(&pages));
                let want = c["out"].as_str().unwrap_or_default();
                report.case(kind, want == got, || format!("doc {} {}", c["doc"], parting(want, &got)));
            }
            other => panic!("unknown case {other}"),
        }
    }
    eprintln!("compared: {:?}", report.total);
    eprintln!("differ: {:?}", report.differ);
    assert!(report.differ.is_empty(), "{:?}", report.differ);
}

/// The same pictures without a shared library (the index is then cut down to what one board needs).
#[test]
fn parity_without_a_shared_library() {
    let Ok(file) = std::fs::File::open(CASES) else {
        eprintln!("skipped: {CASES} is not there");
        return;
    };
    let mut docs: HashMap<String, Doc> = HashMap::new();
    let (mut total, mut differ) = (0, 0);
    for line in std::io::BufReader::new(file).lines() {
        let c: Value = gora_canvas::json::parse(&line.expect("a line")).expect("JSON");
        if c["k"] == "doc" {
            docs.insert(c["id"].as_str().expect("id").to_string(), load_doc(&c));
            continue;
        }
        if c["k"] != "render" || c.get("error").is_some() {
            continue;
        }
        let doc = &docs[c["doc"].as_str().expect("doc")];
        // a third of the real project is enough: the whole index per board is what this path avoids
        if c["doc"] == "sample" && c["board"].as_u64().is_some_and(|b| b % 3 != 0) {
            continue;
        }
        let media = |s: &str| doc.media(s);
        let fonts = strings(&c["fonts"]);
        let options = RenderOptions { theme: theme(&c["theme"]), doc: Some(DocRef { boards: &doc.boards, variables: &doc.variables }), media: Some(&media), fonts: &fonts, library: None };
        let got = render::render_board(&doc.boards[c["board"].as_u64().expect("index") as usize], &options).map(|t| sha(&to_json(&t)));
        total += 1;
        differ += usize::from(got.ok().as_deref() != c["tree"].as_str());
    }
    eprintln!("without a shared library: {total} compared, {differ} differ");
    assert_eq!(differ, 0);
}
