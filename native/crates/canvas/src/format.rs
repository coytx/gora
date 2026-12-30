//! The board file, v2: one JSONL file per board. Line 1 is the header, every next line one node (the first is the root), the line
//! order is the depth-first z-order. Keys are written in a fixed order, defaults are left out, `ext` is key-sorted: parse, write,
//! parse, write gives the same bytes. Parsing reports everything at once: a bad line is skipped, a bad field dropped.
use crate::json::{self, pretty_file, sort_keys};
use crate::model::*;
use crate::schema::{self, Cx, Fields, boolean, record, text};
use crate::translit::translit;
use crate::write::{Obj, WriteJson, to_value};
use crate::js;
use indexmap::IndexMap;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;

pub const CANVAS_DIR: &str = "canvas";
pub const CANVAS_FORMAT_VERSION: u32 = 2;

pub mod limits {
    /// One board file, in UTF-8 bytes.
    pub const FILE_BYTES: usize = 2 * 1024 * 1024;
    /// Nodes in one board.
    pub const NODES: usize = 5000;
    /// Boards per import and per document read.
    pub const BOARDS: usize = 1200;
    /// One image in `media/`, in bytes.
    pub const MEDIA_BYTES: usize = 8 * 1024 * 1024;
    /// A small metadata file (index, variables, components, styles).
    pub const META_BYTES: usize = 2 * 1024 * 1024;
}

/// A problem of a file, with the line it is on.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct FrameIssue {
    pub line: usize,
    pub field: Option<String>,
    pub message: String,
    pub hint: Option<String>,
}

impl FrameIssue {
    pub fn new(line: usize, field: Option<&str>, message: impl Into<String>) -> Self {
        FrameIssue { line, field: field.map(str::to_string), message: message.into(), hint: None }
    }
}

impl WriteJson for FrameIssue {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        (self.line as f64).write(o.key("line"));
        o.opt("field", &self.field).field("message", &self.message).opt("hint", &self.hint);
        o.end();
    }
}

#[derive(Debug, Clone)]
pub struct ParsedBoard {
    /// True when there is no error at all (warnings aside).
    pub ok: bool,
    pub board: Option<Board>,
    pub errors: Vec<FrameIssue>,
    pub warnings: Vec<FrameIssue>,
}

fn id_value(v: &Value, cx: &mut Cx) -> Option<String> {
    let s = schema::string(v, cx)?;
    if !is_id(&s) {
        cx.add("Invalid");
    }
    Some(s)
}

/// `z.number().finite()`: no coercion and no rounding.
fn finite(v: &Value, cx: &mut Cx) -> Option<f64> {
    let n = schema::raw_number(v, cx)?;
    if !n.is_finite() {
        cx.add("Number must be finite");
    }
    Some(n)
}

fn count(v: &Value, cx: &mut Cx) -> Option<f64> {
    let n = schema::raw_number(v, cx)?;
    if n.fract() != 0.0 || !n.is_finite() {
        cx.add("Expected integer, received float");
    }
    if n < 0.0 {
        cx.add("Number must be greater than or equal to 0");
    }
    Some(n)
}

fn rev(v: &Value, cx: &mut Cx) -> Option<String> {
    text::<40>(v, cx)
}

fn qa_check(v: &Value, cx: &mut Cx) -> Option<QaCheck> {
    let mut f = Fields::new(v, cx)?;
    let r = f.req(cx, "rev", rev);
    let errors = f.req(cx, "errors", count);
    let warns = f.req(cx, "warns", count);
    let measured = f.req(cx, "measured", boolean);
    let at = f.req(cx, "at", schema::raw_number);
    f.ok.then_some(())?;
    Some(QaCheck { rev: r?, errors: errors?, warns: warns?, measured: measured?, at: at? })
}

fn qa_shot(v: &Value, cx: &mut Cx) -> Option<QaShot> {
    let mut f = Fields::new(v, cx)?;
    let r = f.req(cx, "rev", rev);
    let scale = f.req(cx, "scale", schema::raw_number);
    let at = f.req(cx, "at", schema::raw_number);
    f.ok.then_some(())?;
    Some(QaShot { rev: r?, scale: scale?, at: at? })
}

fn qa_shots(v: &Value, cx: &mut Cx) -> Option<IndexMap<Seen, QaShot>> {
    let mut f = Fields::new(v, cx)?;
    let light = f.opt(cx, "light", qa_shot);
    let dark = f.opt(cx, "dark", qa_shot);
    f.ok.then_some(())?;
    Some([(Seen::Light, light), (Seen::Dark, dark)].into_iter().filter_map(|(k, v)| v.map(|v| (k, v))).collect())
}

