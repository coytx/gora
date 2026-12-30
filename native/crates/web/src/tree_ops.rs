//! `design/canvas/tree-ops.ts`: structural edits of a board (delete, duplicate, copy and paste, group and ungroup, reorder
//! and reparent, align, new shapes). A board is a flat node list in drawing order with a parent pointer `p`; every edit works
//! on the children lists and writes the list back depth first, so a subtree stays together. `None` is "nothing changes".
use std::collections::{HashMap, HashSet};

use gora_canvas::geometry::Rect;
use gora_canvas::js;
use gora_canvas::{Board, Field, Node, NodeType, parse_field};
use gora_canvas::{LayoutMode, Positioning};
use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};

/// Deeper than this the TypeScript stops walking.
const DEPTH: usize = 400;
/// Far above a board's 5000 nodes: a hand-made ring of parents must not multiply without end.
const MOST: usize = 200_000;

pub fn is_virtual_id(id: &str) -> bool {
    id.starts_with('I') && id.contains(';')
}

/// An auto-layout frame: its children take the place its layout gives them.
pub fn is_flow_node(n: Option<&Node>) -> bool {
    n.is_some_and(|n| matches!(n.layout_mode, Some(LayoutMode::Horizontal | LayoutMode::Vertical | LayoutMode::Grid)))
}

/// What a child may be dropped into.
pub fn can_hold(n: Option<&Node>) -> bool {
    n.is_some_and(|n| matches!(n.node_type, NodeType::Frame | NodeType::Group | NodeType::Section | NodeType::Component))
}

pub fn round2(v: f64) -> f64 {
    js::round(v * 100.0) / 100.0
}

/// `Math.random`, or a stand-in in tests.
pub type Random<'a> = dyn FnMut() -> f64 + 'a;

/// The node ids of a board, last one wins, and the children of each in line order.
struct Tree<'a> {
    by_id: HashMap<&'a str, &'a Node>,
    children: HashMap<&'a str, Vec<&'a Node>>,
}

fn tree(board: &Board) -> Tree<'_> {
    let t = gora_canvas::tree_of(board);
    Tree { by_id: t.by_id, children: t.children }
}

impl<'a> Tree<'a> {
    fn node(&self, id: Option<&str>) -> Option<&'a Node> {
        id.and_then(|id| self.by_id.get(id).copied())
    }
}

type Kids = HashMap<String, Vec<Node>>;

fn kids_of(board: &Board) -> Kids {
    tree(board).children.into_iter().map(|(k, v)| (k.to_owned(), v.into_iter().cloned().collect())).collect()
}

fn flatten(board: &Board, kids: &Kids) -> Board {
    fn walk(n: &Node, depth: usize, kids: &Kids, out: &mut Vec<Node>) {
        if out.len() >= MOST {
            return;
        }
        out.push(n.clone());
        if depth < DEPTH {
            for c in kids.get(&n.id).into_iter().flatten() {
                walk(c, depth + 1, kids, out);
            }
        }
    }
    let mut nodes = Vec::with_capacity(board.nodes.len());
    if let Some(root) = board.nodes.first() {
        walk(root, 0, kids, &mut nodes);
    }
    Board { header: board.header.clone(), nodes }
}

fn root_id(board: &Board) -> &str {
    board.nodes.first().map_or("", |n| &n.id)
}

fn parent_of(n: &Node) -> &str {
    n.p.as_deref().unwrap_or("")
}

/// The ids of everything below a node.
pub fn descendants_of(board: &Board, id: &str) -> IndexSet<String> {
    let t = tree(board);
    let mut out = IndexSet::new();
    let mut seen = HashSet::new();
    let below = |i: &str| t.children.get(i).into_iter().flatten().rev().copied();
    let mut stack: Vec<&Node> = below(id).collect();
    while let Some(c) = stack.pop() {
        out.insert(c.id.clone());
        if seen.insert(c.id.as_str()) {
            stack.extend(below(&c.id));
        }
    }
    out
}

