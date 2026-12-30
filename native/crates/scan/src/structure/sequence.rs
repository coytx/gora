//! `merge-logic.ts`: flow steps as the messages and fragments of a swimlane.
use super::i18n::Translate;
use super::{flag, list, object, text};
use crate::js;
use crate::keys::id_of_key;
use crate::obj;
use serde_json::{Map, Value};
use std::collections::HashMap;

type Obj = Map<String, Value>;

pub struct SeqState<'a> {
    pub t: &'a dyn Translate,
    pub process_id: &'a str,
    pub flow_key: String,
    pub status: &'static str,
    /// The lanes in the order first used: (id, kind, label, ref).
    pub actors: Vec<Actor>,
    pub actor_at: HashMap<String, usize>,
    pub n: usize,
    pub client_id: String,
    pub by_key: &'a HashMap<&'a str, &'a Obj>,
}

pub struct Actor {
    pub id: String,
    pub kind: &'static str,
    pub label: String,
    pub reference: Option<String>,
}

/// `s.length > n ? s.slice(0, n - 1) + "…" : s`
pub fn short(s: &str, n: usize) -> String {
    if js::js_len(s) > n { format!("{}…", js::js_take(s, n - 1)) } else { s.to_owned() }
}

/// `String(a ?? b ?? "error")` over fields of an exit.
fn first_of(exit: Option<&Obj>, keys: &[&str]) -> String {
    keys.iter().find_map(|k| exit.and_then(|e| e.get(*k)).filter(|v| !v.is_null())).map_or_else(|| "error".to_owned(), js::js_string)
}

fn name_of(by_key: &HashMap<&str, &Obj>, key: &str) -> String {
    if let Some(name) = by_key.get(key).and_then(|i| text(i, "name")) {
        return name.to_owned();
    }
    let prefix = key.bytes().take_while(u8::is_ascii_lowercase).count();
    if prefix > 0 && key.as_bytes().get(prefix) == Some(&b':') { key[prefix + 1..].to_owned() } else { key.to_owned() }
}

impl SeqState<'_> {
    pub fn actor(&mut self, id: &str, kind: &'static str, label: impl FnOnce(&Self) -> String, reference: Option<&str>) {
        if !self.actor_at.contains_key(id) {
            let actor = Actor { id: id.to_owned(), kind, label: label(self), reference: reference.map(str::to_owned) };
            self.actor_at.insert(actor.id.clone(), self.actors.len());
            self.actors.push(actor);
        }
    }

    /// `actors.set`: a lane given again replaces the one of that id.
    pub fn set_actor(&mut self, actor: Actor) {
        match self.actor_at.get(&actor.id) {
            Some(&i) => self.actors[i] = actor,
            None => {
                self.actor_at.insert(actor.id.clone(), self.actors.len());
                self.actors.push(actor);
            }
        }
    }

    fn next_id(&mut self) -> String {
        let id = id_of_key(&format!("{}|{}|{}", self.process_id, self.flow_key, self.n));
        self.n += 1;
        id
    }

    /// A message of a step; `dashed` marks returns, a planned step is dashed anyway.
    fn msg(&mut self, s: &Obj, from: &str, to: &str, kind: &str, label: &str, dashed: bool) -> Value {
        let planned = flag(s, "planned");
        let confidence = s.get("confidence").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| "exact".into());
        let mut m = obj! { "t": "msg", "id": self.next_id(), "from": from, "to": to, "kind": kind, "label": short(label, 60), "confidence": confidence, "status": if planned { "planned" } else { self.status } };
        if let Some(note) = object(s, "note").and_then(|n| text(n, "text")).filter(|t| !t.is_empty()) {
            m.insert("note".into(), note.into());
        }
        m.insert("ref".into(), obj! { "flowKey": self.flow_key.as_str(), "stepId": s.get("id").cloned() }.into());
        if planned || dashed {
            m.insert("dashed".into(), true.into());
        }
        m.into()
    }
}

fn outgoing(steps: &[Value]) -> bool {
    steps.iter().filter_map(Value::as_object).any(|s| matches!(text(s, "kind"), Some("db" | "external" | "publish" | "consume")) || ["steps", "then", "else"].iter().any(|k| outgoing(list(s, k))))
}

fn frag(id: String, kind: &str, cond: String, items: Vec<Value>) -> Obj {
    obj! { "t": "frag", "id": id, "kind": kind, "cond": cond, "items": items }
}

