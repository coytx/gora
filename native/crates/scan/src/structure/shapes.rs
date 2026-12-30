//! The stored shapes of `shared/structure.ts`, and the loaders: anything that does not pass reads as absent.
use super::schema::{Field, Schema, array, int_, num_, opt, parse, parse_json, req, str_, text_};
use serde_json::{Map, Value};

const KINDS: &[&str] = &["endpoint", "table", "service", "queue", "link"];
const NODE_KINDS: &[&str] = &["endpoint", "table", "service", "queue"];
const RELATIONS: &[&str] = &["reads", "writes", "calls", "publishes", "consumes", "references"];
const MAP_RELATIONS: &[&str] = &["requests", "calls", "reads", "writes", "publishes", "consumes"];
pub const METHODS: &[&str] = &["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const PLACES: &[&str] = &["body", "query", "params", "header"];
const CONFIDENCE: &[&str] = &["exact", "inexact", "ai"];

const fn between(min: f64, max: f64) -> Schema {
    Schema::Int { min, max }
}

static EVIDENCE: Schema = Schema::Object(&[req("file", str_(500)), req("line", between(1.0, 10_000_000.0)), opt("symbol", text_(200))]);

static ENUM_VALUE: Schema = str_(80);
static FIELD: Schema = Schema::Object(&[
    req("name", str_(120)),
    req("type", str_(80)),
    opt("optional", Schema::Bool),
    opt("nullable", Schema::Bool),
    opt("enum", array(&ENUM_VALUE, 50)),
    opt("ref", text_(200)),
    opt("primaryKey", Schema::Bool),
    opt("unique", Schema::Bool),
    opt("note", text_(200)),
]);
static INPUT: Schema = Schema::Object(&[req("in", Schema::Enum(PLACES)), opt("schemaRef", text_(200)), opt("fields", array(&FIELD, 120)), opt("inexact", Schema::Bool)]);
static OUTPUT: Schema = Schema::Object(&[req("status", between(100.0, 599.0)), opt("schemaRef", text_(200)), opt("fields", array(&FIELD, 120))]);
static INDEX_COLUMN: Schema = str_(120);
static INDEX: Schema = Schema::Object(&[opt("name", text_(160)), req("columns", array(&INDEX_COLUMN, 20)), opt("unique", Schema::Bool)]);
static RELATION: Schema = Schema::Object(&[req("to", str_(160)), req("kind", Schema::Enum(&["one", "many", "fk"])), opt("via", text_(160))]);
static MIDDLEWARE: Schema = str_(80);

static DETAILS: Schema = Schema::Object(&[
    opt("method", Schema::Enum(METHODS)),
    opt("path", text_(300)),
    opt("middleware", array(&MIDDLEWARE, 20)),
    opt("inputs", array(&INPUT, 8)),
    opt("outputs", array(&OUTPUT, 12)),
    opt("columns", array(&FIELD, 200)),
    opt("indexes", array(&INDEX, 60)),
    opt("relations", array(&RELATION, 60)),
    opt("serviceKind", Schema::Enum(&["http", "sdk", "other"])),
    opt("host", text_(200)),
    opt("queueKind", Schema::Enum(&["queue", "topic", "event"])),
    opt("from", text_(300)),
    opt("to", text_(300)),
    opt("relation", Schema::Enum(RELATIONS)),
    opt("confidence", Schema::Num { min: 0.0, max: 1.0 }),
]);

static STACK: Schema = text_(40);
static PORT: Schema = between(1.0, 65535.0);
static DEPENDS: Schema = str_(80);
static UNIT: Schema = Schema::Object(&[
    req("key", str_(80)),
    req("name", str_(120)),
    req("dir", text_(300)),
    req("runtime", Schema::Enum(&["node", "python", "go", "rust", "java", "ruby", "php", "other"])),
    req("stacks", array(&STACK, 12)),
    req("recognised", Schema::Bool),
    opt("dynamicRoutes", Schema::Bool),
    req("source", Schema::Enum(&["root", "workspace", "compose", "procfile", "manifest", "plan"])),
    opt("ports", array(&PORT, 8)),
    opt("dependsOn", array(&DEPENDS, 20)),
]);
static UNIT_COPY: Schema = Schema::Object(&[req("name", str_(120)), req("dir", str_(300)), req("of", str_(80))]);

static PLAN_NODE: Schema = Schema::Object(&[
    req("key", str_(300)),
    req("kind", Schema::Enum(NODE_KINDS)),
    req("name", str_(160)),
    opt("method", Schema::Enum(METHODS)),
    opt("path", text_(300)),
    req("summary", text_(240)),
    opt("resource", text_(80)),
    opt("details", Schema::Ref(&DETAILS)),
    opt("boundTo", text_(300)),
    req("rev", int_()),
    req("createdAt", num_()),
    req("updatedAt", num_()),
    opt("unit", text_(80)),
]);
static PLAN_LINK: Schema = Schema::Object(&[
    req("key", str_(700)),
    req("from", str_(300)),
    req("to", str_(300)),
    req("relation", Schema::Enum(RELATIONS)),
    req("summary", text_(240)),
    req("rev", int_()),
    req("createdAt", num_()),
]);
static INT: Schema = int_();
static NUM: Schema = num_();
static PLAN: Schema = Schema::Object(&[
    req("v", Schema::One),
    req("rev", int_()),
    req("approvedRev", Schema::Nullable(&INT)),
    req("approvedAt", Schema::Nullable(&NUM)),
    req("nodes", array(&PLAN_NODE, 2000)),
    req("links", array(&PLAN_LINK, 6000)),
    req("updatedAt", num_()),
    opt("units", array(&UNIT, 40)),
]);

static CODE_ITEM: Schema = Schema::Object(&[
    req("key", str_(700)),
    req("kind", Schema::Enum(KINDS)),
    req("name", str_(160)),
    opt("method", Schema::Enum(METHODS)),
    opt("path", text_(300)),
    opt("summary", text_(240)),
    req("evidence", Schema::Array { item: &EVIDENCE, min: 1, max: 5 }),
    req("confidence", Schema::Enum(&["exact", "likely"])),
    req("origin", Schema::Enum(&["extractor", "agent"])),
    opt("details", Schema::Ref(&DETAILS)),
    opt("unit", text_(80)),
]);
static SNAPSHOT_STACK: Schema = str_(40);
static WARNING: Schema = text_(300);
static SNAPSHOT: Schema = Schema::Object(&[
    req("v", Schema::One),
    req("source", str_(120)),
    req("root", str_(1000)),
    req("extractedAt", num_()),
    req("durationMs", num_()),
    req("filesScanned", int_()),
    req("stacks", array(&SNAPSHOT_STACK, 10)),
    req("truncated", Schema::Bool),
    req("warnings", array(&WARNING, 50)),
    req("items", array(&CODE_ITEM, 4000)),
    opt("units", array(&UNIT, 40)),
    opt("copies", array(&UNIT_COPY, 60)),
    opt("seen", array(&SNAPSHOT_STACK, 40)),
]);
static REPORTED: Schema = Schema::Object(&[req("v", Schema::One), req("items", array(&CODE_ITEM, 4000)), req("updatedAt", num_())]);
static CLAIM: Schema = Schema::Object(&[req("key", str_(700)), req("chatId", str_(200)), req("at", num_()), opt("note", text_(200))]);
static CLAIMS: Schema = Schema::Object(&[req("v", Schema::One), req("claims", array(&CLAIM, 500))]);

// ---- logic ----
static EXIT: Schema = Schema::Object(&[
    req("status", Schema::Nullable(&STATUS)),
    req("errorKind", Schema::Enum(&["response", "HTTPException", "custom", "unknown"])),
    opt("code", text_(80)),
    opt("message", text_(160)),
]);
static STATUS: Schema = between(100.0, 599.0);
static STEP_EVIDENCE: Schema = Schema::Array { item: &EVIDENCE, min: 1, max: 2 };
static ARG: Schema = text_(80);
static TABLE: Schema = str_(120);
static COLUMN: Schema = str_(80);
static STEPS: Schema = array(&STEP, 150);

macro_rules! step {
    ($($f:expr),* $(,)?) => {
        &[
            req("id", str_(40)),
            req("label", str_(160)),
            req("evidence", Schema::Ref(&STEP_EVIDENCE)),
            req("confidence", Schema::Enum(CONFIDENCE)),
            opt("inLoop", Schema::Bool),
            $($f),*
        ]
    };
}
const KIND: Field = req("kind", Schema::Enum(&["input", "middleware", "db", "call", "external", "publish", "consume", "branch", "tx", "respond", "throw", "note"]));

pub static STEP: Schema = Schema::Union {
    tag: "kind",
    variants: &[
        (&["input"], step![KIND, req("place", Schema::Enum(PLACES)), opt("schemaRef", text_(200)), opt("fieldCount", int_())]),
        (&["middleware"], step![KIND, req("name", str_(120)), opt("args", array(&ARG, 10)), req("role", Schema::Enum(&["authn", "authz", "other"])), opt("exits", array(&EXIT, 10))]),
        (
            &["db"],
            step![
                KIND,
                req("op", Schema::Enum(&["select", "query", "insert", "update", "delete", "upsert", "raw"])),
                req("tables", array(&TABLE, 12)),
                opt("columns", array(&COLUMN, 40)),
                opt("where", array(&COLUMN, 6)),
                opt("joins", array(&TABLE, 12)),
                opt("raw", Schema::Bool),
            ],
        ),
        (
            &["call"],
            step![KIND, req("fn", str_(160)), req("file", str_(500)), req("line", between(1.0, f64::INFINITY)), req("steps", Schema::Ref(&STEPS)), opt("recursive", Schema::Bool), opt("truncated", Schema::Bool)],
        ),
        (
            &["external"],
            step![KIND, req("service", str_(300)), req("client", Schema::Enum(&["fetch", "axios", "sdk", "other"])), opt("httpMethod", text_(12)), opt("urlTemplate", text_(300)), req("hostKnown", Schema::Bool)],
        ),
        (&["publish", "consume"], step![KIND, req("queue", str_(300))]),
        (&["branch"], step![KIND, req("cond", text_(160)), req("then", Schema::Ref(&STEPS)), opt("else", Schema::Ref(&STEPS)), opt("exit", Schema::Ref(&EXIT))]),
        (&["tx"], step![KIND, req("steps", Schema::Ref(&STEPS))]),
        (&["respond"], step![KIND, req("statuses", array(&STATUS, 8)), opt("schemaRef", text_(200))]),
        (&["throw"], step![KIND, req("exit", Schema::Ref(&EXIT))]),
        (&["note"], step![KIND, req("text", text_(200))]),
    ],
};

static ENTRY: Schema = Schema::Union {
    tag: "kind",
    variants: &[
        (&["endpoint"], &[req("kind", Schema::Enum(&["endpoint"])), req("endpoint", str_(300))]),
        (&["consumer"], &[req("kind", Schema::Enum(&["consumer"])), req("queue", str_(300))]),
    ],
};
static OUTCOME_STATUS: Schema = int_();
static OUTCOME: Schema = Schema::Object(&[req("status", Schema::Nullable(&OUTCOME_STATUS)), opt("code", text_(80)), req("stepId", str_(40)), req("error", Schema::Bool)]);
static FLOW: Schema = Schema::Object(&[
    req("key", str_(300)),
    req("entry", Schema::Ref(&ENTRY)),
    req("steps", Schema::Ref(&STEPS)),
    req("outcomes", array(&OUTCOME, 60)),
    req("truncated", Schema::Bool),
    req("inexact", Schema::Bool),
]);
static APP: Schema = Schema::Object(&[req("key", str_(300)), req("name", str_(120)), req("dir", str_(300)), opt("framework", text_(40))]);
static CALL_EVIDENCE: Schema = str_(300);
static CLIENT_CALL: Schema = Schema::Object(&[
    req("app", str_(300)),
    req("method", Schema::Enum(METHODS)),
    req("pathShape", str_(300)),
    req("endpoint", Schema::Nullable(&CALL_EVIDENCE)),
    req("evidence", Schema::Ref(&STEP_EVIDENCE)),
]);
static MAP_NODE: Schema = Schema::Object(&[
    req("key", str_(300)),
    req("kind", Schema::Enum(&["app", "endpoint", "module", "table", "service", "queue"])),
    req("label", str_(160)),
    opt("group", text_(120)),
    opt("file", text_(500)),
]);
static MAP_EDGE: Schema = Schema::Object(&[
    req("id", str_(40)),
    req("from", str_(300)),
    req("to", str_(300)),
    req("relation", Schema::Enum(MAP_RELATIONS)),
    req("count", between(1.0, f64::INFINITY)),
    req("evidence", array(&EVIDENCE, 3)),
    req("confidence", Schema::Enum(CONFIDENCE)),
]);
static LOGIC: Schema = Schema::Object(&[
    req("v", Schema::One),
    req("source", str_(120)),
    req("extractedAt", num_()),
    req("flows", array(&FLOW, 4000)),
    req("apps", array(&APP, 12)),
    req("clientCalls", array(&CLIENT_CALL, 800)),
    req("modules", array(&MAP_NODE, 1500)),
    req("edges", array(&MAP_EDGE, 4000)),
    req("truncated", Schema::Bool),
    req("warnings", array(&WARNING, 50)),
]);

// ---- notes and processes ----
static NOTE: Schema = Schema::Object(&[req("text", str_(200)), req("at", num_())]);
static AFTER: Schema = str_(40);
fn evidence_or_planned(o: &Map<String, Value>) -> bool {
    o.get("planned").and_then(Value::as_bool) == Some(true) || o.get("evidence").and_then(Value::as_array).is_some_and(|a| !a.is_empty())
}
static EXTRA: Schema = Schema::Refined(
    &[
        req("id", str_(40)),
        req("after", Schema::Nullable(&AFTER)),
        req("kind", Schema::Enum(&["input", "db", "call", "external", "publish", "consume", "respond", "throw", "note"])),
        req("text", str_(200)),
        opt("evidence", array(&EVIDENCE, 2)),
        opt("planned", Schema::Bool),
    ],
    evidence_or_planned,
);
static NOTE_KEY: Schema = str_(40);
static FLOW_KEY: Schema = str_(300);
static NOTES_OF_FLOW: Schema = Schema::Record { key: &NOTE_KEY, value: &NOTE };
static FLOW_NOTES: Schema = Schema::Object(&[req("notes", Schema::Ref(&NOTES_OF_FLOW)), req("extra", array(&EXTRA, 60))]);
static NOTES: Schema = Schema::Object(&[req("v", Schema::One), req("flows", Schema::Record { key: &FLOW_KEY, value: &FLOW_NOTES }), req("updatedAt", num_())]);

static PROCESS_ENDPOINT: Schema = Schema::Object(&[req("ref", str_(300)), opt("label", text_(80))]);
static PROCESS: Schema = Schema::Object(&[
    req("id", str_(60)),
    req("name", str_(80)),
    req("summary", text_(240)),
    req("source", Schema::Enum(&["ai", "owner"])),
    req("endpoints", array(&PROCESS_ENDPOINT, 40)),
    opt("ownerName", text_(80)),
    opt("hidden", Schema::Bool),
    req("rev", int_()),
    req("updatedAt", num_()),
]);
static PROCESSES: Schema = Schema::Object(&[req("v", Schema::One), req("processes", array(&PROCESS, 60)), req("updatedAt", num_())]);

fn load(schema: &Schema, raw: Option<&str>) -> Option<Map<String, Value>> {
    match parse(schema, parse_json(raw?)?)? {
        Value::Object(o) => Some(o),
        _ => None,
    }
}

pub fn load_plan(raw: Option<&str>) -> Option<Map<String, Value>> {
    load(&PLAN, raw)
}
pub fn load_snapshot(raw: Option<&str>) -> Option<Map<String, Value>> {
    load(&SNAPSHOT, raw)
}
pub fn load_reported(raw: Option<&str>) -> Option<Map<String, Value>> {
    load(&REPORTED, raw)
}
pub fn load_logic(raw: Option<&str>) -> Option<Map<String, Value>> {
    load(&LOGIC, raw)
}

fn empty(list: &str, value: Value) -> Map<String, Value> {
    let mut o = Map::new();
    o.insert("v".into(), 1.into());
    o.insert(list.into(), value);
    o
}

pub fn load_claims(raw: Option<&str>) -> Map<String, Value> {
    load(&CLAIMS, raw).unwrap_or_else(|| empty("claims", Value::Array(Vec::new())))
}
pub fn load_notes(raw: Option<&str>) -> Map<String, Value> {
    load(&NOTES, raw).unwrap_or_else(|| {
        let mut o = empty("flows", Value::Object(Map::new()));
        o.insert("updatedAt".into(), 0.into());
        o
    })
}
pub fn load_processes(raw: Option<&str>) -> Map<String, Value> {
    load(&PROCESSES, raw).unwrap_or_else(|| {
        let mut o = empty("processes", Value::Array(Vec::new()));
        o.insert("updatedAt".into(), 0.into());
        o
    })
}

/// `structure.mode.v1`: `{enabled: true}` and nothing else turns the project on.
pub fn is_enabled(raw: Option<&str>) -> bool {
    raw.and_then(parse_json).is_some_and(|v| v.get("enabled") == Some(&Value::Bool(true)))
}

/// `structure.codeindex.v1`: the strings of the stored array.
pub fn load_index(raw: Option<&str>) -> Vec<String> {
    match raw.and_then(parse_json) {
        Some(Value::Array(a)) => a.into_iter().filter_map(|v| if let Value::String(s) = v { Some(s) } else { None }).collect(),
        _ => Vec::new(),
    }
}
