//! The part of zod 3 the design layer uses, as data: same acceptance, coercions (`trim`), messages and issue order, and the
//! parsed object keys in the order of the shape.
use crate::js;
use serde_json::{Map, Value};
use std::fmt::Write;

#[derive(Clone, Debug, PartialEq)]
pub enum Seg {
    Key(String),
    Index(usize),
}

#[derive(Clone, Debug)]
pub struct Issue {
    pub path: Vec<Seg>,
    pub message: String,
}

/// `path.join(".")`
pub fn join_path(path: &[Seg]) -> String {
    path.iter()
        .map(|s| match s {
            Seg::Key(k) => k.clone(),
            Seg::Index(i) => i.to_string(),
        })
        .collect::<Vec<_>>()
        .join(".")
}

/// `fmtPath` of design.ts: `a.b[0].c`.
pub fn fmt_path(path: &[Seg]) -> String {
    let mut out = String::new();
    for s in path {
        match s {
            Seg::Key(k) => {
                out.push('.');
                out.push_str(k);
            }
            Seg::Index(i) => {
                let _ = write!(out, "[{i}]");
            }
        }
    }
    match out.strip_prefix('.') {
        Some(rest) => rest.to_owned(),
        None => out,
    }
}

/// Past this many issues only the count grows: every caller shows far fewer.
const KEPT: usize = 128;

#[derive(Default)]
pub struct Cx {
    pub issues: Vec<Issue>,
    pub count: usize,
    path: Vec<Seg>,
}

impl Cx {
    pub fn add(&mut self, message: impl Into<String>) {
        self.count += 1;
        if self.issues.len() < KEPT {
            self.issues.push(Issue { path: self.path.clone(), message: message.into() });
        }
    }

    /// A refinement issue at a path below the value being refined.
    pub fn add_at(&mut self, path: &[Seg], message: impl Into<String>) {
        let n = self.path.len();
        self.path.extend_from_slice(path);
        self.add(message);
        self.path.truncate(n);
    }

    fn at<T>(&mut self, seg: Seg, f: impl FnOnce(&mut Cx) -> T) -> T {
        self.path.push(seg);
        let out = f(self);
        self.path.pop();
        out
    }
}

pub enum StrCheck {
    Min(usize),
    Max(usize),
    /// A test and its message (`.regex` and `.refine` report the same way).
    Test(fn(&str) -> bool, &'static str),
}

pub enum NumCheck {
    Int,
    Min(f64),
    Max(f64),
    Positive,
}

pub struct Field {
    pub name: &'static str,
    pub optional: bool,
    pub schema: Schema,
}

pub fn req(name: &'static str, schema: Schema) -> Field {
    Field { name, optional: false, schema }
}
pub fn opt(name: &'static str, schema: Schema) -> Field {
    Field { name, optional: true, schema }
}

pub type Refine = fn(&Map<String, Value>, &mut Cx);

pub enum Schema {
    Str { trim: bool, checks: Vec<StrCheck> },
    Num(Vec<NumCheck>),
    Bool,
    Enum(&'static [&'static str]),
    LiteralStr(&'static str),
    LiteralNum(i64),
    Array { item: Box<Schema>, min: Option<usize>, max: Option<usize> },
    Object { fields: Vec<Field>, strict: bool, refine: Option<Refine> },
    /// `z.record(keys, values)`; `keys: None` = `z.string()`.
    Record { keys: Option<Box<Schema>>, values: Box<Schema>, max_keys: Option<(usize, &'static str)> },
    Union(Vec<Schema>),
    Unknown,
}

pub fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn join_values(values: &[&str]) -> String {
    values.iter().map(|v| format!("'{v}'")).collect::<Vec<_>>().join(" | ")
}

/// A JavaScript number as a JSON value: integers without a fraction, so that equal numbers compare equal.
pub fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9.0e15 {
        Value::from(n as i64)
    } else {
        serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number)
    }
}

impl Schema {
    fn expected(&self) -> String {
        match self {
            Schema::Str { .. } => "string".into(),
            Schema::Num(_) => "number".into(),
            Schema::Bool => "boolean".into(),
            Schema::Enum(v) => join_values(v),
            Schema::Array { .. } => "array".into(),
            Schema::Object { .. } | Schema::Record { .. } => "object".into(),
            _ => "unknown".into(),
        }
    }

