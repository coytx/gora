//! Journeys drafted from the flows of the prototype, and the words a node says.
use super::{index_of, is_board_do, read_links};
use crate::design_keys::limits;
use crate::js;
use crate::model::*;
use crate::translit::translit;
use gora_jsval::js_take;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};

/// A word as a short ASCII slug, `flow` when nothing is left.
pub(crate) fn slug_of(s: &str) -> String {
    let lower = translit(s).to_lowercase();
    let mut out = String::new();
    let mut gap = false;
    for c in lower.chars() {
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
    if out.is_empty() { "flow".into() } else { out }
}

fn words(s: &str) -> String {
    js_take(&js::collapse_spaces(js::trim(s)), 80).to_string()
}

/// The children of every node, built once for many `label` questions about one board.
pub(crate) struct Labels<'a> {
    by_id: HashMap<&'a str, &'a Node>,
    kids: HashMap<&'a str, Vec<&'a Node>>,
}

impl<'a> Labels<'a> {
    pub fn new(board: &'a Board) -> Self {
        let mut by_id = HashMap::new();
        let mut kids: HashMap<&str, Vec<&Node>> = HashMap::new();
        for n in &board.nodes {
            by_id.entry(n.id.as_str()).or_insert(n);
            if let Some(p) = n.p.as_deref().filter(|p| !p.is_empty()) {
                kids.entry(p).or_default().push(n);
            }
        }
        Labels { by_id, kids }
    }

    /// The first TEXT inside a node (or the node's own name): what a button says.
    pub fn label(&self, node_id: &str) -> String {
        let Some(node) = self.by_id.get(node_id) else { return String::new() };
        if node.node_type == NodeType::Text
            && let Some(text) = node.characters.as_deref().filter(|t| !t.is_empty())
        {
            return words(text);
        }
        let mut queue: VecDeque<&str> = VecDeque::from([node.id.as_str()]);
        // parents that loop end here
        let mut seen: HashSet<*const Node> = HashSet::new();
        while let Some(id) = queue.pop_front() {
            for c in self.kids.get(id).into_iter().flatten() {
                if !seen.insert(std::ptr::from_ref(*c)) {
                    continue;
                }
                if c.node_type == NodeType::Text
                    && let Some(text) = c.characters.as_deref().filter(|t| !js::trim(t).is_empty())
                {
                    return words(text);
                }
                queue.push_back(&c.id);
            }
        }
        js_take(&node.name, 80).to_string()
    }
}

pub fn label_of_node(board: &Board, node_id: &str) -> String {
    Labels::new(board).label(node_id)
}

#[derive(Clone, Debug, PartialEq)]
pub struct JourneyDraft {
    /// `{key, name, purpose, steps: [{ref}], successEnd}`
    pub journey: Value,
    /// Boards of the flow with no screen: the owner links them first.
    pub unlinked: Vec<String>,
}

/// The flows of the pages (`flowStartingPoints`) as drafts of journeys: from the start board along the transitions, breadth first,
/// each board once.
pub fn journeys_of_flows(doc: &CanvasDocument) -> Vec<JourneyDraft> {
    let links: Vec<_> = read_links(doc).into_iter().filter(|l| l.to_board.as_deref().is_some_and(|t| !t.is_empty()) && is_board_do(l.do_)).collect();
    let mut targets: HashMap<&str, Vec<&str>> = HashMap::new();
    for l in &links {
        if let Some(to) = l.to_board.as_deref() {
            targets.entry(&l.board).or_default().push(to);
        }
    }
    let screen_of: HashMap<&str, Option<&str>> = doc.boards.iter().map(|b| (b.header.id.as_str(), b.header.screen.as_deref())).collect();
    let index = index_of(doc);
    let mut out = Vec::new();
    let mut used: HashSet<String> = HashSet::new();
    for page in &doc.index.pages {
        for start in page.flow_starting_points.iter().flatten() {
            let Some(root) = start.get("nodeId").and_then(Value::as_str).and_then(|id| index.board_of.get(id)).filter(|r| !r.is_empty()) else { continue };
            let mut seen: HashSet<&str> = HashSet::from([*root]);
            let mut order: Vec<&str> = vec![root];
            let mut i = 0;
            while i < order.len() {
                for &to in targets.get(order[i]).into_iter().flatten() {
                    if seen.insert(to) {
                        order.push(to);
                    }
                }
                i += 1;
            }
            let screen = |id: &str| screen_of.get(id).copied().flatten().filter(|s| !s.is_empty());
            let mut steps: Vec<&str> = order.iter().filter_map(|id| screen(id)).collect();
            if steps.is_empty() {
                continue;
            }
            let name = start.get("name").filter(|n| js::truthy(n)).map_or_else(|| page.name.clone(), js::string);
            let base = slug_of(&name);
            let mut slug = base.clone();
            let mut n = 2;
            while used.contains(&slug) {
                slug = format!("{}-{n}", &base[..base.len().min(36)]);
                n += 1;
            }
            used.insert(slug.clone());
            steps.truncate(limits::STEPS);
            let mut journey = Map::new();
            journey.insert("key".into(), format!("journey:{slug}").into());
            journey.insert("name".into(), js_take(&name, 80).into());
            // a draft text written into the design file
            journey.insert("purpose".into(), "Сценарий из прототипа Figma: проверьте, где он успешно заканчивается.".into());
            let success = steps.last().copied().unwrap_or_default().to_string();
            let refs = steps.into_iter().map(|s| Value::Object([("ref".to_string(), Value::from(s))].into_iter().collect())).collect();
            journey.insert("steps".into(), Value::Array(refs));
            journey.insert("successEnd".into(), success.into());
            out.push(JourneyDraft { journey: Value::Object(journey), unlinked: order.iter().filter(|id| screen(id).is_none()).map(|s| s.to_string()).collect() });
        }
    }
    out
}
