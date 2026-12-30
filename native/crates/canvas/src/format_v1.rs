//! The v1 frame format (six element types), still read: one JSONL file per frame, line 1 the header, every next line one element.
//! Parsing is forgiving and reports everything at once: a bad line is skipped and listed, a doubtful value is fixed and warned.
use crate::format::FrameIssue;
use crate::js;
use crate::json;
use crate::tokens::{default_token_keys, suggest_token};
use crate::v8_error::json_error;
use crate::write::Obj;
use crate::write::WriteJson;
use gora_jsval::{js_entries, js_len, js_take};
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

pub const VERSION: f64 = 1.0;
/// Elements in one frame.
pub const ELEMENTS: usize = 500;
const COORD: f64 = 20000.0;
const ID_MAX: usize = 40;
const TEXT_MAX: usize = 2000;
const SAFE_INVALID: &str = " is not a colour (use $token, #hex, rgb()/hsl() or a name)";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ElementType {
    Text,
    Rect,
    Image,
    Icon,
    Button,
    Input,
}

pub const ELEMENT_TYPES: [ElementType; 6] = [ElementType::Text, ElementType::Rect, ElementType::Image, ElementType::Icon, ElementType::Button, ElementType::Input];

impl ElementType {
    pub const fn as_str(self) -> &'static str {
        match self {
            ElementType::Text => "text",
            ElementType::Rect => "rect",
            ElementType::Image => "image",
            ElementType::Icon => "icon",
            ElementType::Button => "button",
            ElementType::Input => "input",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct FrameMeta {
    /// `screen:<app>/<slug>`
    pub screen: String,
    /// Device key: `m390`, `web1200` ...
    pub dev: String,
    pub w: f64,
    pub h: f64,
    pub title: String,
    pub bg: String,
    pub x: f64,
    pub y: f64,
}

/// One flat element: only the fields its type uses are set.
#[derive(Clone, Debug, PartialEq)]
pub struct CanvasElement {
    pub id: String,
    pub t: ElementType,
    /// Parent element id: x and y are then relative to the parent's box.
    pub p: Option<String>,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub text: Option<String>,
    /// Placeholder of an input.
    pub ph: Option<String>,
    pub size: Option<f64>,
    pub weight: Option<f64>,
    pub color: Option<String>,
    pub align: Option<String>,
    pub fill: Option<String>,
    pub r: Option<f64>,
    pub stroke: Option<String>,
    pub sw: Option<f64>,
    pub src: Option<String>,
    pub fit: Option<String>,
    pub name: Option<String>,
    pub go: Option<String>,
    pub bind: Option<String>,
    pub note: Option<String>,
    pub hide: Option<bool>,
    pub lock: Option<bool>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CanvasFrame {
    pub meta: FrameMeta,
    pub elements: Vec<CanvasElement>,
}

#[derive(Debug, Clone)]
pub struct ParsedFrame {
    pub ok: bool,
    /// The frame as far as it could be read; `None` only when the header is unusable.
    pub frame: Option<CanvasFrame>,
    pub errors: Vec<FrameIssue>,
    pub warnings: Vec<FrameIssue>,
}

#[derive(Clone, Copy)]
enum Kind {
    Num,
    Str(usize),
    Color,
    Bool,
    Align,
    Fit,
    Weight,
}

#[derive(Clone, Copy, PartialEq)]
enum Def {
    No,
    Num(f64),
    Str(&'static str),
    Bool(bool),
}

#[derive(Clone, Copy)]
struct Spec {
    kind: Kind,
    def: Def,
}

const fn spec(kind: Kind, def: Def) -> Option<Spec> {
    Some(Spec { kind, def })
}

fn common(field: &str) -> Option<Spec> {
    match field {
        "id" | "p" => spec(Kind::Str(ID_MAX), Def::No),
        "x" | "y" => spec(Kind::Num, Def::Num(0.0)),
        "w" | "h" => spec(Kind::Num, Def::No),
        "go" | "bind" => spec(Kind::Str(120), Def::No),
        "note" => spec(Kind::Str(400), Def::No),
        "hide" | "lock" => spec(Kind::Bool, Def::Bool(false)),
        _ => None,
    }
}

fn texty(field: &str) -> Option<Spec> {
    match field {
        "text" => spec(Kind::Str(TEXT_MAX), Def::Str("")),
        "size" => spec(Kind::Num, Def::Num(16.0)),
        "weight" => spec(Kind::Weight, Def::Num(400.0)),
        "color" => spec(Kind::Color, Def::Str("$fg")),
        _ => None,
    }
}

fn by_type(t: ElementType, field: &str) -> Option<Spec> {
    match (t, field) {
        (ElementType::Text, "align") => spec(Kind::Align, Def::Str("left")),
        (ElementType::Text, _) => texty(field),
        (ElementType::Rect, "fill") => spec(Kind::Color, Def::Str("$surface")),
        (ElementType::Rect | ElementType::Image, "r") => spec(Kind::Num, Def::Num(0.0)),
        (ElementType::Rect, "stroke") => spec(Kind::Color, Def::No),
        (ElementType::Rect, "sw") => spec(Kind::Num, Def::Num(1.0)),
        (ElementType::Image, "src") => spec(Kind::Str(200), Def::No),
        (ElementType::Image, "fit") => spec(Kind::Fit, Def::Str("cover")),
        (ElementType::Icon, "name") => spec(Kind::Str(40), Def::No),
        (ElementType::Icon, "color") => spec(Kind::Color, Def::Str("$fg")),
        (ElementType::Button, "text") => spec(Kind::Str(200), Def::Str("")),
        (ElementType::Button, "weight") => spec(Kind::Weight, Def::Num(700.0)),
        (ElementType::Button, "color") => spec(Kind::Color, Def::Str("$accentFg")),
        (ElementType::Button, "fill") => spec(Kind::Color, Def::Str("$accent")),
        (ElementType::Button | ElementType::Input, "r") => spec(Kind::Num, Def::Num(8.0)),
        (ElementType::Button, "align") => spec(Kind::Align, Def::Str("center")),
        (ElementType::Input, "ph") => spec(Kind::Str(200), Def::Str("")),
        (ElementType::Input, "fill") => spec(Kind::Color, Def::Str("$bg")),
        (ElementType::Input, "stroke") => spec(Kind::Color, Def::Str("$border")),
        (ElementType::Button | ElementType::Input, _) => texty(field),
        _ => None,
    }
}

fn spec_of(t: ElementType, field: &str) -> Option<Spec> {
    common(field).or_else(|| by_type(t, field))
}

fn default_h(t: ElementType) -> Option<f64> {
    matches!(t, ElementType::Button | ElementType::Input).then_some(48.0)
}

/// `^[A-Za-z0-9][A-Za-z0-9_-]*$`
fn is_element_id(s: &str) -> bool {
    s.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `^[a-z][a-z0-9]{0,15}$`
pub(crate) fn is_dev_key(s: &str) -> bool {
    s.len() <= 16 && s.bytes().next().is_some_and(|b| b.is_ascii_lowercase()) && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// `screen:<app>/<slug>` as `(app, slug)`.
pub fn screen_parts(screen: &str) -> Option<(&str, &str)> {
    let (app, slug) = screen.strip_prefix("screen:")?.split_once('/')?;
    let word = |s: &str| !s.is_empty() && s.split('-').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
    (word(app) && slug.split('.').all(word)).then_some((app, slug))
}

/// `src` of an image: a file of the `media/` folder or a Gora asset; an address on the net is never fetched.
static SRC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:media/[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.(?:png|jpe?g|webp|gif|svg)|gora-asset://[A-Za-z0-9._~/-]{1,160})$").expect("a constant pattern")
});

fn is_safe_color(v: &str) -> bool {
    if let Some(name) = v.strip_prefix('$') {
        return name.len() <= 24 && name.bytes().next().is_some_and(|b| b.is_ascii_alphabetic()) && name.bytes().all(|b| b.is_ascii_alphanumeric());
    }
    crate::tokens::is_safe_value(v)
}

fn round(n: f64) -> f64 {
    js::round(n * 100.0) / 100.0
}

/// A number, or a string of one with an optional `px`.
fn coerce_number(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64().filter(|n| n.is_finite()),
        Value::String(s) => {
            let mut t = js::trim(s);
            if t.len() >= 2 && t.is_char_boundary(t.len() - 2) && t[t.len() - 2..].eq_ignore_ascii_case("px") {
                t = js::trim(&t[..t.len() - 2]);
            }
            let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
            let unsigned = t.strip_prefix('-').unwrap_or(t);
            let ok = match unsigned.split_once('.') {
                Some((int, frac)) => digits(int) && digits(frac),
                None => digits(unsigned),
            };
            if ok { t.parse().ok() } else { None }
        }
        _ => None,
    }
}

struct Ctx<'a> {
    line: usize,
    errors: &'a mut Vec<FrameIssue>,
    warnings: &'a mut Vec<FrameIssue>,
}

impl Ctx<'_> {
    fn fail(&mut self, field: &str, message: impl Into<String>) {
        self.errors.push(FrameIssue::new(self.line, Some(field), message));
    }
}

enum Coerced {
    Num(f64),
    Str(String),
    Bool(bool),
}

fn coerce(kind: Kind, field: &str, raw: &Value, ctx: &mut Ctx<'_>) -> Option<Coerced> {
    let shown = || json::restore(json::stringify(raw));
    match kind {
        Kind::Num => match coerce_number(Some(raw)) {
            None => ctx.fail(field, format!("{field} must be a number, got {}", shown())),
            Some(n) if n.abs() > COORD => ctx.fail(field, format!("{field} is outside ±{COORD}")),
            Some(n) => return Some(Coerced::Num(round(n))),
        },
        Kind::Weight => match coerce_number(Some(raw)).filter(|n| (100.0..=900.0).contains(n)) {
            None => ctx.fail(field, format!("weight must be 100..900, got {}", shown())),
            Some(n) => return Some(Coerced::Num(js::round(n / 100.0) * 100.0)),
        },
        Kind::Str(max) => match raw.as_str() {
            None => ctx.fail(field, format!("{field} must be a string")),
            Some(s) if js_len(s) > max => ctx.fail(field, format!("{field} is longer than {max} characters")),
            Some(s) => return Some(Coerced::Str(s.to_string())),
        },
        Kind::Bool => match raw {
            Value::Bool(b) => return Some(Coerced::Bool(*b)),
            Value::Number(n) if n.as_f64() == Some(1.0) => return Some(Coerced::Bool(true)),
            Value::Number(n) if n.as_f64() == Some(0.0) => return Some(Coerced::Bool(false)),
            Value::String(s) if s == "1" || s == "true" => return Some(Coerced::Bool(true)),
            Value::String(s) if s == "0" || s == "false" => return Some(Coerced::Bool(false)),
            _ => ctx.fail(field, format!("{field} must be true or false")),
        },
        Kind::Align | Kind::Fit => {
            let list: &[&str] = if matches!(kind, Kind::Align) { &["left", "center", "right"] } else { &["cover", "contain"] };
            match raw.as_str().filter(|s| list.contains(s)) {
                Some(s) => return Some(Coerced::Str(s.to_string())),
                None => ctx.fail(field, format!("{field} must be one of {}", list.join(", "))),
            }
        }
        Kind::Color => match raw.as_str().map(js::trim).filter(|v| is_safe_color(v)) {
            None => ctx.fail(field, format!("{field}{SAFE_INVALID}")),
            Some(v) => {
                if let Some(name) = v.strip_prefix('$')
                    && !default_token_keys().any(|k| k == name)
                {
                    let mut issue = FrameIssue::new(ctx.line, Some(field), format!("unknown token {v}; the default text colour is used"));
                    issue.hint = suggest_token(name, default_token_keys()).map(|h| format!("maybe ${h}"));
                    ctx.warnings.push(issue);
                }
                return Some(Coerced::Str(v.to_string()));
            }
        },
    }
    None
}

const META_KEYS: [&str; 9] = ["v", "screen", "dev", "w", "h", "title", "bg", "x", "y"];

fn parse_header(obj: &Map<String, Value>, ctx: &mut Ctx<'_>) -> Option<FrameMeta> {
    let before = ctx.errors.len();
    for (k, _) in js_entries(obj) {
        if !META_KEYS.contains(&k.as_str()) {
            ctx.warnings.push(FrameIssue::new(ctx.line, Some(k), format!("unknown header field {k} is ignored")));
        }
    }
    if coerce_number(obj.get("v")) != Some(VERSION) {
        ctx.fail("v", "v must be 1");
    }
    let screen = obj.get("screen").and_then(Value::as_str).unwrap_or("");
    if screen_parts(screen).is_none() {
        ctx.fail("screen", "screen must look like screen:<app>/<slug>, lowercase letters, digits, hyphens, dots in the slug");
    }
    let dev = obj.get("dev").and_then(Value::as_str).unwrap_or("");
    if !is_dev_key(dev) {
        ctx.fail("dev", "dev must be a short lowercase key such as m390 or web1200");
    }
    let mut size = |field: &str| match coerce_number(obj.get(field)).filter(|n| (1.0..=4000.0).contains(n)) {
        Some(n) => js::round(n),
        None => {
            ctx.fail(field, format!("{field} must be a number 1..4000"));
            0.0
        }
    };
    let w = size("w");
    let h = size("h");
    let mut pos = |field: &str| {
        let Some(v) = obj.get(field) else { return 0.0 };
        match coerce_number(Some(v)).filter(|n| n.abs() <= COORD * 10.0) {
            Some(n) => round(n),
            None => {
                ctx.fail(field, format!("{field} must be a number"));
                0.0
            }
        }
    };
    let x = pos("x");
    let y = pos("y");
    let bg = match obj.get("bg") {
        Some(v) => match coerce(Kind::Color, "bg", v, ctx) {
            Some(Coerced::Str(c)) => c,
            _ => String::new(),
        },
        None => "$bg".into(),
    };
    let title = match obj.get("title") {
        Some(Value::String(t)) => js_take(t, 120).to_string(),
        Some(_) => {
            ctx.fail("title", "title must be a string");
            String::new()
        }
        None => String::new(),
    };
    (ctx.errors.len() == before).then(|| FrameMeta { screen: screen.into(), dev: dev.into(), w, h, title, bg, x, y })
}

fn parse_element(obj: &Map<String, Value>, ctx: &mut Ctx<'_>) -> Option<CanvasElement> {
    let before = ctx.errors.len();
    let kind = obj.get("t").and_then(Value::as_str).and_then(|t| ELEMENT_TYPES.into_iter().find(|e| e.as_str() == t));
    let Some(t) = kind else {
        let shown = obj.get("t").map_or_else(|| "undefined".to_string(), |v| json::restore(json::stringify(v)));
        ctx.fail("t", format!("t must be one of text, rect, image, icon, button, input, got {shown}"));
        return None;
    };
    let mut out: HashMap<&str, Coerced> = HashMap::new();
    for (field, raw) in js_entries(obj) {
        // the lookup table of the original is a plain object: these names are found on its prototype and do nothing
        if field == "t" || js::is_object_prototype_key(field) {
            continue;
        }
        let Some(spec) = spec_of(t, field) else {
            let also: Vec<&str> = ELEMENT_TYPES.into_iter().filter(|&o| o != t && by_type(o, field).is_some()).map(ElementType::as_str).collect();
            let mut issue = FrameIssue::new(ctx.line, Some(field), format!("field {field} is ignored on {}", t.as_str()));
            issue.hint = (!also.is_empty()).then(|| format!("{field} belongs to {}", also.join(", ")));
            ctx.warnings.push(issue);
            continue;
        };
        if let Some(v) = coerce(spec.kind, field, raw, ctx) {
            out.insert(field.as_str(), v);
        }
    }
    let str_of = |out: &HashMap<&str, Coerced>, k: &str| match out.get(k) {
        Some(Coerced::Str(s)) => Some(s.clone()),
        _ => None,
    };
    let num_of = |out: &HashMap<&str, Coerced>, k: &str| match out.get(k) {
        Some(Coerced::Num(n)) => Some(*n),
        _ => None,
    };
    let bool_of = |out: &HashMap<&str, Coerced>, k: &str| match out.get(k) {
        Some(Coerced::Bool(b)) => Some(*b),
        _ => None,
    };
    let id = str_of(&out, "id").unwrap_or_default();
    if id.is_empty() {
        ctx.fail("id", "id is required");
    } else if !is_element_id(&id) {
        ctx.fail("id", "id may hold letters, digits, - and _ and must start with a letter or digit");
    }
    let w = num_of(&out, "w");
    if w.is_none() {
        ctx.fail("w", "w is required");
    }
    let h = num_of(&out, "h").or_else(|| default_h(t)).or(match t {
        ElementType::Icon => w,
        // measured at render time
        ElementType::Text => Some(0.0),
        _ => None,
    });
    if h.is_none() {
        ctx.fail("h", "h is required");
    }
    if w.is_some_and(|w| w < 0.0) || h.is_some_and(|h| h < 0.0) {
        ctx.fail("w", "w and h cannot be negative");
    }
    let src = str_of(&out, "src");
    if t == ElementType::Image && src.as_deref().is_some_and(|s| !SRC.is_match(s)) {
        ctx.fail("src", "src must be media/<file>.png|jpg|webp|gif|svg or a gora-asset:// address; addresses on the net are blocked");
    }
    let name = str_of(&out, "name");
    if t == ElementType::Icon && name.is_none() {
        ctx.fail("name", "name is required for an icon");
    }
    if ctx.errors.len() > before {
        return None;
    }
    Some(CanvasElement {
        id,
        t,
        p: str_of(&out, "p"),
        x: num_of(&out, "x").unwrap_or(0.0),
        y: num_of(&out, "y").unwrap_or(0.0),
        w: w?,
        h: h?,
        text: str_of(&out, "text"),
        ph: str_of(&out, "ph"),
        size: num_of(&out, "size"),
        weight: num_of(&out, "weight"),
        color: str_of(&out, "color"),
        align: str_of(&out, "align"),
        fill: str_of(&out, "fill"),
        r: num_of(&out, "r"),
        stroke: str_of(&out, "stroke"),
        sw: num_of(&out, "sw"),
        src,
        fit: str_of(&out, "fit"),
        name,
        go: str_of(&out, "go"),
        bind: str_of(&out, "bind"),
        note: str_of(&out, "note"),
        hide: bool_of(&out, "hide"),
        lock: bool_of(&out, "lock"),
    })
}

/// Parses the text of a v1 frame file. Never fails; every problem of every line is in `errors` / `warnings`.
pub fn parse_frame(text: &str) -> ParsedFrame {
    let mut errors: Vec<FrameIssue> = Vec::new();
    let mut warnings: Vec<FrameIssue> = Vec::new();
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut meta = None;
    let mut header_seen = false;
    let mut elements: Vec<CanvasElement> = Vec::new();
    let mut ids: HashSet<String> = HashSet::new();
    let mut parent_lines: HashMap<usize, usize> = HashMap::new();
    for (i, line) in text.split('\n').enumerate() {
        let raw = js::trim(line);
        if raw.is_empty() {
            continue;
        }
        let number = i + 1;
        let obj = match json::parse(raw) {
            Some(Value::Object(obj)) => obj,
            Some(_) => {
                errors.push(FrameIssue::new(number, None, "a line must be a JSON object"));
                header_seen = true;
                continue;
            }
            None => {
                let why = json_error(raw).unwrap_or_else(|| "nested too deeply".into());
                errors.push(FrameIssue::new(number, None, format!("not valid JSON ({})", js_take(&why, 80))));
                header_seen = true;
                continue;
            }
        };
        let mut ctx = Ctx { line: number, errors: &mut errors, warnings: &mut warnings };
        if !header_seen {
            header_seen = true;
            if obj.contains_key("v") || !obj.contains_key("t") {
                meta = parse_header(&obj, &mut ctx);
                continue;
            }
            ctx.errors.push(FrameIssue::new(number, None, "the first line must be the header {\"v\":1,\"screen\":...,\"dev\":...,\"w\":...,\"h\":...}"));
        }
        let Some(mut el) = parse_element(&obj, &mut ctx) else { continue };
        if ids.contains(&el.id) {
            let mut n = 2;
            while ids.contains(&format!("{}_{n}", el.id)) {
                n += 1;
            }
            let renamed = format!("{}_{n}", el.id);
            warnings.push(FrameIssue::new(number, Some("id"), format!("duplicate id {}, renamed to {renamed}", el.id)));
            el.id = renamed;
        }
        ids.insert(el.id.clone());
        if el.p.is_some() {
            parent_lines.insert(elements.len(), number);
        }
        elements.push(el);
        if elements.len() > ELEMENTS {
            errors.push(FrameIssue::new(number, None, "more than 500 elements in one frame"));
            break;
        }
    }
    if !header_seen {
        errors.push(FrameIssue::new(1, None, "the file is empty"));
    }
    // a parent that is not there (or comes later, or is itself) means the frame root
    let mut seen: HashSet<String> = HashSet::new();
    for (i, el) in elements.iter_mut().enumerate() {
        if let Some(p) = el.p.take_if(|p| *p == el.id || !seen.contains(p.as_str())) {
            let line = parent_lines.get(&i).copied().unwrap_or(0);
            warnings.push(FrameIssue::new(line, Some("p"), format!("parent {p} is not an element above this one; the element goes to the frame root")));
        }
        seen.insert(el.id.clone());
    }
    ParsedFrame { ok: errors.is_empty(), frame: meta.map(|meta| CanvasFrame { meta, elements }), errors, warnings }
}

/// The canonical text of a v1 frame: fixed key order, defaults left out, one line per element.
pub fn serialize_frame(frame: &CanvasFrame) -> String {
    let m = &frame.meta;
    let mut out = String::new();
    let mut o = Obj::new(&mut out);
    VERSION.write(o.key("v"));
    o.field("screen", &m.screen).field("dev", &m.dev);
    m.w.write(o.key("w"));
    m.h.write(o.key("h"));
    if !m.title.is_empty() {
        o.field("title", &m.title);
    }
    if m.bg != "$bg" {
        o.field("bg", &m.bg);
    }
    if m.x != 0.0 {
        m.x.write(o.key("x"));
    }
    if m.y != 0.0 {
        m.y.write(o.key("y"));
    }
    o.end();
    out.push('\n');
    for el in &frame.elements {
        let t = el.t;
        let mut o = Obj::new(&mut out);
        let is_default = |key: &str, v: Def| spec_of(t, key).is_some_and(|s| s.def != Def::No && s.def == v);
        o.field("id", &el.id).field("t", t.as_str()).opt("p", &el.p);
        for (key, v) in [("x", el.x), ("y", el.y)] {
            if v != 0.0 {
                round(v).write(o.key(key));
            }
        }
        round(el.w).write(o.key("w"));
        let h_implied = (t == ElementType::Text && el.h == 0.0) || default_h(t) == Some(el.h) || (t == ElementType::Icon && el.h == el.w);
        if !h_implied {
            round(el.h).write(o.key("h"));
        }
        let text = |o: &mut Obj<'_>, key: &'static str, v: &Option<String>| {
            if let Some(v) = v
                && !spec_of(t, key).is_some_and(|s| matches!(s.def, Def::Str(d) if d == v))
            {
                o.field(key, v);
            }
        };
        let number = |o: &mut Obj<'_>, key: &'static str, v: Option<f64>| {
            if let Some(v) = v
                && !is_default(key, Def::Num(v))
            {
                round(v).write(o.key(key));
            }
        };
        text(&mut o, "text", &el.text);
        text(&mut o, "ph", &el.ph);
        number(&mut o, "size", el.size);
        number(&mut o, "weight", el.weight);
        text(&mut o, "color", &el.color);
        text(&mut o, "align", &el.align);
        text(&mut o, "fill", &el.fill);
        number(&mut o, "r", el.r);
        text(&mut o, "stroke", &el.stroke);
        number(&mut o, "sw", el.sw);
        text(&mut o, "src", &el.src);
        text(&mut o, "fit", &el.fit);
        text(&mut o, "name", &el.name);
        text(&mut o, "go", &el.go);
        text(&mut o, "bind", &el.bind);
        text(&mut o, "note", &el.note);
        for (key, v) in [("hide", el.hide), ("lock", el.lock)] {
            if let Some(v) = v
                && !is_default(key, Def::Bool(v))
            {
                o.field(key, &v);
            }
        }
        o.end();
        out.push('\n');
    }
    json::restore(out)
}
