//! The working copy of one call (`Work`): the boards as the actions leave them, what they touched, and the contexts the scene
//! language asks (boards by name, components, tokens, new ids).
use gora_canvas::brand_bridge::{CanvasScales, scales_of};
use gora_canvas::compact::{BoardRef, CompHook, CompPrinted, CompactCtx, ExpandCtx, SceneRefs, subtree_of};
use gora_canvas::kit::{CompLookup, CompNames, KitHook, UserComponent, comp_print};
use gora_canvas::variables::default_variables;
use gora_canvas::{Board, CanvasDocument, Node, NodeType, VariableType};
use indexmap::{IndexMap, IndexSet};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

/// Every id of the document, and the counters of the new ones.
#[derive(Default)]
pub(crate) struct Ids {
    pub used: IndexSet<String>,
    counters: HashMap<String, u64>,
}

impl Ids {
    fn new_id(&mut self, prefix: &str) -> String {
        let counter = self.counters.entry(prefix.to_string()).or_default();
        loop {
            *counter += 1;
            let id = format!("{prefix}{counter}");
            if self.used.insert(id.clone()) {
                return id;
            }
        }
    }

    fn claim_id(&mut self, id: &str) -> String {
        let mut taken = id.to_string();
        let mut k = 2;
        while self.used.contains(&taken) {
            taken = format!("{id}-{k}");
            k += 1;
        }
        self.used.insert(taken.clone());
        taken
    }
}

#[derive(Default)]
pub(crate) struct Meta {
    pub index: bool,
    pub variables: bool,
    pub components: bool,
    pub styles: bool,
}

pub(crate) struct Work {
    pub doc: CanvasDocument,
    pub orig: IndexMap<String, Option<Arc<Board>>>,
    pub touched: IndexSet<String>,
    pub deleted: IndexSet<String>,
    pub meta: Meta,
    pub warnings: Vec<Value>,
    pub renamed: IndexMap<String, String>,
    pub ids: Ids,
    pub added_scenes: Vec<String>,
    /// Boards whose record of checks changed (written, but no claim is needed: a check is not an edit).
    pub qa_dirty: IndexSet<String>,
    /// The width of the board being drawn: a screen key names both its boards, a link from a phone goes to the phone one.
    pub near: Option<f64>,
}

pub(crate) fn root_width(b: &Board) -> f64 {
    b.nodes.first().and_then(|n| n.w).unwrap_or(0.0)
}

/// The id of the node an id names: `I<instance>;<id>` is the instance.
fn holder(id: &str) -> &str {
    match id.strip_prefix('I').and_then(|rest| rest.split_once(';')) {
        Some((instance, _)) => instance,
        None => id,
    }
}

fn board_of_node<'a>(doc: &'a CanvasDocument, id: &str) -> Option<&'a Arc<Board>> {
    let v = holder(id);
    doc.boards.iter().find(|b| b.nodes.iter().any(|n| n.id == v))
}

fn user(b: &&Arc<Board>) -> bool {
    b.header.page != "kit"
}

/// A board by id, `#id`, root name, or screen key.
pub(crate) fn find_board<'a>(doc: &'a CanvasDocument, near: Option<f64>, reference: &str) -> Option<&'a Arc<Board>> {
    if reference.is_empty() {
        return None;
    }
    let screen = |b: &&Arc<Board>| b.header.screen.as_deref() == Some(reference);
    if let Some(near) = near {
        let mut both: Vec<&Arc<Board>> = doc.boards.iter().filter(user).filter(screen).collect();
        if both.len() > 1 {
            both.sort_by(|a, b| gora_canvas::js::by_number((root_width(a) - near).abs(), (root_width(b) - near).abs()));
            return both.first().copied();
        }
    }
    let r = reference.strip_prefix('#').unwrap_or(reference);
    let r = r.strip_prefix("board:").unwrap_or(r);
    let lower = r.to_lowercase();
    doc.boards
        .iter()
        .find(|b| b.header.id == r)
        .or_else(|| doc.boards.iter().filter(user).find(screen))
        .or_else(|| doc.boards.iter().filter(user).find(|b| b.header.name.to_lowercase() == lower))
        .or_else(|| doc.boards.iter().filter(user).find(|b| b.header.name.to_lowercase().contains(&lower) && crate::args::units(r) >= 3))
}

