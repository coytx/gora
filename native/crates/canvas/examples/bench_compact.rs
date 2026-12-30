//! Times `compact`, `kit` and `plan` on the inputs of `tests/golden/bench_compact.ts`: median of 5 runs after 2 warm-ups.
use gora_canvas::brand_bridge::CanvasScales;
use gora_canvas::compact::*;
use gora_canvas::kit::{self, KitHook, UserComponent};
use gora_canvas::{Board, Node, NodeType, format, plan};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Instant;

type Kid = (String, String, String, String);

struct Comps(Arc<Vec<(String, String, Vec<Kid>)>>);

impl kit::CompLookup for Comps {
    fn find(&self, name: &str) -> Option<UserComponent> {
        let lower = name.to_lowercase();
        let c = self.0.iter().find(|c| c.0 == name).or_else(|| self.0.iter().find(|c| c.1.to_lowercase() == lower))?;
        let mut kids = indexmap::IndexMap::new();
        for (n, id, kind, _) in &c.2 {
            kids.entry(n.clone()).or_insert_with(|| (id.clone(), NodeType::from_str(kind).unwrap_or(NodeType::Frame)));
        }
        Some(UserComponent { id: c.0.clone(), name: c.1.clone(), kids })
    }
}

impl kit::CompNames for Comps {
    fn name_of(&self, id: &str) -> Option<String> {
        self.0.iter().find(|c| c.0 == id).map(|c| c.1.clone())
    }
    fn child_name(&self, component: &str, child: &str) -> Option<String> {
        self.0.iter().find(|c| c.0 == component)?.2.iter().find(|k| k.1 == child).map(|k| k.3.clone())
    }
}

struct Data {
    comps: Arc<Vec<(String, String, Vec<Kid>)>>,
    boards: Vec<(String, Option<String>, Option<String>)>,
    vars: Vec<String>,
    scales: CanvasScales,
}

struct Ctx<'a> {
    data: &'a Data,
    hook: KitHook<Comps>,
    names: Comps,
    used: HashSet<String>,
    counters: HashMap<String, u64>,
    lossless: bool,
}

impl<'a> Ctx<'a> {
    fn new(data: &'a Data, lossless: bool) -> Self {
        Ctx { data, hook: KitHook(Comps(data.comps.clone())), names: Comps(data.comps.clone()), used: HashSet::new(), counters: HashMap::new(), lossless }
    }
}

impl SceneRefs for Ctx<'_> {
    fn board_ref(&self, r: &str) -> Option<BoardRef> {
        self.data
            .boards
            .iter()
            .find(|b| b.1.as_deref().is_some_and(|s| !s.is_empty() && s == r) || b.0 == r || r.strip_prefix('#') == Some(&b.0) || b.2.as_deref() == Some(r))
            .map(|b| BoardRef { id: b.0.clone(), screen: b.1.clone() })
    }
    fn board_ref_of(&self, id: &str) -> Option<String> {
        self.data.boards.iter().find(|b| b.0 == id).map(|b| b.1.clone().unwrap_or_else(|| format!("board:{}", b.0)))
    }
    fn comp_hook(&self) -> Option<&dyn CompHook> {
        Some(&self.hook)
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
        while !self.used.insert(r.clone()) {
            r = format!("{id}-{k}");
            k += 1;
        }
        r
    }
    fn scales(&self) -> Option<&CanvasScales> {
        Some(&self.data.scales)
    }
    fn vars(&self) -> Option<&[String]> {
        Some(&self.data.vars)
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

fn walk(dir: &std::path::Path, out: &mut Vec<String>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = e.path();
        if path.is_dir() {
            walk(&path, out);
        } else if path.extension().is_some_and(|x| x == "jsonl") {
            out.push(path.to_string_lossy().into_owned());
        }
    }
}

fn bench(what: &str, mut f: impl FnMut() -> usize) {
    let mut times = Vec::new();
    for i in 0..7 {
        let t = Instant::now();
        std::hint::black_box(f());
        if i >= 2 {
            times.push(t.elapsed().as_secs_f64() * 1000.0);
        }
    }
    times.sort_by(f64::total_cmp);
    println!("{what}\t{:.2}", times[2]);
}

