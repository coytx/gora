//! The important cases of the TypeScript unit tests, and input that no honest caller sends. These run without the
//! golden dump.
use gora_graph::api;
use serde_json::{Value, json};

fn call(op: &str, input: Value) -> Value {
    let out = api::call(op, &input.to_string()).unwrap_or_else(|e| panic!("{op}: {e}"));
    serde_json::from_str(&out).expect("builders write JSON")
}

fn card(id: &str) -> Value {
    json!({ "id": id, "w": 210, "h": 46 })
}

#[test]
fn a_layout_has_no_overlaps_and_every_line() {
    let nodes = json!([card("app"), { "id": "g", "w": 210, "h": 46, "children": [card("a"), card("b")] }, card("t"), card("lone")]);
    let edges = json!([
        { "id": "1", "from": "app", "to": "a", "label": { "w": 60, "h": 18, "text": "calls" } },
        { "id": "2", "from": "a", "to": "t" },
        { "id": "3", "from": "b", "to": "t" },
    ]);
    let result = call("layout_structure", json!({ "nodes": nodes, "edges": edges, "aspect": 1.4 }));
    assert_eq!(result["edges"].as_array().map(Vec::len), Some(3));
    let issues = call("check_layout", json!({ "nodes": nodes, "edges": edges, "result": result }));
    for (name, found) in issues.as_object().expect("issues").iter().filter(|(name, _)| *name != "bbox") {
        assert_eq!(found.as_array().map(Vec::len), Some(0), "{name}: {found}");
    }
}

#[test]
fn a_guard_is_a_diamond_with_a_pill_and_deeper_calls_stay_shut() {
    let steps = json!([
        { "id": "c1", "kind": "call", "fn": "submit", "steps": [
            { "id": "g1", "kind": "branch", "cond": "x", "then": [], "exit": { "status": 409, "message": "no" } },
            { "id": "c2", "kind": "call", "fn": "charge", "steps": [{ "id": "x1", "kind": "external", "service": "service:pay" }] },
        ] },
    ]);
    let layout = call("flow_layout", json!({ "steps": steps, "strings": {} }));
    let nodes = layout["nodes"].as_array().expect("nodes");
    let of = |id: &str| nodes.iter().find(|n| n["stepId"] == id);
    assert_eq!(of("g1").expect("guard")["shape"], "diamond");
    assert!(of("x1").is_none());
    assert_eq!(of("c2").expect("call")["collapsible"], json!({ "expanded": false, "children": 1 }));
    assert_eq!(layout["pills"][0]["text"], "409 · no");
    let open = call("flow_layout", json!({ "steps": steps, "strings": {}, "expanded": ["c2"] }));
    assert!(open["nodes"].as_array().expect("nodes").iter().any(|n| n["stepId"] == "x1"));
}

#[test]
fn an_error_return_inside_an_alt_is_an_exit_and_a_2xx_is_not() {
    let actors = json!([{ "id": "c", "kind": "client", "label": "C" }, { "id": "api", "kind": "api", "label": "API" }]);
    let msg = |id: &str, label: &str| json!({ "t": "msg", "id": id, "from": "api", "to": "c", "kind": "return", "label": label });
    let items = json!([{ "t": "frag", "id": "f", "kind": "alt", "cond": "none", "items": [msg("e", "409 gone")] }, msg("ok", "201")]);
    let layout = call("sequence_layout", json!({ "actors": actors, "items": items, "width": 900 }));
    assert_eq!(layout["rows"][0]["type"], "exit");
    assert_eq!(layout["rows"][1]["type"], "msg");
    assert_eq!(layout["rows"][1]["dashed"], true);
}

fn endpoint(i: usize, resource: &str) -> Value {
    let path = format!("/{resource}/{i}");
    json!({ "key": format!("endpoint:GET {path}"), "kind": "endpoint", "name": format!("GET {path}"), "method": "GET", "path": path, "resource": resource, "status": "live", "summary": "", "details": {} })
}

#[test]
fn a_large_map_starts_folded() {
    let mut items: Vec<Value> = (0..450).map(|i| endpoint(i, &format!("res{}", i % 40))).collect();
    let edges: Vec<Value> = (0..450)
        .map(|i| json!({ "from": items[i]["key"], "to": format!("table:t{}", i * 7 % 80), "relation": "reads", "count": 1 }))
        .collect();
    let mut nodes: Vec<Value> = items.iter().map(|i| json!({ "key": i["key"], "kind": "endpoint", "label": i["name"] })).collect();
    for t in 0..80 {
        let key = format!("table:t{t}");
        items.push(json!({ "key": key, "kind": "table", "name": format!("t{t}"), "status": "live", "summary": "" }));
        nodes.push(json!({ "key": key, "kind": "table", "label": format!("t{t}") }));
    }
    let map = json!({ "nodes": nodes, "edges": edges });
    assert_eq!(call("initial_expanded", json!({ "map": map, "items": items })), json!([]));
    let graph = call("build_map_graph", json!({ "map": map, "items": items, "expanded": [] }));
    assert_eq!(graph["large"], true);
    assert_eq!(graph["nodes"].as_array().map(Vec::len), Some(41));
    let count: f64 = graph["edges"].as_array().expect("edges").iter().filter_map(|e| e["count"].as_f64()).sum();
    assert_eq!(count, 450.0);
}