/// Appends the messages of `steps` to `out`. `in_run`: the steps are already inside their `loop` fragment.
pub fn seq_steps(steps: &[Value], st: &mut SeqState, out: &mut Vec<Value>, in_run: bool) {
    let looped = |v: &Value| !in_run && v.get("inLoop").and_then(Value::as_bool) == Some(true);
    let mut i = 0;
    while let Some(step) = steps.get(i) {
        if looped(step) {
            // a run of looped steps is one `loop` fragment
            let run = steps[i..].iter().take_while(|s| looped(s)).count();
            let mut inner = Vec::new();
            seq_steps(&steps[i..i + run], st, &mut inner, true);
            i += run;
            if !inner.is_empty() {
                let cond = st.t.t("structure.logic.seq.loop", &[]);
                out.push(frag(st.next_id(), "loop", cond, inner).into());
            }
            continue;
        }
        i += 1;
        let Some(s) = step.as_object() else { continue };
        let label = text(s, "label").unwrap_or("");
        match text(s, "kind").unwrap_or("") {
            "middleware" => {
                let m = st.msg(s, "api", "api", "middleware", text(s, "name").unwrap_or(""), false);
                out.push(m);
                let exits = list(s, "exits");
                if let Some(first) = exits.first() {
                    let cond = exits.iter().map(|e| first_of(e.as_object(), &["status", "code", "message"])).collect::<Vec<_>>().join(" / ");
                    let id = st.next_id();
                    let client = st.client_id.clone();
                    let m = st.msg(s, "api", &client, "return", &first_of(first.as_object(), &["status", "code"]), true);
                    out.push(frag(id, "alt", cond, vec![m]).into());
                }
            }
            "input" => {
                let words = st.t.t("structure.logic.seq.validate", &[]);
                let m = st.msg(s, "api", "api", "input", &words, false);
                out.push(m);
            }
            "db" => {
                st.actor("db", "db", |st| st.t.t("structure.logic.actor.db", &[]), None);
                out.push(st.msg(s, "api", "db", "db", label, false));
                out.push(st.msg(s, "db", "api", "return", "", true));
            }
            "external" => {
                let service = text(s, "service").unwrap_or("");
                let aid = format!("ext:{service}");
                st.actor(&aid, "external", |st| short(&name_of(st.by_key, service), 60), Some(service));
                out.push(st.msg(s, "api", &aid, "external", label, false));
                out.push(st.msg(s, &aid, "api", "return", "", true));
            }
            "publish" => {
                let queue = text(s, "queue").unwrap_or("");
                let aid = format!("q:{queue}");
                st.actor(&aid, "queue", |st| short(&name_of(st.by_key, queue), 60), Some(queue));
                out.push(st.msg(s, "api", &aid, "publish", label, false));
            }
            "consume" => {
                let queue = text(s, "queue").unwrap_or("");
                let (q, w) = (format!("q:{queue}"), format!("worker:{queue}"));
                st.actor(&q, "queue", |st| short(&name_of(st.by_key, queue), 60), Some(queue));
                st.actor(&w, "worker", |st| short(&name_of(st.by_key, queue), 60), Some(queue));
                out.push(st.msg(s, &q, &w, "consume", label, false));
            }
            "call" => {
                let kids = list(s, "steps");
                if !outgoing(kids) && s.contains_key("note") {
                    out.push(st.msg(s, "api", "api", "call", text(s, "fn").unwrap_or(""), false));
                }
                seq_steps(kids, st, out, false);
            }
            "tx" => {
                let mut inner = Vec::new();
                seq_steps(list(s, "steps"), st, &mut inner, false);
                if !inner.is_empty() {
                    let cond = st.t.t("structure.logic.seq.transaction", &[]);
                    out.push(frag(st.next_id(), "tx", cond, inner).into());
                }
            }
            "branch" => {
                let mut inner = Vec::new();
                seq_steps(list(s, "then"), st, &mut inner, false);
                let client = st.client_id.clone();
                if let Some(exit) = object(s, "exit") {
                    inner.push(st.msg(s, "api", &client, "return", &first_of(Some(exit), &["status", "code", "message"]), true));
                }
                let mut alt = Vec::new();
                seq_steps(list(s, "else"), st, &mut alt, false);
                let cond = object(s, "note").and_then(|n| text(n, "text")).or_else(|| text(s, "cond")).unwrap_or("");
                if !inner.is_empty() || !alt.is_empty() {
                    let mut f = frag(st.next_id(), "alt", short(cond, 80), inner);
                    if !alt.is_empty() {
                        f.insert("else".into(), alt.into());
                    }
                    out.push(f.into());
                }
            }
            "respond" => {
                let statuses = list(s, "statuses").iter().map(js::js_string).collect::<Vec<_>>().join(" / ");
                let client = st.client_id.clone();
                out.push(st.msg(s, "api", &client, "respond", if statuses.is_empty() { "—" } else { &statuses }, true));
            }
            "throw" => {
                let client = st.client_id.clone();
                out.push(st.msg(s, "api", &client, "throw", &first_of(object(s, "exit"), &["status", "code"]), true));
            }
            "note" => out.push(st.msg(s, "api", "api", "note", text(s, "text").unwrap_or(""), false)),
            _ => {}
        }
    }
}
