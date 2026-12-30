//! Projection onto the screens of «Схема»: the screen file's `actions`, `data` and `states` as the canvas says them, so links, impact,
//! closing and briefs keep working on the screen file alone. Hand-written entries are never touched.
use super::bind::{BindRef, read_binds};
use super::journeys::{Labels, slug_of};
use super::{LinkRef, is_board_do, read_links};
use crate::design_keys::{canonical_endpoint_ref, is_slug, limits};
use crate::js;
use crate::model::*;
use gora_jsval::js_take;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

pub const CANVAS_ACTION_PREFIX: &str = "cv-";
const STATE_IDS: [&str; 3] = ["loading", "empty", "error"];

fn action_id_of(node_id: &str) -> String {
    let mut id = format!("{CANVAS_ACTION_PREFIX}{}", slug_of(&node_id.replace([':', ';'], "-")));
    id.truncate(limits::SLUG);
    id
}

fn object(pairs: Vec<(&str, Option<Value>)>) -> Map<String, Value> {
    pairs.into_iter().filter_map(|(k, v)| v.map(|v| (k.to_string(), v))).collect()
}

#[derive(Default)]
struct Actions {
    derived: Vec<Map<String, Value>>,
    seen: HashSet<String>,
    ids: HashSet<String>,
}

impl Actions {
    fn push(&mut self, mut action: Map<String, Value>, id: String, dedupe: String) {
        if !self.seen.insert(dedupe) {
            return;
        }
        let mut unique = id.clone();
        let mut n = 2;
        while self.ids.contains(&unique) {
            unique = format!("{}-{n}", &id[..id.len().min(limits::SLUG - 4)]);
            n += 1;
        }
        self.ids.insert(unique.clone());
        action.insert("id".into(), unique.into());
        self.derived.push(action);
    }
}

fn list<'a>(screen: &'a Value, key: &str) -> &'a [Value] {
    screen.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn id_of(v: &Value) -> &str {
    v.get("id").and_then(Value::as_str).unwrap_or("")
}

/// What the projection of every screen reads from the canvas, gathered once for all of them: the links and bindings of
/// all boards are tens of thousands of nodes to go through.
pub struct ScreenProjector<'a> {
    doc: &'a CanvasDocument,
    boards: HashMap<&'a str, &'a Board>,
    links: Vec<LinkRef>,
    binds: Vec<BindRef>,
    labels: HashMap<&'a str, Labels<'a>>,
}

/// One screen alone; for several screens of one canvas keep a `ScreenProjector`.
pub fn project_screen(screen: &Value, doc: &CanvasDocument) -> (Value, bool) {
    ScreenProjector::new(doc).project(screen)
}

