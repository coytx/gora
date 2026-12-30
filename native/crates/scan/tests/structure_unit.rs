//! Cases ported from `merge.test.ts`, `processes-auto.test.ts`, `scanner-gaps.test.ts` and the rate limiter.
use gora_scan::structure::gaps::mask::{mask_secrets, normalize_signature, pattern_id, strip_signature};
use gora_scan::structure::gaps::source::language_of;
use gora_scan::structure::gaps::upstream::RateLimiter;
use gora_scan::structure::merge::{MergeInput, merge_structure};
use gora_scan::structure::processes::auto_processes;
use gora_scan::structure::refs::{is_static_file_route, resource_labels};
use gora_scan::structure::view::{ProjectState, Stored};
use serde_json::{Map, Value, json};

const NOW: f64 = 1_800_000_000_000.0;
type Obj = Map<String, Value>;

fn obj(v: Value) -> Obj {
    v.as_object().cloned().expect("object")
}

fn planned(key: &str, kind: &str, name: &str, extra: Value) -> Value {
    let mut n = json!({"key": key, "kind": kind, "name": name, "summary": "", "rev": 1, "createdAt": 1, "updatedAt": 1});
    n.as_object_mut().expect("node").extend(obj(extra));
    n
}

fn code(key: &str, kind: &str, name: &str, extra: Value) -> Value {
    let mut i = json!({"key": key, "kind": kind, "name": name, "evidence": [{"file": "src/a.ts", "line": 1}], "confidence": "exact", "origin": "extractor"});
    i.as_object_mut().expect("item").extend(obj(extra));
    i
}

fn plan(nodes: Vec<Value>) -> Obj {
    obj(json!({"v": 1, "rev": 1, "approvedRev": null, "approvedAt": null, "nodes": nodes, "links": [], "updatedAt": NOW}))
}

fn snap(items: Vec<Value>, source: &str) -> Obj {
    obj(json!({"v": 1, "source": source, "root": "/p", "extractedAt": NOW, "durationMs": 5, "filesScanned": 3, "stacks": ["hono"], "truncated": false, "warnings": [], "items": items}))
}

fn merge(plan: Option<&Obj>, main: Option<&Obj>, overlays: Vec<&Obj>, claimed: &[&str]) -> Obj {
    let claims = obj(json!({"v": 1, "claims": claimed.iter().map(|k| json!({"key": k, "chatId": "c1", "at": NOW})).collect::<Vec<_>>()}));
    merge_structure(&MergeInput { plan, main, overlays, reported: None, claims: Some(&claims), groups: None, now: NOW })
}

fn item<'a>(view: &'a Obj, key: &str) -> Option<&'a Value> {
    view["items"].as_array()?.iter().find(|i| i["key"] == key)
}

fn status(view: &Obj, key: &str) -> String {
    item(view, key).map_or_else(String::new, |i| i["status"].as_str().unwrap_or("").to_owned())
}

#[test]
fn node_statuses() {
    let orders = "table:orders";
    let p = plan(vec![planned(orders, "table", "orders", json!({}))]);
    let v = merge(Some(&p), None, vec![], &[]);
    let it = item(&v, orders).expect("orders");
    assert_eq!((&it["status"], &it["planned"], &it["inCode"], &it["likely"]), (&json!("draft"), &json!(true), &json!(false), &json!(false)));
    assert_eq!(status(&merge(Some(&p), None, vec![], &[orders]), orders), "in_work");
    let (main, overlay) = (snap(vec![], "main"), snap(vec![code(orders, "table", "orders", json!({}))], "wt:c1"));
    assert_eq!(status(&merge(Some(&p), Some(&main), vec![&overlay], &[]), orders), "in_work");
    assert!(item(&merge(None, Some(&main), vec![&overlay], &[]), orders).is_none());
}

#[test]
fn column_differences() {
    let case = |planned_type: &str, code_type: &str| {
        let p = plan(vec![planned("table:orders", "table", "orders", json!({"details": {"columns": [{"name": "number", "type": planned_type}]}}))]);
        let main = snap(vec![code("table:orders", "table", "orders", json!({"details": {"columns": [{"name": "number", "type": code_type}]}}))], "main");
        status(&merge(Some(&p), Some(&main), vec![], &[]), "table:orders")
    };
    assert_eq!(case("text", "integer"), "diverged");
    assert_eq!(case("varchar", "text"), "live");
    assert_eq!(case("bigint", "integer"), "live");
    assert_eq!(case("unknown", "integer"), "live");
}

#[test]
fn suffix_matching() {
    let get = "endpoint:GET /orders";
    let p = plan(vec![planned(get, "endpoint", "x", json!({"method": "GET", "path": "/orders"}))]);
    let ep = |path: &str| code(&format!("endpoint:GET {path}"), "endpoint", "x", json!({"method": "GET", "path": path}));
    let one = merge(Some(&p), Some(&snap(vec![ep("/api/v1/orders")], "main")), vec![], &[]);
    let items = one["items"].as_array().expect("items");
    assert_eq!(items.len(), 1);
    assert_eq!((&items[0]["status"], &items[0]["path"]), (&json!("live"), &json!("/api/v1/orders")));
    let two = merge(Some(&p), Some(&snap(vec![ep("/api/v1/orders"), ep("/v2/orders")], "main")), vec![], &[]);
    assert_eq!(two["items"].as_array().expect("items").len(), 3);
    assert_eq!(status(&two, get), "draft");
}