/// The components of the document, by name or id.
#[derive(Clone, Copy)]
pub(crate) struct Lookup<'a> {
    doc: &'a CanvasDocument,
}

impl<'a> Lookup<'a> {
    fn components(self) -> impl Iterator<Item = &'a Node> {
        self.doc.boards.iter().flat_map(|b| b.nodes.iter().filter(|n| matches!(n.node_type, NodeType::Component | NodeType::ComponentSet)))
    }
}

impl CompLookup for Lookup<'_> {
    fn find(&self, reference: &str) -> Option<UserComponent> {
        let lower = reference.to_lowercase();
        let n = self.components().find(|c| c.id == reference).or_else(|| self.components().find(|c| c.name.to_lowercase() == lower))?;
        let mut kids: IndexMap<String, (String, NodeType)> = IndexMap::new();
        if let Some(b) = board_of_node(self.doc, &n.id) {
            for k in subtree_of(&b.nodes, &n.id).into_iter().skip(1) {
                kids.entry(k.name.to_lowercase()).or_insert_with(|| (k.id.clone(), k.node_type));
            }
        }
        Some(UserComponent { id: n.id.clone(), name: n.name.clone(), kids })
    }
}

impl CompNames for Lookup<'_> {
    fn name_of(&self, id: &str) -> Option<String> {
        self.doc
            .components
            .get(id)
            .and_then(|c| c.get("name"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| self.components().find(|c| c.id == id).map(|c| c.name.clone()))
    }

    fn child_name(&self, component: &str, child: &str) -> Option<String> {
        board_of_node(self.doc, component)?.nodes.iter().find(|n| n.id == child).map(|n| n.name.clone())
    }
}

/// What both directions of the scene language ask of the document.
pub(crate) struct Refs<'a> {
    doc: &'a CanvasDocument,
    near: Option<f64>,
    hook: KitHook<Lookup<'a>>,
}

impl SceneRefs for Refs<'_> {
    fn board_ref(&self, reference: &str) -> Option<BoardRef> {
        find_board(self.doc, self.near, reference).map(|b| BoardRef { id: b.header.id.clone(), screen: b.header.screen.clone() })
    }
    fn board_ref_of(&self, id: &str) -> Option<String> {
        self.doc.boards.iter().find(|b| b.header.id == id).map(|b| b.header.screen.clone().unwrap_or_else(|| format!("board:{}", b.header.id)))
    }
    fn comp_hook(&self) -> Option<&dyn CompHook> {
        Some(&self.hook)
    }
}

impl CompactCtx for Refs<'_> {
    fn comp_print(&self, node: &Node) -> Option<CompPrinted> {
        comp_print(&self.hook.0, node)
    }
    fn lossless(&self) -> bool {
        false
    }
}

/// The context of an expansion: the references, the ids of the working copy, its tokens and scales.
pub(crate) struct Ctx<'a> {
    refs: Refs<'a>,
    ids: &'a mut Ids,
    vars: Vec<String>,
    scales: CanvasScales,
}

impl SceneRefs for Ctx<'_> {
    fn board_ref(&self, reference: &str) -> Option<BoardRef> {
        self.refs.board_ref(reference)
    }
    fn board_ref_of(&self, id: &str) -> Option<String> {
        self.refs.board_ref_of(id)
    }
    fn comp_hook(&self) -> Option<&dyn CompHook> {
        self.refs.comp_hook()
    }
}

impl ExpandCtx for Ctx<'_> {
    fn new_id(&mut self, prefix: &str) -> String {
        self.ids.new_id(prefix)
    }
    fn claim_id(&mut self, id: &str) -> String {
        self.ids.claim_id(id)
    }
    fn scales(&self) -> Option<&CanvasScales> {
        Some(&self.scales)
    }
    fn vars(&self) -> Option<&[String]> {
        Some(&self.vars)
    }
}

impl CompactCtx for Ctx<'_> {
    fn comp_print(&self, node: &Node) -> Option<CompPrinted> {
        self.refs.comp_print(node)
    }
    fn lossless(&self) -> bool {
        false
    }
}

