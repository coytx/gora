//! A scene text into nodes.
use super::keys::*;
use super::text::{quote, quote_if, slice_units, units, id_token, is_plain_number};
use super::token::{SceneTree, Tok};
use super::values::*;
use super::vocab::{self, TypeSpec};
use super::*;
use crate::model::{Field, Node, NodeType};
use crate::scales::BUILTIN_FONT;
use crate::tokens::suggest_token;
use crate::variables::token_base;
use crate::js;
use serde_json::{Map, Value, json};

#[derive(Clone, Debug, Default)]
pub struct ExpandOptions {
    /// Put the top lines under this node (else the first line is a root: no `p`).
    pub parent_id: Option<String>,
    pub parent: Option<SceneParent>,
    pub web: bool,
}

struct Expander<'c> {
    ctx: &'c mut dyn ExpandCtx,
    scales: Option<CanvasScales>,
    fonts: Option<Vec<String>>,
    vars: Option<Vec<String>>,
    tree: SceneTree,
    web: bool,
    out: ExpandResult,
}

struct Instance {
    component_id: String,
    overrides: IndexMap<String, Map<String, Value>>,
    own: Map<String, Value>,
}

/// Expands a scene. Every problem of it is reported at once, with its line.
pub fn expand_scene(text: &str, ctx: &mut dyn ExpandCtx, options: ExpandOptions) -> ExpandResult {
    let tree = super::token::parse_scene_tree(text);
    let roots = tree.roots.clone();
    let scales = ctx.scales().cloned();
    let fonts = ctx.fonts().map(<[String]>::to_vec);
    let vars = ctx.vars().map(<[String]>::to_vec);
    let mut e = Expander { ctx, scales, fonts, vars, tree, web: options.web, out: ExpandResult::default() };
    for root in roots {
        e.walk(root, options.parent_id.as_deref(), options.parent, 0);
    }
    let mut out = e.out;
    out.id_map.sort_by(|a, _, b, _| {
        let index = |k: &str| if crate::json::is_index(k) { k.parse::<u64>().unwrap_or(u64::MAX) } else { u64::MAX };
        index(a).cmp(&index(b))
    });
    out
}

/// `[A-ZА-Я]` first.
fn capitalised(s: &str) -> bool {
    matches!(s.chars().next(), Some('A'..='Z' | 'А'..='Я'))
}

/// `^[a-z][a-z0-9_-]{0,19}$`
fn id_like(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=20).contains(&b.len()) && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'-'))
}

/// `^(-?\d*\.?\d+)(?:px)?` + one of `seps` + the same: a size or a position (`px` itself holds an `x`, so every split is tried).
pub(crate) fn pair_of(word: &str, seps: &[char], px: bool) -> Option<(f64, f64)> {
    let part = |s: &str| {
        let s = if px { s.strip_suffix("px").unwrap_or(s) } else { s };
        is_plain_number(s).then(|| number_of(s))
    };
    word.match_indices(seps).find_map(|(at, sep)| Some((part(&word[..at])?, part(&word[at + sep.len()..])?)))
}

/// The call of a kit macro as text, without ids: `comp Button "Войти" wide`.
fn kit_call_text(toks: &[Tok], name: &str) -> String {
    let mut out = vec!["comp".to_string(), name.to_string()];
    let mut skipped = false;
    for t in toks.iter().skip(1) {
        match t {
            Tok::Word(w) if id_token(w).is_some() => continue,
            Tok::Kv(k, _) if k.to_lowercase() == "id" => continue,
            Tok::Word(w) if !skipped && w == name => {
                skipped = true;
                continue;
            }
            Tok::Str(s) => out.push(quote(s)),
            Tok::Kv(k, v) => out.push(format!("{k}={}", quote_if(v))),
            Tok::Word(w) => out.push(w.clone()),
        }
    }
    out.join(" ")
}

