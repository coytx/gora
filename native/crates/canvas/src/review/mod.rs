//! The mistakes of a drawn board: `check.ts`, `lint.ts` and `load.ts`. Pure: boxes measured in a browser and the glyph metrics of
//! text come in as data; without them only the rules that need no layout run. Messages and order are those of TypeScript.
mod check;
mod lint;
mod load;
mod srgb;

pub use check::{CheckInput, apply_safe_fixes, check_board, contrast_ratio};
pub use lint::{
    EDGE, LintInput, MIN_FONT, PageBoard, PageIssue, font_scale, is_pressable, is_scenery, lint_board, lint_page, radius_scale, size_scale, space_scale,
};
pub use load::{MAX_MENU, MAX_TABS, load_issues};

use crate::geometry::Rect;
use crate::json;
use crate::model::*;
use crate::write::{Obj, WriteJson};
use indexmap::IndexMap;
use serde_json::{Map, Value};
use std::collections::HashMap;

/// Real boxes of the nodes of a board, relative to the board.
pub type Boxes = IndexMap<String, Rect>;

/// Content size against box size of a text node.
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct TextMetric {
    pub sw: f64,
    pub sh: f64,
    pub cw: f64,
    pub ch: f64,
}

pub type TextMetrics = IndexMap<String, TextMetric>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Severity {
    Error,
    Warn,
    Hint,
}

impl Severity {
    pub const fn as_str(self) -> &'static str {
        match self {
            Severity::Error => "error",
            Severity::Warn => "warn",
            Severity::Hint => "hint",
        }
    }
}

macro_rules! rules {
    ($($var:ident = $s:literal),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum Rule { $($var),+ }

        impl Rule {
            pub const fn as_str(self) -> &'static str {
                match self { $(Rule::$var => $s),+ }
            }
        }
    };
}

rules!(
    Overflow = "overflow", Overlap = "overlap", TextOverflow = "text-overflow", Touch = "touch", Contrast = "contrast",
    UnknownToken = "unknown-token", UnknownComponent = "unknown-component", Link = "link", Font = "font", Icon = "icon", Size = "size",
    XyInFlow = "xy-in-flow", FabInFlow = "fab-in-flow", PadOnText = "pad-on-text", FontSize = "font-size", OffScale = "off-scale",
    TapDead = "tap-dead", Edge = "edge", AutoOverlap = "auto-overlap", ButtonWidth = "button-width", Inconsistent = "inconsistent",
    FlatMedia = "flat-media", MenuLoad = "menu-load", FilterLoad = "filter-load", FlatScale = "flat-scale",
);

#[derive(Clone, Debug, PartialEq)]
pub struct Fix {
    pub note: String,
    /// Field names to their new values.
    pub patch: Map<String, Value>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Issue {
    pub rule: Rule,
    pub severity: Severity,
    pub id: String,
    pub name: String,
    pub message: String,
    pub fix: Option<Fix>,
}

impl Issue {
    fn new(rule: Rule, severity: Severity, n: &Node, message: impl Into<String>) -> Issue {
        Issue { rule, severity, id: n.id.clone(), name: n.name.clone(), message: message.into(), fix: None }
    }

    fn write_keys(&self, o: &mut Obj<'_>) {
        o.field("rule", self.rule.as_str()).field("severity", self.severity.as_str()).field("id", &self.id).field("name", &self.name).field("message", &self.message);
    }
}

impl WriteJson for Fix {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("note", &self.note);
        self.patch.write(o.key("patch"));
        o.end();
    }
}

impl WriteJson for Issue {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        self.write_keys(&mut o);
        o.opt("fix", &self.fix);
        o.end();
    }
}

impl WriteJson for PageIssue {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        self.issue.write_keys(&mut o);
        o.field("board", &self.board);
        o.end();
    }
}

/// `JSON.stringify(issues)`
pub fn issues_json<T: WriteJson>(issues: &[T]) -> String {
    let mut out = String::new();
    issues.write(&mut out);
    json::restore(out)
}

/// `String(number)`
fn s(n: f64) -> String {
    gora_jsval::number_to_string(n)
}

/// `String(Math.round(number))`
fn r0(n: f64) -> String {
    s(crate::js::round(n))
}

/// `JSON.stringify(text)`
fn quoted(text: &str) -> String {
    let mut out = String::new();
    json::push_str(&mut out, text);
    json::restore(out)
}

/// The parent and children of the nodes of one board. A repeated id means the last node, as in a JavaScript `Map`.
struct Tree<'a> {
    by_id: HashMap<&'a str, &'a Node>,
    /// In the order a parent got its first child.
    kids: IndexMap<&'a str, Vec<&'a Node>>,
    count: usize,
}

impl<'a> Tree<'a> {
    fn new(board: &'a Board) -> Self {
        let by_id: HashMap<&str, &Node> = board.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
        let mut kids: IndexMap<&str, Vec<&Node>> = IndexMap::new();
        for n in &board.nodes {
            if let Some(p) = n.p.as_deref()
                && by_id.contains_key(p)
            {
                kids.entry(p).or_default().push(n);
            }
        }
        Tree { by_id, kids, count: board.nodes.len() }
    }

    fn parent(&self, n: &Node) -> Option<&'a Node> {
        n.p.as_deref().and_then(|p| self.by_id.get(p).copied())
    }

    fn kids_of(&self, id: &str) -> &[&'a Node] {
        self.kids.get(id).map_or(&[], Vec::as_slice)
    }

    /// The parents of a node, nearest first. A board whose parents form a ring (TypeScript would hang) is walked once round.
    fn ancestors(&self, n: &'a Node) -> impl Iterator<Item = &'a Node> + '_ {
        std::iter::successors(self.parent(n), |c| self.parent(c)).take(self.count)
    }

    /// The node or one above it is switched off.
    fn hidden(&self, n: &'a Node) -> bool {
        n.visible == Some(false) || self.ancestors(n).any(|c| c.visible == Some(false))
    }
}

fn in_flow_layout(n: &Node) -> bool {
    matches!(n.layout_mode, Some(LayoutMode::Horizontal | LayoutMode::Vertical | LayoutMode::Grid))
}

fn role(n: &Node) -> Option<&str> {
    n.gora.as_ref().and_then(|g| g.role.as_deref())
}

/// `n.gora?.go` as a condition.
fn goes(n: &Node) -> bool {
    n.gora.as_ref().and_then(|g| g.go.as_deref()).is_some_and(|go| !go.is_empty())
}

fn has_actions(n: &Node) -> bool {
    n.interactions.iter().flatten().any(|i| i.actions.as_ref().is_some_and(|a| !a.is_empty()))
}

fn component_of(n: &Node) -> &str {
    n.component_id.as_deref().unwrap_or_default()
}

fn font_size(n: &Node) -> Option<f64> {
    n.style.as_ref().and_then(|s| s.font_size)
}

fn characters(n: &Node) -> &str {
    n.characters.as_deref().unwrap_or_default()
}

fn visible_paint(paints: &Option<Vec<Paint>>, f: impl Fn(&Paint) -> bool) -> bool {
    paints.iter().flatten().any(|p| p.visible != Some(false) && f(p))
}