fn qa_critic(v: &Value, cx: &mut Cx) -> Option<QaCritic> {
    let mut f = Fields::new(v, cx)?;
    let r = f.req(cx, "rev", rev);
    let blockers = f.req(cx, "blockers", count);
    let majors = f.req(cx, "majors", count);
    let at = f.req(cx, "at", schema::raw_number);
    let summary = f.req(cx, "summary", text::<4000>);
    let rounds = f.opt(cx, "rounds", count);
    f.ok.then_some(())?;
    Some(QaCritic { rev: r?, blockers: blockers?, majors: majors?, at: at?, summary: summary?, rounds })
}

fn qa_revs(v: &Value, cx: &mut Cx) -> Option<IndexMap<String, String>> {
    record(v, cx, rev)
}

fn qa_comps(v: &Value, cx: &mut Cx) -> Option<IndexMap<Seen, IndexMap<String, String>>> {
    let mut f = Fields::new(v, cx)?;
    let light = f.opt(cx, "light", qa_revs);
    let dark = f.opt(cx, "dark", qa_revs);
    let critic = f.opt(cx, "critic", qa_revs);
    f.ok.then_some(())?;
    Some([(Seen::Light, light), (Seen::Dark, dark), (Seen::Critic, critic)].into_iter().filter_map(|(k, v)| v.map(|v| (k, v))).collect())
}

/// A record of checks that does not fit the schema is dropped whole.
fn board_qa(v: &Value) -> Option<BoardQa> {
    let mut cx = Cx::default();
    let mut f = Fields::new(v, &mut cx)?;
    let check = f.opt(&mut cx, "check", qa_check);
    let shots = f.opt(&mut cx, "shots", qa_shots);
    let critic = f.opt(&mut cx, "critic", qa_critic);
    let comps = f.opt(&mut cx, "comps", qa_comps);
    (f.ok && cx.count == 0).then(|| BoardQa { check, shots, critic, comps, ..BoardQa::default() })
}

fn parse_header(v: &Value, cx: &mut Cx) -> Option<BoardHeader> {
    let mut f = Fields::new(v, cx)?;
    if f.map.get("v").and_then(Value::as_f64) != Some(2.0) {
        cx.at("v", |cx| cx.add("Invalid literal value, expected 2"));
    }
    if f.map.get("kind").and_then(Value::as_str) != Some("board") {
        cx.at("kind", |cx| cx.add("Invalid literal value, expected \"board\""));
    }
    let id = f.req(cx, "id", id_value);
    let name = f.req(cx, "name", text::<400>);
    let page = f.req(cx, "page", text::<120>);
    let x = f.req(cx, "x", finite);
    let y = f.req(cx, "y", finite);
    let screen = f.opt(cx, "screen", text::<200>);
    let dev = f.opt(cx, "dev", text::<16>);
    let section = f.opt(cx, "section", text::<120>);
    let status = f.opt(cx, "status", BoardStatus::parse);
    let qa = f.map.get("qa").and_then(board_qa);
    if !f.ok || cx.count > 0 {
        return None;
    }
    Some(BoardHeader { id: id?, name: name?, page: page?, x: x?, y: y?, screen, dev, section, status, qa })
}