/// The selected ids that make sense for a structural edit: real, not the root, not below another selected one; drawing order.
pub fn top_level_ids(board: &Board, ids: &[String]) -> Vec<String> {
    let root = root_id(board);
    let want: HashSet<&str> = ids.iter().map(String::as_str).filter(|i| !is_virtual_id(i) && *i != root).collect();
    let t = tree(board);
    let covered = |id: &str| {
        let mut p = t.node(Some(id)).and_then(|n| n.p.as_deref());
        for _ in 0..DEPTH {
            let Some(at) = p else { break };
            if want.contains(at) {
                return true;
            }
            p = t.node(Some(at)).and_then(|n| n.p.as_deref());
        }
        false
    };
    board.nodes.iter().filter(|n| want.contains(n.id.as_str()) && !covered(&n.id)).map(|n| n.id.clone()).collect()
}

/// Six base-36 digits of a random fraction: what `Math.random().toString(36).slice(2, 8)` reads.
fn random_tail(random: &mut Random<'_>) -> String {
    let mut v = random();
    (0..6)
        .map(|_| {
            v *= 36.0;
            let digit = v.floor().clamp(0.0, 35.0);
            v -= digit;
            char::from_digit(digit as u32, 36).unwrap_or('0')
        })
        .collect()
}

/// A short id that is not used in the board.
pub fn new_id(board: &Board, taken: &HashSet<String>, random: &mut Random<'_>) -> String {
    let used: HashSet<&str> = board.nodes.iter().map(|n| n.id.as_str()).chain(taken.iter().map(String::as_str)).collect();
    let mut id = format!("g{}", random_tail(random));
    for _ in 0..1000 {
        if !used.contains(id.as_str()) {
            break;
        }
        id = format!("g{}", random_tail(random));
    }
    id
}

// ---- delete ----
pub fn delete_nodes(board: &Board, ids: &[String]) -> Option<Board> {
    let roots = top_level_ids(board, ids);
    if roots.is_empty() {
        return None;
    }
    let mut gone = HashSet::new();
    for id in roots {
        gone.extend(descendants_of(board, &id));
        gone.insert(id);
    }
    Some(Board { header: board.header.clone(), nodes: board.nodes.iter().filter(|n| !gone.contains(&n.id)).cloned().collect() })
}

// ---- duplicate, copy, paste ----
#[derive(Clone, Debug)]
pub struct Clip {
    pub parent: String,
    pub nodes: Vec<Node>,
    pub roots: Vec<String>,
}

/// A subtree in the order `walk` of the TypeScript meets it.
fn subtree<'a>(t: &Tree<'a>, root: &'a Node) -> Vec<&'a Node> {
    let mut out = Vec::new();
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        if out.len() >= MOST {
            break;
        }
        out.push(n);
        stack.extend(t.children.get(n.id.as_str()).into_iter().flatten().rev());
    }
    out
}

/// Copies of the nodes right above the originals, moved by `offset` unless their parent lays them out. The new ids.
pub fn duplicate_nodes(board: &Board, ids: &[String], offset: (f64, f64), random: &mut Random<'_>) -> Option<(Board, Vec<String>)> {
    let roots = top_level_ids(board, ids);
    if roots.is_empty() {
        return None;
    }
    let t = tree(board);
    let mut kids = kids_of(board);
    let mut taken = HashSet::new();
    let mut made = Vec::new();
    for r in &roots {
        let Some(orig) = t.node(Some(r)) else { continue };
        let mut map: HashMap<&str, String> = HashMap::new();
        let old = subtree(&t, orig);
        for n in &old {
            let id = new_id(board, &taken, random);
            taken.insert(id.clone());
            map.insert(&n.id, id);
        }
        let mut copies: Vec<Node> = old
            .iter()
            .map(|n| {
                let mut copy = (*n).clone();
                copy.id = map[n.id.as_str()].clone();
                if let Some(p) = n.p.as_deref().and_then(|p| map.get(p)) {
                    copy.p = Some(p.clone());
                }
                copy
            })
            .collect();
        let parent = t.node(orig.p.as_deref());
        let moves = !is_flow_node(parent) || orig.layout_positioning == Some(Positioning::Absolute);
        if moves && (offset.0 != 0.0 || offset.1 != 0.0) {
            copies[0].x = Some(round2(orig.x.unwrap_or(0.0) + offset.0));
            copies[0].y = Some(round2(orig.y.unwrap_or(0.0) + offset.1));
        }
        let list = kids.entry(parent_of(orig).to_owned()).or_default();
        let at = list.iter().position(|c| c.id == *r).map_or(0, |i| i + 1);
        let mut copies = copies.into_iter();
        if let Some(head) = copies.next() {
            list.insert(at.min(list.len()), head);
        }
        for n in copies {
            kids.entry(parent_of(&n).to_owned()).or_default().push(n);
        }
        made.push(map[r.as_str()].clone());
    }
    Some((flatten(board, &kids), made))
}

