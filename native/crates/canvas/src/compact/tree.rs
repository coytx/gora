//! Nodes back into scene lines, verified by expanding them again.
use super::expand::{ExpandOptions, expand_scene};
use super::print::GROUPS;
use super::text::{canonical, quote, quote_if, slice_units};
use super::token::{Tok, tokenize_line};
use super::vocab;
use super::*;
use crate::format::node_line;
use crate::model::*;
use crate::{js, json};
use serde_json::{Map, Value};
use std::borrow::{Borrow, Cow};
use std::collections::{HashMap, HashSet};

fn value_of(n: &Node, field: Field) -> Option<Value> {
    match field {
        Field::Ext => n.ext.clone().map(Value::Object),
        _ => n.get(field).map(|v| v.to_value()),
    }
}

/// The same field, as `JSON.stringify` of the sorted values says.
fn same(a: Option<&Node>, b: Option<&Node>, field: Field) -> bool {
    let has = |n: Option<&Node>| n.is_some_and(|n| n.has(field));
    match (has(a), has(b), a, b) {
        (false, false, ..) => true,
        (true, true, Some(a), Some(b)) => a.get(field) == b.get(field) || value_of(a, field).map(|v| canonical(&v)) == value_of(b, field).map(|v| canonical(&v)),
        _ => false,
    }
}

/// The field holds the value the file leaves out.
fn is_default(n: &Node, field: Field) -> bool {
    let zero = |v: Option<f64>| v == Some(0.0);
    let empty = |v: Option<usize>| v == Some(0);
    match field {
        Field::Rotation => zero(n.rotation),
        Field::Visible => n.visible == Some(true),
        Field::Locked => n.locked == Some(false),
        Field::Opacity => n.opacity == Some(1.0),
        Field::IsMask => n.is_mask == Some(false),
        Field::ClipsContent => n.clips_content == Some(false),
        Field::Constraints => n.constraints.is_some_and(|c| c.horizontal == Constraint::Min && c.vertical == Constraint::Min),
        Field::LayoutMode => n.layout_mode == Some(LayoutMode::None),
        Field::LayoutWrap => n.layout_wrap == Some(LayoutWrap::NoWrap),
        Field::PrimaryAxisSizingMode => n.primary_axis_sizing_mode == Some(AxisSizing::Fixed),
        Field::CounterAxisSizingMode => n.counter_axis_sizing_mode == Some(AxisSizing::Fixed),
        Field::PrimaryAxisAlignItems => n.primary_axis_align_items == Some(PrimaryAlign::Min),
        Field::CounterAxisAlignItems => n.counter_axis_align_items == Some(CounterAlign::Min),
        Field::CounterAxisAlignContent => n.counter_axis_align_content == Some(AlignContent::Auto),
        Field::PaddingLeft => zero(n.padding_left),
        Field::PaddingRight => zero(n.padding_right),
        Field::PaddingTop => zero(n.padding_top),
        Field::PaddingBottom => zero(n.padding_bottom),
        Field::ItemSpacing => zero(n.item_spacing),
        Field::CounterAxisSpacing => zero(n.counter_axis_spacing),
        Field::LayoutPositioning => n.layout_positioning == Some(Positioning::Auto),
        Field::LayoutAlign => n.layout_align == Some(LayoutAlign::Inherit),
        Field::LayoutGrow => zero(n.layout_grow),
        Field::Fills => empty(n.fills.as_ref().map(Vec::len)),
        Field::Strokes => empty(n.strokes.as_ref().map(Vec::len)),
        Field::Effects => empty(n.effects.as_ref().map(Vec::len)),
        _ => false,
    }
}

/// A field of a stored node against the same field of an expansion: a value the file drops equals no value.
fn same_field(a: &Node, b: Option<&Node>, field: Field) -> bool {
    same(Some(a), b, field) || (!a.has(field) && b.is_some_and(|b| is_default(b, field))) || (!b.is_some_and(|b| b.has(field)) && is_default(a, field))
}

/// The node without the record of the call that made it.
pub(crate) fn without_kit(n: &Node) -> Cow<'_, Node> {
    if n.gora.as_ref().is_none_or(|g| g.kit.is_none()) {
        return Cow::Borrowed(n);
    }
    let mut out = n.clone();
    if let Some(g) = out.gora.as_mut() {
        g.kit = None;
        if **g == Gora::default() {
            out.gora = None;
        }
    }
    Cow::Owned(out)
}

