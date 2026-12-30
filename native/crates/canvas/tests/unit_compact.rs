//! The important cases of `compact.test.ts`, `kit.test.ts`, `plan.test.ts`, and hostile input.
use gora_canvas::compact::*;
use gora_canvas::kit::{self, KitHook, NoComponents};
use gora_canvas::plan;
use gora_canvas::*;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

struct Ctx {
    used: HashSet<String>,
    counters: HashMap<String, u64>,
    hook: KitHook<NoComponents>,
    lossless: bool,
}

fn ctx() -> Ctx {
    Ctx { used: HashSet::new(), counters: HashMap::new(), hook: KitHook(NoComponents), lossless: true }
}

impl SceneRefs for Ctx {
    fn board_ref(&self, r: &str) -> Option<BoardRef> {
        (r == "screen:web/cart").then(|| BoardRef { id: "B2".into(), screen: Some(r.into()) })
    }
    fn board_ref_of(&self, id: &str) -> Option<String> {
        (id == "B2").then(|| "screen:web/cart".into())
    }
    fn comp_hook(&self) -> Option<&dyn CompHook> {
        Some(&self.hook)
    }
}

impl ExpandCtx for Ctx {
    fn new_id(&mut self, prefix: &str) -> String {
        loop {
            let n = self.counters.entry(prefix.into()).or_default();
            *n += 1;
            let id = format!("{prefix}{n}");
            if self.used.insert(id.clone()) {
                return id;
            }
        }
    }
    fn claim_id(&mut self, id: &str) -> String {
        let mut r = id.to_string();
        let mut k = 2;
        while !self.used.insert(r.clone()) {
            r = format!("{id}-{k}");
            k += 1;
        }
        r
    }
}

impl CompactCtx for Ctx {
    fn lossless(&self) -> bool {
        self.lossless
    }
}

fn expand(scene: &str) -> ExpandResult {
    expand_scene(scene, &mut ctx(), ExpandOptions::default())
}

fn node<'a>(r: &'a ExpandResult, id: &str) -> &'a Node {
    r.nodes.iter().find(|n| n.id == id).unwrap()
}

fn value(n: &Node, f: Field) -> Value {
    n.get(f).map_or(Value::Null, |v| v.to_value())
}

const SCENE: &str = "frame #f1 Каталог 390x844 col pad=56,16,16 gap=12 fill=$bg clip
  text #t1 \"Свежий хлеб\" font=\"PT Sans\"/700/28
  row #r1 gap=8 wrap
    text \"Все\" c=$muted
  rect #img1 358x180 r=12 fill=lin(90,#fff,#000)
  rect #b1 w=fill h=48 r=12 fill=$accent shadow=0,4,12,#0003 go=screen:web/cart anim=push-left ms=300 ease=out role=button";

