//! The project's own UI kit: the page «UI-кит» of the canvas, and what may be drawn on a screen.
use crate::collate::locale_compare;
use crate::js;
use crate::model::*;
use indexmap::IndexMap;
use std::borrow::Borrow;
use std::collections::{HashMap, HashSet};

pub const UI_KIT_PAGE: &str = "components";

fn is_comp(n: &Node) -> bool {
    matches!(n.node_type, NodeType::Component | NodeType::ComponentSet)
}

/// A board of the project's kit: on the kit page, or an older board that holds components and is no screen.
pub fn is_ui_kit_board(b: &Board) -> bool {
    let h = &b.header;
    h.page == UI_KIT_PAGE || (h.page != "kit" && h.page != "v1" && h.screen.as_deref().is_none_or(str::is_empty) && b.nodes.iter().any(is_comp))
}

#[derive(Clone, Debug, PartialEq)]
pub struct KitItem {
    pub id: String,
    pub name: String,
    pub w: f64,
    pub h: f64,
    /// An older board that holds several components: it stands after the single ones.
    pub sheet: bool,
}

const KIT_GAP: f64 = 64.0;
/// Room over an element for its name.
const KIT_NAME: f64 = 56.0;

/// Where each element of the kit stands: on shelves, like with like, small ones first, the older sheets last.
pub fn arrange_kit(items: &[KitItem]) -> IndexMap<String, (f64, f64)> {
    let kind = |i: &KitItem| {
        let first = js::trim(&i.name).split(|c| js::is_space(c) || matches!(c, '·' | ':' | '/')).next().unwrap_or("");
        format!("{}{}", u8::from(i.sheet), first.to_lowercase())
    };
    let kinds: Vec<String> = items.iter().map(kind).collect();
    let mut tall: HashMap<&str, f64> = HashMap::new();
    for (i, k) in items.iter().zip(&kinds) {
        let t = tall.entry(k).or_insert(0.0);
        *t = js::max(*t, i.h);
    }
    let mut sorted: Vec<usize> = (0..items.len()).collect();
    js::sort_by(&mut sorted, |&a, &b| {
        let (x, y) = (&items[a], &items[b]);
        x.sheet
            .cmp(&y.sheet)
            .then_with(|| js::by_number(tall[kinds[a].as_str()], tall[kinds[b].as_str()]))
            .then_with(|| locale_compare(&kinds[a], &kinds[b]))
            .then_with(|| js::by_number(x.h, y.h))
            .then_with(|| locale_compare(&x.name, &y.name))
            .then_with(|| locale_compare(&x.id, &y.id))
    });
    let cell = |i: &KitItem| js::max(i.w, 200.0);
    let area = items.iter().fold(0.0, |sum, i| sum + (cell(i) + KIT_GAP) * (i.h + KIT_GAP + KIT_NAME));
    let width = js::max_of([1440.0, (area * 1.6).sqrt()].into_iter().chain(items.iter().map(cell)));
    let mut out = IndexMap::new();
    let (mut x, mut y, mut shelf, mut sheets) = (0.0, 0.0, 0.0, false);
    for i in sorted.into_iter().map(|k| &items[k]) {
        if x > 0.0 && (x + cell(i) > width || i.sheet != sheets) {
            x = 0.0;
            y += shelf + KIT_GAP + KIT_NAME;
            shelf = 0.0;
        }
        sheets = i.sheet;
        out.insert(i.id.clone(), (x, y));
        x += cell(i) + KIT_GAP;
        shelf = js::max(shelf, i.h);
    }
    out
}

fn kids_map<'a>(nodes: impl Iterator<Item = &'a Node>) -> HashMap<&'a str, Vec<&'a Node>> {
    let mut m: HashMap<&str, Vec<&Node>> = HashMap::new();
    for n in nodes {
        if let Some(p) = &n.p {
            m.entry(p).or_default().push(n);
        }
    }
    m
}

/// A node and everything below it, breadth first. Each node once, so a list with looping parents ends.
fn under<'a>(kids: &HashMap<&str, Vec<&'a Node>>, n: &'a Node) -> Vec<&'a Node> {
    let mut out = vec![n];
    let mut had: HashSet<*const Node> = HashSet::from([std::ptr::from_ref(n)]);
    let mut i = 0;
    while i < out.len() {
        for k in kids.get(out[i].id.as_str()).into_iter().flatten() {
            if had.insert(std::ptr::from_ref(*k)) {
                out.push(k);
            }
        }
        i += 1;
    }
    out
}

/// Every component of a board with a hash of what it looks like: a change of one does not make the others unseen.
pub fn component_revs(board: &Board, hash: impl Fn(&[&Node]) -> String) -> IndexMap<String, String> {
    let mut out = IndexMap::new();
    if !board.nodes.iter().any(is_comp) {
        return out;
    }
    let kids = kids_map(board.nodes.iter());
    for n in board.nodes.iter().filter(|n| is_comp(n)) {
        let mut sub = under(&kids, n);
        // where it stands on the kit board is not how it looks
        let mut top = n.clone();
        (top.x, top.y, top.p) = (Some(0.0), Some(0.0), None);
        sub[0] = &top;
        out.insert(n.id.clone(), hash(&sub));
    }
    out
}

pub struct Unseen<'a> {
    pub id: String,
    pub name: String,
    pub board: &'a Board,
}

