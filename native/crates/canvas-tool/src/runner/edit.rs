//! Changes of nodes that exist: `set` (with the kit's and instances' own keys), `move`, `delete`, `dup`.
use super::draw::end_of_subtree;
use super::{Fail, Runner};
use gora_canvas::compact::{CompHit, ExpandCtx, Props, SceneParent, SceneRefs, Tok, expand_patch, parent_of, re_kit, split_kit_edits, subtree_of, tokenize_line};
use gora_canvas::edit::{set_fields, split_virtual_id};
use gora_canvas::kit::{CompNames, comp_print, kit_prop_keys};
use gora_canvas::{Board, Field, Node, NodeType, js, parse_field};
use gora_jsval::js_entries;
use indexmap::{IndexMap, IndexSet};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// A node an action is aimed at. `virtual_id` names a child of an instance (`I<instance>;<id>`): the node is the instance.
pub(super) struct Target {
    pub board: Arc<Board>,
    pub node: String,
    pub virtual_id: Option<String>,
}

pub(super) fn truthy(c: &Map<String, Value>, key: &str) -> bool {
    c.get(key).is_some_and(js::truthy)
}

/// `num`: a finite number, also written as a string.
pub(super) fn num(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) if !js::trim(s).is_empty() => js::number(s),
        _ => None,
    }
    .filter(|n| n.is_finite())
}

pub(super) fn str_of<'a>(c: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    c.get(key).and_then(Value::as_str)
}

/// The ops of one call, or the call itself.
pub(super) fn items_of(c: &Map<String, Value>) -> Vec<Map<String, Value>> {
    match c.get("items").and_then(Value::as_array) {
        Some(items) if !items.is_empty() => items.iter().filter_map(|i| i.as_object().cloned()).collect(),
        _ => vec![c.clone()],
    }
}

/// `JSON.stringify(v)` when `v` holds white space or a quote.
pub(super) fn quoted(v: &str) -> String {
    if v.chars().any(|c| js::is_space(c) || c == '"') { gora_canvas::json::stringify(&Value::String(v.to_string())) } else { v.to_string() }
}

/// `key=value ...` out of an item: the `props` string or object, plus any other key of the item itself.
pub(super) fn props_of(item: &Map<String, Value>) -> Props {
    const SKIP: [&str; 10] = ["id", "ids", "sel", "board", "action", "props", "into", "dry", "base", "scene"];
    let mut entries: Vec<(String, String)> = Vec::new();
    let mut add = |k: &str, v: &Value| {
        let value = match v {
            Value::Null | Value::Bool(false) => return,
            Value::Bool(true) => "true".to_string(),
            Value::Object(_) | Value::Array(_) => gora_canvas::json::stringify(v),
            other => js::string(other),
        };
        entries.push((k.to_string(), value));
    };
    let mut text = "";
    match item.get("props") {
        Some(Value::String(s)) => text = s,
        Some(Value::Object(o)) => js_entries(o).into_iter().for_each(|(k, v)| add(k, v)),
        Some(Value::Array(a)) => a.iter().enumerate().for_each(|(i, v)| add(&i.to_string(), v)),
        _ => {}
    }
    for (k, v) in js_entries(item) {
        if !SKIP.contains(&k.as_str()) {
            add(k, v);
        }
    }
    if text.is_empty() {
        return Props::Pairs(entries);
    }
    Props::Text(std::iter::once(text.to_string()).chain(entries.iter().map(|(k, v)| format!("{k}={}", quoted(v)))).collect::<Vec<_>>().join(" "))
}

fn blank(props: &Props) -> bool {
    match props {
        Props::Text(s) => js::trim(s).is_empty(),
        Props::Pairs(p) => p.is_empty(),
    }
}

/// Sizes and opacity that no layout can use are refused, not stored.
fn range_problem(k: &str, v: &Value) -> Option<&'static str> {
    let v = v.as_f64()?;
    if !v.is_finite() {
        return Some("not a finite number");
    }
    if k == "opacity" && !(0.0..=1.0).contains(&v) {
        return Some("opacity is 0..1 (op=0.5)");
    }
    if matches!(k, "w" | "h" | "minWidth" | "minHeight" | "maxWidth" | "maxHeight") && (v <= 0.0 || v > 20000.0) {
        return Some("size must be between 1 and 20000");
    }
    if matches!(k, "x" | "y") && v.abs() > 100_000.0 {
        return Some("position is out of range");
    }
    None
}