#[test]
fn tables_and_their_foreign_keys() {
    let items = json!([
        { "key": "table:users", "kind": "table", "name": "users", "status": "live", "summary": "People", "details": { "columns": [{ "name": "id", "type": "int", "primaryKey": true }] } },
        { "key": "table:orders", "kind": "table", "name": "orders", "status": "draft", "summary": "", "details": {
            "columns": [{ "name": "user_id", "type": "int", "ref": "users.id" }],
            "relations": [{ "kind": "fk", "to": "users", "via": "user_id" }, { "kind": "many", "to": "items" }],
        } },
    ]);
    let model = call("build_er_model", json!({ "items": items }));
    assert_eq!(model["tables"].as_array().map(Vec::len), Some(3));
    assert_eq!(model["tables"][2]["missing"], true);
    let ids: Vec<&str> = model["edges"].as_array().expect("edges").iter().filter_map(|e| e["id"].as_str()).collect();
    assert_eq!(ids, ["table:orders>table:users>user_id", "table:orders>table:items>"]);
}

#[test]
fn saved_filters_of_the_first_stage_are_read() {
    let state = call("parse_filter_state", json!({ "raw": r#"{"statuses":{"live":false,"draft":false}}"# }));
    assert_eq!(state["ownerStatuses"], json!(["planned", "attention"]));
    assert_eq!(call("parse_view_mode", json!({ "current": "branches", "legacy": "map" })), Value::Null);
    assert_eq!(call("parse_view_mode", json!({ "legacy": "data" })), "data");
    assert_eq!(call("parse_filter_state", json!({ "raw": "{" }))["groupByResource"], true);
}

#[test]
fn folded_groups_take_the_lines_of_their_members() {
    let model = json!({
        "nodes": [{ "id": "a", "group": "g" }, { "id": "b", "group": "g" }, { "id": "c" }],
        "groups": [{ "id": "g", "collapsed": false }],
        "edges": [{ "from": "a", "to": "c", "label": "x" }, { "from": "b", "to": "c", "label": "y" }, { "from": "a", "to": "b" }],
    });
    let folded = call("fold_canvas", json!({ "model": model, "open": [] }));
    assert_eq!(folded["edges"], json!([{ "from": "g", "to": "c", "id": "g>c", "weak": false, "count": 2 }]));
}

/// Deterministic noise for the inputs below.
struct Rng(u64);
impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
    fn number(&mut self) -> f64 {
        [0.0, -1.0, -500.0, 0.3, 46.0, 210.0, 1e6, 1e17, 1e300, -1e300][self.below(10)]
    }
    fn id(&mut self) -> String {
        format!("n{}", self.below(6))
    }
}

#[test]
fn hostile_numbers_and_references_end_without_a_panic() {
    let mut rng = Rng(0x9e3779b97f4a7c15);
    for _ in 0..600 {
        let n = 1 + rng.below(7);
        let spec: Vec<Value> = (0..n)
            .map(|_| {
                let kids: Vec<Value> = (0..rng.below(3)).map(|_| json!({ "id": rng.id(), "w": rng.number(), "h": rng.number(), "band": rng.number() })).collect();
                json!({ "id": rng.id(), "w": rng.number(), "h": rng.number(), "band": rng.number(), "children": kids })
            })
            .collect();
        let edges: Vec<Value> = (0..rng.below(9))
            .map(|i| json!({ "id": format!("e{}", i / 2), "from": rng.id(), "to": rng.id(), "label": { "w": rng.number(), "h": rng.number() }, "relations": ["calls"], "count": rng.number(), "planned": false, "likely": true }))
            .collect();
        let graph: Vec<Value> = (0..n)
            .map(|_| {
                let kind = ["leaf", "group", "unit"][rng.below(3)];
                json!({ "id": rng.id(), "type": kind, "parent": rng.id(), "children": [rng.id(), rng.id()] })
            })
            .collect();
        let rects: Vec<Value> = (0..n)
            .map(|_| json!([rng.id(), { "x": rng.number(), "y": rng.number(), "w": rng.number(), "h": rng.number() }]))
            .collect();
        let aspect = rng.number();
        let inputs = [
            ("layout_structure", json!({ "nodes": spec, "edges": edges, "aspect": aspect })),
            ("layout_grid", json!({ "nodes": spec, "width": rng.number(), "height": rng.number() })),
            ("route_around", json!({ "rects": rects, "containers": [rng.id()], "requests": edges, "options": { "streetX": rng.number() } })),
            ("bundle_edges", json!({ "nodes": graph, "edges": edges })),
            ("lines_of", json!({ "nodes": graph, "edges": edges, "starts": [rng.id()], "max": rng.below(3) })),
            ("focus_starts", json!({ "nodes": graph, "id": rng.id() })),
            ("grid_spec_of", json!({ "nodes": graph, "placing": {}, "size": [210, 46] })),
        ];
        for (op, input) in inputs {
            // an error is an answer; a panic or a hang is not
            let _ = api::call(op, &input.to_string());
        }
    }
    for (op, _) in api::BUILDERS {
        for input in ["", "null", "[]", "{}", "{\"nodes\":1}", "\"\\ud800\""] {
            let _ = api::call(op, input);
        }
    }
    assert!(api::call("nothing", "{}").is_err());
}