/// One node object (a line, or a Figma node mapped by the importer). Invalid known fields are dropped and listed.
pub fn parse_node_object(raw: &Map<String, Value>, line: usize, errors: &mut Vec<FrameIssue>, warnings: &mut Vec<FrameIssue>) -> Option<Node> {
    let Some(id) = raw.get("id").and_then(Value::as_str).filter(|id| is_id(id)) else {
        errors.push(FrameIssue::new(line, Some("id"), "id is required: 1-120 characters of A-Za-z0-9_.:;-"));
        return None;
    };
    let text_of = |key: &str| raw.get(key).and_then(Value::as_str).filter(|s| json::overflow(s).is_none());
    let name = match text_of("name") {
        Some(name) => gora_jsval::js_take(name, 400).to_string(),
        None => {
            warnings.push(FrameIssue::new(line, Some("name"), "name is missing: the id is used"));
            id.to_string()
        }
    };
    let mut ext = Map::new();
    let kind = text_of("type");
    let node_type = kind.and_then(NodeType::from_str).unwrap_or_else(|| {
        match kind {
            Some(t) => {
                ext.insert("_type".into(), Value::String(t.to_string()));
            }
            None => errors.push(FrameIssue::new(line, Some("type"), "type is required (FRAME, TEXT, RECTANGLE ...)")),
        }
        NodeType::Unsupported
    });
    let mut node = Node::new(id, node_type, name);
    if let Some(p) = raw.get("p") {
        match p.as_str().filter(|p| is_id(p)) {
            Some(p) => node.p = Some(p.to_string()),
            None => errors.push(FrameIssue::new(line, Some("p"), "p must be the id of the parent node")),
        }
    }
    let mut bag = None;
    let mut take = |key: &String, value: &Value, node: &mut Node, ext: &mut Map<String, Value>| {
        if matches!(key.as_str(), "id" | "type" | "name" | "p" | "__proto__") {
            return;
        }
        match Field::from_name(key) {
            Some(field) => {
                let mut cx = Cx::default();
                match FieldValue::parse(field, value, &mut cx) {
                    Some(FieldValue::Ext(map)) if cx.count == 0 => bag = Some(map),
                    Some(v) if cx.count == 0 => node.set(v),
                    _ => errors.push(FrameIssue::new(line, Some(key), field_message(&cx))),
                }
            }
            None => {
                ext.insert(key.clone(), value.clone());
            }
        }
    };
    // errors are listed in the object's own order, which puts array indices first
    if raw.keys().any(|k| json::is_index(k)) {
        for (key, value) in gora_jsval::js_entries(raw) {
            take(key, value, &mut node, &mut ext);
        }
    } else {
        for (key, value) in raw {
            take(key, value, &mut node, &mut ext);
        }
    }
    // `ext` given as a field comes first
    let merged = match bag {
        Some(mut bag) => {
            bag.extend(ext);
            bag
        }
        None => ext,
    };
    if !merged.is_empty() {
        node.ext = Some(merged);
    }
    Some(node)
}

fn write_node_line(out: &mut String, n: &Node) {
    let mut o = Obj::new(out);
    o.field("id", &n.id).field("type", &n.node_type).field("name", &n.name).opt("p", &n.p);
    n.write_fields(&mut o);
    if let Some(ext) = n.ext.as_ref().filter(|e| !e.is_empty()) {
        sort_keys(&Value::Object(ext.clone())).write(o.key("ext"));
    }
    o.end();
}

/// Appends the canonical line of a node (no newline).
pub(crate) fn push_node_line(out: &mut String, n: &Node) {
    let start = out.len();
    write_node_line(out, n);
    if out.as_bytes()[start..].windows(2).any(|w| w == [0xF3, 0xB0]) {
        let line = json::restore(out.split_off(start));
        out.push_str(&line);
    }
}

/// The canonical line of a node: fixed key order, defaults dropped, `ext` sorted.
pub fn node_line(n: &Node) -> String {
    let mut out = String::with_capacity(256);
    push_node_line(&mut out, n);
    out
}

fn write_header(out: &mut String, h: &BoardHeader) {
    let mut o = Obj::new(out);
    2.0_f64.write(o.key("v"));
    o.field("kind", "board").field("id", &h.id).field("name", &h.name).field("page", &h.page);
    h.x.write(o.key("x"));
    h.y.write(o.key("y"));
    o.opt("screen", &h.screen).opt("dev", &h.dev).opt("section", &h.section).opt("status", &h.status);
    if let Some(qa) = h.qa.as_ref().filter(|qa| !qa.is_empty()) {
        qa.write(o.key("qa"));
    }
    o.end();
}

pub fn header_line(h: &BoardHeader) -> String {
    let mut out = String::with_capacity(128);
    write_header(&mut out, h);
    json::restore(out)
}

pub fn serialize_board(board: &Board) -> String {
    let mut out = String::with_capacity(256 * (board.nodes.len() + 1));
    write_header(&mut out, &board.header);
    for n in &board.nodes {
        out.push('\n');
        write_node_line(&mut out, n);
    }
    out.push('\n');
    json::restore(out)
}

fn failed(errors: Vec<FrameIssue>, warnings: Vec<FrameIssue>) -> ParsedBoard {
    ParsedBoard { ok: false, board: None, errors, warnings }
}