    /// `None` = zod "aborted". A value with new issues in `cx` = "dirty": still a failure, but refinements above it run.
    pub fn parse(&self, v: &Value, cx: &mut Cx) -> Option<Value> {
        let wrong = |cx: &mut Cx| {
            cx.add(format!("Expected {}, received {}", self.expected(), type_name(v)));
            None
        };
        match self {
            Schema::Unknown => Some(v.clone()),
            Schema::Str { trim, checks } => {
                let Value::String(s) = v else { return wrong(cx) };
                let s = if *trim { js::trim(s) } else { s.as_str() };
                for check in checks {
                    match check {
                        StrCheck::Min(n) => {
                            if js::len(s) < *n {
                                cx.add(format!("String must contain at least {n} character(s)"));
                            }
                        }
                        StrCheck::Max(n) => {
                            if s.len() > *n && js::len(s) > *n {
                                cx.add(format!("String must contain at most {n} character(s)"));
                            }
                        }
                        StrCheck::Test(test, message) => {
                            if !test(s) {
                                cx.add(*message);
                            }
                        }
                    }
                }
                Some(Value::String(s.to_owned()))
            }
            Schema::Num(checks) => {
                let Some(n) = v.as_f64() else { return wrong(cx) };
                for check in checks {
                    match check {
                        NumCheck::Int => {
                            if n.fract() != 0.0 {
                                cx.add("Expected integer, received float");
                            }
                        }
                        NumCheck::Min(m) => {
                            if n < *m {
                                cx.add(format!("Number must be greater than or equal to {}", gora_jsval::number_to_string(*m)));
                            }
                        }
                        NumCheck::Max(m) => {
                            if n > *m {
                                cx.add(format!("Number must be less than or equal to {}", gora_jsval::number_to_string(*m)));
                            }
                        }
                        NumCheck::Positive => {
                            if n <= 0.0 {
                                cx.add("Number must be greater than 0");
                            }
                        }
                    }
                }
                Some(number(n))
            }
            Schema::Bool => {
                if v.is_boolean() {
                    Some(v.clone())
                } else {
                    wrong(cx)
                }
            }
            Schema::Enum(values) => match v {
                Value::String(s) if values.contains(&s.as_str()) => Some(v.clone()),
                Value::String(s) => {
                    cx.add(format!("Invalid enum value. Expected {}, received '{s}'", join_values(values)));
                    None
                }
                _ => wrong(cx),
            },
            Schema::LiteralStr(want) => {
                if v.as_str() == Some(want) {
                    Some(v.clone())
                } else {
                    cx.add(format!("Invalid literal value, expected \"{want}\""));
                    None
                }
            }
            Schema::LiteralNum(want) => {
                if v.as_f64() == Some(*want as f64) {
                    Some(Value::from(*want))
                } else {
                    cx.add(format!("Invalid literal value, expected {want}"));
                    None
                }
            }
            Schema::Array { item, min, max } => {
                let Value::Array(items) = v else { return wrong(cx) };
                if let Some(n) = min
                    && items.len() < *n
                {
                    cx.add(format!("Array must contain at least {n} element(s)"));
                }
                if let Some(n) = max
                    && items.len() > *n
                {
                    cx.add(format!("Array must contain at most {n} element(s)"));
                }
                let mut out = Vec::with_capacity(items.len());
                let mut ok = true;
                for (i, x) in items.iter().enumerate() {
                    match cx.at(Seg::Index(i), |cx| item.parse(x, cx)) {
                        Some(x) => out.push(x),
                        None => ok = false,
                    }
                }
                ok.then_some(Value::Array(out))
            }
            Schema::Object { fields, strict, refine } => {
                let Value::Object(map) = v else { return wrong(cx) };
                let mut out = Map::new();
                let mut ok = true;
                for f in fields {
                    match map.get(f.name) {
                        None if f.optional => {}
                        None => {
                            // a missing literal is reported as the wrong literal, anything else as missing
                            let message = match &f.schema {
                                Schema::LiteralStr(w) => format!("Invalid literal value, expected \"{w}\""),
                                Schema::LiteralNum(w) => format!("Invalid literal value, expected {w}"),
                                Schema::Union(_) => "Invalid input".to_owned(),
                                _ => "Required".to_owned(),
                            };
                            cx.at(Seg::Key(f.name.to_owned()), |cx| cx.add(message));
                            ok = false;
                        }
                        Some(x) => match cx.at(Seg::Key(f.name.to_owned()), |cx| f.schema.parse(x, cx)) {
                            Some(x) => {
                                out.insert(f.name.to_owned(), x);
                            }
                            None => ok = false,
                        },
                    }
                }
                if *strict {
                    let extra: Vec<&str> =
                        gora_jsval::js_entries(map).into_iter().map(|(k, _)| k.as_str()).filter(|k| !fields.iter().any(|f| f.name == *k)).collect();
                    if !extra.is_empty() {
                        cx.add(format!("Unrecognized key(s) in object: {}", extra.iter().map(|k| format!("'{k}'")).collect::<Vec<_>>().join(", ")));
                    }
                }
                if !ok {
                    return None;
                }
                if let Some(refine) = refine {
                    refine(&out, cx);
                }
                Some(Value::Object(out))
            }
            Schema::Record { keys, values, max_keys } => {
                let Value::Object(map) = v else { return wrong(cx) };
                let mut out = Map::new();
                let mut ok = true;
                for (k, x) in gora_jsval::js_entries(map) {
                    cx.at(Seg::Key(k.clone()), |cx| {
                        let key = match keys {
                            Some(s) => s.parse(&Value::String(k.clone()), cx),
                            None => Some(Value::String(k.clone())),
                        };
                        let value = values.parse(x, cx);
                        match (key, value) {
                            (Some(Value::String(k)), Some(v)) => {
                                out.insert(k, v);
                            }
                            _ => ok = false,
                        }
                    });
                }
                if !ok {
                    return None;
                }
                if let Some((max, message)) = max_keys
                    && out.len() > *max
                {
                    cx.add(*message);
                }
                Some(Value::Object(out))
            }
            Schema::Union(options) => {
                let mut dirty: Option<(Value, Cx)> = None;
                for option in options {
                    let mut child = Cx { path: cx.path.clone(), ..Cx::default() };
                    match option.parse(v, &mut child) {
                        Some(out) if child.count == 0 => return Some(out),
                        Some(out) if dirty.is_none() => dirty = Some((out, child)),
                        _ => {}
                    }
                }
                match dirty {
                    Some((out, child)) => {
                        cx.count += child.count;
                        cx.issues.extend(child.issues);
                        Some(out)
                    }
                    None => {
                        cx.add("Invalid input");
                        None
                    }
                }
            }
        }
    }

    /// `safeParse`: the parsed value, or every issue (kept ones) with the total count.
    pub fn safe_parse(&self, v: &Value) -> Result<Value, (Vec<Issue>, usize)> {
        let mut cx = Cx::default();
        match self.parse(v, &mut cx) {
            Some(out) if cx.count == 0 => Ok(out),
            _ => Err((cx.issues, cx.count)),
        }
    }
}
