//! `sequence-layout.ts`: a process sequence diagram with swimlanes.
use std::collections::HashMap;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::flow::clip_words;
use crate::js;

const PAD: f64 = 12.0;
const HEADER_H: f64 = 44.0;
const LANE_MIN: f64 = 150.0;
const LANE_MAX: f64 = 220.0;
const LABEL_H: f64 = 16.0;
const ARROW_GAP: f64 = 8.0;
const NOTE_H: f64 = 14.0;
const ROW_TAIL: f64 = 8.0;
const FRAG_HEAD: f64 = 20.0;
const FRAG_PAD: f64 = 8.0;
const FRAG_INSET: f64 = 10.0;
const ELSE_H: f64 = 18.0;
const EXIT_H: f64 = 24.0;
const SELF_W: f64 = 30.0;
const EXIT_GAP: f64 = 14.0;
const EXIT_MAX_W: f64 = 250.0;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Actor {
    pub id: String,
    pub kind: String,
    pub label: String,
}

/// Keeps an explicit `null` apart from an absent field.
fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

/// A `SeqItem`: a message (`t: "msg"`) or a fragment (`t: "frag"`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SeqItem {
    pub t: String,
    pub id: String,
    pub from: String,
    pub to: String,
    pub kind: String,
    pub label: String,
    pub note: Option<String>,
    pub confidence: String,
    pub status: Option<String>,
    #[serde(rename = "ref", deserialize_with = "present")]
    pub reference: Option<Value>,
    pub dashed: Option<bool>,
    pub cond: String,
    pub items: Vec<SeqItem>,
    #[serde(rename = "else")]
    pub otherwise: Option<Vec<SeqItem>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Lane {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub x: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MsgRow {
    pub id: String,
    pub y: f64,
    pub h: f64,
    /// Arrow line y.
    pub arrow_y: f64,
    pub x1: f64,
    pub x2: f64,
    #[serde(rename = "self")]
    pub own: bool,
    pub label: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub kind: String,
    pub dashed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    pub ai: bool,
    pub inexact: bool,
    #[serde(rename = "ref", skip_serializing_if = "Option::is_none")]
    pub reference: Option<Value>,
    pub depth: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct ExitRow {
    pub id: String,
    pub y: f64,
    pub h: f64,
    /// Lane centre the pill hangs off.
    pub x: f64,
    pub w: f64,
    pub label: String,
    pub title: String,
    #[serde(rename = "ref", skip_serializing_if = "Option::is_none")]
    pub reference: Option<Value>,
    pub depth: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Row {
    Msg(MsgRow),
    Exit(ExitRow),
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frag {
    pub id: String,
    pub kind: String,
    pub cond: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub depth: usize,
    /// y of the divider between the two halves of an alt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub else_y: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeqLayout {
    pub lanes: Vec<Lane>,
    pub rows: Vec<Row>,
    pub frags: Vec<Frag>,
    pub width: f64,
    pub height: f64,
    pub header_h: f64,
}

/// An exit is a refusal that leaves the process: a thrown error, or a 4xx/5xx answer in an alt fragment.
pub fn is_error_exit(item: &SeqItem, inside_alt: bool) -> bool {
    if item.kind == "throw" {
        return true;
    }
    if !inside_alt || (item.kind != "return" && item.kind != "respond") {
        return false;
    }
    // ^\s*[45]\d\d\b
    let b = item.label.trim_start_matches(js::is_space).as_bytes();
    b.len() >= 3
        && matches!(b[0], b'4' | b'5')
        && b[1].is_ascii_digit()
        && b[2].is_ascii_digit()
        && !b.get(3).is_some_and(|&c| c.is_ascii_alphanumeric() || c == b'_')
}

#[derive(Clone, Copy)]
struct Range {
    lo: f64,
    hi: f64,
    min_x: f64,
    max_x: f64,
    nest: f64,
}

const EMPTY: Range =
    Range { lo: f64::INFINITY, hi: f64::NEG_INFINITY, min_x: f64::INFINITY, max_x: f64::NEG_INFINITY, nest: 0.0 };

fn join(a: Range, b: Range) -> Range {
    Range {
        lo: js::min(a.lo, b.lo),
        hi: js::max(a.hi, b.hi),
        min_x: js::min(a.min_x, b.min_x),
        max_x: js::max(a.max_x, b.max_x),
        nest: js::max(a.nest, b.nest),
    }
}

struct Diagram<'a> {
    lanes: Vec<Lane>,
    lane_index: HashMap<&'a str, usize>,
    rows: Vec<Row>,
    frags: Vec<Frag>,
    y: f64,
    counter: usize,
}

impl Diagram<'_> {
    fn lane_x(&self, lane: f64) -> f64 {
        // (a lane index, or infinite for an empty fragment)
        self.lanes.get(lane as usize).map_or(PAD, |l| l.x)
    }

    fn place(&mut self, list: &[SeqItem], depth: usize, inside_alt: bool) -> Range {
        let mut range = EMPTY;
        for item in list {
            if item.t == "frag" {
                let top = self.y;
                self.y += FRAG_HEAD;
                let alt = item.kind == "alt";
                let mut inner = self.place(&item.items, depth + 1, alt);
                let mut else_y = None;
                if let Some(otherwise) = item.otherwise.as_ref().filter(|e| !e.is_empty()) {
                    else_y = Some(self.y + ELSE_H / 2.0);
                    self.y += ELSE_H;
                    inner = join(inner, self.place(otherwise, depth + 1, alt));
                }
                self.y += FRAG_PAD;
                // an empty fragment still gets a box around the head
                let lo = if inner.lo.is_finite() { inner.lo } else { 0.0 };
                let hi = if inner.hi.is_finite() { inner.hi } else { 0.0 };
                let nest = inner.nest + 1.0;
                let margin = FRAG_INSET + 8.0 * (nest - 1.0);
                let min_x = js::min(self.lane_x(lo), inner.min_x) - margin;
                let max_x = js::max(self.lane_x(hi), inner.max_x) + margin;
                let x = js::max(2.0, min_x);
                let id = if item.id.is_empty() {
                    self.counter += 1;
                    format!("f{}", self.counter - 1)
                } else {
                    item.id.clone()
                };
                self.frags.push(Frag {
                    id,
                    kind: item.kind.clone(),
                    cond: clip_words(&item.cond, 6),
                    x,
                    y: top,
                    w: max_x - x,
                    h: self.y - top,
                    depth,
                    else_y,
                });
                range = join(range, Range { lo, hi, min_x: x, max_x, nest });
                continue;
            }
            let (Some(&from), Some(&to)) = (self.lane_index.get(item.from.as_str()), self.lane_index.get(item.to.as_str()))
            else {
                continue;
            };
            let label = clip_words(&item.label, 5);
            let note = item.note.as_deref().map(js::trim).filter(|n| !n.is_empty());
            if is_error_exit(item, inside_alt) {
                let w = js::min(EXIT_MAX_W, js::max(56.0, js::round(gora_jsval::js_len(&label) as f64 * 7.4) + 38.0));
                let x = self.lanes[from].x;
                let title = match item.note.as_deref().filter(|n| !n.is_empty()) {
                    Some(note) => format!("{}: {note}", item.label),
                    None => item.label.clone(),
                };
                self.rows.push(Row::Exit(ExitRow {
                    id: item.id.clone(),
                    y: self.y,
                    h: EXIT_H,
                    x,
                    w,
                    label,
                    title,
                    reference: item.reference.clone(),
                    depth,
                }));
                self.y += EXIT_H + 4.0;
                let lane = from as f64;
                range = join(range, Range { lo: lane, hi: lane, min_x: x, max_x: x + EXIT_GAP + w, nest: 0.0 });
                continue;
            }
            let own = from == to;
            let h = LABEL_H + ARROW_GAP + if note.is_some() { NOTE_H } else { 0.0 } + ROW_TAIL + if own { 10.0 } else { 0.0 };
            let x1 = self.lanes[from].x;
            let x2 = if own { x1 + SELF_W } else { self.lanes[to].x };
            self.rows.push(Row::Msg(MsgRow {
                id: item.id.clone(),
                y: self.y,
                h,
                arrow_y: self.y + LABEL_H + 2.0,
                x1,
                x2,
                own,
                label,
                title: item.label.clone(),
                note: note.map(str::to_owned),
                kind: item.kind.clone(),
                dashed: item.dashed == Some(true) || item.kind == "return",
                status: item.status.clone(),
                ai: item.confidence == "ai" || note.is_some(),
                inexact: item.confidence == "inexact",
                reference: item.reference.clone(),
                depth,
            }));
            self.y += h;
            range = join(
                range,
                Range {
                    lo: from.min(to) as f64,
                    hi: from.max(to) as f64,
                    min_x: js::min(x1, x2),
                    max_x: if own { x2 + 120.0 } else { js::max(x1, x2) },
                    nest: 0.0,
                },
            );
        }
        range
    }
}

pub fn layout_sequence(actors: &[Actor], items: &[SeqItem], width: f64) -> SeqLayout {
    let n = actors.len().max(1) as f64;
    let lane_w = js::min(LANE_MAX, js::max(LANE_MIN, ((width - 2.0 * PAD) / n).floor()));
    let lanes: Vec<Lane> = actors
        .iter()
        .enumerate()
        .map(|(i, a)| Lane {
            id: a.id.clone(),
            kind: a.kind.clone(),
            label: a.label.clone(),
            x: PAD + lane_w * i as f64 + lane_w / 2.0,
        })
        .collect();
    let lane_index = actors.iter().enumerate().map(|(i, a)| (a.id.as_str(), i)).collect();
    let mut d = Diagram { lanes, lane_index, rows: Vec::new(), frags: Vec::new(), y: HEADER_H + FRAG_PAD, counter: 0 };
    d.place(items, 0, false);
    let inner = PAD * 2.0 + lane_w * n;
    let frontier = d.frags.iter().fold(0.0, |m, f| js::max(m, f.x + f.w));
    let exits = d.rows.iter().fold(0.0, |m, r| match r {
        Row::Exit(r) => js::max(m, r.x + EXIT_GAP + r.w),
        Row::Msg(_) => m,
    });
    SeqLayout {
        lanes: d.lanes,
        rows: d.rows,
        frags: d.frags,
        width: js::max(js::max(inner, frontier + PAD), exits + PAD),
        height: d.y + PAD,
        header_h: HEADER_H,
    }
}
