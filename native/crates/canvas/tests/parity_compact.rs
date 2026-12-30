//! Compares `compact`, `kit` and `plan` with the TypeScript they were ported from, case by case, on the dump of
//! `tests/golden/dump_compact.ts`. Skipped with a message when `/golden/canvas-compact` is absent.
use gora_canvas::brand_bridge::CanvasScales;
use gora_canvas::compact::{self, *};
use gora_canvas::kit::{self, KitHook, UserComponent};
use gora_canvas::plan::{self, skill};
use gora_canvas::*;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

const GOLDEN: &str = "/golden/canvas-compact";

type Case = (String, Value, Value);

fn read(path: &str) -> Option<Value> {
    let Ok(text) = std::fs::read_to_string(path) else {
        eprintln!("SKIPPED: {path} is absent");
        return None;
    };
    Some(json::parse(&text).unwrap_or_else(|| panic!("{path} is not JSON")))
}

fn cases(name: &str) -> Option<Vec<Case>> {
    let Value::Array(all) = read(&format!("{GOLDEN}/cases-{name}.json"))? else { panic!("not an array") };
    Some(all.into_iter().map(|c| (c["op"].as_str().unwrap().to_string(), c["in"].clone(), c["out"].clone())).collect())
}

// ---- the context, as dump_compact.ts builds it ----
#[derive(Clone, Default)]
struct Comp {
    id: String,
    name: String,
    kids: Vec<(String, String, String, String)>,
}

#[derive(Clone, Default)]
struct Spec {
    used: Vec<String>,
    fonts: Option<Vec<String>>,
    vars: Option<Vec<String>>,
    scales: Option<CanvasScales>,
    boards: Vec<(String, Option<String>, Option<String>)>,
    comps: Arc<Vec<Comp>>,
    no_hook: bool,
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().map(|s| s.as_str().unwrap().to_string()).collect()).unwrap_or_default()
}
fn opt_str(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn spec_of(v: &Value) -> Spec {
    let sizes = |v: &Value| v.as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), v.as_f64().unwrap())).collect()).unwrap_or_default();
    Spec {
        used: strings(&v["used"]),
        fonts: v.get("fonts").map(strings),
        vars: v.get("vars").map(strings),
        scales: v.get("scales").map(|s| CanvasScales { space: sizes(&s["space"]), radius: sizes(&s["radius"]) }),
        boards: v["boards"].as_array().into_iter().flatten().map(|b| (b["id"].as_str().unwrap().into(), opt_str(&b["screen"]), opt_str(&b["name"]))).collect(),
        comps: Arc::new(
            v["comps"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| Comp {
                    id: c["id"].as_str().unwrap().into(),
                    name: c["name"].as_str().unwrap().into(),
                    kids: c["kids"].as_array().unwrap().iter().map(|k| (k[0].as_str().unwrap().into(), k[1].as_str().unwrap().into(), k[2].as_str().unwrap().into(), k[3].as_str().unwrap().into())).collect(),
                })
                .collect(),
        ),
        no_hook: v["hook"] == json!(false),
    }
}

/// The five contexts of the dump.
fn specs() -> Vec<Spec> {
    let comps = json!([
        { "id": "c1", "name": "Price tag", "kids": [["title", "c1.t", "TEXT", "Title"], ["box", "c1.b", "FRAME", "Box"], ["price", "c1.p", "TEXT", "Price"], ["10", "c1.n", "TEXT", "10"]] },
        { "id": "c2", "name": "Шапка", "kids": [["заголовок", "c2.t", "TEXT", "Заголовок"]] },
        { "id": "9:12", "name": "Card", "kids": [] },
    ]);
    let boards = json!([{ "id": "home", "screen": "screen:web/home", "name": "Главная" }, { "id": "b2", "name": "Second board" }, { "id": "1:1", "screen": "screen:app/chats", "name": "Чаты" }]);
    let vars = json!(["bg", "fg", "muted", "surface", "surface2", "border", "accent", "accentFg", "accentSoft", "danger", "success", "warning", "overlay", "raised", "brand/500", "x"]);
    let base = json!({ "comps": comps, "boards": boards, "vars": vars });
    let with = |extra: Value| {
        let mut o = base.as_object().unwrap().clone();
        o.extend(extra.as_object().unwrap().clone());
        spec_of(&Value::Object(o))
    };
    vec![
        spec_of(&base),
        with(json!({ "fonts": ["Unbounded", "Inter"], "scales": { "space": { "m": 14, "huge": 80, "2": 3 }, "radius": { "card": 22, "m": 7 } } })),
        with(json!({ "used": ["fr1", "fr3", "a", "a-2", "tx1", "home", "hero"] })),
        spec_of(&json!({ "hook": false })),
        spec_of(&json!({})),
    ]
}

