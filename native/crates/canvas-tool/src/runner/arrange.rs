//! Layout and naming actions: `align`, `distribute`, `fit`, `component`, `inst`, `style`, `var`, `link`, `bind`.
use super::edit::{items_of, num, props_of, quoted, str_of};
use super::{Fail, Runner, index_of_key};
use gora_canvas::compact::{Props, parent_of};
use gora_canvas::kit::kit_help;
use gora_canvas::variables::{GORA_COLLECTION_ID, default_variables};
use gora_canvas::{Board, Constraint, Field, Node, NodeType, VarValue, VariableCollection, VariableDef, VariableMode, VariableType, js};
use gora_jsval::{js_entries, number_to_string};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::sync::LazyLock;

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a constant pattern")
}

/// `\s` of JavaScript, for patterns written here.
const S: &str = r"\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

static BIND: LazyLock<Regex> = LazyLock::new(|| regex(&format!(r#"(?:^|[{S}])bind=("[^"]*"|[^{S}]+)"#)));
static REQUEST: LazyLock<Regex> = LazyLock::new(|| regex(&format!(r"^(?:(GET|POST|PUT|PATCH|DELETE)[{S}]+/[^{S}]*$|endpoint:|[A-Za-z][A-Za-z0-9_.-]*(\.[A-Za-z0-9_-]+)*$)")));
static VAR_NAME: LazyLock<Regex> = LazyLock::new(|| regex(r"^[A-Za-z][A-Za-z0-9_.-]{0,40}$"));
static HEX: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$"));
static TEXT_STYLE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?-u:\b)(font|c|ta|ls|lh|case)="));

impl Runner<'_> {
    pub(super) fn align(&mut self, c: &Map<String, Value>, distribute: bool) {
        let what = if distribute { "distribute" } else { "align" };
        let targets = self.targets(c, what);
        let needed = if distribute { 3 } else { 2 };
        if targets.len() < needed {
            if !targets.is_empty() {
                self.err(format!("{what}: needs at least {needed} nodes"));
            }
            return;
        }
        let Some(board) = self.work.board(&targets[0].board.header.id).cloned() else { return };
        if targets.iter().any(|t| t.board.header.id != board.header.id) {
            self.err("align: the nodes are on different boards");
            return;
        }
        let nodes: Vec<&Node> = targets.iter().filter_map(|t| board.nodes.iter().find(|n| n.id == t.node)).collect();
        if nodes.len() < targets.len() {
            return;
        }
        if nodes.iter().any(|n| n.p != nodes[0].p) {
            self.err("align: the nodes have different parents (move them into one frame first)");
            return;
        }
        if let Some(parent) = board.nodes.iter().find(|n| Some(n.id.as_str()) == nodes[0].p.as_deref())
            && parent_of(parent).layout.is_some()
        {
            self.err_hint(format!("align: {} lays its children out itself", parent.name), "use jc= and ai= on the frame, or gap=");
            return;
        }
        let to = c.get("to").filter(|v| !v.is_null()).map(js::string).unwrap_or_default().to_lowercase();
        // id, x, y, w, h
        let boxes: Vec<(&str, f64, f64, f64, f64)> = nodes.iter().map(|n| (n.id.as_str(), n.x.unwrap_or(0.0), n.y.unwrap_or(0.0), n.w.unwrap_or(0.0), n.h.unwrap_or(0.0))).collect();
        let mut moves: Vec<(&str, Field, f64)> = Vec::new();
        if !distribute {
            let ok = ["left", "right", "top", "bottom", "hcenter", "vcenter", "center"];
            if !ok.contains(&to.as_str()) {
                let shown = if to.is_empty() { "?" } else { &to };
                self.err_hint(format!("align: to={shown} is not known"), &ok.join(", "));
                return;
            }
            let left = js::min_of(boxes.iter().map(|b| b.1));
            let right = js::max_of(boxes.iter().map(|b| b.1 + b.3));
            let top = js::min_of(boxes.iter().map(|b| b.2));
            let bottom = js::max_of(boxes.iter().map(|b| b.2 + b.4));
            for &(id, _, _, w, h) in &boxes {
                match to.as_str() {
                    "left" => moves.push((id, Field::X, left)),
                    "right" => moves.push((id, Field::X, right - w)),
                    "top" => moves.push((id, Field::Y, top)),
                    "bottom" => moves.push((id, Field::Y, bottom - h)),
                    _ => {
                        if to != "vcenter" {
                            moves.push((id, Field::X, (left + right) / 2.0 - w / 2.0));
                        }
                        if to != "hcenter" {
                            moves.push((id, Field::Y, (top + bottom) / 2.0 - h / 2.0));
                        }
                    }
                }
            }
        } else {
            let horizontal = matches!(to.as_str(), "x" | "h" | "horizontal" | "");
            if !matches!(to.as_str(), "x" | "y" | "h" | "v" | "horizontal" | "vertical" | "") {
                self.err_hint(format!("distribute: to={to} is not known"), "x or y");
                return;
            }
            let mut sorted = boxes.clone();
            js::sort_by(&mut sorted, |a, b| if horizontal { js::by_number(a.1, b.1) } else { js::by_number(a.2, b.2) });
            let pos = |b: &(&str, f64, f64, f64, f64)| if horizontal { b.1 } else { b.2 };
            let size = |b: &(&str, f64, f64, f64, f64)| if horizontal { b.3 } else { b.4 };
            let (first, last) = (sorted[0], sorted[sorted.len() - 1]);
            let span = pos(&last) + size(&last) - pos(&first);
            let total: f64 = sorted.iter().map(size).sum();
            let gap = (span - total) / (sorted.len() - 1) as f64;
            let mut at = pos(&first);
            for b in &sorted {
                moves.push((b.0, if horizontal { Field::X } else { Field::Y }, at));
                at += size(b) + gap;
            }
        }
        let mut next = Board::clone(&board);
        for (id, field, v) in moves {
            let Some(before) = next.nodes.iter().find(|n| n.id == id).cloned() else { continue };
            let mut after = before.clone();
            match field {
                Field::X => after.x = Some(v),
                _ => after.y = Some(v),
            }
            self.note_fields(&before, &after, &[field]);
            if let Some(n) = next.nodes.iter_mut().find(|n| n.id == id) {
                *n = after;
            }
        }
        self.work.replace(next);
    }

    pub(super) fn fit(&mut self, c: &Map<String, Value>) {
        let reference = str_of(c, "board").filter(|r| !r.is_empty());
        let own = str_of(c, "id");
        let board = match (reference, own) {
            (Some(r), _) => self.work.find_board(r).cloned(),
            (None, Some(id)) => self.work.board_of_node(id).cloned(),
            _ => None,
        };
        let Some(board) = board else {
            self.err("fit: give board (or the id of a node on it)");
            return;
        };
        let Some(root) = board.nodes.first() else { return };
        let id = match own {
            Some(id) if reference.is_none() => id.to_string(),
            _ => root.id.clone(),
        };
        let Some(node) = board.nodes.iter().find(|n| n.id == id) else {
            self.err(format!("fit: no node {id}"));
            return;
        };
        let width = num(c.get("w")).or(node.w).unwrap_or(0.0);
        let height = num(c.get("h")).or(node.h).unwrap_or(0.0);
        let mut nodes = board.nodes.clone();
        // (node, new width, new height), without recursion
        let mut stack = vec![(id, width, height)];
        while let Some((id, w, h)) = stack.pop() {
            let Some(i) = nodes.iter().position(|n| n.id == id) else { continue };
            let before = nodes[i].clone();
            let (dw, dh) = (w - before.w.unwrap_or(0.0), h - before.h.unwrap_or(0.0));
            let (old_w, old_h) = (before.w.unwrap_or(0.0), before.h.unwrap_or(0.0));
            nodes[i].w = Some(w);
            nodes[i].h = Some(h);
            let after = nodes[i].clone();
            self.note_fields(&before, &after, &[Field::W, Field::H]);
            if parent_of(&before).layout.is_some() || before.node_type == NodeType::Instance {
                continue;
            }
            let kids: Vec<usize> = (0..nodes.len()).filter(|&k| nodes[k].p.as_deref() == Some(id.as_str())).collect();
            let mut deeper = Vec::new();
            for k in kids {
                let kid = nodes[k].clone();
                let (mut x, mut y) = (kid.x.unwrap_or(0.0), kid.y.unwrap_or(0.0));
                let (mut kw, mut kh) = (kid.w.unwrap_or(0.0), kid.h.unwrap_or(0.0));
                let constraints = kid.constraints;
                match constraints.map(|c| c.horizontal) {
                    Some(Constraint::Max | Constraint::Right) => x += dw,
                    Some(Constraint::Center) => x += dw / 2.0,
                    Some(Constraint::Stretch | Constraint::LeftRight) => kw += dw,
                    Some(Constraint::Scale) if old_w > 0.0 => {
                        x = x * w / old_w;
                        kw = kw * w / old_w;
                    }
                    _ => {}
                }
                match constraints.map(|c| c.vertical) {
                    Some(Constraint::Max | Constraint::Bottom) => y += dh,
                    Some(Constraint::Center) => y += dh / 2.0,
                    Some(Constraint::Stretch | Constraint::TopBottom) => kh += dh,
                    Some(Constraint::Scale) if old_h > 0.0 => {
                        y = y * h / old_h;
                        kh = kh * h / old_h;
                    }
                    _ => {}
                }
                let two = |v: f64| js::round(v * 100.0) / 100.0;
                let mut next = kid.clone();
                next.x = Some(two(x));
                next.y = Some(two(y));
                let changed = kw != kid.w.unwrap_or(0.0) || kh != kid.h.unwrap_or(0.0);
                self.note_fields(&kid, &next, &[Field::X, Field::Y]);
                nodes[k] = next;
                if changed {
                    deeper.push((kid.id.clone(), two(kw), two(kh)));
                }
            }
            stack.extend(deeper.into_iter().rev());
        }
        self.work.replace(Board { header: board.header.clone(), nodes });
    }

    pub(super) fn component(&mut self, c: &Map<String, Value>) {
        for t in self.targets(c, "component") {
            let Some(board) = self.work.board(&t.board.header.id).cloned() else { continue };
            let mut next = Board::clone(&board);
            let Some(n) = next.nodes.iter_mut().find(|n| n.id == t.node) else { continue };
            let id = n.id.clone();
            if !matches!(n.node_type, NodeType::Frame | NodeType::Group | NodeType::Rectangle | NodeType::Ellipse) {
                let got = n.node_type.as_str().to_lowercase();
                self.err_hint(format!("component {id}: a {got} cannot become a component"), "wrap it in a frame first");
                continue;
            }
            let name = str_of(c, "name").map_or_else(|| n.name.clone(), str::to_string);
            n.node_type = NodeType::Component;
            n.name = name.clone();
            self.work.doc.components.insert(id.clone(), json!({ "name": name }));
            self.work.meta.components = true;
            self.work.replace(next);
            self.work.added_scenes.push(format!("(component) {id} {name}: place it with comp {name}"));
        }
    }

    pub(super) fn inst(&mut self, c: &Map<String, Value>) -> Result<(), Fail> {
        let comp = str_of(c, "component").or_else(|| str_of(c, "name")).filter(|s| !s.is_empty());
        let Some(comp) = comp else {
            self.err_hint("inst: give component (a name or an id)", &format!("kit: {}", kit_help()));
            return Ok(());
        };
        let prop = |k: &str, v: &Value| format!("{k}={}", gora_canvas::json::stringify(&Value::String(js::string(v))));
        let props = match c.get("props") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Object(o)) => js_entries(o).into_iter().map(|(k, v)| prop(k, v)).collect::<Vec<_>>().join(" "),
            Some(Value::Array(a)) => a.iter().enumerate().map(|(k, v)| prop(&k.to_string(), v)).collect::<Vec<_>>().join(" "),
            _ => String::new(),
        };
        let pos = match (num(c.get("x")), num(c.get("y"))) {
            (Some(x), Some(y)) => format!(" {},{}", number_to_string(x), number_to_string(y)),
            _ => String::new(),
        };
        let into = str_of(c, "into").or_else(|| str_of(c, "id")).filter(|s| !s.is_empty());
        if into.is_none() && str_of(c, "board").is_none() {
            self.err("inst: give into (the frame to put it in) or board");
            return Ok(());
        }
        let scene = format!("comp {}{pos} {props}", gora_canvas::json::stringify(&Value::String(comp.to_string())));
        let mut call = c.clone();
        call.insert("action".into(), "draw".into());
        call.insert("scene".into(), js::trim(&scene).into());
        if let Some(into) = into {
            call.insert("into".into(), into.into());
        }
        self.draw(&call)
    }

    pub(super) fn style(&mut self, c: &Map<String, Value>) -> Result<(), Fail> {
        for item in items_of(c) {
            let Some(name) = str_of(&item, "name").filter(|n| !n.is_empty()).map(str::to_string) else {
                self.err("style: give name");
                continue;
            };
            let props = str_of(&item, "props").map(str::to_string);
            if let Some(props) = &props
                && !props.is_empty()
            {
                let kind = if TEXT_STYLE.is_match(props) { "TEXT" } else { "FILL" };
                self.work.doc.styles.insert(name.clone(), json!({ "name": name, "styleType": kind, "description": props }));
                self.work.meta.styles = true;
                self.warn_call(format!("style {name} saved: {props}"));
            }
            let props = props.filter(|p| !p.is_empty());
            let targets = if !self.ids_of(&item).is_empty() || str_of(&item, "sel").is_some() { self.targets(&item, "style") } else { Vec::new() };
            let saved = self.work.doc.styles.get(&name).cloned();
            if props.is_none() && targets.is_empty() {
                match saved {
                    Some(_) => {}
                    None => self.err_hint(format!("style: no style {name}"), "style {name, props:\"fill=$surface r=16\"} saves it; add ids to apply it"),
                }
                continue;
            }
            let text = props.or_else(|| saved.as_ref().and_then(|s| s.get("description")).and_then(Value::as_str).map(str::to_string));
            let Some(text) = text.filter(|t| !t.is_empty()) else { continue };
            for t in targets {
                let mut call = Map::new();
                call.insert("action".into(), "set".into());
                call.insert("id".into(), t.virtual_id.unwrap_or(t.node).into());
                call.insert("props".into(), text.clone().into());
                self.set(&call)?;
            }
        }
        Ok(())
    }

    pub(super) fn variable(&mut self, c: &Map<String, Value>) {
        for item in items_of(c) {
            let name = str_of(&item, "name").map(|n| n.strip_prefix('$').unwrap_or(n)).unwrap_or("");
            if name.is_empty() || !VAR_NAME.is_match(name) {
                self.err("var: give name (letters and digits, like accent2)");
                continue;
            }
            let float = str_of(&item, "type") == Some("FLOAT");
            // `item.light ?? item.value` and so on: a written null is only kept by the last operand
            let set = |key: &str| item.get(key).filter(|v| !v.is_null());
            let light = set("light").or_else(|| item.get("value"));
            let dark = set("dark").or_else(|| set("value")).or_else(|| item.get("light"));
            let Some(light) = light else {
                self.err(format!("var {name}: give light and dark (or value)"));
                continue;
            };
            let convert = |v: Option<&Value>| -> Option<VarValue> {
                if float {
                    let n = match v? {
                        Value::Number(n) => n.as_f64(),
                        Value::Bool(b) => Some(f64::from(u8::from(*b))),
                        Value::Null => Some(0.0),
                        other => js::number(&js::string(other)),
                    };
                    return n.filter(|n| n.is_finite()).map(VarValue::Num);
                }
                let text = js::string(v?);
                let hex = HEX.captures(js::trim(&text))?.get(1)?.as_str().to_lowercase();
                let hex = if hex.len() == 3 { hex.chars().flat_map(|c| [c, c]).collect() } else { hex };
                Some(VarValue::Str(format!("#{hex}")))
            };
            let (Some(lv), Some(dv)) = (convert(Some(light)), convert(dark)) else {
                let want = if float { "numbers" } else { "colours like #0034ff" };
                let shown = |v: Option<&Value>| v.map_or_else(|| "undefined".to_string(), js::string);
                self.err(format!("var {name}: {} / {} are not {want}", shown(Some(light)), shown(dark)));
                continue;
            };
            let shown = |v: &VarValue| match v {
                VarValue::Str(s) => s.clone(),
                VarValue::Num(n) => number_to_string(*n),
                VarValue::Bool(b) => b.to_string(),
            };
            let warning = format!("token ${name} = {} / {}", shown(&lv), shown(&dv));
            self.put_variable(name, if float { VariableType::Float } else { VariableType::Color }, lv, dv);
            self.work.meta.variables = true;
            self.warn_call(warning);
        }
    }

    /// The token in the collection of the canvas itself.
    fn put_variable(&mut self, name: &str, var_type: VariableType, light: VarValue, dark: VarValue) {
        let collections = &mut self.work.doc.variables.collections;
        let at = collections.iter().position(|c| c.id == GORA_COLLECTION_ID).unwrap_or_else(|| {
            let mode = |id: &str, name: &str| VariableMode { mode_id: id.into(), name: name.into() };
            collections.push(VariableCollection {
                id: GORA_COLLECTION_ID.into(),
                // the name of a collection made by an agent
                name: "Токены".into(),
                default_mode_id: "light".into(),
                modes: vec![mode("light", "Light"), mode("dark", "Dark")],
                variables: Vec::new(),
            });
            collections.len() - 1
        });
        let variables = &mut collections[at].variables;
        let existing = variables.iter().position(|v| v.name == name);
        let entry = VariableDef {
            id: existing.map_or_else(|| format!("agent:{name}"), |i| variables[i].id.clone()),
            name: name.to_string(),
            var_type,
            values: [("light".to_string(), light), ("dark".to_string(), dark)].into_iter().collect(),
        };
        match existing {
            Some(i) => variables[i] = entry,
            None => variables.push(entry),
        }
    }

    pub(super) fn link(&mut self, c: &Map<String, Value>) -> Result<(), Fail> {
        for item in items_of(c) {
            let to = str_of(&item, "to").or_else(|| str_of(c, "to")).filter(|s| !s.is_empty()).map(str::to_string);
            let mut from: Vec<String> = Vec::new();
            match item.get("from").filter(|v| !v.is_null()).or_else(|| c.get("from")) {
                Some(Value::Array(a)) => from.extend(a.iter().map(js::string)),
                Some(Value::String(s)) => from.push(s.clone()),
                _ => {}
            }
            if let Some(id) = str_of(&item, "id") {
                from.push(id.to_string());
            }
            if let Some(ids) = item.get("ids").and_then(Value::as_array) {
                from.extend(ids.iter().map(js::string));
            }
            if let Some(sel) = str_of(&item, "sel") {
                from.extend(self.select(sel, None));
            }
            if to.is_none() && from.is_empty() {
                self.resolve_pending();
                self.warn_call("pending links resolved");
                continue;
            }
            let (Some(to), false) = (to, from.is_empty()) else {
                self.err("link: give from (node ids) and to (a screen key, board id or name, back, url:...)");
                continue;
            };
            let mut bits = vec![format!("go={}", quoted(&to))];
            for (key, word) in [("trigger", "on"), ("anim", "anim"), ("ms", "ms"), ("ease", "ease")] {
                if let Some(v) = item.get(key).filter(|v| !v.is_null()).or_else(|| c.get(key)) {
                    bits.push(format!("{word}={}", js::string(v)));
                }
            }
            let props = bits.join(" ");
            for id in from {
                let mut call = Map::new();
                call.insert("action".into(), "set".into());
                call.insert("id".into(), id.into());
                call.insert("props".into(), props.clone().into());
                self.set(&call)?;
            }
        }
        Ok(())
    }

    pub(super) fn bind(&mut self, c: &Map<String, Value>) -> Result<(), Fail> {
        for item in items_of(c) {
            let props = match props_of(&item) {
                Props::Text(s) => s,
                Props::Pairs(p) => p.iter().map(|(k, v)| format!("{k}={}", quoted(v))).collect::<Vec<_>>().join(" "),
            };
            let value = BIND.captures(&props).and_then(|m| m.get(1)).map(|m| {
                let v = m.as_str();
                let v = v.strip_prefix('"').unwrap_or(v);
                v.strip_suffix('"').unwrap_or(v).to_string()
            });
            let Some(value) = value.filter(|v| !v.is_empty()) else {
                self.err("bind: give bind=\"POST /api/orders\" (or an endpoint key / a data field)");
                continue;
            };
            if REQUEST.is_match(&value) {
                self.warn_at(format!("bind {value}: recorded; it is not checked against the server plan here"), Some("design bind checks it against the endpoints"), None);
            } else {
                self.warn(format!("bind {value}: not an HTTP request like \"POST /api/orders\" nor a field name"));
            }
            let mut call = Map::new();
            call.insert("action".into(), "set".into());
            for key in ["id", "ids", "sel"] {
                if let Some(v) = item.get(key) {
                    call.insert(key.into(), v.clone());
                }
            }
            call.insert("props".into(), props.into());
            self.set(&call)?;
        }
        Ok(())
    }

    pub(super) fn tokens(&mut self) {
        let defaults = default_variables();
        let mut seen: HashSet<&str> = HashSet::new();
        let mut out: Vec<Value> = Vec::new();
        for v in self.work.doc.variables.collections.iter().chain(&defaults.collections).flat_map(|c| &c.variables) {
            if !seen.insert(&v.name) {
                continue;
            }
            let mut m = Map::new();
            m.insert("name".into(), format!("${}", v.name).into());
            let json = |v: &VarValue| match v {
                VarValue::Str(s) => Value::from(s.clone()),
                VarValue::Num(n) => Value::from(*n),
                VarValue::Bool(b) => Value::from(*b),
            };
            // `Object.values`: integer keys first
            let mut entries: Vec<(&String, &VarValue)> = v.values.iter().collect();
            entries.sort_by_key(|(k, _)| index_of_key(k));
            let nth = |i: usize| entries.get(i).map(|e| e.1);
            if let Some(light) = v.values.get("light").or_else(|| nth(0)) {
                m.insert("light".into(), json(light));
            }
            if let Some(dark) = v.values.get("dark").or_else(|| nth(1)).or_else(|| nth(0)) {
                m.insert("dark".into(), json(dark));
            }
            out.push(Value::Object(m));
        }
        self.reads.insert("tokens".into(), out.into());
    }
}