/// The context of the verifying expansion: ids are the node's own.
struct Verify<'a> {
    ctx: &'a dyn CompactCtx,
    id: &'a str,
}

impl SceneRefs for Verify<'_> {
    fn board_ref(&self, reference: &str) -> Option<BoardRef> {
        self.ctx.board_ref(reference)
    }
    fn comp_hook(&self) -> Option<&dyn CompHook> {
        self.ctx.comp_hook()
    }
}

impl ExpandCtx for Verify<'_> {
    fn new_id(&mut self, _: &str) -> String {
        self.id.to_string()
    }
    fn claim_id(&mut self, id: &str) -> String {
        id.to_string()
    }
}

fn first_node(line: &str, ctx: &dyn CompactCtx, id: &str, parent: Option<SceneParent>) -> Option<Node> {
    let mut verify = Verify { ctx, id };
    expand_scene(line, &mut verify, ExpandOptions { parent, ..ExpandOptions::default() }).nodes.into_iter().next()
}

fn default_name(node: &Node, comp: Option<&CompPrinted>) -> String {
    match node.node_type {
        NodeType::Text => {
            let short = slice_units(js::trim(&js::collapse_spaces(node.characters.as_deref().unwrap_or(""))), 40);
            if short.is_empty() { vocab::type_label(NodeType::Text).to_string() } else { short }
        }
        NodeType::Instance => comp.map_or_else(|| vocab::type_label(NodeType::Instance).to_string(), |c| c.name.clone()),
        t => vocab::type_label(t).to_string(),
    }
}

fn joined(head: &[String], tokens: &[String]) -> String {
    head.iter().chain(tokens).map(String::as_str).collect::<Vec<_>>().join(" ")
}