#[test]
fn labels_and_static_files() {
    let labels = resource_labels(["api/admin", "v2/admin"]);
    assert_eq!((labels["api/admin"].as_str(), labels["v2/admin"].as_str()), ("api / admin", "v2 / admin"));
    for path in ["/favicon.ico", "/img/logo.png", "/x/manifest.webmanifest", "/static/anything", "/assets/app", "/robots.txt", "/a/b.JS", "/favicon"] {
        assert!(is_static_file_route(Some("GET"), Some(path)), "{path}");
    }
    for path in ["/", "/api/users", "/orders/{}", "/report.pdf.html"] {
        assert!(!is_static_file_route(Some("GET"), Some(path)), "{path}");
    }
    assert!(!is_static_file_route(Some("POST"), Some("/upload/a.png")));
}

#[test]
fn processes_of_a_split_backend() {
    let ep = |path: &str, resource: &str, line: u32| {
        obj(json!({"key": format!("endpoint:GET {path}"), "kind": "endpoint", "method": "GET", "path": path, "name": path, "resource": resource, "evidence": [{"file": "app.py", "line": line}]}))
    };
    let items = [
        ep("/api/admin/a", "api/admin", 1),
        ep("/api/auth/a", "api/auth", 2),
        ep("/api/p2p/a", "api/p2p", 3),
        ep("/api/health", "api", 4),
        ep("/login", "login", 5),
        ep("/favicon.ico", "favicon.ico", 6),
    ];
    let refs: Vec<&Obj> = items.iter().collect();
    let t = |key: &str, _: &[(&str, u64)]| if key == "structure.logic.siteFiles" { "Site files".to_owned() } else { key.to_owned() };
    let list = auto_processes(&refs, &t);
    let mut names: Vec<&str> = list.iter().map(|p| p.name.as_str()).collect();
    names.sort_unstable();
    assert_eq!(names, ["Admin", "Api", "Auth", "Login", "P2p", "Site files"]);
    assert!(list.iter().any(|p| p.id == "auto-api-admin"));
}

#[test]
fn signatures_and_masking() {
    assert_eq!(normalize_signature("@admin_bp.route(\"/api/x\", methods=[\"GET\"])"), "@<var>.route(\"…\", methods=[\"…\"])");
    assert_eq!(normalize_signature("  router.get('/users/:id',   handler, 30)  "), "<var>.get(\"…\", handler, 0)");
    assert_eq!(normalize_signature("r.HandleFunc(`/a/b`, h).Methods(\"GET\")"), "<var>.HandleFunc(\"…\", h).Methods(\"…\")");
    let once = normalize_signature("app.post(\"/x/y\", token=\"abcdefabcdefabcdefabcdefabcdef12345\", 42)");
    assert_eq!(strip_signature(&once), once);
    assert!(!once.contains("abcdef") && !once.contains("42"));
    let a = normalize_signature("@app.route(\"/a\", methods=[\"GET\"])");
    assert_eq!(a, normalize_signature("@blueprint.route('/b/c', methods=['POST'])"));
    assert_eq!(pattern_id("python", "endpoint", &a).len(), 16);
    assert_eq!(mask_secrets("postgres://admin:hunter2@db:5432/x", "***"), "postgres://***@db:5432/x");
    assert_eq!(mask_secrets("connect(password=\"hunter2\", host=\"h\")", "***"), "connect(password=***, host=\"h\")");
    assert_eq!(mask_secrets("api_key: 'sk-live-123'", "***"), "api_key: ***");
    assert_eq!(mask_secrets("deadbeefdeadbeefdeadbeefdeadbeef00", "***"), "***");
    let plain = "const veryLongButPlainIdentifierNameWithoutDigits = 1";
    assert_eq!(mask_secrets(plain, "***"), plain);
    assert_eq!(language_of("a/b.TSX"), "typescript");
    assert_eq!(language_of(".env"), "other");
}

#[test]
fn rate_limit_window() {
    let mut r = RateLimiter::new(2, 1000.0);
    assert!(r.take("a", 0.0) && r.take("a", 10.0));
    assert!(!r.take("a", 20.0));
    assert_eq!(r.retry_after("a", 20.0), 1.0);
    assert!(r.take("b", 20.0));
    assert!(r.take("a", 1000.0));
}

#[test]
fn hostile_stored_values_read_as_absent() {
    let deep = "[".repeat(200_000);
    for raw in ["", "{", "null", "1e999", "\"\\ud800\"", "{\"v\":1}", deep.as_str()] {
        let stored = Stored {
            source: "main",
            mode: Some("{\"enabled\":true}"),
            plan: Some(raw),
            snapshot: Some(raw),
            logic: Some(raw),
            code_index: Some(raw),
            reported: Some(raw),
            claims: Some(raw),
            groups: Some(raw),
            notes: Some(raw),
            processes: Some(raw),
            ..Stored::default()
        };
        let state = ProjectState::parse(&stored);
        let view = state.view(NOW, &|_| true);
        assert!(view["items"].as_array().is_some_and(Vec::is_empty));
        state.flow_view(&view, "GET /x", NOW);
        state.map(&view);
        assert!(state.process_views(&view, true, NOW, &gora_scan::structure::i18n::KeyTranslate).is_empty());
    }
}