pub fn copy_nodes(board: &Board, ids: &[String]) -> Option<Clip> {
    let roots = top_level_ids(board, ids);
    let t = tree(board);
    let parent = parent_of(t.node(Some(roots.first()?))?).to_owned();
    let mut nodes = Vec::new();
    for r in &roots {
        if let Some(n) = t.node(Some(r)) {
            nodes.extend(subtree(&t, n).into_iter().cloned());
        }
    }
    Some(Clip { parent, nodes, roots })
}

/// Puts a clip into `parent` (the root when it is gone or cannot hold); a paste into the parent it came from is moved a little.
pub fn paste_nodes(board: &Board, clip: &Clip, parent: Option<&str>, offset: (f64, f64), random: &mut Random<'_>) -> Option<(Board, Vec<String>)> {
    let t = tree(board);
    let asked = t.node(parent);
    let target = match asked {
        Some(n) if can_hold(Some(n)) && !is_virtual_id(&n.id) => n,
        _ => board.nodes.first()?,
    };
    let mut taken = HashSet::new();
    let mut map: HashMap<&str, String> = HashMap::new();
    for n in &clip.nodes {
        let id = new_id(board, &taken, random);
        taken.insert(id.clone());
        map.insert(&n.id, id);
    }
    let mut kids = kids_of(board);
    let flow = is_flow_node(Some(target));
    let same_parent = target.id == clip.parent;
    let mut made = Vec::new();
    for n in &clip.nodes {
        let is_root = clip.roots.contains(&n.id);
        let mut copy = n.clone();
        copy.id = map[n.id.as_str()].clone();
        copy.p = Some(if is_root { target.id.clone() } else { n.p.as_deref().and_then(|p| map.get(p)).cloned().unwrap_or_else(|| target.id.clone()) });
        if is_root {
            if same_parent && !flow && (offset.0 != 0.0 || offset.1 != 0.0) {
                copy.x = Some(round2(n.x.unwrap_or(0.0) + offset.0));
                copy.y = Some(round2(n.y.unwrap_or(0.0) + offset.1));
            }
            made.push(copy.id.clone());
        }
        kids.entry(parent_of(&copy).to_owned()).or_default().push(copy);
    }
    Some((flatten(board, &kids), made))
}

// ---- reorder and reparent ----
/// Moves nodes into `parent_id` at `index` among its children (bottom first, counted without the moved ones; default: on top).
/// `abs` (the boxes the browser laid out) keeps a node where it is on the board when its parent changes.
pub fn move_nodes(board: &Board, ids: &[String], parent_id: &str, index: Option<f64>, abs: Option<&HashMap<String, Rect>>) -> Option<Board> {
    let roots = top_level_ids(board, ids);
    let t = tree(board);
    let parent = t.node(Some(parent_id));
    if roots.is_empty() || !can_hold(parent) || is_virtual_id(parent_id) {
        return None;
    }
    let mut banned: HashSet<String> = roots.iter().cloned().collect();
    for r in &roots {
        banned.extend(descendants_of(board, r));
    }
    if banned.contains(parent_id) {
        return None;
    }
    let mut kids = kids_of(board);
    let mut moved = Vec::new();
    for r in &roots {
        let Some(n) = t.node(Some(r)) else { continue };
        if let Some(old) = kids.get_mut(parent_of(n)) {
            old.retain(|c| c.id != *r);
        }
        let mut next = n.clone();
        if n.p.as_deref() != Some(parent_id) {
            next.p = Some(parent_id.to_owned());
            if let Some(abs) = abs.filter(|_| !is_flow_node(parent))
                && let (Some(own), Some(into)) = (abs.get(r), abs.get(parent_id))
            {
                next.x = Some(round2(own.x - into.x));
                next.y = Some(round2(own.y - into.y));
            }
        }
        moved.push(next);
    }
    let list = kids.entry(parent_id.to_owned()).or_default();
    let len = list.len() as f64;
    let at = index.map_or(len, |i| js::max(0.0, js::min(len, i))) as usize;
    list.splice(at..at, moved);
    let out = flatten(board, &kids);
    (out.nodes != board.nodes).then_some(out)
}