struct Lookup(Arc<Vec<Comp>>);

impl kit::CompLookup for Lookup {
    fn find(&self, name: &str) -> Option<UserComponent> {
        let lower = name.to_lowercase();
        let c = self.0.iter().find(|c| c.id == name).or_else(|| self.0.iter().find(|c| c.name.to_lowercase() == lower))?;
        let mut kids = indexmap::IndexMap::new();
        for (n, id, kind, _) in &c.kids {
            kids.entry(n.clone()).or_insert_with(|| (id.clone(), NodeType::from_str(kind).unwrap()));
        }
        Some(UserComponent { id: c.id.clone(), name: c.name.clone(), kids })
    }
}

impl kit::CompNames for Lookup {
    fn name_of(&self, id: &str) -> Option<String> {
        self.0.iter().find(|c| c.id == id).map(|c| c.name.clone())
    }
    fn child_name(&self, component: &str, child: &str) -> Option<String> {
        self.0.iter().find(|c| c.id == component)?.kids.iter().find(|k| k.1 == child).map(|k| k.3.clone())
    }
}

struct Ctx<'s> {
    spec: &'s Spec,
    used: HashSet<String>,
    counters: HashMap<String, u64>,
    hook: Option<KitHook<Lookup>>,
    names: Lookup,
    lossless: bool,
}

impl<'s> Ctx<'s> {
    fn new(spec: &'s Spec) -> Self {
        Ctx {
            spec,
            used: spec.used.iter().cloned().collect(),
            counters: HashMap::new(),
            hook: (!spec.no_hook).then(|| KitHook(Lookup(spec.comps.clone()))),
            names: Lookup(spec.comps.clone()),
            lossless: true,
        }
    }
    fn lossy(spec: &'s Spec, lossless: bool) -> Self {
        Ctx { lossless, ..Ctx::new(spec) }
    }
}

impl SceneRefs for Ctx<'_> {
    fn board_ref(&self, r: &str) -> Option<BoardRef> {
        self.spec
            .boards
            .iter()
            .find(|b| b.1.as_deref().is_some_and(|s| !s.is_empty() && s == r) || b.0 == r || format!("#{}", b.0) == r || b.2.as_deref() == Some(r))
            .map(|b| BoardRef { id: b.0.clone(), screen: b.1.clone() })
    }
    fn board_ref_of(&self, id: &str) -> Option<String> {
        self.spec.boards.iter().find(|b| b.0 == id).map(|b| b.1.clone().unwrap_or_else(|| format!("board:{}", b.0)))
    }
    fn comp_hook(&self) -> Option<&dyn CompHook> {
        self.hook.as_ref().map(|h| h as &dyn CompHook)
    }
}

impl ExpandCtx for Ctx<'_> {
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
        while self.used.contains(&r) {
            r = format!("{id}-{k}");
            k += 1;
        }
        self.used.insert(r.clone());
        r
    }
    fn fonts(&self) -> Option<&[String]> {
        self.spec.fonts.as_deref()
    }
    fn scales(&self) -> Option<&CanvasScales> {
        self.spec.scales.as_ref()
    }
    fn vars(&self) -> Option<&[String]> {
        self.spec.vars.as_deref()
    }
}

impl CompactCtx for Ctx<'_> {
    fn comp_print(&self, node: &Node) -> Option<CompPrinted> {
        kit::comp_print(&self.names, node)
    }
    fn lossless(&self) -> bool {
        self.lossless
    }
}

