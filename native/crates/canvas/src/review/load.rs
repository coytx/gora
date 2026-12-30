//! How much a screen asks of the person who looks at it (`load.ts`): long menus, stacked filters, a page with nothing large.
use super::lint::is_pressable;
use super::{Boxes, Issue, Rule, Severity, characters, font_size, r0, s};
use crate::js;
use crate::model::*;
use crate::render::{DocRef, Library, RenderOptions, Resolved, resolve_board, units};
use indexmap::IndexMap;

pub const MAX_MENU: usize = 10;
pub const MAX_TABS: usize = 7;
const WIDE: f64 = 900.0;

fn shown(t: &Resolved<'_>) -> bool {
    t.node.visible != Some(false)
}

fn is_row(n: &Node) -> bool {
    n.layout_mode == Some(LayoutMode::Horizontal)
}

/// The texts under a node (at most a few: only their number and length matter).
fn texts_of<'r>(t: &'r Resolved<'_>, out: &mut Vec<&'r str>) {
    if !shown(t) || out.len() > 4 {
        return;
    }
    if t.node.node_type == NodeType::Text {
        out.push(js::trim(characters(&t.node)));
    }
    for k in &t.kids {
        texts_of(k, out);
    }
}

/// `^(?:[+\d][\d\s.,+]*[%kкmм]?|live|new|beta|новое?)$` with `i`: a counter or a mark.
fn is_count(s: &str) -> bool {
    if ["live", "new", "beta", "ново", "новое"].iter().any(|w| units::eq_ci(s, w)) {
        return true;
    }
    let mut chars = s.chars();
    if !chars.next().is_some_and(|c| c == '+' || c.is_ascii_digit()) {
        return false;
    }
    let mut rest = chars.as_str();
    if let Some(last) = rest.chars().next_back()
        && ['%', 'K', 'К', 'M', 'М'].contains(&units::canon(last))
    {
        rest = &rest[..rest.len() - last.len_utf8()];
    }
    rest.chars().all(|c| c.is_ascii_digit() || js::is_space(c) || matches!(c, '.' | ',' | '+'))
}

/// One short label, with at most a counter or a mark beside it.
fn is_label(t: &Resolved<'_>, max: usize) -> bool {
    if !shown(t) || t.node.h.unwrap_or(0.0) > 56.0 {
        return false;
    }
    let mut words = Vec::new();
    texts_of(t, &mut words);
    words.retain(|w| !w.is_empty());
    let mut names = words.iter().filter(|w| !is_count(w));
    match (names.next(), names.next()) {
        (Some(name), None) => words.len() <= 2 && units::len(name) <= max && !name.contains('\n'),
        _ => false,
    }
}

/// A row of short labels one of which can be pressed: tabs, chips, a segment. The number of them, or 0.
fn choice_row(t: &Resolved<'_>) -> usize {
    if !is_row(&t.node) || !shown(t) {
        return 0;
    }
    let kids: Vec<&Resolved<'_>> = t.kids.iter().filter(|k| shown(k)).collect();
    let labels: Vec<&&Resolved<'_>> = kids.iter().filter(|k| is_label(k, 22)).collect();
    if labels.len() < 3 || labels.len() + 1 < kids.len() {
        return 0;
    }
    let named = units::contains_ci(&t.node.name, &["tab", "chip", "segment", "filter", "вклад", "фильтр", "переключ"]);
    let chosen = named || labels.iter().any(|k| is_pressable(&k.node) || units::contains_ci(&k.node.name, &["tab", "chip", "segment"]));
    if chosen { labels.len() } else { 0 }
}

/// How many places a column offers.
fn items(t: &Resolved<'_>) -> usize {
    if is_label(t, 26) && (t.node.node_type == NodeType::Instance || is_row(&t.node) || is_pressable(&t.node)) {
        1
    } else if shown(t) {
        t.kids.iter().map(items).sum()
    } else {
        0
    }
}

struct Row<'r> {
    n: &'r Node,
    /// y, x, w of the measured box.
    at: Option<(f64, f64, f64)>,
}

struct Walk<'r, 'b> {
    root: &'b Node,
    wide: bool,
    boxes: Option<&'b Boxes>,
    rows: Vec<Row<'r>>,
    out: Vec<Issue>,
}

