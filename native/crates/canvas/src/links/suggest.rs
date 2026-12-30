//! Proposals from the look of the design. They are never written: the owner or the agent applies one (`BindOp::Apply`).
use super::bind::{bind_of, data_id_of};
use super::journeys::{Labels, slug_of};
use crate::js;
use crate::model::*;
use crate::write::{Obj, WriteJson};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

#[derive(Clone, Debug, PartialEq)]
pub struct BindSuggestion {
    pub node: String,
    pub board: String,
    pub node_name: String,
    pub bind: Bind,
    pub reason: String,
}

impl WriteJson for BindSuggestion {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("node", &self.node).field("board", &self.board).field("nodeName", &self.node_name).field("bind", &self.bind).field("reason", &self.reason);
        o.end();
    }
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a constant pattern")
}

// patterns matched against the words of a design, not interface text
static FIELD_NAMES: LazyLock<[(Regex, &str); 7]> = LazyLock::new(|| {
    [
        (re("(?i)e-?mail|почт"), "email"),
        (re("(?i)парол|password"), "password"),
        (re("(?i)телефон|phone|номер"), "phone"),
        (re("(?i)имя|name|фио"), "name"),
        (re("(?i)код|code|otp"), "code"),
        (re("(?i)адрес|address"), "address"),
        (re("(?i)промокод|promo"), "promo"),
    ]
});
static SUBMIT_TEXT: LazyLock<Regex> =
    LazyLock::new(|| re("(?i)заказ|оформ|отправ|войти|получить код|сохранить|создать|добавить в корзину|в корзину|оплат|submit|send|order|save|sign in|log in|create|checkout|pay"));
static ORDER_TEXT: LazyLock<Regex> = LazyLock::new(|| re("(?i)заказ|order|checkout|оформ"));
static NOT_WORD: LazyLock<Regex> = LazyLock::new(|| re(r"[^\p{L}\p{N}]+"));

/// The word a name suggests as a resource.
fn stem(s: &str) -> String {
    slug_of(s).replace('-', "")
}

fn words(s: &str) -> String {
    js::trim(&NOT_WORD.replace_all(s, " ")).to_string()
}