// ---- values ----
fn node_value(n: &Node) -> Value {
    let mut o = Map::new();
    o.insert("id".into(), n.id.as_str().into());
    o.insert("type".into(), n.node_type.as_str().into());
    o.insert("name".into(), n.name.as_str().into());
    if let Some(p) = &n.p {
        o.insert("p".into(), p.as_str().into());
    }
    for &f in Field::ALL {
        if f == Field::Ext {
            if let Some(ext) = &n.ext {
                o.insert("ext".into(), Value::Object(ext.clone()));
            }
        } else if let Some(v) = n.get(f) {
            o.insert(f.name().into(), v.to_value());
        }
    }
    Value::Object(o)
}

fn node_of(v: &Value) -> Node {
    let (mut errors, mut warnings) = (Vec::new(), Vec::new());
    // an expansion keeps ids a file would refuse (`#bad id`), so they are put back after the fields are read
    let mut raw = v.as_object().unwrap().clone();
    let id = raw.insert("id".into(), "x".into()).unwrap();
    let p = raw.remove("p");
    let mut node = format::parse_node_object(&raw, 0, &mut errors, &mut warnings).unwrap_or_else(|| panic!("no node in {v}"));
    assert!(errors.is_empty(), "node of the dump does not parse: {errors:?} {v}");
    node.id = id.as_str().unwrap().into();
    node.p = p.and_then(|p| opt_str(&p));
    node
}
fn nodes_of(v: &Value) -> Vec<Node> {
    v.as_array().unwrap().iter().map(node_of).collect()
}

fn issues(list: &[SceneIssue]) -> Value {
    list.iter()
        .map(|i| {
            let mut o = Map::new();
            o.insert("line".into(), i.line.into());
            o.insert("message".into(), i.message.as_str().into());
            if let Some(h) = &i.hint {
                o.insert("hint".into(), h.as_str().into());
            }
            Value::Object(o)
        })
        .collect()
}

fn result_value(r: &ExpandResult) -> Value {
    json!({
        "nodes": r.nodes.iter().map(node_value).collect::<Vec<_>>(),
        "lines": r.nodes.iter().map(format::node_line).collect::<Vec<_>>(),
        "errors": issues(&r.errors),
        "warnings": issues(&r.warnings),
        "idMap": r.id_map.iter().map(|(a, b)| json!([a, b])).collect::<Vec<_>>(),
    })
}

fn parent_in(v: &Value) -> Option<SceneParent> {
    v.as_object().map(|p| SceneParent {
        node_type: NodeType::from_str(p["type"].as_str().unwrap()).unwrap(),
        layout: match p["layout"].as_str() {
            Some("HORIZONTAL") => Some(LayoutMode::Horizontal),
            Some("VERTICAL") => Some(LayoutMode::Vertical),
            Some("GRID") => Some(LayoutMode::Grid),
            _ => None,
        },
    })
}

fn pairs(v: &Value) -> Vec<(String, String)> {
    v.as_array().unwrap().iter().map(|p| (p[0].as_str().unwrap().into(), p[1].as_str().unwrap().into())).collect()
}
fn props_in(v: &Value) -> Props {
    match v.as_str() {
        Some(s) => Props::Text(s.into()),
        None => Props::Pairs(pairs(v)),
    }
}
fn props_out(p: &Props) -> Value {
    match p {
        Props::Text(s) => s.as_str().into(),
        Props::Pairs(p) => p.iter().map(|(a, b)| json!([a, b])).collect(),
    }
}

// ---- tally ----
#[derive(Default)]
struct Tally {
    total: BTreeMap<String, usize>,
    different: BTreeMap<String, usize>,
    shown: BTreeMap<String, usize>,
}