impl<'a> ScreenProjector<'a> {
    pub fn new(doc: &'a CanvasDocument) -> ScreenProjector<'a> {
        let boards = doc.boards.iter().map(|b| (b.header.id.as_str(), b.as_ref())).collect();
        ScreenProjector { doc, boards, links: read_links(doc), binds: read_binds(doc), labels: HashMap::new() }
    }

    /// Returns the screen and whether it changed (unchanged: the screen as it came).
    pub fn project(&mut self, screen: &Value) -> (Value, bool) {
        let ScreenProjector { doc, boards, links, binds, labels } = self;
        let key = screen.get("key").and_then(Value::as_str);
        let mine: HashSet<&str> = doc.boards.iter().filter(|b| key.is_some() && b.header.screen.as_deref() == key).map(|b| b.header.id.as_str()).collect();
        let mut label = |board: &str, node: &str| -> String {
            let Some((&id, &b)) = boards.get_key_value(board) else { return String::new() };
            labels.entry(id).or_insert_with(|| Labels::new(b)).label(node)
        };
        let mut actions = Actions::default();
        for l in links.iter() {
            let Some(to_board) = l.to_board.as_deref().filter(|t| !t.is_empty() && *t != l.board) else { continue };
            if !mine.contains(l.board.as_str()) || !is_board_do(l.do_) {
                continue;
            }
            let Some(to) = boards.get(to_board).and_then(|b| b.header.screen.as_deref()).filter(|to| !to.is_empty() && Some(*to) != key) else { continue };
            let words = label(&l.board, &l.node);
            let mode = match l.do_ {
                "go" => "push",
                "replace" => "replace",
                _ => "overlay",
            };
            let id = action_id_of(&l.node);
            let dedupe = format!("n|{to}|{}|{}|{words}", l.do_, l.on);
            let action = object(vec![
                ("id", Some(id.clone().into())),
                ("kind", Some("navigate".into())),
                ("label", (!words.is_empty()).then(|| words.into())),
                ("to", Some(to.into())),
                ("mode", Some(mode.into())),
                ("el", Some(l.node.clone().into())),
                ("trigger", Some(l.on.into())),
            ]);
            actions.push(action, id, dedupe);
        }
        let mut reads: Vec<Value> = Vec::new();
        let mut read_ids: HashSet<String> = HashSet::new();
        let kept_states: Vec<Value> = list(screen, "states").iter().filter(|s| s.get("by").and_then(Value::as_str) != Some("canvas")).cloned().collect();
        let mut states: HashSet<String> = kept_states.iter().map(|s| id_of(s).to_string()).collect();
        let mut state_adds: Vec<Value> = Vec::new();
        for r in binds.iter() {
            if !mine.contains(r.board.as_str()) {
                continue;
            }
            let bind = &r.bind;
            let endpoint = bind.endpoint.as_deref().filter(|e| !e.is_empty()).and_then(canonical_endpoint_ref);
            let planned = (bind.planned == Some(true)).then(|| Value::Bool(true));
            if matches!(bind.kind, BindKind::List | BindKind::Value)
                && let (Some(ep), Some(data)) = (&endpoint, bind.data.as_deref())
                && is_slug(data)
                && read_ids.insert(data.to_string())
            {
                reads.push(Value::Object(object(vec![("id", Some(data.into())), ("reads", Some(ep.clone().into())), ("planned", planned.clone()), ("by", Some("canvas".into()))])));
            }
            if (bind.kind == BindKind::Call || (bind.kind == BindKind::Form && bind.endpoint.as_deref().is_some_and(|e| !e.is_empty())))
                && let Some(ep) = &endpoint
            {
                let words = label(&r.board, &r.node);
                let id = action_id_of(&r.node);
                let dedupe = format!("m|{ep}|{words}");
                let action = object(vec![
                    ("id", Some(id.clone().into())),
                    ("kind", Some("mutate".into())),
                    ("label", (!words.is_empty()).then(|| words.into())),
                    ("calls", Some(ep.clone().into())),
                    ("planned", planned),
                    ("el", Some(r.node.clone().into())),
                    ("trigger", Some(bind.on.map_or("click", BindOn::as_str).into())),
                ]);
                actions.push(action, id, dedupe);
            }
            if let Some(frames) = &bind.states {
                for (state, frame) in STATE_IDS.iter().zip([&frames.loading, &frames.empty, &frames.error]) {
                    let Some(b) = frame.as_deref().and_then(|f| boards.get(f)) else { continue };
                    if frame.as_deref() == Some("") || !states.insert(state.to_string()) {
                        continue;
                    }
                    // a note written into the design file
                    let note = format!("Кадр «{}»", b.header.name);
                    state_adds.push(Value::Object(object(vec![("id", Some((*state).into())), ("note", Some(js_take(&note, limits::TEXT).into())), ("by", Some("canvas".into()))])));
                }
            }
        }
        let mut next_actions: Vec<Value> = list(screen, "actions").iter().filter(|a| !a.get("el").is_some_and(js::truthy)).cloned().collect();
        let kept_ids: HashSet<String> = next_actions.iter().map(|a| id_of(a).to_string()).collect();
        next_actions.extend(actions.derived.into_iter().filter(|a| !kept_ids.contains(a.get("id").and_then(Value::as_str).unwrap_or(""))).map(Value::Object));
        next_actions.truncate(limits::ACTIONS);
        // reads and states the canvas wrote earlier are rebuilt from the binds now
        let mut data: Vec<Value> = list(screen, "data").iter().filter(|d| d.get("by").and_then(Value::as_str) != Some("canvas")).cloned().collect();
        let data_ids: HashSet<String> = data.iter().map(|d| id_of(d).to_string()).collect();
        data.extend(reads.into_iter().filter(|r| !data_ids.contains(id_of(r))));
        data.truncate(limits::DATA);
        let mut next_states = kept_states;
        next_states.extend(state_adds);
        next_states.truncate(limits::STATES);

        let written = |v: &[Value]| v.iter().map(gora_jsval::stringify).collect::<Vec<_>>();
        let changed = [("actions", &next_actions), ("data", &data), ("states", &next_states)].iter().any(|(k, v)| screen.get(*k).and_then(Value::as_array).is_none_or(|old| written(old) != written(v)));
        if !changed {
            return (screen.clone(), false);
        }
        let mut next = screen.as_object().cloned().unwrap_or_default();
        next.insert("actions".into(), Value::Array(next_actions));
        next.insert("data".into(), Value::Array(data));
        next.insert("states".into(), Value::Array(next_states));
        (Value::Object(next), true)
    }
}