/// One step up or down in the drawing order among the siblings (`up` is towards the top).
pub fn shift_order(board: &Board, ids: &[String], up: bool) -> Option<Board> {
    let roots = top_level_ids(board, ids);
    let t = tree(board);
    let first = t.node(Some(roots.first()?))?;
    let sibs: Vec<&str> = t.children.get(parent_of(first)).into_iter().flatten().map(|n| n.id.as_str()).collect();
    let picked: Vec<String> = roots.iter().filter(|r| t.node(Some(r)).is_some_and(|n| n.p == first.p)).cloned().collect();
    let at = |r: &str| sibs.iter().position(|s| *s == r).map_or(-1, |i| i as i64);
    let lo = picked.iter().map(|r| at(r)).min()?;
    let hi = picked.iter().map(|r| at(r)).max()?;
    let rest = sibs.iter().filter(|s| !picked.iter().any(|p| p == *s)).count() as i64;
    let target = if up { rest.min(hi + 1 - picked.len() as i64 + 1) } else { (lo - 1).max(0) };
    move_nodes(board, &picked, parent_of(first), Some(target as f64), None)
}

// ---- group ----
fn box_of(n: &Node) -> Rect {
    Rect { x: n.x.unwrap_or(0.0), y: n.y.unwrap_or(0.0), w: n.w.unwrap_or(0.0), h: n.h.unwrap_or(0.0) }
}