impl Tally {
    /// Exact: the same JSON text, key order included.
    fn check(&mut self, op: &str, input: &Value, expected: &Value, actual: &Value) {
        *self.total.entry(op.into()).or_default() += 1;
        let (e, a) = (json::stringify(expected), json::stringify(actual));
        if e == a {
            return;
        }
        *self.different.entry(op.into()).or_default() += 1;
        let shown = self.shown.entry(op.into()).or_default();
        if *shown < 4 {
            *shown += 1;
            let at = e.bytes().zip(a.bytes()).position(|(x, y)| x != y).unwrap_or(e.len().min(a.len()));
            let cut = |s: &str| String::from_utf8_lossy(&s.as_bytes()[at.saturating_sub(160)..(at + 240).min(s.len())]).into_owned();
            let input = json::stringify(input);
            eprintln!("DIFF {op}\n  in: {}\n  ts: {}\n  rs: {}", input.chars().take(500).collect::<String>(), cut(&e), cut(&a));
        }
    }

    fn done(self, name: &str) {
        let total: usize = self.total.values().sum();
        let different: usize = self.different.values().sum();
        eprintln!("{name}: {total} compared, {different} differ; by op {:?}; differing {:?}", self.total, self.different);
        assert_eq!(different, 0, "{name}: differences from the TypeScript");
    }
}

/// Key order of node objects does not matter (a node is written in schema order; `lines` checks that).
fn sorted(v: &Value) -> Value {
    json::sort_keys(v)
}

fn sorted_result(v: &Value) -> Value {
    let mut v = v.clone();
    if let Some(nodes) = v.get_mut("nodes") {
        *nodes = sorted(nodes);
    }
    v
}