impl Expander<'_> {
    fn err(&mut self, line: usize, message: impl Into<String>, hint: Option<String>) {
        self.out.errors.push(SceneIssue { line, message: message.into(), hint: hint.filter(|h| !h.is_empty()) });
    }

    fn warn(&mut self, line: usize, message: impl Into<String>, hint: Option<String>) {
        self.out.warnings.push(SceneIssue { line, message: message.into(), hint: hint.filter(|h| !h.is_empty()) });
    }

    fn walk(&mut self, at: usize, parent_id: Option<&str>, parent: Option<SceneParent>, depth: usize) {
        if depth > 60 {
            self.err(self.tree.nodes[at].no, "nesting is deeper than 60 levels", None);
            return;
        }
        let Some((node, children)) = self.line(at, parent_id, parent) else { return };
        if parent_id.is_none() {
            self.web = node.w.unwrap_or(0.0) >= WEB_FROM;
        }
        let info = parent_of(&node);
        let id = node.id.clone();
        self.out.nodes.push(node);
        for c in children {
            self.walk(c, Some(&id), Some(info), depth + 1);
        }
    }

    /// One line as a node, and the lines under it.
    fn line(&mut self, at: usize, parent_id: Option<&str>, parent: Option<SceneParent>) -> Option<(Node, Vec<usize>)> {
        let no = self.tree.nodes[at].no;
        let mut toks = self.tree.nodes[at].toks.clone();
        let first_text = match toks.first()? {
            Tok::Word(w) => w.clone(),
            other => {
                let got = if matches!(other, Tok::Str(_)) { "a string" } else { other.text() };
                let message = format!("a line starts with the node type (frame, text, rect, comp ...), got {got}");
                self.err(no, message, None);
                return None;
            }
        };
        let word = first_text.to_lowercase();
        let mut comp_name: Option<String> = None;
        let spec = match vocab::type_word(&word) {
            Some(spec) => spec,
            None if self.ctx.comp_hook().is_some() && capitalised(&first_text) => {
                comp_name = Some(first_text.clone());
                TypeSpec::Comp
            }
            None => {
                let hint = match suggest_token(&word, vocab::keys(&vocab::TYPE_WORDS)) {
                    Some(near) => format!("did you mean {near}?"),
                    None => "types: frame row col grid rect ellipse line poly star vec bool text img group comp inst component section".into(),
                };
                self.err(no, format!("unknown node type \"{first_text}\""), Some(hint));
                return None;
            }
        };
        let is_comp = matches!(spec, TypeSpec::Comp | TypeSpec::Inst);
        let text_node = spec == TypeSpec::Node(NodeType::Text);

        let mut kvs: Vec<(String, String)> = Vec::new();
        let mut flags: IndexSet<String> = IndexSet::new();
        let mut id_tok: Option<String> = None;
        let mut name_tok: Option<String> = None;
        let mut str_tok: Option<String> = None;
        let mut bare: Vec<String> = Vec::new();
        let mut pos = None;
        let mut size = None;
        for t in toks.iter().skip(1) {
            match t {
                Tok::Kv(k, v) => kvs.push((k.clone(), v.clone())),
                Tok::Str(s) => match str_tok {
                    None => str_tok = Some(s.clone()),
                    Some(_) => bare.push(s.clone()),
                },
                Tok::Word(w) => {
                    if let Some(id) = id_token(w) {
                        id_tok = Some(id.to_string());
                    } else if let Some(s) = pair_of(w, &['x', '×'], true) {
                        size = Some(s);
                    } else if let Some(p) = pair_of(w, &[','], false) {
                        pos = Some(p);
                    } else if vocab::FLAGS.contains(&w.to_lowercase().as_str()) {
                        flags.insert(w.to_lowercase());
                    } else {
                        bare.push(w.clone());
                    }
                }
            }
        }
        if is_comp && comp_name.is_none() {
            if !bare.is_empty() {
                comp_name = Some(bare.remove(0));
            } else if str_tok.is_some() {
                comp_name = str_tok.take();
            }
        }
        let mut text_bare: Vec<String> = Vec::new();
        if text_node && str_tok.is_none() {
            let mut rest = bare.clone();
            if rest.len() > 1 && id_tok.is_none() && id_like(&rest[0]) {
                id_tok = Some(rest.remove(0));
            }
            text_bare = rest;
        } else if !bare.is_empty() {
            if id_tok.is_none() && id_like(&bare[0]) {
                id_tok = Some(bare[0].clone());
            }
            name_tok = Some(bare.join(" "));
        }
        let layout_word = vocab::type_layout(&word);
        let mut kv_list: Vec<(String, String)> = Vec::new();
        for (k, v) in kvs {
            let kl = k.to_lowercase();
            if kl == "id" {
                id_tok = Some(v);
            } else if kl == "n" || kl == "name" {
                name_tok = Some(v);
            } else if kl == "t" && text_node && text_style(&v) {
                kv_list.push(("ts".into(), v));
            } else if matches!(kl.as_str(), "t" | "text" | "characters") && !is_comp {
                str_tok = Some(v);
            } else if matches!(kl.as_str(), "comp" | "component") && is_comp {
                comp_name = Some(v);
            } else {
                kv_list.push((k, v));
            }
        }

        let mut instance: Option<Instance> = None;
        let mut active = kv_list;
        match spec {
            TypeSpec::Inst => {
                let Some(name) = comp_name.clone().filter(|n| !n.is_empty()) else {
                    self.err(no, "inst needs the component: inst comp=<id or name>", None);
                    return None;
                };
                instance = Some(Instance { component_id: name, overrides: IndexMap::new(), own: Map::new() });
            }
            TypeSpec::Comp => {
                let Some(name) = comp_name.clone().filter(|n| !n.is_empty()) else {
                    self.err(no, "comp needs a component name: comp Button label=\"OK\"", None);
                    return None;
                };
                let lower = name.to_lowercase();
                // on a page for a mouse the controls of the kit come in their desktop size; the word stays on the line
                if self.web && !self.tree.nodes[at].made && !flags.contains("web") && vocab::WEB_SIZED.contains(&lower.as_str()) {
                    flags.insert("web".into());
                    toks.push(Tok::Word("web".into()));
                }
                let hit = self.ctx.comp_hook().and_then(|hook| {
                    let mut given = Vec::with_capacity(active.len() + 1);
                    if let Some(s) = &str_tok {
                        given.push(("_".to_string(), s.clone()));
                    }
                    given.extend(active.iter().cloned());
                    hook.comp(&name, &given, &flags, parent)
                });
                match hit {
                    None => {
                        self.err(
                            no,
                            format!("no component \"{name}\""),
                            Some("kit: Button IconButton Input Search Chip Badge Avatar Divider Icon ListRow SettingRow SectionHeader Card Section AppBar TabBar Segmented Tabs Editor Screen Sheet Dialog Fab Bubble ToolStep Composer QuestionCard EmptyState Banner Skeleton Toast StatusDot; yours: declare with the component action, then comp <name>".into()),
                        );
                        return None;
                    }
                    Some(CompHit::Error { message, hint }) => {
                        self.err(no, message, hint);
                        return None;
                    }
                    Some(CompHit::Macro { scene, drop }) => return self.expand_macro(at, &toks, &name, &scene, &drop, parent_id, parent),
                    Some(CompHit::Instance { component_id, overrides, rest, own }) => {
                        instance = Some(Instance { component_id, overrides, own });
                        active = rest;
                    }
                }
            }
            TypeSpec::Node(_) => {}
        }

        let node_type = match spec {
            TypeSpec::Node(t) => t,
            TypeSpec::Comp | TypeSpec::Inst => NodeType::Instance,
        };
        let mut draft = Draft::new();
        let mut loc = Loc { scales: self.scales.as_ref(), fonts: self.fonts.as_deref(), ..Loc::default() };
        if let Some(layout) = layout_word {
            draft.insert("layoutMode".into(), layout.as_str().into());
        }
        let has = |f: &str| flags.contains(f);
        if has("row") {
            draft.insert("layoutMode".into(), "HORIZONTAL".into());
        }
        if has("col") || has("column") || has("stack") {
            draft.insert("layoutMode".into(), "VERTICAL".into());
        }
        if has("wrap") {
            draft.insert("layoutWrap".into(), "WRAP".into());
        }
        if has("abs") {
            draft.insert("layoutPositioning".into(), "ABSOLUTE".into());
        }
        if has("clip") {
            draft.insert("clipsContent".into(), true.into());
        }
        if has("noclip") {
            draft.insert("clipsContent".into(), false.into());
        }
        if has("hide") {
            draft.insert("visible".into(), false.into());
        }
        if has("lock") {
            draft.insert("locked".into(), true.into());
        }
        if has("mask") {
            draft.insert("isMask".into(), true.into());
            draft.insert("maskType".into(), "ALPHA".into());
        }
        if has("u") || has("underline") {
            set_style(&mut draft, "textDecoration", "UNDERLINE");
        }
        if has("strike") {
            set_style(&mut draft, "textDecoration", "STRIKETHROUGH");
        }
        if has("italic") || has("i") {
            set_style(&mut draft, "italic", true);
        }
        if let Some((x, y)) = pos {
            draft.insert("x".into(), jnum(x));
            draft.insert("y".into(), jnum(y));
            loc.xy = true;
        }
        if let Some((w, h)) = size {
            draft.insert("w".into(), jnum(w));
            draft.insert("h".into(), jnum(h));
            loc.explicit_w = true;
            loc.explicit_h = true;
        }
        if let Some(i) = &instance {
            for (k, v) in &i.own {
                draft.insert(k.clone(), v.clone());
            }
        }
        // a text style first, so the keys written after it (c=, size=) refine it
        active.sort_by_key(|(k, _)| k != "ts");
        let bad: Vec<Bad> = active.iter().filter_map(|(k, v)| apply_key(&mut draft, k, v, &mut loc).err()).collect();
        // `grow`: fill the parent's main axis (after the keys, so a stray size cannot undo it)
        if flags.contains("grow") {
            if parent.is_some_and(|p| p.layout == Some(LayoutMode::Vertical)) {
                draft.insert("layoutSizingVertical".into(), "FILL".into());
                draft.shift_remove("h");
                loc.explicit_h = false;
            } else {
                draft.insert("layoutSizingHorizontal".into(), "FILL".into());
                draft.shift_remove("w");
                loc.explicit_w = false;
            }
        }
        // a wrapping row: one gap number is the gap between rows too
        if draft.get("layoutWrap").and_then(Value::as_str) == Some("WRAP")
            && !draft.contains_key("counterAxisSpacing")
            && let Some(gap) = draft.get("itemSpacing").cloned()
        {
            draft.insert("counterAxisSpacing".into(), gap);
        }
        let characters = str_tok.or_else(|| (!text_bare.is_empty()).then(|| text_bare.join(" ")));
        let mut warnings = std::mem::take(&mut loc.warnings);
        for b in bad {
            self.out.errors.push(SceneIssue { line: no, message: b.message, hint: b.hint.filter(|h| !h.is_empty()) });
        }
        // `go_actions` and `finish` add theirs after the keys'
        if node_type == NodeType::Text {
            let Some(characters) = characters else {
                push_warnings(&mut self.out, no, &mut warnings);
                self.err(no, "a text node needs its text: text \"Hello\"", None);
                return None;
            };
            draft.insert("characters".into(), characters.into());
        }
        if let (NodeType::Instance, Some(i)) = (node_type, instance) {
            draft.insert("componentId".into(), i.component_id.into());
            if !i.overrides.is_empty() {
                draft.insert("overrides".into(), Value::Object(i.overrides.into_iter().map(|(k, v)| (k, Value::Object(v))).collect()));
            }
        }
        if node_type == NodeType::Star && !draft.contains_key("pointCount") {
            draft.insert("pointCount".into(), 5.into());
        }
        if node_type == NodeType::BooleanOperation && !draft.contains_key("booleanOperation") {
            draft.insert("booleanOperation".into(), "UNION".into());
        }
        if matches!(word.as_str(), "img" | "image" | "pic") && !draft.contains_key("fills") {
            draft.insert("fills".into(), json!([{ "type": "SOLID", "color": "$surface" }]));
        }
        go_actions(&mut loc, &*self.ctx, &mut draft);
        finish(&mut draft, node_type, parent, &mut loc);
        if let Some(Value::Array(removed)) = draft.shift_remove("__remove") {
            for f in removed.iter().filter_map(Value::as_str) {
                draft.shift_remove(f);
            }
        }
        warnings.append(&mut loc.warnings);
        push_warnings(&mut self.out, no, &mut warnings);
        self.check_tokens(no, &draft);

        let id_tok = id_tok.filter(|i| !i.is_empty());
        let id = match &id_tok {
            Some(chosen) => {
                let id = self.ctx.claim_id(chosen);
                self.out.id_map.insert(chosen.clone(), id.clone());
                if id != *chosen {
                    self.warn(no, format!("id {chosen} is taken in the document: {id} is used"), None);
                }
                id
            }
            None => self.ctx.new_id(vocab::id_prefix(node_type)),
        };
        let name = name_tok.unwrap_or_else(|| match node_type {
            NodeType::Text => {
                let chars = draft.get("characters").and_then(Value::as_str).unwrap_or("");
                let short = slice_units(js::trim(&js::collapse_spaces(chars)), 40);
                if short.is_empty() { vocab::type_label(NodeType::Text).to_string() } else { short }
            }
            NodeType::Instance => comp_name.unwrap_or_else(|| vocab::type_label(NodeType::Instance).to_string()),
            t => vocab::type_label(t).to_string(),
        });
        let mut node = Node::new(id, node_type, name);
        node.p = parent_id.map(str::to_string);
        for &field in Field::ALL {
            let Some(value) = draft.get(field.name()) else { continue };
            if field == Field::Ext {
                if let Value::Object(ext) = value {
                    node.ext = Some(ext.clone());
                }
                continue;
            }
            match field_value(field, value) {
                Ok(v) => node.set(v),
                Err(issues) => {
                    let (path, message) = issues.first().map_or(("", "invalid"), |i| (i.path.as_str(), i.message.as_str()));
                    let line = format!("{}: {path} {message}", field.name()).replacen("  ", " ", 1);
                    self.err(no, line, None);
                }
            }
        }
        let children = self.tree.nodes[at].children.clone();
        Some((node, children))
    }

    /// The macro's lines replace the line: its keys go to the first of them, its children under it.
    #[allow(clippy::too_many_arguments)]
    fn expand_macro(&mut self, at: usize, toks: &[Tok], name: &str, scene: &str, drop: &[&str], parent_id: Option<&str>, parent: Option<SceneParent>) -> Option<(Node, Vec<usize>)> {
        let no = self.tree.nodes[at].no;
        let Some(&head) = self.tree.add(scene).first() else {
            self.err(no, format!("component {name} is empty"), None);
            return None;
        };
        self.each_below(head, |n| n.made = true);
        let mut skipped = false;
        let mut extra = Vec::new();
        for t in toks.iter().skip(1) {
            match t {
                Tok::Word(w) if !skipped && w == name => skipped = true,
                Tok::Str(_) => {} // the positional text was handed to the macro as `_`
                Tok::Kv(k, _) if drop.contains(&k.to_lowercase().as_str()) || matches!(k.to_lowercase().as_str(), "comp" | "component") => {}
                Tok::Word(w) if drop.contains(&w.to_lowercase().as_str()) => {}
                _ => extra.push(t.clone()),
            }
        }
        self.tree.nodes[head].toks.extend(extra);
        // `@slot` in the macro's lines is where the children of the line go (else they follow the macro's own)
        let slot = self.find_marker(head, "@slot");
        let abs = self.find_marker(head, "@abs");
        let (mut content, mut overlays) = (Vec::new(), Vec::new());
        for &c in &self.tree.nodes[at].children {
            if abs.is_some() && self.is_overlay_line(c) { overlays.push(c) } else { content.push(c) }
        }
        if slot.is_none() {
            self.tree.nodes[head].children.extend_from_slice(&content);
        }
        let mut marks: Vec<((usize, usize), Vec<usize>)> = Vec::new();
        marks.extend(slot.map(|m| (m, content)));
        marks.extend(abs.map(|m| (m, overlays)));
        // the markers go from the back, so the index of the one in front stays right
        if let [a, b] = marks.as_slice()
            && a.0.0 == b.0.0
            && b.0.1 > a.0.1
        {
            marks.swap(0, 1);
        }
        for ((holder, index), kids) in marks {
            let list = &mut self.tree.nodes[holder].children;
            if index < list.len() {
                list.splice(index..=index, kids);
            }
        }
        self.each_below(head, |n| n.no = no);
        let mut out = self.line(head, parent_id, parent)?;
        // the call is kept on the root, so a read prints the one line again while the subtree is still what the call makes
        out.0.gora.get_or_insert_default().kit = Some(kit_call_text(toks, name));
        Some(out)
    }

    fn each_below(&mut self, top: usize, mut f: impl FnMut(&mut super::token::SceneNode)) {
        let mut stack = vec![top];
        while let Some(i) = stack.pop() {
            f(&mut self.tree.nodes[i]);
            stack.extend_from_slice(&self.tree.nodes[i].children);
        }
    }

    /// The first line under `top` (depth first) that starts with `marker`: its parent and its index there.
    fn find_marker(&self, top: usize, marker: &str) -> Option<(usize, usize)> {
        let mut stack = vec![(top, 0usize)];
        while let Some((holder, index)) = stack.pop() {
            let Some(&child) = self.tree.nodes[holder].children.get(index) else { continue };
            if self.tree.nodes[child].toks.first().is_some_and(|t| t.text() == marker) {
                return Some((holder, index));
            }
            stack.push((holder, index + 1));
            stack.push((child, 0));
        }
        None
    }

    /// A Sheet, a Dialog, a Fab, a Toast or anything `abs`: it goes after the content, on top.
    fn is_overlay_line(&self, at: usize) -> bool {
        let toks = &self.tree.nodes[at].toks;
        let name = match toks.first() {
            Some(Tok::Word(w)) if w.to_lowercase() == "comp" => toks.get(1),
            a => a,
        };
        toks.iter().any(|t| matches!(t, Tok::Word(w) if w == "abs"))
            || name.is_some_and(|n| matches!(n.text().to_lowercase().as_str(), "sheet" | "dialog" | "fab" | "toast"))
    }

    /// A warning for each `$token` nothing declares.
    fn check_tokens(&mut self, line: usize, draft: &Draft) {
        let Some(known) = self.vars.take() else { return };
        let list = |key: &str| draft.get(key).and_then(Value::as_array).into_iter().flatten();
        for paint in list("fills").chain(list("strokes")) {
            let stops = paint.get("gradientStops").and_then(Value::as_array).into_iter().flatten().map(|s| s.get("color"));
            for color in std::iter::once(paint.get("color")).chain(stops).filter_map(|c| c.and_then(Value::as_str)) {
                let Some(name) = color.strip_prefix('$') else { continue };
                if known.iter().any(|k| k == name || k == token_base(name)) {
                    continue;
                }
                let hint = match suggest_token(name, known.iter().map(String::as_str)) {
                    Some(s) => format!("did you mean ${s}?"),
                    None => format!("known: {}", known.iter().take(12).map(|v| format!("${v}")).collect::<Vec<_>>().join(" ")),
                };
                self.warn(line, format!("unknown token {color}"), Some(hint));
            }
        }
        self.vars = Some(known);
    }
}