pub fn union_of(boxes: &[Rect]) -> Rect {
    let x0 = js::min_of(boxes.iter().map(|b| b.x));
    let y0 = js::min_of(boxes.iter().map(|b| b.y));
    let x1 = js::max_of(boxes.iter().map(|b| b.x + b.w));
    let y1 = js::max_of(boxes.iter().map(|b| b.y + b.h));
    Rect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/// Wraps nodes of one parent (not an auto-layout) in a group that fits them. The board and the group's id.
pub fn group_nodes(board: &Board, ids: &[String], name: &str, random: &mut Random<'_>) -> Option<(Board, String)> {
    let roots = top_level_ids(board, ids);
    let t = tree(board);
    let first = t.node(Some(roots.first()?))?;
    let parent_id = parent_of(first).to_owned();
    if is_flow_node(t.node(Some(&parent_id))) || roots.iter().any(|r| t.node(Some(r)).is_none_or(|n| n.p != first.p)) {
        return None;
    }
    let nodes: Vec<&Node> = roots.iter().filter_map(|r| t.node(Some(r))).collect();
    let u = union_of(&nodes.iter().map(|n| box_of(n)).collect::<Vec<_>>());
    let gid = new_id(board, &HashSet::new(), random);
    let mut kids = kids_of(board);
    let list = kids.remove(&parent_id).unwrap_or_default();
    let top = roots.iter().map(|r| list.iter().position(|c| c.id == *r).map_or(-1, |i| i as i64)).max().unwrap_or(-1);
    let mut rest: Vec<Node> = list.into_iter().filter(|c| !roots.contains(&c.id)).collect();
    let at = (top - (roots.len() as i64 - 1)).max(0) as usize;
    let mut group = Node::new(gid.clone(), NodeType::Group, name);
    group.p = Some(parent_id.clone());
    group.x = Some(round2(u.x));
    group.y = Some(round2(u.y));
    group.w = Some(round2(u.w));
    group.h = Some(round2(u.h));
    rest.insert(at.min(rest.len()), group);
    kids.insert(parent_id, rest);
    let inside = nodes
        .iter()
        .map(|n| {
            let mut copy = (*n).clone();
            copy.p = Some(gid.clone());
            copy.x = Some(round2(n.x.unwrap_or(0.0) - u.x));
            copy.y = Some(round2(n.y.unwrap_or(0.0) - u.y));
            copy
        })
        .collect();
    kids.insert(gid.clone(), inside);
    Some((flatten(board, &kids), gid))
}

/// Takes a group (or a plain frame) apart: its children go up one level, keeping their place on the board.
pub fn ungroup_node(board: &Board, id: &str) -> Option<(Board, Vec<String>)> {
    let t = tree(board);
    let g = t.node(Some(id))?;
    let gp = g.p.clone()?;
    if !matches!(g.node_type, NodeType::Group | NodeType::Frame) || is_virtual_id(id) || g.rotation.is_some_and(|r| r != 0.0) || g.flip.is_some() {
        return None;
    }
    if is_flow_node(t.node(Some(&gp))) || is_flow_node(Some(g)) {
        return None;
    }
    let mut kids = kids_of(board);
    let inner: Vec<Node> = kids
        .get(id)
        .into_iter()
        .flatten()
        .map(|n| {
            let mut copy = n.clone();
            copy.p = Some(gp.clone());
            copy.x = Some(round2(n.x.unwrap_or(0.0) + g.x.unwrap_or(0.0)));
            copy.y = Some(round2(n.y.unwrap_or(0.0) + g.y.unwrap_or(0.0)));
            copy
        })
        .collect();
    let made = inner.iter().map(|n| n.id.clone()).collect();
    let list = kids.entry(gp).or_default();
    // `splice(-1, 1, …)` of the TypeScript takes the last one
    let at = list.iter().position(|c| c.id == id).unwrap_or(list.len().saturating_sub(1));
    let end = (at + 1).min(list.len());
    list.splice(at..end, inner);
    kids.remove(id);
    Some((flatten(board, &kids), made))
}

// ---- new shapes ----
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShapeKind {
    Frame,
    Rectangle,
    Ellipse,
    Text,
}

impl ShapeKind {
    pub fn from_name(s: &str) -> Option<Self> {
        match s {
            "FRAME" => Some(Self::Frame),
            "RECTANGLE" => Some(Self::Rectangle),
            "ELLIPSE" => Some(Self::Ellipse),
            "TEXT" => Some(Self::Text),
            _ => None,
        }
    }
}

fn set_json(node: &mut Node, field: Field, value: Value) {
    if let Ok(v) = parse_field(field, &value) {
        node.set(v);
    }
}

pub fn make_node(kind: ShapeKind, b: Rect, name: &str, id: &str, parent_id: &str) -> Node {
    let node_type = match kind {
        ShapeKind::Frame => NodeType::Frame,
        ShapeKind::Rectangle => NodeType::Rectangle,
        ShapeKind::Ellipse => NodeType::Ellipse,
        ShapeKind::Text => NodeType::Text,
    };
    let mut n = Node::new(id, node_type, name);
    n.p = Some(parent_id.to_owned());
    n.x = Some(round2(b.x));
    n.y = Some(round2(b.y));
    let (w, h) = (js::max(1.0, round2(b.w)), js::max(1.0, round2(b.h)));
    n.w = Some(w);
    n.h = Some(h);
    match kind {
        ShapeKind::Text => {
            n.w = Some(js::max(8.0, w));
            n.h = Some(js::max(8.0, h));
            n.characters = Some(name.to_owned());
            set_json(&mut n, Field::Fills, json!([{ "type": "SOLID", "color": "$fg" }]));
            set_json(&mut n, Field::Style, json!({ "fontFamily": "PT Sans", "fontSize": 16, "fontWeight": 400, "textAutoResize": "WIDTH_AND_HEIGHT", "textAlignHorizontal": "LEFT" }));
        }
        ShapeKind::Frame => {
            set_json(&mut n, Field::Fills, json!([{ "type": "SOLID", "color": "#ffffff" }]));
            n.clips_content = Some(true);
        }
        ShapeKind::Rectangle | ShapeKind::Ellipse => set_json(&mut n, Field::Fills, json!([{ "type": "SOLID", "color": "#d9dce3" }])),
    }
    n
}

pub fn insert_node(board: &Board, node: Node) -> Option<Board> {
    let t = tree(board);
    if !t.by_id.contains_key(parent_of(&node)) || t.by_id.contains_key(node.id.as_str()) {
        return None;
    }
    let mut kids = kids_of(board);
    kids.entry(parent_of(&node).to_owned()).or_default().push(node);
    Some(flatten(board, &kids))
}

// ---- names ----
pub fn rename_node(board: &Board, id: &str, name: &str) -> Option<Board> {
    // `slice(0, 200)` counts UTF-16 units; half a character pair cannot be kept
    let mut units = 0;
    let clean: String = js::trim(name)
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 200
        })
        .collect();
    if clean.is_empty() || is_virtual_id(id) {
        return None;
    }
    let mut nodes = board.nodes.clone();
    let mut hit = false;
    for n in nodes.iter_mut().filter(|n| n.id == id && n.name != clean) {
        n.name.clone_from(&clean);
        hit = true;
    }
    hit.then(|| Board { header: board.header.clone(), nodes })
}