fn main() {
    let mut files = Vec::new();
    walk("/data/sample-design".as_ref(), &mut files);
    files.sort();
    let boards: Vec<Board> = files.iter().filter_map(|f| format::parse_board(&std::fs::read_to_string(f).ok()?).board).collect();
    let spec: Value = serde_json::from_str(&std::fs::read_to_string("/golden/canvas-compact/sample-spec.json").expect("sample-spec.json of the dump")).expect("json");
    let text = |v: &Value| v.as_str().unwrap_or("").to_string();
    let list = |v: &Value| v.as_array().cloned().unwrap_or_default();
    let data = Data {
        comps: Arc::new(list(&spec["comps"]).iter().map(|c| (text(&c["id"]), text(&c["name"]), list(&c["kids"]).iter().map(|k| (text(&k[0]), text(&k[1]), text(&k[2]), text(&k[3]))).collect())).collect()),
        boards: list(&spec["boards"]).iter().map(|b| (text(&b["id"]), b["screen"].as_str().map(str::to_string), b["name"].as_str().map(str::to_string))).collect(),
        vars: list(&spec["vars"]).iter().map(&text).collect(),
        scales: CanvasScales::default(),
    };
    let (lossy, lossless) = (Ctx::new(&data, false), Ctx::new(&data, true));
    let texts: Vec<String> = boards.iter().map(|b| compact_tree(&b.nodes, &lossless, None)).collect();
    let mut scenes: Vec<&str> = kit::KIT_SHOWCASE.iter().map(|s| s.2).collect();
    scenes.extend([plan::skill::CANVAS_SKILL_EXAMPLE, plan::skill::CANVAS_PAGE_EXAMPLE]);
    let expand = |s: &str| expand_scene(s, &mut Ctx::new(&data, true), ExpandOptions::default()).nodes;
    println!("# boards {}, nodes {}, text bytes {}, scenes {}", boards.len(), boards.iter().map(|b| b.nodes.len()).sum::<usize>(), texts.iter().map(String::len).sum::<usize>(), scenes.len());
    bench("expand showcase+examples x20", || (0..20).map(|_| scenes.iter().map(|s| expand(s).len()).sum::<usize>()).sum());
    bench("expand real boards' text", || texts.iter().map(|t| expand(t).len()).sum());
    bench("compactTree lossy, real boards", || boards.iter().map(|b| compact_tree(&b.nodes, &lossy, None).len()).sum());
    bench("compactTree lossless, real boards", || boards.iter().map(|b| compact_tree(&b.nodes, &lossless, None).len()).sum());
    let props = Props::Text("w=fill fill=$surface r=m t=title gap=8 go=back".into());
    bench("expandPatch, every real node", || boards.iter().flat_map(|b| &b.nodes).map(|n| expand_patch(n, &props, &lossless, None).patch.len()).sum());
    let kitted: Vec<Vec<Node>> = scenes.iter().map(|s| expand(s)).collect();
    let edits = [("label".to_string(), "Новое".to_string())];
    bench("reKit every kit element of the scenes", || {
        kitted
            .iter()
            .map(|nodes| {
                nodes
                    .iter()
                    .filter(|x| x.gora.as_ref().is_some_and(|g| g.kit.is_some()))
                    .map(|x| re_kit(nodes, &x.id, &edits, &mut Ctx::new(&data, true), None).map_or(0, |r| r.nodes.len()))
                    .sum::<usize>()
            })
            .sum()
    });
    bench("kitShowcaseBoards x20", || (0..20).map(|_| kit::kit_showcase_boards().map_or(0, |b| b.len())).sum());
    let good = json!({
        "kind": "tool", "promise": "Everything about your stock in one place",
        "people": [{ "who": "owner of a shop", "from": "a link from a friend", "question": "what is left", "fear": "it is hard", "back": "the morning report" }, { "who": "seller", "from": "the owner asked", "question": "where is this", "fear": "I will break it", "back": "every sale" }],
        "places": ["Stock"],
        "screens": (0..400).map(|i| json!({ "screen": format!("screen:web/s{i}"), "name": format!("Screen {i} · phone"), "seconds5": "what is left and what ran out", "action": "open the list", "blocks": [{ "name": "stock", "why": "the owner sees what is left at once" }], "cut": ["charts: in Sales"] })).collect::<Vec<_>>(),
    });
    let plan_text = plan::merge_plan(&good, None).0.to_value().to_string();
    bench("parsePlan of 400 screens x20", || (0..20).map(|_| plan::parse_plan(Some(&plan_text)).map_or(0, |p| p.screens.len())).sum());
}