pub(crate) fn token_names(doc: &CanvasDocument) -> Vec<String> {
    let defaults = default_variables();
    let names: IndexSet<String> = doc
        .variables
        .collections
        .iter()
        .chain(&defaults.collections)
        .flat_map(|c| c.variables.iter().filter(|v| v.var_type == VariableType::Color).map(|v| v.name.clone()))
        .collect();
    names.into_iter().collect()
}

impl Work {
    pub fn new(doc: CanvasDocument) -> Work {
        let mut ids = Ids::default();
        for b in &doc.boards {
            ids.used.insert(b.header.id.clone());
            for n in &b.nodes {
                ids.used.insert(n.id.clone());
            }
        }
        Work {
            doc,
            orig: IndexMap::new(),
            touched: IndexSet::new(),
            deleted: IndexSet::new(),
            meta: Meta::default(),
            warnings: Vec::new(),
            renamed: IndexMap::new(),
            ids,
            added_scenes: Vec::new(),
            qa_dirty: IndexSet::new(),
            near: None,
        }
    }

    pub fn board(&self, id: &str) -> Option<&Arc<Board>> {
        self.doc.boards.iter().find(|b| b.header.id == id)
    }
    pub fn board_of_node(&self, id: &str) -> Option<&Arc<Board>> {
        board_of_node(&self.doc, id)
    }
    pub fn find_board(&self, reference: &str) -> Option<&Arc<Board>> {
        find_board(&self.doc, self.near, reference)
    }
    /// The board and the node an id names; a child an instance draws has no node.
    pub fn node_of(&self, id: &str) -> Option<(Arc<Board>, String)> {
        let board = self.board_of_node(id)?;
        board.nodes.iter().any(|n| n.id == id).then(|| (board.clone(), id.to_string()))
    }
    pub fn user_boards(&self) -> Vec<Arc<Board>> {
        self.doc.boards.iter().filter(user).cloned().collect()
    }
    fn remember(&mut self, id: &str) {
        if !self.orig.contains_key(id) {
            let was = self.board(id).cloned();
            self.orig.insert(id.to_string(), was);
        }
    }
    pub fn replace(&mut self, board: Board) {
        let id = board.header.id.clone();
        self.remember(&id);
        match self.doc.boards.iter().position(|b| b.header.id == id) {
            Some(i) => self.doc.boards[i] = Arc::new(board),
            None => {
                self.doc.boards.push(Arc::new(board));
                self.ids.used.insert(id.clone());
            }
        }
        self.touched.insert(id);
    }
    /// Puts a board with a new record of checks in place, without counting it as edited.
    pub fn set_qa(&mut self, board: Board) {
        let id = board.header.id.clone();
        let Some(i) = self.doc.boards.iter().position(|b| b.header.id == id) else { return };
        self.doc.boards[i] = Arc::new(board);
        if !self.touched.contains(&id) {
            self.qa_dirty.insert(id);
        }
    }
    pub fn add_board(&mut self, board: Board) {
        let id = board.header.id.clone();
        self.orig.entry(id.clone()).or_insert(None);
        for n in &board.nodes {
            self.ids.used.insert(n.id.clone());
        }
        self.doc.boards.push(Arc::new(board));
        self.touched.insert(id);
    }
    pub fn remove_board(&mut self, id: &str) {
        self.remember(id);
        if let Some(i) = self.doc.boards.iter().position(|b| b.header.id == id) {
            self.doc.boards.remove(i);
        }
        self.deleted.insert(id.to_string());
        self.touched.shift_remove(id);
    }

    pub fn lookup(&self) -> Lookup<'_> {
        Lookup { doc: &self.doc }
    }
    /// The context of `compact_tree` (`compactCtx(false)`).
    pub fn refs(&self) -> Refs<'_> {
        Refs { doc: &self.doc, near: self.near, hook: KitHook(Lookup { doc: &self.doc }) }
    }
    /// `expandCtx()`.
    pub fn ctx(&mut self) -> Ctx<'_> {
        let vars = token_names(&self.doc);
        let scales = scales_of(Some(&self.doc.variables));
        Ctx { refs: Refs { doc: &self.doc, near: self.near, hook: KitHook(Lookup { doc: &self.doc }) }, ids: &mut self.ids, vars, scales }
    }
}