fn parent_info(board: &Board, node: &Node) -> Option<SceneParent> {
    let p = node.p.as_deref()?;
    board.nodes.iter().find(|n| n.id == p).map(parent_of)
}

/// What `set` on an instance turns its component props into.
struct InstanceProps {
    rest: Vec<(String, String)>,
    extra: Vec<(&'static str, Value)>,
    own: Vec<(String, Value)>,
}

impl Runner<'_> {
    pub(super) fn ids_of(&mut self, c: &Map<String, Value>) -> Vec<String> {
        let mut out = IndexSet::new();
        if let Some(id) = str_of(c, "id") {
            out.insert(id.to_string());
        }
        if let Some(ids) = c.get("ids").and_then(Value::as_array) {
            out.extend(ids.iter().map(js::string));
        }
        if let Some(from) = str_of(c, "from")
            && str_of(c, "action") != Some("link")
        {
            out.insert(from.to_string());
        }
        if let Some(sel) = str_of(c, "sel") {
            out.extend(self.select(sel, str_of(c, "board")));
        }
        out.into_iter().collect()
    }

    /// Selector words, AND-ed: `#id` `.name` `type:TEXT` `role:button` `in:id` `text:part` `board:ref`.
    pub(super) fn select(&mut self, sel: &str, board_ref: Option<&str>) -> Vec<String> {
        let words: Vec<&str> = sel.split(js::is_space).filter(|w| !w.is_empty()).collect();
        let mut scope = board_ref.filter(|r| !r.is_empty()).and_then(|r| self.work.find_board(r));
        for t in &words {
            if let Some(rest) = t.strip_prefix("board:") {
                scope = self.work.find_board(rest).or(scope);
            }
        }
        let boards: Vec<Arc<Board>> = match scope {
            Some(b) => vec![b.clone()],
            None => self.work.user_boards(),
        };
        let mut pool: Vec<&Node> = boards.iter().flat_map(|b| b.nodes.iter()).collect();
        let after = |t: &str, prefix: &str| -> Option<String> {
            let head = t.get(..prefix.len())?;
            let rest = &t[prefix.len()..];
            (head.to_lowercase() == prefix && !rest.is_empty()).then(|| rest.to_string())
        };
        for t in &words {
            if t.starts_with("board:") {
                continue;
            }
            if let Some(id) = t.strip_prefix('#').filter(|r| !r.is_empty()) {
                pool.retain(|n| n.id == id);
            } else if let Some(name) = t.strip_prefix('.').filter(|r| !r.is_empty()) {
                let name = name.to_lowercase();
                pool.retain(|n| n.name.to_lowercase() == name);
            } else if let Some(ty) = after(t, "type:") {
                let ty = ty.to_uppercase();
                pool.retain(|n| n.node_type.as_str().starts_with(&ty));
            } else if let Some(role) = after(t, "role:").filter(|_| t.starts_with("role:")) {
                pool.retain(|n| n.gora.as_ref().and_then(|g| g.role.as_deref()) == Some(role.as_str()));
            } else if let Some(id) = after(t, "in:").or_else(|| after(t, "в:")) {
                let sub: HashSet<&str> = self.work.doc.boards.iter().flat_map(|b| subtree_of(&b.nodes, &id)).map(|n| n.id.as_str()).filter(|n| *n != id).collect();
                pool.retain(|n| sub.contains(n.id.as_str()));
            } else if let Some(part) = after(t, "text:") {
                let part = part.to_lowercase();
                pool.retain(|n| n.node_type == NodeType::Text && n.characters.as_deref().unwrap_or("").to_lowercase().contains(&part));
            } else {
                let word = t.to_string();
                self.err_hint(format!("selector word \"{word}\" is not known"), "#id .name type:TEXT role:button in:id text:part board:ref");
                return Vec::new();
            }
        }
        pool.into_iter().map(|n| n.id.clone()).collect()
    }