fn push_warnings(out: &mut ExpandResult, line: usize, warnings: &mut Vec<(String, Option<String>)>) {
    out.warnings.extend(warnings.drain(..).map(|(message, hint)| SceneIssue { line, message, hint: hint.filter(|h| !h.is_empty()) }));
}

fn estimate_text_width(chars: &str, size: f64) -> f64 {
    let longest = chars.split('\n').map(units).max().unwrap_or(0);
    js::max(1.0, js::round(longest as f64 * size * 0.56 + 2.0))
}

/// Finish a draft: context defaults (a column child fills its width, a text takes a font).
fn finish(d: &mut Draft, node_type: NodeType, parent: Option<SceneParent>, loc: &mut Loc<'_>) {
    let layout = parent.and_then(|p| p.layout);
    // x,y inside an auto-layout parent were silently ignored: they mean "place it here", so the node is absolute
    if loc.xy && layout.is_some() && !d.contains_key("layoutPositioning") {
        d.insert("layoutPositioning".into(), "ABSOLUTE".into());
        loc.warn("x,y inside an auto-layout parent: the node is absolute (abs)", Some("write abs yourself to say it on purpose, or drop x,y to keep the node in the flow".into()));
    }
    let is = |d: &Draft, key: &str, value: &str| d.get(key).and_then(Value::as_str) == Some(value);
    let flow = layout.is_some() && !is(d, "layoutPositioning", "ABSOLUTE");
    if node_type == NodeType::Frame
        && !d.contains_key("layoutMode")
        && ["itemSpacing", "paddingTop", "primaryAxisAlignItems", "counterAxisAlignItems"].iter().any(|k| d.contains_key(*k))
    {
        loc.warn("gap, pad, jc and ai do nothing on a frame without a direction", Some("write row or col (frame -> col) to lay the children out".into()));
    }
    let stroked = d.get("strokes").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
    if node_type == NodeType::Text && (stroked || d.contains_key("cornerRadius")) {
        loc.warn("a text has no stroke or radius: wrap it in a frame", Some("col pad=m r=l stroke=$border/1/in".into()));
    }
    let style = |d: &Draft, key: &str| d.get("style").and_then(|s| s.get(key)).cloned();
    if node_type == NodeType::Text {
        if style(d, "fontFamily").is_none() {
            set_style(d, "fontFamily", BUILTIN_FONT);
        }
        if style(d, "fontWeight").is_none() {
            set_style(d, "fontWeight", 400);
        }
        if style(d, "fontSize").is_none() {
            set_style(d, "fontSize", 16);
        }
        if !d.contains_key("fills") {
            d.insert("fills".into(), json!([{ "type": "SOLID", "color": "$fg" }]));
        }
        let width = |d: &Draft| {
            let chars = d.get("characters").and_then(Value::as_str).unwrap_or("");
            let size = d.get("style").and_then(|s| s.get("fontSize")).and_then(Value::as_f64).unwrap_or(f64::NAN);
            jnum(estimate_text_width(chars, size))
        };
        match style(d, "textAutoResize") {
            None => {
                let sizing_free = !d.contains_key("layoutSizingHorizontal");
                let fill = is(d, "layoutSizingHorizontal", "FILL") || (!loc.explicit_w && flow && layout == Some(LayoutMode::Vertical) && sizing_free);
                if fill && !loc.explicit_w {
                    if sizing_free {
                        d.insert("layoutSizingHorizontal".into(), "FILL".into());
                    }
                    set_style(d, "textAutoResize", "HEIGHT");
                } else if loc.explicit_w {
                    set_style(d, "textAutoResize", if loc.explicit_h { "NONE" } else { "HEIGHT" });
                } else if !flow && !d.contains_key("w") {
                    let w = width(d);
                    d.insert("w".into(), w);
                    set_style(d, "textAutoResize", "HEIGHT");
                } else {
                    set_style(d, "textAutoResize", "WIDTH_AND_HEIGHT");
                }
            }
            Some(v) => {
                if v.as_str() == Some("HEIGHT") && !d.contains_key("w") && !d.contains_key("layoutSizingHorizontal") {
                    if flow {
                        d.insert("layoutSizingHorizontal".into(), "FILL".into());
                    } else {
                        let w = width(d);
                        d.insert("w".into(), w);
                    }
                }
            }
        }
        return;
    }
    if node_type == NodeType::Instance {
        return; // an instance takes its size from the component
    }
    if matches!(node_type, NodeType::Frame | NodeType::Component | NodeType::ComponentSet)
        && ["HORIZONTAL", "VERTICAL", "GRID"].iter().any(|m| is(d, "layoutMode", m))
    {
        if !d.contains_key("w") && !d.contains_key("layoutSizingHorizontal") {
            let sizing = if flow && layout == Some(LayoutMode::Vertical) { "FILL" } else { "HUG" };
            d.insert("layoutSizingHorizontal".into(), sizing.into());
        }
        if !d.contains_key("h") && !d.contains_key("layoutSizingVertical") {
            d.insert("layoutSizingVertical".into(), "HUG".into());
        }
    }
    if node_type == NodeType::Group {
        return;
    }
    if !d.contains_key("w") && !d.contains_key("layoutSizingHorizontal") {
        d.insert("w".into(), 100.into());
        loc.warn("no width: 100 is used", Some("give a size like 120x40 or w=fill".into()));
    }
    if !d.contains_key("h") && !d.contains_key("layoutSizingVertical") {
        if node_type == NodeType::Line {
            d.insert("h".into(), 0.into());
        } else {
            d.insert("h".into(), 100.into());
            loc.warn("no height: 100 is used", Some("give a size like 120x40 or h=hug".into()));
        }
    }
}