/// One node as one scene line (no indentation).
pub fn compact_node(node0: &Node, ctx: &dyn CompactCtx, parent: Option<SceneParent>) -> String {
    let node = without_kit(node0);
    let node = node.as_ref();
    let comp = (node.node_type == NodeType::Instance).then(|| ctx.comp_print(node)).flatten();
    let default = default_name(node, comp.as_ref());
    let mut head: Vec<String> = match (node.node_type, &comp) {
        (NodeType::Instance, Some(c)) => vec!["comp".into(), quote_if(&c.name)],
        (NodeType::Instance, None) => vec!["inst".into(), format!("comp={}", quote_if(node.component_id.as_deref().unwrap_or("")))],
        (t, _) => vec![vocab::print_word(t).into()],
    };
    head.push(format!("#{}", node.id));
    let comp_tokens: Vec<String> = comp.iter().flat_map(|c| c.kvs.iter().map(|(k, v)| format!("{k}={}", quote_if(v))).chain(c.flags.iter().cloned())).collect();
    // an instance: what the component line alone already gives (its own role, its width) is not printed again
    let base = comp.as_ref().map(|_| first_node(&joined(&head, &comp_tokens), ctx, &node.id, parent));

    let mut skip = [false; GROUPS.len()];
    let tokens_of = |skip: &mut [bool; GROUPS.len()]| -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        if node.name != default {
            out.push(format!("n={}", quote_if(&node.name)));
        }
        if node.node_type == NodeType::Text {
            out.push(quote(node.characters.as_deref().unwrap_or("")));
        }
        for (i, group) in GROUPS.iter().enumerate() {
            if skip[i] {
                continue;
            }
            if let Some(base) = &base
                && group.fields.iter().all(|f| same(Some(node), base.as_ref(), *f))
            {
                continue;
            }
            match (group.tokens)(node, ctx, parent) {
                Some(t) => out.extend(t),
                None => skip[i] = true,
            }
        }
        // a named style brings its own muted colour: `t=sub c=$muted` is just `t=sub`
        if node.node_type == NodeType::Text
            && let Some(name) = out.iter().find_map(|t| t.strip_prefix("t="))
            && let Some(color) = crate::scales::lookup(&crate::scales::TEXT_STYLES, name).and_then(|s| s.color)
        {
            let own = format!("c={color}");
            if let Some(i) = out.iter().position(|t| *t == own) {
                out.remove(i);
            }
        }
        out.extend(comp_tokens.iter().cloned());
        out
    };

    let mut tokens = tokens_of(&mut skip);
    let mut built: Option<Node> = None;
    for _ in 0..=GROUPS.len() + 1 {
        built = first_node(&joined(&head, &tokens), ctx, &node.id, parent);
        if let Some(b) = &built
            && node.node_type == NodeType::Instance
            && comp.is_some()
            && !same(Some(node), Some(b), Field::Overrides)
        {
            skip = [true; GROUPS.len()];
            tokens = tokens_of(&mut skip);
            built = first_node(&joined(&head, &tokens), ctx, &node.id, parent);
            break;
        }
        let bad: HashSet<Field> = match &built {
            Some(b) => Field::ALL.iter().copied().filter(|&f| f != Field::Ext && !same_field(node, Some(b), f)).collect(),
            None => Field::ALL.iter().copied().collect(),
        };
        let drop: Vec<usize> = (0..GROUPS.len()).filter(|&i| !skip[i] && GROUPS[i].fields.iter().any(|f| bad.contains(f))).collect();
        if drop.is_empty() {
            break;
        }
        for i in drop {
            skip[i] = true;
        }
        tokens = tokens_of(&mut skip);
    }
    // what the short forms do not give back: raw (a value of `null` removes a field the expansion adds)
    let mut rest: Map<String, Value> = Map::new();
    let or_null = |f: Field| value_of(node, f).unwrap_or(Value::Null);
    for &f in Field::ALL {
        if f != Field::Ext && !same_field(node, built.as_ref(), f) {
            rest.insert(f.name().into(), or_null(f));
        }
    }
    // a raw size switches the context defaults off, so the sizing modes it would have got must be said too
    for (size, sizing) in [("w", Field::LayoutSizingHorizontal), ("h", Field::LayoutSizingVertical)] {
        if rest.contains_key(size) && !rest.contains_key(sizing.name()) {
            rest.insert(sizing.name().into(), or_null(sizing));
        }
    }
    if let Some(ext) = node.ext.as_ref().filter(|e| !e.is_empty()) {
        rest.insert("ext".into(), Value::Object(ext.clone()));
    }
    let mut line = joined(&head, &tokens);
    if !rest.is_empty() {
        if ctx.lossless() {
            line.push_str(" raw=");
            line.push_str(&json::stringify(&Value::Object(rest)));
        } else {
            line.push_str(&format!(" +raw({})", rest.len()));
        }
    }
    line
}

/// The ids of the probe expansion of a kit call.
struct Probe<'a> {
    ctx: &'a dyn CompactCtx,
    counter: usize,
}

impl SceneRefs for Probe<'_> {
    fn board_ref(&self, reference: &str) -> Option<BoardRef> {
        self.ctx.board_ref(reference)
    }
    fn comp_hook(&self) -> Option<&dyn CompHook> {
        self.ctx.comp_hook()
    }
}

impl ExpandCtx for Probe<'_> {
    fn new_id(&mut self, prefix: &str) -> String {
        self.counter += 1;
        format!("{prefix}~{}", self.counter)
    }
    fn claim_id(&mut self, id: &str) -> String {
        id.to_string()
    }
}

/// The canonical line of a node, ids aside: the file drops zero paddings and defaults, an expansion has them.
fn shape_line(n: &Node) -> String {
    let mut n = n.clone();
    n.id = "-".into();
    n.p = None;
    node_line(&n)
}

struct KitMatch<'n> {
    line: String,
    /// The children the line was given (the slot of a Card, a Sheet, a Screen ...), to be printed under it.
    user: Vec<&'n Node>,
}

struct KitWalk<'n, 'm> {
    stored: &'m HashMap<&'n str, Vec<&'n Node>>,
    probe: HashMap<&'m str, Vec<&'m Node>>,
    user: Vec<&'n Node>,
}