impl<'r> Walk<'r, '_> {
    fn walk(&mut self, t: &'r Resolved<'_>, in_menu: bool) {
        if !shown(t) {
            return;
        }
        let n: &Node = &t.node;
        let w = self.boxes.and_then(|b| b.get(&n.id)).map(|b| b.w).or(n.w).unwrap_or(0.0);
        let mut menu = in_menu;
        // a narrow column of short labels is a menu
        if !in_menu && self.wide && !std::ptr::eq(n, self.root) && n.layout_mode == Some(LayoutMode::Vertical) && w > 0.0 && w <= 320.0 {
            let count = items(t);
            if count > MAX_MENU {
                menu = true;
                let message = format!("a menu of {count} places: nobody reads it, and it says the product has no main thing. Keep the 5 a person comes for; the rest goes inside them, behind one «more» or into the search (see places of the plan)");
                self.out.push(Issue::new(Rule::MenuLoad, Severity::Error, n, message));
            }
        }
        let count = if menu { 0 } else { choice_row(t) };
        if count > 0 {
            let at = self.boxes.and_then(|b| b.get(&n.id)).map(|b| (b.y, b.x, b.w));
            self.rows.push(Row { n, at });
            if count > MAX_TABS {
                let message = format!("{count} tabs in one row: {MAX_TABS} is the most, 3-5 is good. Keep what most people press, put the rest behind one «more»");
                self.out.push(Issue::new(Rule::MenuLoad, Severity::Error, n, message));
            }
            return;
        }
        for k in &t.kids {
            self.walk(k, menu);
        }
    }
}

/// The largest type and the characters set in each size.
fn scan(t: &Resolved<'_>, largest: &mut f64, sizes: &mut IndexMap<u64, (f64, usize)>) {
    if !shown(t) {
        return;
    }
    if t.node.node_type == NodeType::Text {
        let f = font_size(&t.node).unwrap_or(16.0);
        *largest = js::max(*largest, f);
        sizes.entry((f + 0.0).to_bits()).or_insert((f, 0)).1 += units::len(characters(&t.node));
    }
    for k in &t.kids {
        scan(k, largest, sizes);
    }
}

/// `library` may be `Library::new(doc.boards)`, shared between the boards of one document.
pub fn load_issues<'a>(board: &'a Board, doc: Option<DocRef<'a>>, boxes: Option<&Boxes>, library: Option<&'a Library<'a>>) -> Vec<Issue> {
    let Some(root) = board.nodes.first() else { return Vec::new() };
    if matches!(root.node_type, NodeType::Component | NodeType::ComponentSet) {
        return Vec::new();
    }
    let options = RenderOptions { doc, library, ..RenderOptions::default() };
    let Ok(tree) = resolve_board(board, &options) else { return Vec::new() };
    let w = root.w.unwrap_or(390.0);
    let h = boxes.and_then(|b| b.get(&root.id)).map(|b| b.h).or(root.h).unwrap_or(844.0);
    let mut walk = Walk { root, wide: w >= WIDE, boxes, rows: Vec::new(), out: Vec::new() };
    walk.walk(&tree, false);
    let Walk { rows, mut out, .. } = walk;

    // three of them one over the other: the person has to set up a list before reading it
    let mut placed: Vec<(&Node, f64, f64, f64)> = rows.iter().filter_map(|r| r.at.map(|(y, x, w)| (r.n, y, x, w))).collect();
    js::sort_by(&mut placed, |a, b| js::by_number(a.1, b.1));
    for &(first, y, x, fw) in &placed {
        let near: Vec<&(&Node, f64, f64, f64)> = placed.iter().filter(|r| r.1 >= y && r.1 - y <= 220.0 && r.2 < x + fw && r.2 + r.3 > x).collect();
        let levels: Vec<&str> = near.iter().enumerate().filter(|(j, r)| *j == 0 || r.1 - near[j - 1].1 > 12.0).map(|(_, r)| r.0.id.as_str()).collect();
        if levels.len() >= 3 {
            let message = format!("{} rows of tabs and filters over one list ({}): keep one row, put the others behind one filter button", levels.len(), levels.join(" "));
            out.push(Issue::new(Rule::FilterLoad, Severity::Error, first, message));
            break;
        }
    }

    // nothing large on a tall page
    if w >= WIDE && h >= 1800.0 {
        let mut largest = 0.0;
        let mut sizes: IndexMap<u64, (f64, usize)> = IndexMap::new();
        scan(&tree, &mut largest, &mut sizes);
        let mut by_count: Vec<&(f64, usize)> = sizes.values().collect();
        by_count.sort_by_key(|e| std::cmp::Reverse(e.1));
        let body = by_count.first().map_or(16.0, |e| e.0);
        if largest > 0.0 && largest < body * 4.0 {
            let message = format!("the largest type is {}px over a body of {}px on a page {}px high: everything speaks at one volume. On a page that has to win somebody the first screen has one thing 6-10 times the body", s(largest), s(body), r0(h));
            out.push(Issue::new(Rule::FlatScale, Severity::Warn, root, message));
        }
    }
    out
}