/// A repeated component or sibling box is a list; an input-looking box named after a field is a field; a button next to fields, or one
/// that says «Заказать», calls a request. A request the structure (`endpoints`) does not have is proposed as planned.
pub fn suggest_binds(doc: &CanvasDocument, endpoints: &[String]) -> Vec<BindSuggestion> {
    let mut out = Vec::new();
    let pick = |word: &str, method: &str| -> Option<String> {
        let w = stem(word);
        let part = &w[..w.len().min(4.max(w.len().saturating_sub(2)))];
        endpoints
            .iter()
            .find(|k| {
                let mut words = k.split(' ');
                k.contains(" /") && words.next().is_some_and(|m| m.ends_with(method)) && stem(words.next().unwrap_or("")).contains(part)
            })
            .cloned()
    };
    for board in &doc.boards {
        let mut kids: HashMap<&str, Vec<&Node>> = HashMap::new();
        for n in &board.nodes {
            if let Some(p) = n.p.as_deref().filter(|p| !p.is_empty()) {
                kids.entry(p).or_default().push(n);
            }
        }
        let count = |id: &str| kids.get(id).map_or(0, Vec::len);
        let labels = Labels::new(board);
        let bound: HashSet<&str> = board.nodes.iter().filter(|n| bind_of(n).is_some()).map(|n| n.id.as_str()).collect();
        let skip = |n: &Node| bound.contains(n.id.as_str()) || n.id == board.header.id;
        let mut fields: HashSet<*const Node> = HashSet::new();
        let suggestion = |n: &Node, bind: Bind, reason: String| BindSuggestion { node: n.id.clone(), board: board.header.id.clone(), node_name: n.name.clone(), bind, reason };
        let height = |n: &Node| n.h.unwrap_or(0.0);
        for n in &board.nodes {
            if skip(n) {
                continue;
            }
            let children: &[&Node] = kids.get(n.id.as_str()).map_or(&[], Vec::as_slice);
            // a list: three or more siblings of one component, or of one size and one shape
            if matches!(n.node_type, NodeType::Frame | NodeType::Group) && children.len() >= 3 {
                let signature = |c: &Node| match c.component_id.as_deref().filter(|id| c.node_type == NodeType::Instance && !id.is_empty()) {
                    Some(id) => format!("c:{id}"),
                    None => {
                        let side = |v: Option<f64>| gora_jsval::number_to_string(js::round(v.unwrap_or(0.0)));
                        format!("{}:{}x{}:{}", c.node_type.as_str(), side(c.w), side(c.h), count(&c.id))
                    }
                };
                let first = signature(children[0]);
                if children.iter().all(|c| signature(c) == first) && (children[0].node_type == NodeType::Instance || count(&children[0].id) > 0) {
                    let word = words(&n.name);
                    let found = pick(&word, "GET");
                    let planned = found.is_none();
                    let endpoint = found.unwrap_or_else(|| format!("endpoint:GET /api/{}", stem(&word)));
                    let data = data_id_of(Some(&endpoint), &word);
                    let bind = Bind { endpoint: Some(endpoint), data: Some(data), planned: planned.then_some(true), by: Some(BindBy::Suggest), ..Bind::new(BindKind::List) };
                    out.push(suggestion(n, bind, format!("{} одинаковых элементов — похоже на список", children.len())));
                    continue;
                }
            }
            // a field: a box that looks like an input and whose name or text names a field
            let stroked = n.strokes.as_ref().is_some_and(|s| !s.is_empty());
            let boxed = matches!(n.node_type, NodeType::Frame | NodeType::Rectangle | NodeType::Instance);
            let filled = n.fills.as_ref().is_some_and(|f| !f.is_empty());
            if boxed && (stroked || filled) && height(n) >= 32.0 && height(n) <= 72.0 && n.w.unwrap_or(0.0) >= 120.0 {
                let text = labels.label(&n.id);
                if let Some((_, field)) = FIELD_NAMES.iter().find(|(re, _)| re.is_match(&n.name) || re.is_match(&text))
                    && stroked
                {
                    fields.insert(std::ptr::from_ref(n));
                    let bind = Bind { field: Some((*field).to_string()), by: Some(BindBy::Suggest), ..Bind::new(BindKind::Field) };
                    let shown = if text.is_empty() { &n.name } else { &text };
                    out.push(suggestion(n, bind, format!("поле «{shown}»")));
                }
            }
        }
        // a button: says «Заказать»... or sits on a screen with fields
        for n in &board.nodes {
            if skip(n) || fields.contains(&std::ptr::from_ref(n)) {
                continue;
            }
            let boxed = matches!(n.node_type, NodeType::Frame | NodeType::Instance | NodeType::Rectangle);
            let filled = n.fills.as_ref().is_some_and(|f| !f.is_empty());
            if !boxed || !filled || height(n) < 32.0 || height(n) > 72.0 || n.w.unwrap_or(0.0) < 80.0 {
                continue;
            }
            let text = labels.label(&n.id);
            if text.is_empty() || !(SUBMIT_TEXT.is_match(&text) && (!fields.is_empty() || ORDER_TEXT.is_match(&text))) {
                continue;
            }
            let word = words(&text);
            let found = pick(&word, "POST");
            let planned = found.is_none();
            let endpoint = found.unwrap_or_else(|| format!("endpoint:POST /api/{}", stem(word.split(' ').next().unwrap_or(""))));
            let bind = Bind { endpoint: Some(endpoint), on: Some(BindOn::Click), planned: planned.then_some(true), by: Some(BindBy::Suggest), ..Bind::new(BindKind::Call) };
            let reason = if fields.is_empty() { format!("кнопка «{text}»") } else { format!("кнопка «{text}» рядом с полями") };
            out.push(suggestion(n, bind, reason));
        }
    }
    out
}