impl<'n> KitWalk<'n, '_> {
    fn walk(&mut self, s: &'n Node, p: &Node, is_root: bool, depth: usize) -> bool {
        if depth > 200 || (!is_root && shape_line(s) != shape_line(p)) {
            return false;
        }
        let none_stored = Vec::new();
        let stored = self.stored;
        let sc = stored.get(s.id.as_str()).unwrap_or(&none_stored);
        let pc = self.probe.get(p.id.as_str()).cloned().unwrap_or_default();
        let sentinel = |n: &Node| n.id == "__slot" || n.id == "__abs";
        let sent = pc.iter().filter(|n| sentinel(n)).count();
        let plain = pc.len() - sent;
        if sc.len() < plain || (sent == 0 && sc.len() != plain) {
            return false;
        }
        let extra = sc.len() - plain;
        let (mut at, mut took) = (0, false);
        for c in pc {
            if sentinel(c) {
                if !took {
                    self.user.extend(sc.iter().skip(at).take(extra).copied());
                    at += extra;
                    took = true;
                }
                continue;
            }
            let k = sc.get(at).copied();
            at += 1;
            if !k.is_some_and(|k| self.walk(k, c, false, depth + 1)) {
                return false;
            }
        }
        true
    }
}

fn by_parent<'a>(nodes: impl Iterator<Item = &'a Node>) -> HashMap<&'a str, Vec<&'a Node>> {
    let mut out: HashMap<&str, Vec<&Node>> = HashMap::new();
    for n in nodes {
        if let Some(p) = n.p.as_deref() {
            out.entry(p).or_default().push(n);
        }
    }
    out
}

/// A node a kit macro made: the call as one line when the stored subtree is still exactly what the call expands to. Anything changed
/// inside makes it a mismatch, and the nodes print as they are.
fn match_kit<'n>(root: &'n Node, stored: &HashMap<&'n str, Vec<&'n Node>>, ctx: &dyn CompactCtx, parent: Option<SceneParent>) -> Option<KitMatch<'n>> {
    let call = root.gora.as_ref()?.kit.as_deref()?;
    ctx.comp_hook()?;
    let mut probe_ctx = Probe { ctx, counter: 0 };
    let options = || ExpandOptions { parent, ..ExpandOptions::default() };
    let probe = expand_scene(&format!("{call}\n  frame #__slot 1x1\n  frame #__abs 1x1 abs 0,0"), &mut probe_ctx, options());
    if !probe.errors.is_empty() {
        return None;
    }
    let probe_root = probe.nodes.first()?;
    let mut walk = KitWalk { stored, probe: by_parent(probe.nodes.iter()), user: Vec::new() };
    if !walk.walk(root, probe_root, true, 0) {
        return None;
    }
    let user = walk.user;
    let toks = tokenize_line(call);
    // the root may carry more than the call says (a link, a bind, a move, a width set later): those follow the call as tokens
    let mut extra: Vec<String> = Vec::new();
    if shape_line(&without_kit(root)) != shape_line(&without_kit(probe_root)) {
        let tokens_of = |n: &Node| -> Vec<String> { tokenize_line(&compact_node(n, ctx, parent)).iter().skip(2).map(Tok::written).collect() };
        let mut renamed = probe_root.clone();
        renamed.id = root.id.clone();
        let have: HashSet<String> = tokens_of(&renamed).into_iter().collect();
        extra = tokens_of(root).into_iter().filter(|t| !have.contains(t)).collect();
        let line = std::iter::once(call).chain(extra.iter().map(String::as_str)).collect::<Vec<_>>().join(" ");
        let check = expand_scene(&line, &mut probe_ctx, options());
        let first = check.nodes.first().filter(|_| check.errors.is_empty())?;
        if shape_line(&without_kit(root)) != shape_line(&without_kit(first)) {
            return None;
        }
    }
    let line = std::iter::once("comp".to_string())
        .chain(toks.iter().skip(1).take(1).map(|t| t.text().to_string()))
        .chain([format!("#{}", root.id)])
        .chain(toks.iter().skip(2).map(Tok::written))
        .chain(extra)
        .collect::<Vec<_>>()
        .join(" ");
    Some(KitMatch { line, user })
}