fn run(name: &str) {
    let Some(all) = cases(name) else { return };
    let specs = specs();
    let sample_spec = read(&format!("{GOLDEN}/sample-spec.json")).map(|v| spec_of(&v)).unwrap_or_default();
    let mut tally = Tally::default();
    for (op, input, expected) in &all {
        let mut expected = expected.clone();
        let actual = match op.as_str() {
            "expand" => {
                let spec = &specs[input["spec"].as_u64().unwrap() as usize];
                let o = &input["options"];
                let options = ExpandOptions { parent_id: opt_str(&o["parentId"]), parent: parent_in(&o["parent"]), web: o["web"] == json!(true) };
                let r = expand_scene(input["text"].as_str().unwrap(), &mut Ctx::new(spec), options);
                expected = sorted_result(&expected);
                sorted_result(&result_value(&r))
            }
            "tree" => {
                let spec = &specs[input["spec"].as_u64().unwrap() as usize];
                let nodes = nodes_of(&input["nodes"]);
                compact_tree(&nodes, &Ctx::lossy(spec, input["lossless"] == json!(true)), input["root"].as_str()).into()
            }
            "node" => {
                let spec = &specs[input["spec"].as_u64().unwrap() as usize];
                compact_node(&node_of(&input["node"]), &Ctx::lossy(spec, input["lossless"] == json!(true)), parent_in(&input["parent"])).into()
            }
            "patch" => {
                let spec = &specs[input["spec"].as_u64().unwrap() as usize];
                let p = expand_patch(&node_of(&input["node"]), &props_in(&input["input"]), &Ctx::new(spec), parent_in(&input["parent"]));
                let entries = |v: &Value| -> Value {
                    v.as_array().unwrap().iter().map(|e| if e.as_array().unwrap().len() == 1 { e.clone() } else { json!([e[0], sorted(&e[1])]) }).collect()
                };
                expected["patch"] = entries(&expected["patch"]);
                let patch: Value = p.patch.iter().map(|(k, v)| v.as_ref().map_or_else(|| json!([k]), |v| json!([k, v]))).collect();
                json!({ "patch": entries(&patch), "name": p.name, "errors": p.errors, "warnings": issues(&p.warnings) })
            }
            "rekit" => {
                let mut spec = specs[input["spec"].as_u64().unwrap() as usize].clone();
                spec.used = strings(&input["used"]);
                let nodes = nodes_of(&input["nodes"]);
                let r = re_kit(&nodes, input["root"].as_str().unwrap(), &pairs(&input["edits"]), &mut Ctx::new(&spec), parent_in(&input["parent"]));
                expected = sorted_result(&expected);
                match r {
                    None => Value::Null,
                    Some(r) => sorted_result(&json!({ "nodes": r.nodes.iter().map(node_value).collect::<Vec<_>>(), "removed": r.removed, "errors": issues(&r.errors), "warnings": issues(&r.warnings) })),
                }
            }
            "subtree" => subtree_of(&nodes_of(&input["nodes"]), input["root"].as_str().unwrap()).iter().map(|n| Value::from(n.id.as_str())).collect(),
            "propKeys" => {
                let name = tokenize_line(input.as_str().unwrap()).get(1).map(|t| t.text().to_string()).unwrap_or_default();
                json!(kit::kit_prop_keys(&name))
            }
            "propKeysName" => json!(kit::kit_prop_keys(input.as_str().unwrap())),
            "tokenize" => tokenize_line(input.as_str().unwrap())
                .iter()
                .map(|t| match t {
                    Tok::Word(w) => json!(["word", null, w]),
                    Tok::Str(s) => json!(["str", null, s]),
                    Tok::Kv(k, v) => json!(["kv", k, v]),
                })
                .collect(),
            "tree-parse" => {
                fn dump(tree: &SceneTree, ids: &[usize]) -> Value {
                    ids.iter().map(|&i| json!([tree.nodes[i].no, tree.nodes[i].toks.len(), dump(tree, &tree.nodes[i].children)])).collect()
                }
                let tree = parse_scene_tree(input.as_str().unwrap());
                dump(&tree, &tree.roots)
            }
            "split" => {
                let keys: Vec<&str> = input["keys"].as_array().unwrap().iter().map(|k| k.as_str().unwrap()).collect();
                let s = split_kit_edits(&props_in(&input["props"]), &keys);
                json!({ "edits": s.edits.iter().map(|(a, b)| json!([a, b])).collect::<Vec<_>>(), "rest": props_out(&s.rest) })
            }
            "sample-tree" => {
                let path = format!("/data/sample-design/{}", input["path"].as_str().unwrap());
                let board = format::parse_board(&std::fs::read_to_string(&path).unwrap()).board.unwrap();
                compact_tree(&board.nodes, &Ctx::lossy(&sample_spec, input["lossless"] == json!(true)), None).into()
            }
            "sample-expand" => {
                let path = format!("/data/sample-design/{}", input["path"].as_str().unwrap());
                let board = format::parse_board(&std::fs::read_to_string(&path).unwrap()).board.unwrap();
                let text = compact_tree(&board.nodes, &Ctx::new(&sample_spec), None);
                let mut spec = sample_spec.clone();
                spec.used.clear();
                let r = expand_scene(&text, &mut Ctx::new(&spec), ExpandOptions::default());
                expected = sorted_result(&expected);
                sorted_result(&result_value(&r))
            }
            "fx-tree" => {
                let spec = spec_of(&input["spec"]);
                compact_tree(&nodes_of(&input["nodes"]), &Ctx::lossy(&spec, input["lossless"] == json!(true)), None).into()
            }
            "catalog" => kit::kit_catalog().to_value(),
            "help" => kit::kit_help().into(),
            "names" => json!({ "components": kit::KIT_COMPONENT_NAMES, "macros": kit::KIT_MACRO_NAMES }),
            "ensureKit" => {
                let mut doc = CanvasDocument::default();
                kit::ensure_kit(&mut doc, &strings(&input["first"])).unwrap();
                let ids = kit::ensure_kit(&mut doc, &strings(&input["ids"])).unwrap();
                expected = doc_expected(&expected);
                doc_value(&doc, &ids)
            }
            "showcase" => {
                let mut doc = CanvasDocument::default();
                let ids = kit::add_kit_showcase(&mut doc).unwrap();
                expected = doc_expected(&expected);
                doc_value(&doc, &ids)
            }
            "showcaseAgain" => {
                let mut doc = CanvasDocument::default();
                kit::add_kit_showcase(&mut doc).unwrap();
                json!(kit::add_kit_showcase(&mut doc).unwrap())
            }
            "idsUsed" => {
                let nodes: Vec<Node> = input
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|n| {
                        let mut node = Node::new("n", NodeType::from_str(n["type"].as_str().unwrap()).unwrap(), "n");
                        node.component_id = opt_str(&n["componentId"]);
                        node
                    })
                    .collect();
                json!(kit::kit_ids_used(&nodes))
            }
            "skill" => json!({
                "id": skill::CANVAS_SKILL_ID, "process": skill::CANVAS_PROCESS, "craft": skill::CANVAS_CRAFT_RULES, "mobile": skill::CANVAS_MOBILE_PATTERNS,
                "example": skill::CANVAS_SKILL_EXAMPLE, "looks": skill::CANVAS_SHEET_LOOKS, "kind": skill::CANVAS_KIND, "pageRules": skill::CANVAS_PAGE_RULES,
                "pageExample": skill::CANVAS_PAGE_EXAMPLE, "skill": skill::CANVAS_SKILL, "template": plan::PLAN_TEMPLATE,
                "showcase": kit::KIT_SHOWCASE.iter().map(|(id, name, scene)| json!({ "id": id, "name": name, "scene": scene })).collect::<Vec<_>>(),
                "usage": kit::KIT_USAGE.iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>(),
            }),
            "icons" => render::CANVAS_ICONS.iter().map(|(n, m)| json!([n, m])).collect(),
            "tables" => json!({
                "sceneKeys": compact::vocab::SCENE_KEYS.to_vec(),
                "typeLabel": expected["typeLabel"].as_array().unwrap().iter().map(|e| {
                    let t = NodeType::from_str(e[0].as_str().unwrap()).unwrap();
                    json!([t.as_str(), compact::vocab::type_label(t)])
                }).collect::<Vec<_>>(),
            }),
            "mergePlan" => {
                let old = (!input["old"].is_null()).then(|| plan_in(&input["old"]));
                let (p, problems) = plan::merge_plan(&input["input"], old.as_ref());
                json!({ "plan": p.to_value(), "problems": problems, "file": p.to_file() })
            }
            "parsePlan" => plan::parse_plan(input.as_str()).map_or(Value::Null, |p| p.to_value()),
            "screenBase" => plan::screen_base(input.as_str().unwrap()).into(),
            "planGate" => {
                let boards: Vec<Board> = input["boards"].as_array().unwrap().iter().map(board_in).collect();
                let at = input["at"].as_i64().unwrap();
                let own;
                let board = if at >= 0 {
                    &boards[at as usize]
                } else {
                    own = board_in(&input["board"]);
                    &own
                };
                let with = (!input["plan"].is_null()).then(|| plan_in(&input["plan"]));
                let full = plan::merge_plan(&read_good_plan(), None).0;
                let r = &expected["ref"];
                let pair = plan::pair_of(board, &boards).map_or(-1, |p| boards.iter().position(|b| std::ptr::eq(b, p)).unwrap() as i64);
                json!({
                    "gate": plan::plan_gate(board, &boards, with.as_ref(), input["rev"].as_str().unwrap()),
                    "pair": pair,
                    "of": plan::plan_of(&full, r["screen"].as_str(), r["name"].as_str()).map(|s| s.screen.clone()),
                    "ref": r,
                })
            }
            other => panic!("unknown op {other}"),
        };
        tally.check(op, input, &expected, &actual);
    }
    tally.done(name);
}

