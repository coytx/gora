//! The arguments of a call: the repairs of `normalizeArgs`, then the zod shape of `canvas-tool-definitions.ts` with zod's messages.
use gora_canvas::js;
use gora_jsval::number_to_string;
use serde_json::{Map, Value};

pub const ACTIONS: [&str; 23] = [
    "plan", "draw", "set", "move", "delete", "dup", "align", "distribute", "fit", "component", "inst", "style", "var", "link", "bind", "get", "tokens", "check", "shot",
    "critic", "claim", "release", "batch",
];
pub const LITE_ACTIONS: [&str; 7] = ["draw", "set", "delete", "link", "get", "check", "shot"];
const GLOBAL_ONLY: [&str; 3] = ["var", "style", "component"];

/// What a role may call, in the order the refusal lists it.
pub fn actions_for(task: bool, lite: bool) -> Vec<&'static str> {
    ACTIONS.iter().copied().filter(|a| !(task && GLOBAL_ONLY.contains(a)) && (!lite || LITE_ACTIONS.contains(a))).collect()
}

/// `String#length`, a lone surrogate of the input being one unit.
pub(crate) fn units(s: &str) -> usize {
    s.chars().map(|c| if ('\u{f0000}'..'\u{f0800}').contains(&c) { 1 } else { c.len_utf16() }).sum()
}

enum Ty {
    Enum(&'static [&'static str]),
    Str(usize),
    Arr(&'static Ty, usize),
    Rec,
    Bool,
    Safe,
    Num(Option<(f64, f64)>),
    Union(&'static Ty, &'static Ty),
}

const NUM_OR_STR: Ty = Ty::Union(&Ty::Num(None), &Ty::Str(40));

/// The shape in the order zod reports and returns the keys.
static SHAPE: [(&str, Ty); 32] = [
    ("action", Ty::Enum(&ACTIONS)),
    ("board", Ty::Str(200)),
    ("into", Ty::Str(120)),
    ("scene", Ty::Str(60_000)),
    ("id", Ty::Str(200)),
    ("ids", Ty::Arr(&Ty::Str(200), 200)),
    ("sel", Ty::Str(300)),
    ("props", Ty::Union(&Ty::Str(4000), &Ty::Rec)),
    ("items", Ty::Arr(&Ty::Rec, 200)),
    ("ops", Ty::Arr(&Ty::Rec, 60)),
    ("to", Ty::Str(300)),
    ("from", Ty::Union(&Ty::Str(200), &Ty::Arr(&Ty::Str(200), 100))),
    ("name", Ty::Str(200)),
    ("component", Ty::Str(200)),
    ("dry", Ty::Bool),
    ("base", Ty::Str(40)),
    ("format", Ty::Enum(&["scene", "raw", "map", "kit", "skill"])),
    ("fix", Ty::Safe),
    ("marks", Ty::Bool),
    ("sheet", Ty::Bool),
    ("scale", Ty::Num(Some((1.0, 3.0)))),
    ("plan", Ty::Rec),
    ("brief", Ty::Str(3000)),
    ("status", Ty::Enum(&["draft", "review", "approved"])),
    ("theme", Ty::Enum(&["light", "dark"])),
    ("w", Ty::Num(None)),
    ("h", Ty::Num(None)),
    ("x", NUM_OR_STR),
    ("y", NUM_OR_STR),
    ("dx", NUM_OR_STR),
    ("dy", NUM_OR_STR),
    ("index", NUM_OR_STR),
];
/// `order` closes the shape.
static ORDER: (&str, Ty) = ("order", Ty::Str(40));

const LITE_FIELDS: [&str; 17] = ["action", "board", "into", "scene", "id", "ids", "sel", "props", "to", "from", "format", "fix", "marks", "theme", "dry", "sheet", "status"];
static LITE_ACTION: (&str, Ty) = ("action", Ty::Enum(&LITE_ACTIONS));

fn parsed_json(text: &str) -> Option<Value> {
    gora_canvas::json::parse(text)
}

/// Models send things in odd shapes: a stringified list, a number where a string goes.
pub fn normalize(raw: Value) -> Value {
    let mut o = match raw {
        Value::Object(o) => o,
        // `{ ...array }`
        Value::Array(a) => a.into_iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        other => return other,
    };
    for k in ["items", "ops", "ids"] {
        if let Some(v) = o.get(k).and_then(Value::as_str).and_then(parsed_json)
            && v.is_array()
        {
            o.insert(k.into(), v);
        }
    }
    if let Some(text) = o.get("props").and_then(Value::as_str)
        && text.trim_start_matches(js::is_space).starts_with('{')
        && let Some(v) = parsed_json(text)
    {
        o.insert("props".into(), v);
    }
    if let Some(id) = o.get("ids").filter(|v| v.is_string()).cloned() {
        o.insert("ids".into(), Value::Array(vec![id]));
    }
    if let Some(n) = o.get("board").and_then(Value::as_f64) {
        o.insert("board".into(), number_to_string(n).into());
    }
    Value::Object(o)
}