    pub(super) fn targets(&mut self, c: &Map<String, Value>, what: &str) -> Vec<Target> {
        let ids = self.ids_of(c);
        if ids.is_empty() {
            self.err(format!("{what}: give id, ids or sel"));
            return Vec::new();
        }
        let mut out = Vec::new();
        for id in ids {
            if let Some((board, node)) = self.work.node_of(&id) {
                self.base_of(&board);
                out.push(Target { board, node, virtual_id: None });
                continue;
            }
            // a child of an instance: its id is I<instance>;<id>
            if let Some((instance, _)) = split_virtual_id(&id)
                && let Some((board, node)) = self.work.node_of(instance)
            {
                out.push(Target { board, node, virtual_id: Some(id) });
                continue;
            }
            match gora_canvas::tokens::suggest_token(&id, &self.work.ids.used) {
                Some(near) => self.err_hint(format!("{what}: no node {id}"), &format!("did you mean {near}?")),
                None => self.err_hint(format!("{what}: no node {id}"), "get {board} lists the ids"),
            }
        }
        out
    }

    /// `base` on any editing action: the board must still be at that rev.
    pub(super) fn base_of(&mut self, board: &Board) {
        let Some(base) = self.base.clone() else { return };
        if !self.base_seen.insert(board.header.id.clone()) {
            return;
        }
        self.check_base(&board.header.id, &base);
    }

    pub(super) fn check_base(&mut self, reference: &str, base: &str) {
        let Some(b) = self.work.find_board(reference) else { return };
        let rev = self.tool.board_rev(b);
        if &*rev != base {
            let message = format!("The board {} changed since rev {base} (now {rev})", b.header.name);
            self.err_hint(message, "get it again before editing");
        }
    }

    pub(super) fn set(&mut self, c: &Map<String, Value>) -> Result<(), Fail> {
        if str_of(c, "status").is_some() && !truthy(c, "id") && !truthy(c, "ids") && !truthy(c, "sel") && !truthy(c, "items") && !c.contains_key("props") {
            return self.set_status(c);
        }
        for item in items_of(c) {
            let aimed = truthy(&item, "id") || truthy(&item, "ids") || truthy(&item, "sel");
            let mut with = item.clone();
            if !aimed {
                for key in ["id", "ids", "sel"] {
                    if truthy(c, key) {
                        with.insert(key.into(), c[key].clone());
                    }
                }
            }
            let targets = self.targets(&with, "set");
            let mut source = item.clone();
            if !item.contains_key("props") && !aimed {
                match c.get("props") {
                    Some(props) => {
                        source.insert("props".into(), props.clone());
                    }
                    None => {
                        source.shift_remove("props");
                    }
                }
            }
            let props = props_of(&source);
            if targets.is_empty() {
                continue;
            }
            if blank(&props) {
                self.err_hint("set: nothing to set", "props: \"fill=$surface w=fill\" or keys next to id");
                continue;
            }
            for t in &targets {
                self.set_one(t, &props)?;
            }
        }
        self.resolve_pending();
        Ok(())
    }