// ---- align ----
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Left,
    HCenter,
    Right,
    Top,
    VCenter,
    Bottom,
}

impl Align {
    /// Anything unknown is "vcenter", as the last branch of the TypeScript.
    pub fn from_name(s: &str) -> Self {
        match s {
            "left" => Self::Left,
            "hcenter" => Self::HCenter,
            "right" => Self::Right,
            "top" => Self::Top,
            "bottom" => Self::Bottom,
            _ => Self::VCenter,
        }
    }
}

/// Aligns nodes of one parent to each other (a single node: to its parent).
pub fn align_nodes(board: &Board, ids: &[String], how: Align) -> Option<Board> {
    let roots = top_level_ids(board, ids);
    let t = tree(board);
    let first = t.node(Some(roots.first()?))?;
    let parent = t.node(first.p.as_deref())?;
    if is_flow_node(Some(parent)) || roots.iter().any(|r| t.node(Some(r)).is_none_or(|n| n.p != first.p)) {
        return None;
    }
    let nodes: Vec<&Node> = roots.iter().filter_map(|r| t.node(Some(r))).collect();
    if nodes.iter().any(|n| n.rotation.is_some_and(|r| r != 0.0)) {
        return None;
    }
    let frame = if roots.len() == 1 {
        Rect { x: 0.0, y: 0.0, w: parent.w.unwrap_or(0.0), h: parent.h.unwrap_or(0.0) }
    } else {
        union_of(&nodes.iter().map(|n| box_of(n)).collect::<Vec<_>>())
    };
    let set: IndexMap<&str, (Option<f64>, Option<f64>)> = nodes
        .iter()
        .map(|n| {
            let b = box_of(n);
            let to = match how {
                Align::Left => (Some(frame.x), None),
                Align::Right => (Some(frame.x + frame.w - b.w), None),
                Align::HCenter => (Some(frame.x + (frame.w - b.w) / 2.0), None),
                Align::Top => (None, Some(frame.y)),
                Align::Bottom => (None, Some(frame.y + frame.h - b.h)),
                Align::VCenter => (None, Some(frame.y + (frame.h - b.h) / 2.0)),
            };
            (n.id.as_str(), to)
        })
        .collect();
    let mut changed = false;
    let mut out = board.nodes.clone();
    for n in &mut out {
        let Some(&(sx, sy)) = set.get(n.id.as_str()) else { continue };
        let x = sx.map_or(n.x, |v| Some(round2(v)));
        let y = sy.map_or(n.y, |v| Some(round2(v)));
        if x == n.x && y == n.y {
            continue;
        }
        changed = true;
        n.x = x.or(n.x);
        n.y = y.or(n.y);
    }
    changed.then(|| Board { header: board.header.clone(), nodes: out })
}