fn kind(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

#[derive(Default)]
struct Outcome {
    issues: Vec<(String, String)>,
    /// zod's `INVALID`: the value was not of the type at all.
    aborted: bool,
}

impl Outcome {
    fn push(&mut self, path: &str, message: String) {
        self.issues.push((path.to_string(), message));
    }
    fn wrong(path: &str, message: String) -> Outcome {
        Outcome { issues: vec![(path.to_string(), message)], aborted: true }
    }
}

fn expected(path: &str, what: &str, v: &Value) -> Outcome {
    Outcome::wrong(path, format!("Expected {what}, received {}", kind(v)))
}

fn options(list: &[&str]) -> String {
    list.iter().map(|o| format!("'{o}'")).collect::<Vec<_>>().join(" | ")
}

fn without_proto(v: &Value) -> Value {
    match v {
        Value::Object(o) => Value::Object(o.iter().filter(|(k, _)| *k != "__proto__").map(|(k, v)| (k.clone(), v.clone())).collect()),
        other => other.clone(),
    }
}

/// The value as zod returns it, and what it said.
fn check(ty: &Ty, v: &Value, path: &str) -> (Value, Outcome) {
    let mut out = Outcome::default();
    let value = match ty {
        Ty::Enum(list) => match v.as_str() {
            Some(s) if list.contains(&s) => v.clone(),
            Some(s) => return (Value::Null, Outcome::wrong(path, format!("Invalid enum value. Expected {}, received '{s}'", options(list)))),
            None => return (Value::Null, Outcome::wrong(path, format!("Expected {}, received {}", options(list), kind(v)))),
        },
        Ty::Str(max) => match v.as_str() {
            Some(s) => {
                if units(s) > *max {
                    out.push(path, format!("String must contain at most {max} character(s)"));
                }
                v.clone()
            }
            None => return (Value::Null, expected(path, "string", v)),
        },
        Ty::Arr(item, max) => match v.as_array() {
            Some(a) => {
                if a.len() > *max {
                    out.push(path, format!("Array must contain at most {max} element(s)"));
                }
                let mut items = Vec::with_capacity(a.len());
                for (i, x) in a.iter().enumerate() {
                    let (value, o) = check(item, x, &format!("{path}.{i}"));
                    out.aborted |= o.aborted;
                    out.issues.extend(o.issues);
                    items.push(value);
                }
                Value::Array(items)
            }
            None => return (Value::Null, expected(path, "array", v)),
        },
        Ty::Rec => match v {
            Value::Object(_) => without_proto(v),
            _ => return (Value::Null, expected(path, "object", v)),
        },
        Ty::Bool => match v {
            Value::Bool(_) => v.clone(),
            _ => return (Value::Null, expected(path, "boolean", v)),
        },
        Ty::Safe => match v.as_str() {
            Some("safe") => v.clone(),
            _ => return (Value::Null, Outcome::wrong(path, "Invalid literal value, expected \"safe\"".into())),
        },
        Ty::Num(range) => match v.as_f64() {
            Some(n) => {
                if let Some((min, max)) = range {
                    if n < *min {
                        out.push(path, format!("Number must be greater than or equal to {}", number_to_string(*min)));
                    }
                    if n > *max {
                        out.push(path, format!("Number must be less than or equal to {}", number_to_string(*max)));
                    }
                }
                v.clone()
            }
            None => return (Value::Null, expected(path, "number", v)),
        },
        Ty::Union(a, b) => {
            let first = check(a, v, path);
            if first.1.issues.is_empty() {
                return first;
            }
            let second = check(b, v, path);
            if second.1.issues.is_empty() {
                return second;
            }
            // the first option whose type did match tells what is wrong with it
            return match [first, second].into_iter().find(|(_, o)| !o.aborted) {
                Some(dirty) => dirty,
                None => (Value::Null, Outcome::wrong(path, "Invalid input".into())),
            };
        }
    };
    (value, out)
}

/// `z.object(shape).passthrough().safeParse(normalizeArgs(raw))`: the arguments with the known keys first, in the order of the shape,
/// or the message of the refusal.
pub fn parse(raw: Value, lite: bool) -> Result<Map<String, Value>, String> {
    let raw = normalize(raw);
    let Value::Object(input) = raw else { return Err(format!("input: Expected object, received {}", kind(&raw))) };
    let mut out = Map::new();
    let mut issues = Vec::new();
    let mut known: Vec<&str> = Vec::new();
    for (name, ty) in SHAPE.iter().chain([&ORDER]) {
        let (name, ty) = if lite && *name == "action" { (&LITE_ACTION.0, &LITE_ACTION.1) } else { (name, ty) };
        if lite && !LITE_FIELDS.contains(name) {
            continue;
        }
        known.push(name);
        match input.get(*name) {
            Some(v) => {
                let (value, o) = check(ty, v, name);
                issues.extend(o.issues);
                out.insert((*name).to_string(), value);
            }
            None if *name == "action" => issues.push((name.to_string(), "Required".into())),
            None => {}
        }
    }
    if !issues.is_empty() {
        return Err(issues.iter().map(|(p, m)| format!("{p}: {m}")).collect::<Vec<_>>().join("; "));
    }
    for (k, v) in input {
        if !known.contains(&k.as_str()) && k != "__proto__" {
            out.insert(k, v);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn message(v: Value) -> String {
        parse(v, false).err().unwrap_or_default()
    }

    #[test]
    fn zod_words() {
        assert_eq!(message(json!(5)), "input: Expected object, received number");
        assert_eq!(message(json!([])), "action: Required");
        assert_eq!(
            message(json!({"action": "draw", "board": true, "x": true, "scale": 9, "dry": "true", "fix": "no", "props": 7, "items": [1, null]})),
            "board: Expected string, received boolean; props: Invalid input; items.0: Expected object, received number; items.1: Expected object, received null; dry: Expected boolean, received string; fix: Invalid literal value, expected \"safe\"; scale: Number must be less than or equal to 3; x: Invalid input"
        );
    }

    #[test]
    fn known_keys_come_first_in_the_order_of_the_shape() {
        let out = parse(json!({"zz": 1, "ids": "a", "action": "set", "board": 3, "w": 2}), false).unwrap_or_default();
        assert_eq!(gora_jsval::stringify(&Value::Object(out)), r#"{"action":"set","board":"3","ids":["a"],"w":2,"zz":1}"#);
    }
}
