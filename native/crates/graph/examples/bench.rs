//! Times the builders on the biggest inputs of the golden dump (`cargo run --release --example bench`), next to the
//! script that times the TypeScript on the same ones. Two figures each: the work on parsed input, and the JSON entry.
use std::hint::black_box;
use std::io::BufRead;
use std::time::Instant;

use gora_graph::Collation;
use gora_graph::model::{er, filter, map};
use gora_graph::{api, flow, grid, layout, route, sequence};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

#[derive(Deserialize)]
struct Case {
    op: String,
    name: String,
    input: String,
}

/// Median over five batches, after warming up.
fn time(mut once: impl FnMut()) -> f64 {
    let warm = Instant::now();
    let mut n = 0u32;
    while warm.elapsed().as_millis() < 400 {
        once();
        n += 1;
    }
    let batch = (n / 4).max(1);
    let mut times: Vec<f64> = (0..5)
        .map(|_| {
            let start = Instant::now();
            for _ in 0..batch {
                once();
            }
            start.elapsed().as_secs_f64() * 1000.0 / f64::from(batch)
        })
        .collect();
    times.sort_by(f64::total_cmp);
    times[2]
}

fn field<T: DeserializeOwned>(input: &Value, name: &str) -> T {
    T::deserialize(&input[name]).unwrap_or_else(|e| panic!("{name}: {e}"))
}

fn core(op: &str, i: &Value) -> f64 {
    match op {
        "build_map_graph" | "initial_expanded" => {
            let wire: Option<map::MapWire> = field(i, "map");
            let items: Vec<gora_graph::model::Item> = field(i, "items");
            let units: Option<Vec<gora_graph::model::units::Unit>> = field(i, "units");
            let via_modules: Option<bool> = field(i, "viaModules");
            let opts = map::MapOptions { via_modules: via_modules == Some(true), units: units.as_deref().unwrap_or_default() };
            if op == "initial_expanded" {
                time(|| drop(black_box(map::initial_expanded(wire.as_ref(), &items, opts))))
            } else {
                let expanded = field::<Vec<String>>(i, "expanded").into_iter().collect();
                time(|| drop(black_box(map::build_map_graph(wire.as_ref(), &items, &expanded, opts))))
            }
        }
        "map_bundle_edges" => {
            let graph: map::MapGraph = field(i, "graph");
            time(|| drop(black_box(map::map_bundle_edges(&graph))))
        }
        "map_grid_spec" => {
            let graph: map::MapGraph = field(i, "graph");
            let collation = Collation::new(Some("en-US")).expect("locale");
            time(|| drop(black_box(map::map_grid_spec(&graph, (210.0, 46.0), &collation))))
        }
        "layout_grid" => {
            let nodes: Vec<grid::GridNode> = field(i, "nodes");
            let (w, h) = (field(i, "width"), field(i, "height"));
            time(|| drop(black_box(grid::layout_grid(&nodes, w, h))))
        }
        "route_around" => {
            let rects = field::<Vec<(String, gora_graph::geom::Rect)>>(i, "rects").into_iter().collect();
            let containers = field::<Vec<String>>(i, "containers").into_iter().collect();
            let requests: Vec<route::RouteRequest> = field(i, "requests");
            let options = field(i, "options");
            time(|| drop(black_box(route::route_around(&rects, &containers, &requests, options))))
        }
        "layout_structure" => {
            let nodes: Vec<gora_graph::geom::SpecNode> = field(i, "nodes");
            let edges: Vec<gora_graph::geom::SpecEdge> = field(i, "edges");
            let aspect = field(i, "aspect");
            time(|| drop(black_box(layout::layout_structure(&nodes, &edges, aspect))))
        }
        "build_er_model" => {
            let items: Vec<gora_graph::model::Item> = field(i, "items");
            let search: String = field(i, "search");
            time(|| drop(black_box(er::build_er_model(&items, &search))))
        }
        "group_tables" => {
            let model: er::ErModel = field(i, "model");
            let items: Vec<gora_graph::model::Item> = field(i, "items");
            let labels = field(i, "labels");
            let collation = Collation::new(Some("en-US")).expect("locale");
            time(|| drop(black_box(er::group_tables(&model, &items, &labels, &collation))))
        }
        "apply_filters" => {
            let items: Vec<gora_graph::model::Item> = field(i, "items");
            let state: filter::FilterState = field(i, "state");
            time(|| drop(black_box(filter::apply_filters(&items, &state))))
        }
        "group_by_resource" => {
            let items: Vec<gora_graph::model::Item> = field(i, "items");
            let other: String = field(i, "otherLabel");
            time(|| drop(black_box(filter::group_by_resource(&items, &other))))
        }
        "flow_layout" => {
            let steps: Vec<flow::Step> = field(i, "steps");
            let strings: flow::Templates = field(i, "strings");
            let opts = flow::FlowOptions::default();
            time(|| drop(black_box(flow::layout_flow(&steps, &strings, &opts))))
        }
        "sequence_layout" => {
            let actors: Vec<sequence::Actor> = field(i, "actors");
            let items: Vec<sequence::SeqItem> = field(i, "items");
            let width = field(i, "width");
            time(|| drop(black_box(sequence::layout_sequence(&actors, &items, width))))
        }
        _ => f64::NAN,
    }
}

const RUNS: [(&str, &str); 15] = [
    ("build_map_graph", "sample/"),
    ("initial_expanded", "sample/"),
    ("map_bundle_edges", "sample/"),
    ("map_grid_spec", "sample/"),
    ("layout_grid", "sample/"),
    ("route_around", "sample/"),
    ("layout_structure", "sample/"),
    ("layout_structure", "large120@1.4"),
    ("layout_structure", "shop3@1.6"),
    ("build_er_model", "sample/0"),
    ("group_tables", "sample"),
    ("apply_filters", "sample/0"),
    ("group_by_resource", "sample"),
    ("flow_layout", "sample-"),
    ("sequence_layout", "sample-"),
];

fn main() {
    let mut cases: Vec<Case> = Vec::new();
    for part in ["a", "b"] {
        let Ok(file) = std::fs::File::open(format!("/golden/canvas-ui/cases-{part}.jsonl")) else {
            println!("no golden dump");
            return;
        };
        for line in std::io::BufReader::new(file).lines() {
            cases.push(serde_json::from_str(&line.expect("line")).expect("case"));
        }
    }
    for (op, prefix) in RUNS {
        // the longest input of that name; the first of equals, like the stable sort of the script
        let found = cases
            .iter()
            .filter(|c| c.op == op && c.name.starts_with(prefix))
            .rev()
            .max_by_key(|c| gora_jsval::js_len(&c.input));
        let Some(case) = found else {
            println!("BENCH {op} {prefix} none");
            continue;
        };
        let input: Value = serde_json::from_str(&case.input).expect("input");
        let work = core(op, &input);
        let json = time(|| drop(black_box(api::call(op, &case.input))));
        let count = |key: &str| input[key].as_array().or_else(|| input["graph"][key].as_array()).map(Vec::len);
        let sizes: Vec<String> = ["items", "nodes", "edges", "requests", "rects", "steps", "actors"]
            .iter()
            .filter_map(|k| count(k).map(|n| format!("{k}={n}")))
            .collect();
        println!("BENCH {op} {} ms={work:.3e} json_ms={json:.3e} {}", case.name, sizes.join(" "));
    }
}