pub fn parse_board(text: &str) -> ParsedBoard {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    if text.len() > limits::FILE_BYTES {
        errors.push(FrameIssue::new(1, None, format!("the board is larger than {} bytes", limits::FILE_BYTES)));
        return failed(errors, warnings);
    }
    let mut lines: Vec<&str> = text.split('\n').collect();
    while lines.last().is_some_and(|l| js::trim(l).is_empty()) {
        lines.pop();
    }
    let Some(first) = lines.first() else {
        errors.push(FrameIssue::new(1, None, "the file is empty: line 1 must be the board header"));
        return failed(errors, warnings);
    };
    // a line that is too deep must not look like a broken one: an edit would write the board back without it
    if let Some(at) = lines.iter().position(|line| json::too_deep(line.as_bytes())) {
        errors.push(FrameIssue::new(at + 1, None, format!("nested deeper than {} levels: the board is not read", json::MAX_JSON_DEPTH)));
        return failed(errors, warnings);
    }
    let Some(head) = json::parse_overflow(first) else {
        errors.push(FrameIssue::new(1, None, "line 1 is not JSON: it must be the board header"));
        return failed(errors, warnings);
    };
    let mut cx = Cx::default();
    let Some(header) = parse_header(&head, &mut cx) else {
        errors.extend(cx.issues.into_iter().take(6).map(|i| FrameIssue::new(1, Some(&i.path), i.message)));
        return failed(errors, warnings);
    };
    if lines.len() - 1 > limits::NODES {
        errors.push(FrameIssue::new(limits::NODES + 2, None, format!("more than {} nodes in one board", limits::NODES)));
    }
    let mut nodes: Vec<Node> = Vec::with_capacity(lines.len().min(limits::NODES + 1));
    let mut seen: HashSet<String> = HashSet::new();
    for (i, line) in lines.iter().enumerate().skip(1).take(limits::NODES) {
        if js::trim(line).is_empty() {
            continue;
        }
        let raw = match json::parse_overflow(line) {
            Some(Value::Object(raw)) => raw,
            Some(_) => {
                errors.push(FrameIssue::new(i + 1, None, "a node is a JSON object"));
                continue;
            }
            None => {
                errors.push(FrameIssue::new(i + 1, None, "not JSON: one node per line"));
                continue;
            }
        };
        let Some(mut node) = parse_node_object(&raw, i + 1, &mut errors, &mut warnings) else { continue };
        if seen.contains(&node.id) {
            let mut k = 2;
            while seen.contains(&format!("{}~{k}", node.id)) {
                k += 1;
            }
            let renamed = format!("{}~{k}", node.id);
            warnings.push(FrameIssue::new(i + 1, Some("id"), format!("duplicate id {}: renamed to {renamed}", node.id)));
            node.id = renamed;
        }
        seen.insert(node.id.clone());
        nodes.push(node);
    }
    let Some(root) = nodes.first_mut() else {
        errors.push(FrameIssue::new(2, None, "the board has no nodes: the first node line is the root frame"));
        return failed(errors, warnings);
    };
    if root.id != header.id {
        warnings.push(FrameIssue::new(2, Some("id"), format!("the root node id {} differs from the board id {}", root.id, header.id)));
    }
    root.p = None;
    repair_parents(&mut nodes, &mut warnings);
    ParsedBoard { ok: errors.is_empty(), board: Some(Board { header, nodes }), errors, warnings }
}

/// A missing parent and a parent chain that loops put the node under the root.
fn repair_parents(nodes: &mut [Node], warnings: &mut Vec<FrameIssue>) {
    let index: HashMap<&str, usize> = nodes.iter().enumerate().map(|(i, n)| (n.id.as_str(), i)).collect();
    let mut parent: Vec<Option<usize>> = nodes.iter().map(|n| n.p.as_deref().and_then(|p| index.get(p).copied())).collect();
    let mut moved = Vec::new();
    for idx in 1..nodes.len() {
        let n = &nodes[idx];
        if parent[idx].is_none() {
            let message = match &n.p {
                None => "no parent: put under the root".to_string(),
                Some(p) => format!("parent {p} does not exist: put under the root"),
            };
            warnings.push(FrameIssue::new(idx + 2, Some("p"), message));
            parent[idx] = Some(0);
            moved.push(idx);
            continue;
        }
        let mut cur = parent[idx];
        for _ in 0..=nodes.len() {
            let Some(c) = cur else { break };
            if c == idx {
                warnings.push(FrameIssue::new(idx + 2, Some("p"), "the parent chain loops: put under the root"));
                parent[idx] = Some(0);
                moved.push(idx);
                break;
            }
            cur = parent[c];
        }
    }
    drop(index);
    if let Some(root) = nodes.first().map(|n| n.id.clone()) {
        for idx in moved {
            nodes[idx].p = Some(root.clone());
        }
    }
}