#[test]
fn tokens_keep_quotes_and_brackets() {
    let t = tokenize_line(r##"text "a b" label="Все время" fill=lin(90, #fff, #000) raw={"a":1}"##);
    let got: Vec<&str> = t.iter().map(Tok::text).collect();
    assert_eq!(got, ["text", "a b", "Все время", "lin(90, #fff, #000)", r#"{"a":1}"#]);
}

#[test]
fn context_defaults_and_all_problems_at_once() {
    let r = expand(SCENE);
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    assert_eq!(value(node(&r, "t1"), Field::LayoutSizingHorizontal), json!("FILL"));
    assert_eq!(value(node(&r, "r1"), Field::LayoutSizingVertical), json!("HUG"));
    assert_eq!(node(&r, "b1").interactions.as_ref().map(Vec::len), Some(1));

    let r = expand("frame 100x100\n  rext 10x10\n  rect 10x10 fil=#fff r=abc fill=#zzz\n  text\n  rect 5x5 fill=$acent");
    assert_eq!(r.errors.iter().map(|e| e.line).collect::<Vec<_>>(), [2, 3, 3, 4]);
    assert!(r.errors[0].hint.as_deref().unwrap().contains("rect"));
    assert!(r.warnings.iter().any(|w| w.message.contains("unknown key fil")));
}

#[test]
fn a_taken_id_is_renamed() {
    let mut c = ctx();
    expand_scene("frame #a 10x10", &mut c, ExpandOptions::default());
    let r = expand_scene("frame #a 10x10", &mut c, ExpandOptions::default());
    assert_eq!(r.nodes[0].id, "a-2");
    assert_eq!(r.id_map["a"], "a-2");
}

#[test]
fn compact_is_the_inverse_of_expand() {
    let boards = kit::kit_showcase_boards().unwrap();
    let mut count = 0;
    for board in &boards {
        let by: HashMap<&str, &Node> = board.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
        for n in &board.nodes {
            let parent = n.p.as_deref().and_then(|p| by.get(p)).map(|p| parent_of(p));
            let line = compact_node(n, &ctx(), parent);
            let back = expand_scene(&line, &mut ctx(), ExpandOptions { parent, ..ExpandOptions::default() });
            assert!(back.errors.is_empty(), "{line}: {:?}", back.errors);
            let strip = |n: &Node| {
                let mut n = n.clone();
                n.id = "-".into();
                n.p = None;
                if let Some(g) = n.gora.as_mut() {
                    g.kit = None;
                }
                n.gora = n.gora.filter(|g| **g != Default::default());
                format::node_line(&n)
            };
            assert_eq!(strip(&back.nodes[0]), strip(n), "{line}");
            count += 1;
        }
    }
    assert!(count > 200);
    let again = |text: &str| compact_tree(&expand(text).nodes, &Ctx { lossless: false, ..ctx() }, None);
    let text = again(SCENE);
    assert_eq!(again(&text), text);
    assert_eq!(text.lines().count(), 6);
}

#[test]
fn coordinates_in_auto_layout_make_the_node_absolute() {
    let r = expand("frame #f col 390x800\n  frame #fab 318,692 56x56 r=28\n  frame #ok abs 10,10 20x20\n  text #t \"Привет\"");
    assert_eq!(value(node(&r, "fab"), Field::LayoutPositioning), json!("ABSOLUTE"));
    assert_eq!(node(&r, "t").layout_positioning, None);
    assert_eq!(r.warnings.iter().filter(|w| w.message.starts_with("x,y inside an auto-layout parent")).count(), 1);
}

#[test]
fn kit_lines_print_back_and_set_changes_the_call() {
    let r = expand("frame #s 390x800 col\n  comp Card #card1\n    text #inner \"Внутри\"\n  comp ListRow #lr \"Склад\" icon=folder\n  comp Button #b \"Ok\" kind=secondary");
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    let printed = compact_tree(&r.nodes, &ctx(), None);
    assert!(printed.contains("comp Button #b \"Ok\" kind=secondary"), "{printed}");
    assert!(printed.contains("comp ListRow #lr \"Склад\" icon=folder"), "{printed}");
    assert!(printed.contains("    text #inner \"Внутри\""), "{printed}");
    assert!(!printed.contains("raw="));

    let keys = kit::kit_prop_keys("ListRow").unwrap();
    let split = split_kit_edits(&Props::Text("icon=bell title=\"Склады\" w=fill".into()), &keys);
    assert_eq!(split.edits, [("icon".to_string(), "bell".to_string()), ("title".to_string(), "Склады".to_string())]);
    assert_eq!(split.rest, Props::Text("w=fill".into()));
    let column = Some(SceneParent { node_type: NodeType::Frame, layout: Some(LayoutMode::Vertical) });
    let out = re_kit(&r.nodes, "lr", &split.edits, &mut ctx(), column).unwrap();
    assert!(out.errors.is_empty());
    assert!(compact_tree(&out.nodes, &ctx(), None).contains("comp ListRow #lr \"Склады\" icon=bell"));
    let card = re_kit(&r.nodes, "card1", &[("kind".into(), "raised".into())], &mut ctx(), column).unwrap();
    assert_eq!(card.nodes.iter().find(|n| n.id == "inner").and_then(|n| n.p.as_deref()), Some("card1"));
}

#[test]
fn states_sizes_and_the_screen() {
    let heights = |w: u32| {
        let r = expand(&format!("frame #s {w}x800 col\n  comp Segmented items=\"День,Неделя\" active=1\n  comp Tabs items=\"Обзор,Новости:12\"\n  comp Button \"Ответить\""));
        assert!(r.errors.is_empty());
        ["Segmented", "Pill", "Tabs", "Button"].map(|x| r.nodes.iter().find(|n| n.name == x).unwrap().h.unwrap())
    };
    assert_eq!(heights(1200), [36.0, 30.0, 40.0, 36.0]);
    assert_eq!(heights(390), [44.0, 36.0, 48.0, 48.0]);
    let r = expand("comp Screen \"Чаты\" tabs=home:Главная,message:Чаты active=1 fab=plus\n  comp ListRow \"Один\"\n  comp Sheet \"Меню\"\n    comp ListRow \"Закрепить\"");
    assert!(r.errors.is_empty(), "{:?}", r.errors);
    let root = &r.nodes[0];
    let order: Vec<&str> = r.nodes.iter().filter(|n| n.p.as_ref() == Some(&root.id)).map(|n| n.name.as_str()).collect();
    assert_eq!(order, ["AppBar", "Body", "TabBar", "Fab", "Sheet"]);
}

#[test]
fn every_kit_component_is_written_once() {
    let ids: Vec<String> = ["kit:Button", "kit:Button-secondary", "kit:Button-ghost", "kit:Button-danger", "kit:Input", "kit:Chip", "kit:Chip-on", "kit:ListRow", "kit:Badge", "kit:Divider", "kit:Avatar", "kit:Icon"].map(String::from).to_vec();
    let mut doc = CanvasDocument::default();
    assert_eq!(kit::ensure_kit(&mut doc, &ids).unwrap(), ids);
    assert!(doc.boards.iter().all(|b| b.nodes[0].id == b.header.id && b.nodes[0].node_type == NodeType::Component));
    assert!(kit::ensure_kit(&mut doc, &ids).unwrap().is_empty());
}

#[test]
fn a_plan_keeps_many_screens_and_refuses_too_many() {
    let screens = |from: usize, to: usize| -> Value {
        (from..to)
            .map(|i| json!({ "screen": format!("screen:web/s{i}"), "name": format!("Screen {i}"), "seconds5": "What this screen is about at once", "action": "Open it", "blocks": [{ "name": "Head", "why": "Says where the person is now" }] }))
            .collect()
    };
    let person = |who: &str| json!({ "who": who, "from": "a search", "question": "what is it", "fear": "wasting time", "back": "fresh data" });
    let full = |list: Value| json!({ "promise": "Everything about the market in one place", "people": [person("Reader"), person("Trader")], "places": ["News"], "screens": list });
    let (first, _) = plan::merge_plan(&full(screens(0, 60)), None);
    let (second, problems) = plan::merge_plan(&json!({ "screens": screens(60, 75) }), Some(&first));
    assert!(problems.is_empty(), "{problems:?}");
    assert_eq!(plan::parse_plan(Some(&second.to_file())).unwrap().screens.len(), 75);
    let (at_limit, problems) = plan::merge_plan(&full(screens(0, plan::MAX_PLAN_SCREENS)), None);
    assert!(problems.is_empty());
    let (_, problems) = plan::merge_plan(&json!({ "screens": screens(400, 401) }), Some(&at_limit));
    assert!(problems.join(" ").contains("nothing was saved"));
}

/// Nothing an agent can type may panic or hang.
#[test]
fn hostile_input() {
    let deep: String = (0..5000).map(|i| format!("{}frame\n", " ".repeat(i))).collect();
    let r = expand(&deep);
    assert_eq!(r.nodes.len(), 61);
    let wide = format!("frame\n{}", "  comp ListRow \"x\"\n".repeat(2000));
    let r = expand(&wide);
    assert_eq!(compact_tree(&r.nodes, &ctx(), None).lines().count(), 2001);
    expand(&format!("rect {}", "shadow=soft ".repeat(3000)));
    expand(&format!("text \"{}", "\\".repeat(100_000)));
    expand(&format!("rect fill={}{}", "lin(".repeat(20_000), ")".repeat(20_000)));
    expand(&format!("rect raw={}", "[".repeat(100_000)));

    let pieces = ["comp", "Button", "Screen", "Card", "frame", "text", "inst", " ", " ", "\n", "\n  ", "\"", "\\", "=", "#", "x", "×", "px", ",", "/", "(", ")", "{", "}", "[", "]", "@", "@slot", "@abs", ":", "|", "-", ".", "0", "9", "1e999", "raw=", "fill=", "font=", "r=", "pad=", "go=", "items=", "size=", "rows=", "kind=", "lin(", "rgb(", "img:", "$", "%", "👩", "ß", "Ж", "\u{feff}", "\u{2028}", "\t", "\r"];
    let mut seed = 7u64;
    let mut next = |n: usize| {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        (seed >> 33) as usize % n
    };
    for _ in 0..6000 {
        let text: String = (0..next(40)).map(|_| pieces[next(pieces.len())]).collect();
        let mut r = expand(&text);
        let _ = compact_tree(&r.nodes, &ctx(), None);
        if let Some(n) = r.nodes.first() {
            let _ = expand_patch(n, &Props::Text(text.clone()), &ctx(), None);
        }
        // a hand-edited call on a node
        if let Some(n) = r.nodes.first_mut() {
            let mut gora = n.gora.take().unwrap_or_default();
            gora.kit = Some(text.clone());
            n.gora = Some(gora);
            let id = n.id.clone();
            let _ = compact_tree(&r.nodes, &ctx(), None);
            let _ = re_kit(&r.nodes, &id, &[("label".into(), text.clone())], &mut ctx(), None);
        }
        let _ = plan::parse_plan(Some(&text));
        let _ = plan::screen_base(&text);
    }
    // parents in a circle cannot come from a parsed board; they must not hang
    let mut a = Node::new("a", NodeType::Frame, "a");
    let mut b = Node::new("b", NodeType::Frame, "b");
    a.p = Some("b".into());
    b.p = Some("a".into());
    let nodes = [a, b];
    let _ = compact_tree(&nodes, &ctx(), None);
    assert!(subtree_of(&nodes, "a").len() < 2000);
}