/// The plan `planOf` is asked about in the dump (a good plan with two more screens).
fn read_good_plan() -> Value {
    let screen = |screen: &str, name: &str| json!({ "screen": screen, "name": name, "seconds5": "what is left and what ran out", "action": "open the list", "blocks": [{ "name": "stock", "why": "the owner sees what is left at once" }], "cut": ["charts: in Sales"] });
    json!({
        "kind": "tool", "sizes": ["phone", "web"], "promise": "Everything about your stock in one place",
        "people": [{ "who": "owner of a shop", "from": "a link from a friend", "question": "what is left in stock", "fear": "it is hard to learn", "back": "the morning report" }, { "who": "seller at the desk", "from": "the owner asked", "question": "where is this thing", "fear": "I will break it", "back": "every sale" }],
        "places": ["Stock", "Sales"],
        "screens": [screen("screen:web/home", "Главная"), screen("s2", "Chats · phone"), screen("Склад", "")],
    })
}

/// A plan the TypeScript made, read back as it is (it may have problems, so not through `parse_plan`).
fn plan_in(v: &Value) -> plan::DesignPlan {
    let text = |v: &Value| v.as_str().unwrap().to_string();
    let list = |v: &Value| v.as_array().unwrap().clone();
    plan::DesignPlan {
        kind: if v["kind"] == "tool" { plan::PlanKind::Tool } else { plan::PlanKind::Page },
        sizes: list(&v["sizes"]).iter().map(|s| if s == "web" { plan::PlanSize::Web } else { plan::PlanSize::Phone }).collect(),
        promise: text(&v["promise"]),
        people: list(&v["people"]).iter().map(|p| plan::PlanPerson { who: text(&p["who"]), from: text(&p["from"]), question: text(&p["question"]), fear: text(&p["fear"]), back: text(&p["back"]) }).collect(),
        places: list(&v["places"]).iter().map(text).collect(),
        screens: list(&v["screens"])
            .iter()
            .map(|s| plan::PlanScreen {
                screen: text(&s["screen"]),
                name: text(&s["name"]),
                seconds5: text(&s["seconds5"]),
                action: text(&s["action"]),
                blocks: list(&s["blocks"]).iter().map(|b| plan::PlanBlock { name: text(&b["name"]), why: text(&b["why"]) }).collect(),
                cut: list(&s["cut"]).iter().map(text).collect(),
            })
            .collect(),
    }
}