/// A whole subtree (nodes in z-order, parent before children) as a scene text. `root_id` starts at that node (default: the first).
pub fn compact_tree<N: Borrow<Node>>(nodes: &[N], ctx: &dyn CompactCtx, root_id: Option<&str>) -> String {
    let by_id: HashMap<&str, &Node> = nodes.iter().map(|n| (n.borrow().id.as_str(), n.borrow())).collect();
    let children = by_parent(nodes.iter().map(Borrow::borrow).filter(|n: &&Node| n.p.as_deref().is_some_and(|p| by_id.contains_key(p))));
    let root = match root_id.filter(|r| !r.is_empty()) {
        Some(id) => by_id.get(id).copied(),
        None => nodes.first().map(Borrow::borrow),
    };
    let Some(root) = root else { return String::new() };
    let start = root.p.as_deref().and_then(|p| by_id.get(p)).map(|p| parent_of(p));
    let mut lines: Vec<String> = Vec::new();
    let mut stack = vec![(root, 0usize, start)];
    while let Some((n, depth, parent)) = stack.pop() {
        // a loop of parents cannot come from a parsed board; it must not hang
        if depth > nodes.len() || lines.len() > 4 * nodes.len() + 1000 {
            continue;
        }
        let indent = "  ".repeat(depth);
        let info = Some(parent_of(n));
        let kit = n.gora.as_ref().is_some_and(|g| g.kit.is_some()).then(|| match_kit(n, &children, ctx, parent)).flatten();
        if let Some(kit) = kit {
            lines.push(format!("{indent}{}", kit.line));
            stack.extend(kit.user.iter().rev().map(|k| (*k, depth + 1, info)));
            continue;
        }
        lines.push(format!("{indent}{}", compact_node(n, ctx, parent)));
        if n.node_type == NodeType::Instance {
            continue;
        }
        if let Some(kids) = children.get(n.id.as_str()) {
            stack.extend(kids.iter().rev().map(|k| (*k, depth + 1, info)));
        }
    }
    lines.join("\n")
}

/// The root and everything under it, in z-order.
pub fn subtree_of<'a>(nodes: &'a [Node], root_id: &str) -> Vec<&'a Node> {
    let children = by_parent(nodes.iter());
    let Some(root) = nodes.iter().find(|n| n.id == root_id) else { return Vec::new() };
    let mut out = Vec::new();
    let mut stack = vec![(root, 0usize)];
    while let Some((n, depth)) = stack.pop() {
        if depth > nodes.len() || out.len() > 4 * nodes.len() + 1000 {
            continue;
        }
        out.push(n);
        if let Some(kids) = children.get(n.id.as_str()) {
            stack.extend(kids.iter().rev().map(|k| (*k, depth + 1)));
        }
    }
    out
}

/// The props of a `set`: a line of tokens, or pairs.
#[derive(Clone, Debug, PartialEq)]
pub enum Props {
    Text(String),
    Pairs(Vec<(String, String)>),
}