    fn set_one(&mut self, t: &Target, props: &Props) -> Result<(), Fail> {
        let board_id = t.board.header.id.clone();
        let Some(mut board) = self.work.board(&board_id).cloned() else { return Ok(()) };
        let Some(mut node) = board.nodes.iter().find(|n| n.id == t.node).cloned() else { return Ok(()) };
        let id = node.id.clone();
        let mut input = props.clone();
        // an element of the kit: its own props (label=, icon=, on) change its call and it is expanded again; the rest is a plain patch
        let call = node.gora.as_ref().and_then(|g| g.kit.clone()).filter(|_| t.virtual_id.is_none());
        if let Some(call) = call
            && let Some(keys) = kit_prop_keys(tokenize_line(&call).get(1).map_or("", Tok::text))
        {
            let split = split_kit_edits(props, &keys);
            if !split.edits.is_empty() {
                let parent = parent_info(&board, &node);
                let Some(rk) = re_kit(&board.nodes, &id, &split.edits, &mut self.work.ctx(), parent) else {
                    self.err_hint(format!("set {id}: this kit element was edited by hand, so its props cannot be changed any more"), "draw it again (draw with into) or set the fields of its own nodes");
                    return Ok(());
                };
                let failed = !rk.errors.is_empty();
                for e in &rk.errors {
                    self.err_at(format!("set {id}: {}", e.message), e.hint.as_deref(), None);
                }
                for x in &rk.warnings {
                    self.warn_at(format!("set {id}: {}", x.message), x.hint.as_deref(), None);
                }
                if failed {
                    return Ok(());
                }
                for n in &rk.nodes {
                    self.field_order.remove(&n.id);
                }
                let next = Board { header: board.header.clone(), nodes: rk.nodes };
                self.work.replace(next);
                let Some(next) = self.work.board(&board_id).cloned() else { return Ok(()) };
                board = next;
                let own: Vec<Node> = board.nodes.iter().filter(|n| n.id == id).cloned().collect();
                self.after_nodes(&own)?;
                let Some(again) = own.into_iter().next() else { return Ok(()) };
                node = again;
                if blank(&split.rest) {
                    return Ok(());
                }
                input = split.rest;
            }
        }
        let mut extra: Vec<(&'static str, Value)> = Vec::new();
        let mut own_fields: Vec<(String, Value)> = Vec::new();
        if node.node_type == NodeType::Instance && t.virtual_id.is_none() {
            let Some(r) = self.instance_props(&node, props) else { return Ok(()) };
            input = Props::Pairs(r.rest);
            extra = r.extra;
            own_fields = r.own;
        }
        let mut target = node.clone();
        if t.virtual_id.is_some() {
            target.node_type = NodeType::Frame;
        }
        let parent = parent_info(&board, &node);
        let res = expand_patch(&target, &input, &self.work.ctx(), parent);
        let shown = t.virtual_id.as_deref().unwrap_or(&id);
        for e in &res.errors {
            self.err(format!("set {shown}: {e}"));
        }
        for x in &res.warnings {
            self.warn_at(format!("set {id}: {}", x.message), x.hint.as_deref(), None);
        }
        let mut patch: IndexMap<String, Option<Value>> = res.patch;
        for (k, v) in extra {
            patch.insert(k.to_string(), Some(v));
        }
        for (k, v) in own_fields {
            patch.insert(k, Some(v));
        }
        let mut refused: Vec<String> = Vec::new();
        for (k, v) in &patch {
            let Some(v) = v else { continue };
            let Some(field) = Field::from_name(k).filter(|f| *f != Field::Ext) else {
                self.err(format!("set {id}: {k} is not a field"));
                refused.push(k.clone());
                continue;
            };
            match parse_field(field, v) {
                Err(message) => {
                    self.err(format!("set {id}: {k}: {message}"));
                    refused.push(k.clone());
                }
                Ok(value) => {
                    if let Some(bad) = range_problem(k, &value.to_value()) {
                        self.err(format!("set {id}: {k}: {bad}"));
                        refused.push(k.clone());
                    }
                }
            }
        }
        for k in refused {
            patch.shift_remove(&k);
        }
        if !self.problems.is_empty() {
            return Ok(());
        }
        let fields: Vec<(Field, Option<Value>)> = patch.iter().filter_map(|(k, v)| Field::from_name(k).map(|f| (f, v.clone()))).collect();
        let at = t.virtual_id.as_deref().unwrap_or(&id);
        let mut next = Board::clone(&board);
        let mut changed = set_fields(&mut next, at, &fields);
        if let Some(name) = &res.name
            && t.virtual_id.is_none()
        {
            changed = true;
            for n in next.nodes.iter_mut().filter(|n| n.id == id) {
                n.name = name.clone();
            }
        }
        if changed {
            let after: Vec<Node> = next.nodes.iter().filter(|n| n.id == id).cloned().collect();
            let added: Vec<Field> = if t.virtual_id.is_some() { vec![Field::Overrides] } else { fields.iter().map(|f| f.0).collect() };
            if let Some(after) = after.first() {
                self.note_fields(&node, after, &added);
            }
            self.work.replace(next);
            self.after_nodes(&after)?;
        } else if patch.is_empty() && res.name.is_none() {
            self.warn(format!("set {id}: nothing changed"));
        }
        Ok(())
    }

    /// `set` on an instance: component props (label=...) become overrides, the rest is a normal patch. `None` after an error.
    fn instance_props(&mut self, node: &Node, props: &Props) -> Option<InstanceProps> {
        let toks: Vec<Tok> = match props {
            Props::Text(s) => tokenize_line(s),
            Props::Pairs(p) => p.iter().map(|(k, v)| Tok::Kv(k.clone(), v.clone())).collect(),
        };
        let mut kvs: Vec<(String, String)> = Vec::new();
        let mut flags: IndexSet<String> = IndexSet::new();
        let mut other: Vec<String> = Vec::new();
        for t in toks {
            match t {
                Tok::Kv(k, v) => kvs.push((k, v)),
                Tok::Word(w) if w.to_lowercase() == "on" => {
                    flags.insert(w.to_lowercase());
                }
                Tok::Word(w) => other.push(w),
                Tok::Str(s) => other.push(gora_canvas::json::stringify(&Value::String(s))),
            }
        }
        let with_other = |mut list: Vec<(String, String)>| {
            list.extend(other.iter().map(|o| (o.clone(), String::new())));
            list
        };
        let lookup = self.work.lookup();
        let component = node.component_id.clone().unwrap_or_default();
        let name = comp_print(&lookup, node).map(|p| p.name).or_else(|| lookup.name_of(&component)).filter(|n| !n.is_empty());
        let Some(name) = name else { return Some(InstanceProps { rest: with_other(kvs), extra: Vec::new(), own: Vec::new() }) };
        let hit = {
            let ctx = self.work.ctx();
            ctx.comp_hook().and_then(|h| h.comp(&name, &kvs, &flags, None))
        };
        let plain = |rest| Some(InstanceProps { rest, extra: Vec::new(), own: Vec::new() });
        match hit {
            None => plain(kvs),
            Some(CompHit::Error { message, hint }) => {
                self.err_at(format!("set {}: {message}", node.id), hint.as_deref(), None);
                None
            }
            Some(CompHit::Macro { .. }) => plain(kvs),
            Some(CompHit::Instance { component_id, overrides, rest, own }) => {
                let variant = kvs.iter().any(|(k, _)| k.to_lowercase() == "kind") || !flags.is_empty();
                let switching = variant && node.component_id.as_deref() != Some(component_id.as_str());
                // another variant is another component: the overrides move to its children (same name after the component's id)
                let mut merged: IndexMap<String, Map<String, Value>> = IndexMap::new();
                for (k, v) in node.overrides.iter().flatten() {
                    let key = match k.strip_prefix(component.as_str()) {
                        Some(tail) if switching && !component.is_empty() => format!("{component_id}{tail}"),
                        _ => k.clone(),
                    };
                    merged.insert(key, v.clone());
                }
                for (k, v) in overrides {
                    merged.entry(k).or_default().extend(v);
                }
                let mut extra = Vec::new();
                if !merged.is_empty() {
                    extra.push(("overrides", Value::Object(merged.into_iter().map(|(k, v)| (k, Value::Object(v))).collect())));
                }
                if switching {
                    extra.push(("componentId", Value::String(component_id)));
                }
                let own = own.into_iter().filter(|(k, _)| k != "gora" && k != "layoutSizingHorizontal").collect();
                Some(InstanceProps { rest: with_other(rest).into_iter().filter(|(k, _)| !k.is_empty()).collect(), extra, own })
            }
        }
    }

    pub(super) fn move_op(&mut self, c: &Map<String, Value>) -> Result<(), Fail> {
        for item in items_of(c) {
            let mut numbers_ok = true;
            for k in ["x", "y", "dx", "dy", "index"] {
                if let Some(v) = item.get(k)
                    && num(Some(v)).is_none()
                {
                    self.err(format!("move: {k}={} is not a finite number", js::string(v)));
                    numbers_ok = false;
                }
            }
            if !numbers_ok {
                continue;
            }
            if !["x", "y", "dx", "dy", "index", "order", "into"].iter().any(|k| item.contains_key(*k)) {
                self.err("move: give x, y, dx, dy, into, order or index");
                continue;
            }
            let mut with = item.clone();
            if !(truthy(&item, "id") || truthy(&item, "ids") || truthy(&item, "sel")) {
                match c.get("id") {
                    Some(id) => {
                        with.insert("id".into(), id.clone());
                    }
                    None => {
                        with.shift_remove("id");
                    }
                }
            }
            for t in self.targets(&with, "move") {
                self.move_one(&t, &item)?;
            }
        }
        Ok(())
    }

    fn move_one(&mut self, t: &Target, item: &Map<String, Value>) -> Result<(), Fail> {
        let Some(current) = self.work.board(&t.board.header.id).cloned() else { return Ok(()) };
        let Some(node) = current.nodes.iter().find(|n| n.id == t.node).cloned() else { return Ok(()) };
        let [x, y, dx, dy, index] = ["x", "y", "dx", "dy", "index"].map(|k| num(item.get(k)));
        if current.nodes.first().is_some_and(|r| r.id == node.id) {
            // the root of a board: its place on the page
            let mut next = Board::clone(&current);
            next.header.x = x.unwrap_or(current.header.x) + dx.unwrap_or(0.0);
            next.header.y = y.unwrap_or(current.header.y) + dy.unwrap_or(0.0);
            self.work.replace(next);
            return Ok(());
        }
        let new_x = dx.map(|d| node.x.unwrap_or(0.0) + d).or(x);
        let new_y = dy.map(|d| node.y.unwrap_or(0.0) + d).or(y);
        let mut patch = Vec::new();
        for (field, v) in [(Field::X, new_x), (Field::Y, new_y)] {
            if let Some(v) = v {
                patch.push((field, Some(Value::from(v))));
            }
        }
        let mut board = Board::clone(&current);
        let mut changed = !patch.is_empty() && set_fields(&mut board, &node.id, &patch);
        if changed && let Some(after) = board.nodes.iter().find(|n| n.id == node.id).cloned() {
            self.note_fields(&node, &after, &[Field::X, Field::Y]);
        }
        let into = str_of(item, "into").filter(|s| !s.is_empty());
        let order = str_of(item, "order").filter(|s| !s.is_empty());
        if into.is_some() || order.is_some() || index.is_some() {
            match reorder(&board.nodes, &node.id, str_of(item, "into"), order, index) {
                Err(Refused::Crash(message)) => return Err(Fail::from(message.to_string())),
                Err(Refused::Why(why)) => {
                    self.err(format!("move {}: {why}", node.id));
                    return Ok(());
                }
                Ok(nodes) => {
                    board.nodes = nodes;
                    changed = true;
                }
            }
        }
        if changed {
            self.work.replace(board);
        }
        Ok(())
    }

    pub(super) fn delete(&mut self, c: &Map<String, Value>) -> Result<(), Fail> {
        let ids = self.ids_of(c);
        if ids.is_empty()
            && let Some(reference) = str_of(c, "board")
        {
            let Some(b) = self.work.find_board(reference) else {
                self.err(format!("delete: no board {reference}"));
                return Ok(());
            };
            if b.header.page == "kit" {
                self.err("delete: the kit boards are not deleted");
                return Ok(());
            }
            let id = b.header.id.clone();
            self.work.remove_board(&id);
            return Ok(());
        }
        if ids.is_empty() {
            self.err("delete: give id, ids, sel, or board");
            return Ok(());
        }
        let mut aimed = Map::new();
        aimed.insert("ids".into(), ids.into());
        for t in self.targets(&aimed, "delete") {
            if let Some(virtual_id) = &t.virtual_id {
                self.err_hint(format!("delete {virtual_id}: a child of an instance is hidden, not deleted"), "set id=... hide");
                continue;
            }
            // a node of a board removed a moment ago: TypeScript reads `nodes` of nothing
            let Some(board) = self.work.board(&t.board.header.id).cloned() else { return Err(Fail::from("Cannot read properties of undefined (reading 'nodes')".to_string())) };
            if board.nodes.first().is_some_and(|r| r.id == t.node) {
                self.work.remove_board(&board.header.id);
                continue;
            }
            let gone: HashSet<&str> = subtree_of(&board.nodes, &t.node).into_iter().map(|n| n.id.as_str()).collect();
            let nodes = board.nodes.iter().filter(|n| !gone.contains(n.id.as_str())).cloned().collect();
            self.work.replace(Board { header: board.header.clone(), nodes });
        }
        Ok(())
    }

    pub(super) fn dup(&mut self, c: &Map<String, Value>) {
        for t in self.targets(c, "dup") {
            let Some(board) = self.work.board(&t.board.header.id).cloned() else { continue };
            if board.nodes.first().is_some_and(|r| r.id == t.node) {
                self.err_hint("dup: a board is not duplicated here", "draw it again with another screen key");
                continue;
            }
            let sub = subtree_of(&board.nodes, &t.node);
            let mut map: HashMap<&str, String> = HashMap::new();
            for n in &sub {
                let stem = n.id.trim_end_matches(|c: char| c.is_ascii_digit());
                let letters: String = stem.chars().filter(char::is_ascii_alphabetic).collect();
                let prefix = if letters.is_empty() { "n" } else { &letters };
                let id = self.work.ctx().new_id(prefix);
                map.insert(n.id.as_str(), id);
            }
            let root_parent = sub.first().and_then(|n| n.p.as_deref());
            let free = board.nodes.iter().find(|n| Some(n.id.as_str()) == root_parent).is_some_and(|p| parent_of(p).layout.is_none());
            let copy: Vec<Node> = sub
                .iter()
                .map(|n| {
                    let mut o = Node::clone(n);
                    o.id = map[n.id.as_str()].clone();
                    if n.id == t.node {
                        if free {
                            o.x = Some(n.x.unwrap_or(0.0) + 16.0);
                            o.y = Some(n.y.unwrap_or(0.0) + 16.0);
                        }
                    } else {
                        o.p = n.p.as_deref().and_then(|p| map.get(p)).cloned();
                    }
                    o
                })
                .collect();
            let made = map[t.node.as_str()].clone();
            let at = end_of_subtree(&board.nodes, &t.node);
            let mut nodes = board.nodes.clone();
            nodes.splice(at..at, copy);
            self.work.replace(Board { header: board.header.clone(), nodes });
            self.work.added_scenes.push(format!("(duplicate) {made}"));
        }
    }
}

enum Refused {
    Why(String),
    /// What TypeScript throws instead of answering: it ends the action.
    Crash(&'static str),
}

impl From<String> for Refused {
    fn from(why: String) -> Self {
        Refused::Why(why)
    }
}

/// Re-parent and/or re-order a subtree. `order`: front, back, up, down, above:<id>, below:<id>.
fn reorder(nodes: &[Node], id: &str, into: Option<&str>, order: Option<&str>, index: Option<f64>) -> Result<Vec<Node>, Refused> {
    let Some(node) = nodes.iter().find(|n| n.id == id) else { return Err(format!("no node {id} to move into").into()) };
    let sub = subtree_of(nodes, id);
    let sub_ids: HashSet<&str> = sub.iter().map(|n| n.id.as_str()).collect();
    let Some(parent_id) = into.or(node.p.as_deref()) else { return Err("the root cannot be moved inside".to_string().into()) };
    let Some(parent) = nodes.iter().find(|n| n.id == parent_id) else { return Err(format!("no node {parent_id} to move into").into()) };
    if sub_ids.contains(parent_id) {
        return Err("a node cannot go into itself".to_string().into());
    }
    if parent.node_type == NodeType::Instance {
        return Err("an instance cannot hold nodes".to_string().into());
    }
    let rest: Vec<Node> = nodes.iter().filter(|n| !sub_ids.contains(n.id.as_str())).cloned().collect();
    let siblings: Vec<&str> = rest.iter().filter(|n| n.p.as_deref() == Some(parent_id)).map(|n| n.id.as_str()).collect();
    let count = siblings.len();
    let cur = nodes.iter().filter(|n| n.p.as_deref() == Some(parent_id)).position(|n| n.id == id);
    let pos;
    let order = order.filter(|o| !o.is_empty());
    match order {
        Some("front") => pos = count as f64,
        Some("back") => pos = 0.0,
        Some("up") => pos = count.min(cur.unwrap_or(count) + 1) as f64,
        Some("down") => pos = cur.unwrap_or(count).saturating_sub(1) as f64,
        Some(o) if o.starts_with("above:") || o.starts_with("below:") => {
            let mut parts = o.split(':');
            let side = parts.next().unwrap_or("");
            let reference = parts.next().unwrap_or("");
            let Some(at) = siblings.iter().position(|s| *s == reference) else { return Err(format!("{reference} is not a sibling to place it {side}").into()) };
            pos = if o.starts_with("above") { at + 1 } else { at } as f64;
        }
        _ => match index {
            Some(i) => pos = js::max(0.0, js::min(count as f64, i)),
            None if into.is_some_and(|i| !i.is_empty()) => pos = count as f64,
            None => pos = cur.unwrap_or(count) as f64,
        },
    }
    // insert before the sibling now at `pos` (or after the parent's last descendant)
    let moved: Vec<Node> = sub
        .iter()
        .map(|n| {
            let mut o = Node::clone(n);
            if o.id == id {
                o.p = Some(parent_id.to_string());
            }
            o
        })
        .collect();
    let at = if pos < count as f64 {
        // `siblings[pos]` of a fraction is nothing
        let Some(sibling) = siblings.get(pos as usize).filter(|_| pos.fract() == 0.0) else { return Err(Refused::Crash("Cannot read properties of undefined (reading 'id')")) };
        rest.iter().position(|n| n.id == *sibling).unwrap_or(rest.len())
    } else {
        end_of_subtree(&rest, parent_id)
    };
    let mut out = rest;
    let at = at.min(out.len());
    out.splice(at..at, moved);
    Ok(out)
}

