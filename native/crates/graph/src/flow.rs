//! `flow-layout.ts`: one request flow as a single vertical column, and its plain numbered list. Positions are integers.
use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::js;

/// The translator the layout needs. Parameters are already text.
pub trait Translate {
    fn t(&self, key: &str, params: &[(&str, &str)]) -> String;
}

/// Translated strings that came in as data: key to template with `{name}` places. A missing key reads as itself.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Templates(pub HashMap<String, String>);

impl Translate for Templates {
    fn t(&self, key: &str, params: &[(&str, &str)]) -> String {
        match self.0.get(key) {
            Some(template) if !params.is_empty() => interpolate(template, params),
            Some(template) => template.clone(),
            None => key.to_owned(),
        }
    }
}

/// Fills `{name}` places; one with no parameter stays as written.
fn interpolate(template: &str, params: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let name_len = after.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).unwrap_or(after.len());
        let value = (name_len > 0 && after[name_len..].starts_with('}'))
            .then(|| params.iter().find(|p| p.0 == &after[..name_len]))
            .flatten();
        match value {
            Some((_, value)) => {
                out.push_str(value);
                rest = &after[name_len + 1..];
            }
            None => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

pub const PAD: f64 = 12.0;
const COL_W: f64 = 320.0;
const NODE_H: f64 = 34.0;
const DIAMOND_H: f64 = 52.0;
const GAP: f64 = 16.0;
const BRACKET_INSET: f64 = 10.0;
const BRACKET_HEAD: f64 = 14.0;
const BRACKET_PAD_BOTTOM: f64 = 8.0;
const PILL_GAP: f64 = 26.0;
const PILL_H: f64 = 22.0;
const PILL_MAX_W: f64 = 280.0;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Exit {
    pub status: Option<f64>,
    pub code: Option<String>,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Note {
    pub text: String,
}

/// A `FlowStepView`: the fields of every kind of step.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Step {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub confidence: String,
    pub in_loop: Option<bool>,
    pub planned: Option<bool>,
    pub note: Option<Note>,
    pub place: String,
    pub name: String,
    pub role: String,
    pub exits: Option<Vec<Exit>>,
    pub op: String,
    pub tables: Vec<String>,
    pub raw: Option<bool>,
    #[serde(rename = "fn")]
    pub function: String,
    pub recursive: Option<bool>,
    pub service: String,
    pub queue: String,
    pub cond: String,
    pub then: Vec<Step>,
    #[serde(rename = "else")]
    pub otherwise: Option<Vec<Step>>,
    pub exit: Option<Exit>,
    pub steps: Vec<Step>,
    pub statuses: Vec<f64>,
    pub text: String,
}

impl Step {
    fn otherwise(&self) -> &[Step] {
        self.otherwise.as_deref().unwrap_or_default()
    }
    fn note_plain(&self) -> Option<&str> {
        if self.kind == "note" { Some(&self.text) } else { self.note.as_ref().map(|n| n.text.as_str()) }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Collapsible {
    pub expanded: bool,
    pub children: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowNode {
    pub id: String,
    pub shape: &'static str,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// The step's own id.
    pub step_id: String,
    pub kind: String,
    /// At most five words.
    pub label: String,
    /// The whole sentence for the tooltip.
    pub title: String,
    pub icon: &'static str,
    pub planned: bool,
    pub ai: bool,
    pub inexact: bool,
    pub in_loop: bool,
    /// Terminal error step.
    pub error: bool,
    /// Present on a `call` with children.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collapsible: Option<Collapsible>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowPill {
    pub id: String,
    pub owner_id: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub text: String,
    pub status: Option<f64>,
    /// Number of further exits not drawn.
    pub more: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct FlowBracket {
    pub id: String,
    pub kind: &'static str,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub label: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct FlowEdge {
    pub id: String,
    pub kind: &'static str,
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    pub dashed: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct FlowLayout {
    pub nodes: Vec<FlowNode>,
    pub pills: Vec<FlowPill>,
    pub brackets: Vec<FlowBracket>,
    pub edges: Vec<FlowEdge>,
    pub width: f64,
    pub height: f64,
}

pub fn clip_words(text: &str, max: usize) -> String {
    let mut words = text.split(js::is_space).filter(|w| !w.is_empty());
    let mut out = words.by_ref().take(max).collect::<Vec<_>>().join(" ");
    if words.next().is_some() {
        out.push('…');
    }
    out
}

/// `key.replace(/^(a|b):/, "")`
fn without_prefix<'a>(key: &'a str, prefixes: &[&str]) -> &'a str {
    prefixes.iter().find_map(|p| key.strip_prefix(p)).unwrap_or(key)
}

fn tables_text(tables: &[String]) -> String {
    let mut names = tables.iter().map(|t| without_prefix(t, &["table:"]));
    match names.next() {
        None | Some("") => String::new(),
        Some(first) if tables.len() > 1 => format!("{first} +{}", tables.len() - 1),
        Some(first) => first.to_owned(),
    }
}

pub fn flow_icon_key(step: &Step) -> &'static str {
    match step.kind.as_str() {
        "input" => "input",
        "middleware" => "check",
        "db" if step.op == "select" || step.op == "query" => "read",
        "db" => "write",
        "call" | "external" => "call",
        "publish" | "consume" => "event",
        "respond" => "respond",
        "throw" => "error",
        "branch" => "branch",
        _ => "note",
    }
}

/// The generated plain label of a step, before the five-word cut.
pub fn step_text(step: &Step, t: &dyn Translate) -> String {
    if let Some(note) = step.note_plain().filter(|n| !n.is_empty()) {
        return note.to_owned();
    }
    match step.kind.as_str() {
        "input" => t.t(&format!("structure.flow.step.input.{}", step.place), &[]),
        "middleware" => match step.role.as_str() {
            "authn" => t.t("structure.flow.step.authn", &[]),
            "authz" => t.t("structure.flow.step.authz", &[]),
            _ => t.t("structure.flow.step.check", &[("name", &step.name)]),
        },
        "db" => {
            let tables = tables_text(&step.tables);
            let key = if step.raw == Some(true) { "raw" } else { &step.op };
            t.t(&format!("structure.flow.step.db.{key}"), &[("tables", &tables)])
        }
        "call" => {
            let key = if step.recursive == Some(true) { "structure.flow.step.callAgain" } else { "structure.flow.step.call" };
            t.t(key, &[("fn", &step.function)])
        }
        "external" => t.t("structure.flow.step.external", &[("service", without_prefix(&step.service, &["service:", "queue:", "unit:"]))]),
        "publish" => t.t("structure.flow.step.publish", &[("queue", without_prefix(&step.queue, &["service:", "queue:", "unit:"]))]),
        "consume" => t.t("structure.flow.step.consume", &[("queue", without_prefix(&step.queue, &["service:", "queue:", "unit:"]))]),
        "branch" => t.t("structure.flow.step.branch", &[("cond", &step.cond)]),
        "tx" => t.t("structure.flow.step.tx", &[]),
        "respond" => {
            let or = format!(" {} ", t.t("structure.flow.or", &[]));
            let mut statuses =
                step.statuses.iter().map(|&s| gora_jsval::number_to_string(s)).collect::<Vec<_>>().join(&or);
            if statuses.is_empty() {
                statuses = "200".into();
            }
            t.t("structure.flow.step.respond", &[("statuses", &statuses)])
        }
        "throw" => exit_text(&step.exit.clone().unwrap_or_default(), t),
        _ => step.label.clone(),
    }
}

pub fn exit_text(exit: &Exit, t: &dyn Translate) -> String {
    let why = [&exit.message, &exit.code].into_iter().flatten().find(|s| !s.is_empty());
    let head = match exit.status {
        None => t.t("structure.flow.exit.error", &[]),
        Some(status) => gora_jsval::number_to_string(status),
    };
    match why {
        Some(why) => format!("{head} · {why}"),
        None => head,
    }
}

fn node_for(step: &Step, t: &dyn Translate) -> FlowNode {
    let text = step_text(step, t);
    FlowNode {
        id: String::new(),
        shape: "box",
        x: 0.0,
        y: 0.0,
        w: 0.0,
        h: 0.0,
        step_id: step.id.clone(),
        kind: step.kind.clone(),
        label: clip_words(&text, 5),
        title: text,
        icon: flow_icon_key(step),
        planned: step.planned == Some(true),
        ai: step.note.is_some() || step.confidence == "ai",
        inexact: step.confidence == "inexact",
        in_loop: step.in_loop == Some(true),
        error: step.kind == "throw",
        collapsible: None,
    }
}

/// Call ids whose children are shown, or hidden when listed in `collapsed`. Default: depth 0 calls open, deeper closed.
#[derive(Default)]
pub struct FlowOptions {
    pub expanded: HashSet<String>,
    pub collapsed: HashSet<String>,
}

struct Column<'a> {
    t: &'a dyn Translate,
    opts: &'a FlowOptions,
    cx: f64,
    y: f64,
    /// (node id, bottom) of the node the next one hangs from.
    prev: Option<(String, f64)>,
    max_right: f64,
    seq: usize,
    out: FlowLayout,
}

impl Column<'_> {
    fn id(&mut self, prefix: char) -> String {
        let id = format!("{prefix}{}", self.seq);
        self.seq += 1;
        id
    }

    fn width_at(depth: usize) -> f64 {
        COL_W - depth as f64 * 2.0 * BRACKET_INSET
    }

    /// Adds the node of a step under the last one; returns its index.
    fn add_node(&mut self, step: &Step, depth: usize, shape: &'static str, collapsible: Option<Collapsible>) -> usize {
        let w = Self::width_at(depth);
        let h = if shape == "diamond" { DIAMOND_H } else { NODE_H };
        if self.prev.is_some() {
            self.y += GAP;
        }
        let id = self.id('n');
        let node = FlowNode { id, shape, x: self.cx - w / 2.0, y: self.y, w, h, collapsible, ..node_for(step, self.t) };
        if let Some((_, bottom)) = self.prev {
            let edge = FlowEdge { id: self.id('e'), kind: "main", x1: self.cx, y1: bottom, x2: self.cx, y2: node.y, dashed: node.planned };
            self.out.edges.push(edge);
        }
        self.prev = Some((node.id.clone(), node.y + node.h));
        self.y += h;
        self.out.nodes.push(node);
        self.out.nodes.len() - 1
    }

    fn add_pills(&mut self, node: usize, exits: &[Exit]) {
        let Some(first) = exits.first() else { return };
        let text = exit_text(first, self.t);
        let w = js::min(PILL_MAX_W, js::max(60.0, js::round(gora_jsval::js_len(&text) as f64 * 7.4) + 34.0));
        let node = &self.out.nodes[node];
        let (owner_id, right, middle) = (node.id.clone(), node.x + node.w, node.y + node.h / 2.0);
        let x = right + PILL_GAP;
        let pill = FlowPill {
            id: self.id('p'),
            owner_id,
            x,
            y: middle - PILL_H / 2.0,
            w,
            h: PILL_H,
            text,
            status: first.status,
            more: exits.len() - 1,
        };
        self.out.pills.push(pill);
        let edge = FlowEdge { id: self.id('e'), kind: "exit", x1: right, y1: middle, x2: x, y2: middle, dashed: false };
        self.out.edges.push(edge);
        self.max_right = js::max(self.max_right, x + w);
    }

    fn bracket(&mut self, kind: &'static str, label: String, depth: usize, list: &[Step], inner_depth: usize, call_depth: usize) {
        // the frame starts half a gap below the previous node; the first child adds its own gap below the head
        let top = if self.prev.is_some() { self.y + GAP / 2.0 } else { self.y };
        self.y = top + if label.is_empty() { 0.0 } else { BRACKET_HEAD };
        self.walk(list, inner_depth, call_depth);
        self.y += BRACKET_PAD_BOTTOM;
        let w = Self::width_at(depth);
        let bracket = FlowBracket { id: self.id('b'), kind, x: self.cx - w / 2.0, y: top, w, h: self.y - top, label };
        self.out.brackets.push(bracket);
    }

    fn walk(&mut self, list: &[Step], depth: usize, call_depth: usize) {
        for step in list {
            match step.kind.as_str() {
                "branch" => {
                    let node = self.add_node(step, depth, "diamond", None);
                    if let Some(exit) = &step.exit {
                        self.add_pills(node, std::slice::from_ref(exit));
                    } else if !step.then.is_empty() {
                        let label = self.t.t("structure.flow.then", &[]);
                        self.bracket("then", label, depth, &step.then, depth + 1, call_depth);
                    }
                    if !step.otherwise().is_empty() {
                        let label = self.t.t("structure.flow.else", &[]);
                        self.bracket("else", label, depth, step.otherwise(), depth + 1, call_depth);
                    }
                }
                "tx" => {
                    let label = self.t.t("structure.flow.tx", &[]);
                    self.bracket("tx", label, depth, &step.steps, depth + 1, call_depth);
                }
                "call" => {
                    let has_children = !step.steps.is_empty();
                    let open = has_children
                        && (!self.opts.collapsed.contains(&step.id) && (self.opts.expanded.contains(&step.id) || call_depth == 0));
                    let collapsible =
                        has_children.then(|| Collapsible { expanded: open, children: count_steps(&step.steps) });
                    self.add_node(step, depth, "box", collapsible);
                    if open {
                        self.bracket("call", String::new(), depth, &step.steps, depth + 1, call_depth + 1);
                    }
                }
                "middleware" => {
                    let node = self.add_node(step, depth, "box", None);
                    self.add_pills(node, step.exits.as_deref().unwrap_or_default());
                }
                _ => {
                    self.add_node(step, depth, "box", None);
                }
            }
        }
    }
}

pub fn layout_flow(steps: &[Step], t: &dyn Translate, opts: &FlowOptions) -> FlowLayout {
    let mut column = Column {
        t,
        opts,
        cx: PAD + COL_W / 2.0,
        y: PAD,
        prev: None,
        max_right: PAD + COL_W,
        seq: 0,
        out: FlowLayout { nodes: vec![], pills: vec![], brackets: vec![], edges: vec![], width: 0.0, height: 0.0 },
    };
    column.walk(steps, 0, 0);
    column.out.width = column.max_right + PAD;
    column.out.height = column.y + PAD;
    column.out
}

/// Steps counted recursively (what hides behind a collapsed call).
pub fn count_steps(steps: &[Step]) -> usize {
    steps
        .iter()
        .map(|s| match s.kind.as_str() {
            "call" | "tx" => 1 + count_steps(&s.steps),
            "branch" => 1 + count_steps(&s.then) + count_steps(s.otherwise()),
            _ => 1,
        })
        .sum()
}

#[derive(Clone, Debug, Serialize)]
pub struct FlowListRow {
    pub n: usize,
    pub id: String,
    pub text: String,
    pub icon: &'static str,
    pub indent: usize,
    pub planned: bool,
    pub ai: bool,
    pub inexact: bool,
    /// Error exit text of a guard.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<String>,
    pub error: bool,
}

/// The compact variant: plain numbered steps, calls and transactions flattened away.
pub fn flatten_flow(steps: &[Step], t: &dyn Translate) -> Vec<FlowListRow> {
    fn push(rows: &mut Vec<FlowListRow>, step: &Step, indent: usize, exit: Option<String>, t: &dyn Translate) {
        let node = node_for(step, t);
        rows.push(FlowListRow {
            n: rows.len() + 1,
            id: step.id.clone(),
            text: node.title,
            icon: node.icon,
            indent,
            planned: node.planned,
            ai: node.ai,
            inexact: node.inexact,
            exit,
            error: node.error,
        });
    }
    fn walk(rows: &mut Vec<FlowListRow>, list: &[Step], indent: usize, t: &dyn Translate) {
        for step in list {
            match step.kind.as_str() {
                "branch" => {
                    push(rows, step, indent, step.exit.as_ref().map(|e| exit_text(e, t)), t);
                    if step.exit.is_none() {
                        walk(rows, &step.then, indent + 1, t);
                    }
                    walk(rows, step.otherwise(), indent + 1, t);
                }
                "tx" => walk(rows, &step.steps, indent, t),
                "call" => {
                    if step.steps.is_empty() {
                        push(rows, step, indent, None, t);
                    } else {
                        if step.note_plain().is_some_and(|n| !n.is_empty()) {
                            push(rows, step, indent, None, t);
                        }
                        walk(rows, &step.steps, indent, t);
                    }
                }
                "middleware" => {
                    let exit = step.exits.as_ref().and_then(|e| e.first()).map(|e| exit_text(e, t));
                    push(rows, step, indent, exit, t);
                }
                _ => push(rows, step, indent, None, t),
            }
        }
    }
    let mut rows = Vec::new();
    walk(&mut rows, steps, 0, t);
    rows
}