impl Props {
    pub(crate) fn tokens(&self) -> Vec<Tok> {
        match self {
            Props::Text(s) => tokenize_line(s),
            Props::Pairs(p) => p.iter().map(|(k, v)| Tok::Kv(k.clone(), v.clone())).collect(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct KitSplit {
    /// Keys of the kit call.
    pub edits: Vec<(String, String)>,
    /// The rest (`w=fill`, `fill=..`), which stays a plain patch.
    pub rest: Props,
}

pub fn split_kit_edits(props: &Props, keys: &[&str]) -> KitSplit {
    let mut edits = Vec::new();
    let mut rest = Vec::new();
    for t in props.tokens() {
        match &t {
            Tok::Kv(k, v) if keys.contains(&k.to_lowercase().as_str()) => edits.push((k.clone(), v.clone())),
            Tok::Word(w) if keys.contains(&w.to_lowercase().as_str()) => edits.push((w.clone(), "true".into())),
            _ => rest.push(t),
        }
    }
    let rest = match props {
        Props::Text(_) => Props::Text(rest.iter().map(Tok::written).collect::<Vec<_>>().join(" ")),
        Props::Pairs(_) => Props::Pairs(rest.into_iter().filter_map(|t| match t {
            Tok::Kv(k, v) => Some((k, v)),
            _ => None,
        }).collect()),
    };
    KitSplit { edits, rest }
}

#[derive(Debug, Default)]
pub struct ReKit {
    pub nodes: Vec<Node>,
    pub removed: Vec<String>,
    pub errors: Vec<SceneIssue>,
    pub warnings: Vec<SceneIssue>,
}

/// The context of a re-expansion: the ids of the old subtree may be taken again.
struct Again<'a, C: ExpandCtx> {
    ctx: &'a mut C,
    old: &'a HashSet<String>,
}

impl<C: ExpandCtx> SceneRefs for Again<'_, C> {
    fn board_ref(&self, reference: &str) -> Option<BoardRef> {
        self.ctx.board_ref(reference)
    }
    fn board_ref_of(&self, id: &str) -> Option<String> {
        self.ctx.board_ref_of(id)
    }
    fn comp_hook(&self) -> Option<&dyn CompHook> {
        self.ctx.comp_hook()
    }
}

impl<C: ExpandCtx> ExpandCtx for Again<'_, C> {
    fn new_id(&mut self, prefix: &str) -> String {
        self.ctx.new_id(prefix)
    }
    fn claim_id(&mut self, id: &str) -> String {
        if self.old.contains(id) { id.to_string() } else { self.ctx.claim_id(id) }
    }
    fn fonts(&self) -> Option<&[String]> {
        self.ctx.fonts()
    }
    fn scales(&self) -> Option<&CanvasScales> {
        self.ctx.scales()
    }
    fn vars(&self) -> Option<&[String]> {
        self.ctx.vars()
    }
}

/// `set` on a node a kit macro made: the call with the new props, expanded again in place of the old subtree. The children the line
/// was given are kept (ids too). `None` when the subtree is no longer what its call makes: then nothing is replaced.
pub fn re_kit<C: ExpandCtx + CompactCtx>(nodes: &[Node], root_id: &str, edits: &[(String, String)], ctx: &mut C, parent: Option<SceneParent>) -> Option<ReKit> {
    let sub = subtree_of(nodes, root_id);
    let root = *sub.first()?;
    let call = root.gora.as_ref()?.kit.as_deref()?;
    let found = match_kit(root, &by_parent(sub.iter().copied()), &*ctx, parent)?;
    let mut toks = tokenize_line(call);
    for (k, v) in edits {
        let kl = k.to_lowercase();
        let main = matches!(kl.as_str(), "text" | "label" | "title" | "_");
        if main && let Some(at) = toks.iter().enumerate().position(|(i, t)| i > 1 && matches!(t, Tok::Str(_))) {
            toks[at] = Tok::Str(v.clone());
            continue;
        }
        let mut i = 0;
        toks.retain(|t| {
            i += 1;
            i <= 2 || match t {
                Tok::Kv(key, _) => key.to_lowercase() != kl,
                Tok::Word(w) => w.to_lowercase() != kl,
                Tok::Str(_) => true,
            }
        });
        if main {
            toks.insert(toks.len().min(2), Tok::Str(v.clone()));
        } else {
            toks.push(Tok::Kv(k.clone(), v.clone()));
        }
    }
    let line = ["comp".to_string(), toks.get(1)?.text().to_string(), format!("#{root_id}")]
        .into_iter()
        .chain(toks.iter().skip(2).map(Tok::written))
        .collect::<Vec<_>>()
        .join(" ");
    let mut scene = vec![line];
    for k in &found.user {
        let own = subtree_of(nodes, &k.id);
        let text = compact_tree(&own, &*ctx, Some(&k.id));
        scene.push(text.split('\n').map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n"));
    }
    let old: HashSet<String> = sub.iter().map(|n| n.id.clone()).collect();
    let mut again = Again { ctx, old: &old };
    let res = expand_scene(&scene.join("\n"), &mut again, ExpandOptions { parent_id: root.p.clone(), parent, web: false });
    if !res.errors.is_empty() {
        return Some(ReKit { errors: res.errors, warnings: res.warnings, ..ReKit::default() });
    }
    let first = nodes.iter().position(|n| n.id == root_id).unwrap_or(0);
    let before = nodes[..first].iter().filter(|n| !old.contains(&n.id)).count();
    let mut rest: Vec<Node> = nodes.iter().filter(|n| !old.contains(&n.id)).cloned().collect();
    let made: HashSet<&str> = res.nodes.iter().map(|n| n.id.as_str()).collect();
    let mut seen = HashSet::new();
    let removed = sub.iter().map(|n| n.id.as_str()).filter(|id| seen.insert(*id) && !made.contains(id)).map(str::to_string).collect();
    rest.splice(before..before, res.nodes);
    Some(ReKit { nodes: rest, removed, errors: Vec::new(), warnings: res.warnings })
}