fn board_in(v: &Value) -> Board {
    let h = &v["header"];
    let critic = h["qa"]["critic"].as_object().map(|c| QaCritic {
        rev: c["rev"].as_str().unwrap().into(),
        blockers: c["blockers"].as_f64().unwrap(),
        majors: c["majors"].as_f64().unwrap(),
        at: c["at"].as_f64().unwrap(),
        summary: c["summary"].as_str().unwrap().into(),
        rounds: c.get("rounds").and_then(Value::as_f64),
    });
    let header = BoardHeader {
        id: h["id"].as_str().unwrap().into(),
        name: h["name"].as_str().unwrap().into(),
        page: h["page"].as_str().unwrap().into(),
        screen: opt_str(&h["screen"]),
        qa: h["qa"].is_object().then(|| {
            let mut qa = BoardQa::default();
            qa.critic = critic;
            qa
        }),
        ..BoardHeader::default()
    };
    let nodes = v["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| {
            let mut node = Node::new("n", NodeType::Frame, "n");
            node.w = n["w"].as_f64();
            node
        })
        .collect();
    Board { header, nodes }
}

fn doc_value(doc: &CanvasDocument, ids: &[String]) -> Value {
    json!({
        "ids": ids,
        "pages": doc.index.pages.iter().map(|p| json!({ "id": p.id, "name": p.name, "dir": p.dir })).collect::<Vec<_>>(),
        "components": Value::Object(doc.components.clone()),
        "boards": doc.boards.iter().filter(|b| ids.contains(&b.header.id)).map(|b| json!({
            "nodes": sorted(&b.nodes.iter().map(node_value).collect()),
            "text": format::serialize_board(b),
        })).collect::<Vec<_>>(),
    })
}

/// The header is inside `text`.
fn doc_expected(v: &Value) -> Value {
    let mut v = v.clone();
    for b in v["boards"].as_array_mut().unwrap() {
        *b = json!({ "nodes": sorted(&b["nodes"]), "text": b["text"] });
    }
    v
}

#[test]
fn scenes() {
    run("scenes");
}
#[test]
fn macros() {
    run("macros");
}
#[test]
fn random() {
    run("random");
}
#[test]
fn random_compact() {
    run("random-compact");
}
#[test]
fn fields() {
    run("fields");
}
#[test]
fn patch() {
    run("patch");
}
#[test]
fn rekit() {
    run("rekit");
}
#[test]
fn tokens() {
    run("tokens");
}
#[test]
fn boards() {
    run("boards");
}
#[test]
fn kit_and_skill() {
    run("kit");
}
#[test]
fn plans() {
    run("plan");
}