/// The components placed by these nodes that were not looked at in both themes as they are now.
pub fn unseen_components<'a, B: Borrow<Board>>(boards: &'a [B], nodes: &[Node], builtin: impl Fn(&str) -> bool, hash: impl Fn(&[&Node]) -> String) -> Vec<Unseen<'a>> {
    let mut out: IndexMap<String, Unseen<'a>> = IndexMap::new();
    for n in nodes {
        let Some(id) = n.component_id.as_deref().filter(|id| n.node_type == NodeType::Instance && !id.is_empty()) else { continue };
        if builtin(id) || out.contains_key(id) {
            continue;
        }
        let Some(board) = boards.iter().map(Borrow::borrow).find(|b: &&Board| b.nodes.iter().any(|x| x.id == id && is_comp(x))) else { continue };
        if board.header.page == "kit" {
            continue;
        }
        let revs = component_revs(board, &hash);
        let rev = revs.get(id);
        let seen = board.header.qa.as_ref().and_then(|q| q.comps.as_ref());
        let looked = |how| seen.and_then(|s| s.get(&how)).and_then(|m| m.get(id)) == rev;
        if looked(Seen::Light) && looked(Seen::Dark) {
            continue;
        }
        let name = board.nodes.iter().find(|x| x.id == id).map_or_else(String::new, |x| x.name.clone());
        out.insert(id.to_string(), Unseen { id: id.to_string(), name, board });
    }
    out.into_values().collect()
}

fn press(role: &str) -> bool {
    matches!(role, "button" | "tab" | "input" | "switch" | "checkbox" | "radio" | "chip")
}

fn painted(n: &Node) -> bool {
    n.fills.iter().chain(&n.strokes).flatten().any(|p| p.visible != Some(false))
}

fn rounded(n: &Node) -> bool {
    n.corner_radius.unwrap_or(0.0) > 0.0 || n.rectangle_corner_radii.iter().flatten().any(|r| *r > 0.0)
}

/// Lettering of a poster: such a frame is a scene, not an element.
const POSTER: f64 = 40.0;

#[derive(Clone, Debug, PartialEq)]
pub struct RawElement {
    pub id: String,
    pub name: String,
    pub why: String,
}

/// The types and layouts of a subtree as one string (`FRAMEVERTICAL(TEXT(),...)`), without recursion.
fn shape(kids: &HashMap<&str, Vec<&Node>>, top: &Node) -> String {
    enum Step<'a> {
        Open(&'a Node, usize),
        Text(char),
    }
    let mut out = String::new();
    let mut stack = vec![Step::Open(top, 0)];
    while let Some(step) = stack.pop() {
        match step {
            Step::Text(c) => out.push(c),
            Step::Open(n, depth) => {
                out.push_str(n.node_type.as_str());
                out.push_str(n.layout_mode.map_or("", LayoutMode::as_str));
                out.push('(');
                stack.push(Step::Text(')'));
                // a board has at most 5000 nodes: deeper than that is a loop
                let list: &[&Node] = kids.get(n.id.as_str()).filter(|_| depth < crate::format::limits::NODES).map_or(&[], Vec::as_slice);
                for (i, k) in list.iter().enumerate().rev() {
                    stack.push(Step::Open(k, depth + 1));
                    if i > 0 {
                        stack.push(Step::Text(','));
                    }
                }
            }
        }
    }
    out
}

/// Elements drawn by hand among `fresh`, the outermost ones: a control, a card, a row that repeats.
pub fn raw_elements(board: &Board, fresh: &[Node]) -> Vec<RawElement> {
    let kids = kids_map(board.nodes.iter());
    let is_new: HashSet<&str> = fresh.iter().map(|n| n.id.as_str()).collect();
    let mut out = Vec::new();
    let raw = |n: &Node, why: String| RawElement { id: n.id.clone(), name: n.name.clone(), why };
    let Some(root) = board.nodes.first() else { return out };
    let mut visited: HashSet<*const Node> = HashSet::new();
    // depth first, children in order
    let mut stack: Vec<&Node> = vec![root];
    while let Some(n) = stack.pop() {
        if !visited.insert(std::ptr::from_ref(n)) || n.visible == Some(false) || n.node_type == NodeType::Instance {
            continue;
        }
        if !std::ptr::eq(n, root) && is_new.contains(n.id.as_str()) {
            let sub = under(&kids, n);
            if let Some(role) = n.gora.as_ref().and_then(|g| g.role.as_deref()).filter(|r| press(r)) {
                out.push(raw(n, format!("a {role}")));
                continue;
            }
            let mut texts = sub.iter().filter(|x| x.node_type == NodeType::Text).peekable();
            let has_text = texts.peek().is_some();
            let poster = texts.any(|x| x.style.as_ref().and_then(|s| s.font_size).unwrap_or(0.0) >= POSTER);
            let own = !sub.iter().any(|x| x.node_type == NodeType::Instance);
            if own && !poster && n.node_type == NodeType::Frame && has_text && painted(n) && rounded(n) {
                out.push(raw(n, "a card".into()));
                continue;
            }
        }
        let list: &[&Node] = kids.get(n.id.as_str()).map_or(&[], Vec::as_slice);
        let mut groups: IndexMap<String, Vec<&Node>> = IndexMap::new();
        for &k in list {
            if !is_new.contains(k.id.as_str()) || matches!(k.node_type, NodeType::Text | NodeType::Instance) {
                continue;
            }
            let sub = under(&kids, k);
            if sub.len() < 3 || sub.iter().any(|x| x.node_type == NodeType::Instance) || !sub.iter().any(|x| x.node_type == NodeType::Text) {
                continue;
            }
            groups.entry(shape(&kids, k)).or_default().push(k);
        }
        let mut repeated: HashSet<&str> = HashSet::new();
        for group in groups.values().filter(|g| g.len() >= 3) {
            out.push(raw(group[0], format!("{} of the same in a row", group.len())));
            repeated.extend(group.iter().map(|k| k.id.as_str()));
        }
        stack.extend(list.iter().rev().filter(|k| !repeated.contains(k.id.as_str())));
    }
    out
}