pub fn serialize_index(index: &CanvasIndex) -> String {
    let pages: Vec<Value> = index
        .pages
        .iter()
        .map(|p| {
            let mut o = Map::new();
            o.insert("id".into(), p.id.clone().into());
            o.insert("name".into(), p.name.clone().into());
            o.insert("dir".into(), p.dir.clone().into());
            if let Some(c) = p.background_color.as_ref().filter(|c| !c.is_empty()) {
                o.insert("backgroundColor".into(), c.clone().into());
            }
            if let Some(f) = p.flow_starting_points.as_ref().filter(|f| !f.is_empty()) {
                o.insert("flowStartingPoints".into(), Value::Array(f.clone()));
            }
            if let Some(d) = p.prototype_device.as_ref().filter(|d| js::truthy(d)) {
                o.insert("prototypeDevice".into(), sort_keys(d));
            }
            Value::Object(o)
        })
        .collect();
    let mut out = Map::new();
    out.insert("v".into(), 2.into());
    if let Some(source) = index.source.as_ref().filter(|s| js::truthy(s)) {
        out.insert("source".into(), source.clone());
    }
    out.insert("pages".into(), Value::Array(pages));
    pretty_file(&Value::Object(out))
}

/// `^[A-Za-z0-9._-]{1,80}$`
pub fn is_page_dir(dir: &str) -> bool {
    (1..=80).contains(&dir.len()) && dir.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn parse_index(text: Option<&str>) -> CanvasIndex {
    fn read(raw: &Value) -> Option<CanvasIndex> {
        if raw.is_null() {
            return None;
        }
        let mut pages = Vec::new();
        for p in raw.get("pages").and_then(Value::as_array).into_iter().flatten() {
            if p.is_null() {
                return None;
            }
            let s = |k: &str| p.get(k).and_then(Value::as_str).map(str::to_string);
            let (Some(id), Some(name), Some(dir)) = (s("id"), s("name"), s("dir")) else { continue };
            if !is_page_dir(&dir) || dir == "." || dir == ".." {
                continue;
            }
            pages.push(PageInfo {
                id,
                name,
                dir,
                background_color: s("backgroundColor"),
                flow_starting_points: p.get("flowStartingPoints").and_then(Value::as_array).cloned(),
                prototype_device: p.get("prototypeDevice").filter(|d| js::truthy(d)).cloned(),
            });
        }
        let source = raw.get("source").filter(|s| s.get("fileKey").is_some_and(Value::is_string)).cloned();
        Some(CanvasIndex { source, pages })
    }
    text.filter(|t| !t.is_empty()).and_then(json::parse).and_then(|raw| read(&raw)).unwrap_or_default()
}

/// Fails on a value over the schema's limits (`VariablesSchema.parse` throws).
pub fn serialize_variables(v: &VariablesFile) -> Result<String, String> {
    let mut cx = Cx::default();
    match VariablesFile::parse(&to_value(v), &mut cx) {
        Some(parsed) if cx.count == 0 => {
            let mut raw = Map::new();
            raw.insert("collections".into(), Value::Array(parsed.collections.iter().map(to_value).collect()));
            Ok(pretty_file(&Value::Object(raw)))
        }
        _ => Err(field_message(&cx)),
    }
}

pub fn parse_variables(text: Option<&str>) -> VariablesFile {
    let parse = |raw: Value| {
        let mut cx = Cx::default();
        VariablesFile::parse(&raw, &mut cx).filter(|_| cx.count == 0)
    };
    text.filter(|t| !t.is_empty()).and_then(json::parse).and_then(parse).unwrap_or_default()
}

/// `components.json` and `styles.json`: written with sorted keys.
pub fn serialize_record(rec: &Map<String, Value>) -> String {
    pretty_file(&sort_keys(&Value::Object(rec.clone())))
}

pub fn parse_record(text: Option<&str>) -> Map<String, Value> {
    match text.filter(|t| !t.is_empty()).and_then(json::parse) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

/// A board id has `:` and `;`, which are not good in a path: they become `-` and `_`.
pub fn id_to_file(id: &str) -> String {
    id.replace(':', "-").replace(';', "_")
}

pub fn slug_of(name: &str) -> String {
    let mut out = String::new();
    let mut gap = false;
    for c in translit(&name.to_lowercase()).nfkd() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap && !out.is_empty() {
                out.push('-');
            }
            gap = false;
            out.push(c);
            if out.len() >= 40 {
                break;
            }
        } else {
            gap = true;
        }
    }
    out.truncate(40);
    if out.is_empty() { "board".into() } else { out }
}

pub fn board_file_name(h: &BoardHeader) -> String {
    file_name_for(&h.id, &h.name)
}

pub fn file_name_for(id: &str, name: &str) -> String {
    format!("{}.{}.jsonl", slug_of(name), id_to_file(id))
}
