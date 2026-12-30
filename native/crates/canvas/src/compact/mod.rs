//! The compact layer for agents: a text scene of one line per node, indentation is nesting, that expands into canvas nodes and
//! compacts back (`compact.ts`). Nothing is stored in this form.
//!
//! The callbacks of the TypeScript contexts are traits: [`SceneRefs`] (what both directions ask), [`ExpandCtx`] and [`CompactCtx`].
mod expand;
mod keys;
mod patch;
mod print;
pub(crate) mod text;
mod token;
mod tree;
mod values;
pub mod vocab;

pub use expand::{ExpandOptions, expand_scene};
pub use patch::{Patch, expand_patch};
pub use token::{SceneNode, SceneTree, Tok, parse_scene_tree, tokenize_line};
pub(crate) use values::number_value;
pub use tree::{KitSplit, Props, ReKit, compact_node, compact_tree, re_kit, split_kit_edits, subtree_of};

use crate::brand_bridge::CanvasScales;
use crate::model::{LayoutMode, Node, NodeType};
use indexmap::{IndexMap, IndexSet};
use serde_json::{Map, Value};

/// A board this wide is a page for a mouse.
pub const WEB_FROM: f64 = 900.0;

/// A problem of a scene, with its line.
#[derive(Clone, Debug, PartialEq)]
pub struct SceneIssue {
    pub line: usize,
    pub message: String,
    pub hint: Option<String>,
}

/// What `go=` points at.
#[derive(Clone, Debug, PartialEq)]
pub struct BoardRef {
    pub id: String,
    pub screen: Option<String>,
}

/// What `comp <Name> ...` turns into.
#[derive(Clone, Debug, PartialEq)]
pub enum CompHit {
    /// Scene lines that replace the line. `drop` are the keys and flags the macro used up (not passed on to its first node).
    Macro { scene: String, drop: Vec<&'static str> },
    /// An instance of a component. `own` are node fields by name, `rest` the keys left for the line itself.
    Instance { component_id: String, overrides: IndexMap<String, Map<String, Value>>, rest: Vec<(String, String)>, own: Map<String, Value> },
    Error { message: String, hint: Option<String> },
}

/// Resolves `comp <Name>`; `None` when there is no such component.
pub trait CompHook {
    fn comp(&self, name: &str, kvs: &[(String, String)], flags: &IndexSet<String>, parent: Option<SceneParent>) -> Option<CompHit>;
}

/// An instance printed as `comp <Name> key=value flag`.
#[derive(Clone, Debug, PartialEq)]
pub struct CompPrinted {
    pub name: String,
    pub kvs: Vec<(String, String)>,
    pub flags: Vec<String>,
}

pub trait SceneRefs {
    /// A board by screen key, id, `#id` or name.
    fn board_ref(&self, _reference: &str) -> Option<BoardRef> {
        None
    }
    /// The text a board is named by in `go=`: its screen key or `board:<id>`.
    fn board_ref_of(&self, _id: &str) -> Option<String> {
        None
    }
    fn comp_hook(&self) -> Option<&dyn CompHook> {
        None
    }
}

pub trait ExpandCtx: SceneRefs {
    /// A new id, unique in the whole document, and reserved.
    fn new_id(&mut self, prefix: &str) -> String;
    /// An id the agent chose: the same when free, else a renamed one. Reserved.
    fn claim_id(&mut self, id: &str) -> String;
    /// Families the page carries besides Geist and PT Sans.
    fn fonts(&self) -> Option<&[String]> {
        None
    }
    /// Size words the project adds to the built-in ones.
    fn scales(&self) -> Option<&CanvasScales> {
        None
    }
    /// Token names that exist (for hints on `$unknown`).
    fn vars(&self) -> Option<&[String]> {
        None
    }
}

pub trait CompactCtx: SceneRefs {
    fn comp_print(&self, _node: &Node) -> Option<CompPrinted> {
        None
    }
    /// What has no short form follows as `raw={...}`; otherwise a `+raw(n)` summary.
    fn lossless(&self) -> bool {
        true
    }
}

/// The empty context (`{}` in TypeScript).
pub struct NoCtx;
impl SceneRefs for NoCtx {}
impl CompactCtx for NoCtx {}

#[derive(Debug, Default)]
pub struct ExpandResult {
    pub nodes: Vec<Node>,
    pub errors: Vec<SceneIssue>,
    pub warnings: Vec<SceneIssue>,
    /// Ids the scene chose to the ids used, in `Object.entries` order.
    pub id_map: IndexMap<String, String>,
}

/// What a node needs to know about its parent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SceneParent {
    pub node_type: NodeType,
    /// `None` without auto-layout (never `Some(LayoutMode::None)`).
    pub layout: Option<LayoutMode>,
}

pub fn parent_of(n: &Node) -> SceneParent {
    SceneParent { node_type: n.node_type, layout: n.layout_mode.filter(|m| *m != LayoutMode::None) }
}
