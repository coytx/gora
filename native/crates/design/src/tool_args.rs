//! The input shape of the `design` tool (`tool-definitions.ts`).
use crate::zod::{Schema, StrCheck, join_path, opt, req};
use serde_json::{Map, Value};
use std::sync::LazyLock;

pub const DESIGN_ACTIONS: [&str; 15] = [
    "get", "set_brand", "set_component", "set_screen", "set_journey", "bind", "extract", "check", "impact", "refresh", "claim",
    "release", "attach_shot", "plan_build", "remove",
];
/// The short set for weak models.
pub const DESIGN_SHORT_ACTIONS: [&str; 5] = ["get", "claim", "check", "attach_shot", "release"];
pub const ORCHESTRATOR_ACTIONS: [&str; 13] = [
    "get", "set_brand", "set_component", "set_screen", "set_journey", "bind", "extract", "check", "impact", "refresh",
    "attach_shot", "plan_build", "remove",
];
pub const TASK_ACTIONS: [&str; 9] = ["get", "set_screen", "bind", "check", "impact", "refresh", "claim", "release", "attach_shot"];
/// The screen fields a task agent may change.
pub const TASK_FIELDS: [&str; 2] = ["regions", "source"];
const SHORT_FIELDS: [&str; 10] = ["action", "key", "keys", "note", "include", "filter", "state", "viewport", "theme", "path"];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Role {
    Orchestrator,
    Task,
}

impl Role {
    pub fn parse(s: &str) -> Option<Role> {
        match s {
            "orchestrator" => Some(Role::Orchestrator),
            "task" => Some(Role::Task),
            _ => None,
        }
    }
}

pub fn actions_for(role: Role, short: bool) -> Vec<&'static str> {
    let all: &[&str] = match role {
        Role::Orchestrator => &ORCHESTRATOR_ACTIONS,
        Role::Task => &TASK_ACTIONS,
    };
    all.iter().copied().filter(|a| !short || DESIGN_SHORT_ACTIONS.contains(a)).collect()
}

fn string(max: usize) -> Schema {
    Schema::Str { trim: false, checks: vec![StrCheck::Max(max)] }
}

fn list(item: Schema, max: usize) -> Schema {
    Schema::Array { item: Box::new(item), min: None, max: Some(max) }
}

fn record() -> Schema {
    Schema::Record { keys: None, values: Box::new(Schema::Unknown), max_keys: None }
}

fn shape(short: bool) -> Schema {
    let filter = Schema::Object {
        fields: vec![opt("kind", Schema::Enum(&["components", "screens", "journeys", "brand-history"])), opt("search", string(100))],
        strict: true,
        refine: None,
    };
    let actions: &'static [&'static str] = if short { &DESIGN_SHORT_ACTIONS } else { &DESIGN_ACTIONS };
    let mut fields = vec![
        req("action", Schema::Enum(actions)),
        opt("key", string(400)),
        opt("keys", list(string(400), 20)),
        opt("data", record()),
        opt("replace", Schema::Bool),
        opt("manifest", record()),
        opt("endpoint", string(400)),
        opt("dataId", string(48)),
        opt("planned", Schema::Bool),
        opt("adopt", Schema::Bool),
        opt("create", Schema::Bool),
        opt("withServer", Schema::Bool),
        opt("state", string(48)),
        opt("viewport", Schema::Enum(&["phone", "tablet", "desktop"])),
        opt("theme", Schema::Enum(&["light", "dark"])),
        opt("path", string(1000)),
        opt("prefix", string(200)),
        opt("only", list(Schema::Enum(&["screens", "tokens", "components"]), 3)),
        opt("note", string(200)),
        opt("include", list(Schema::Enum(&["format", "links"]), 2)),
        opt("filter", filter),
    ];
    if short {
        fields.retain(|f| SHORT_FIELDS.contains(&f.name));
        fields.sort_by_key(|f| SHORT_FIELDS.iter().position(|s| *s == f.name));
    }
    Schema::Object { fields, strict: false, refine: None }
}

static FULL: LazyLock<Schema> = LazyLock::new(|| shape(false));
static SHORT: LazyLock<Schema> = LazyLock::new(|| shape(true));

/// The arguments as given, after the shape check. Empty strings count as missing where the TypeScript tests truthiness.
pub struct Args(Map<String, Value>);

impl Args {
    /// `Err` is the message the agent gets.
    pub fn parse(raw: &Value, short: bool) -> Result<Args, String> {
        let empty = Value::Object(Map::new());
        let raw = if raw.is_null() { &empty } else { raw };
        let schema: &Schema = if short { &SHORT } else { &FULL };
        match schema.safe_parse(raw) {
            Ok(Value::Object(map)) => Ok(Args(map)),
            Ok(_) => Err("input: Expected object".into()),
            Err((issues, _)) => Err(issues
                .iter()
                .map(|i| {
                    let path = join_path(&i.path);
                    format!("{}: {}", if path.is_empty() { "input" } else { &path }, i.message)
                })
                .collect::<Vec<_>>()
                .join("; ")),
        }
    }

    pub fn action(&self) -> &str {
        self.0.get("action").and_then(Value::as_str).unwrap_or("")
    }

    /// A string argument that is present and not empty.
    pub fn text(&self, name: &str) -> Option<&str> {
        self.0.get(name).and_then(Value::as_str).filter(|s| !s.is_empty())
    }

    pub fn flag(&self, name: &str) -> Option<bool> {
        self.0.get(name).and_then(Value::as_bool)
    }

    pub fn object(&self, name: &str) -> Option<&Map<String, Value>> {
        self.0.get(name).and_then(Value::as_object)
    }

    pub fn strings(&self, name: &str) -> Vec<String> {
        let list = self.0.get(name).and_then(Value::as_array);
        list.into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
    }

    pub fn has(&self, name: &str) -> bool {
        self.0.contains_key(name)
    }
}
