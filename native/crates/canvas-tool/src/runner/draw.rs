//! `draw`: a scene into new boards or into a node, and what follows from nodes that appeared (kit components, waiting links).
use super::{Fail, Runner};
use crate::work::root_width;
use gora_canvas::compact::{ExpandOptions, SceneIssue, Tok, WEB_FROM, compact_tree, expand_scene, parent_of, parse_scene_tree, subtree_of, tokenize_line};
use gora_canvas::kit::{ensure_kit, is_kit_id, kit_ids_used};
use gora_canvas::qa::nodes_rev;
use gora_canvas::sections::{SectionBoard, place_new_board};
use gora_canvas::uikit::{is_ui_kit_board, raw_elements, unseen_components};
use gora_canvas::{Board, BoardHeader, BoardStatus, Field, Node, NodeType, js, parse_field};
use gora_jsval::js_take;
use indexmap::IndexMap;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::sync::{Arc, LazyLock};

const NO_SCENE: &str = "draw needs scene: one line per node, like: frame #login Вход 390x844 col pad=16";

static SCREEN: LazyLock<Regex> = LazyLock::new(|| regex(r"^screen:[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9.-]*$"));
static FIRST_WIDTH: LazyLock<Regex> = LazyLock::new(|| regex(r"(?:^|[\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}])([0-9]{3,4})[x×][0-9]"));
static SIZE_WORD: LazyLock<Regex> = LazyLock::new(|| regex(r"^[0-9]*\.?[0-9]+(px)?[x×][0-9]*\.?[0-9]+(px)?$"));

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a constant pattern")
}

pub(crate) fn screen_key(s: &str) -> bool {
    SCREEN.is_match(s)
}

fn device(width: f64) -> Option<&'static str> {
    match js::round(width) {
        390.0 => Some("m390"),
        1200.0 => Some("web1200"),
        _ => None,
    }
}

/// The index in `nodes` after the last node of the subtree of `id`.
pub(super) fn end_of_subtree(nodes: &[Node], id: &str) -> usize {
    let sub: HashSet<&str> = subtree_of(nodes, id).into_iter().map(|n| n.id.as_str()).collect();
    nodes.iter().rposition(|n| sub.contains(n.id.as_str())).or_else(|| nodes.iter().position(|n| n.id == id)).map_or(0, |i| i + 1)
}

/// A top-level line without a size is a phone screen.
fn root_words(text: &str) -> String {
    text.split('\n')
        .map(|l| {
            if l.chars().next().is_none_or(js::is_space) || js::trim(l).starts_with("//") {
                return l.to_string();
            }
            let toks = tokenize_line(l);
            let has_size = toks.iter().any(|t| matches!(t, Tok::Word(w) if SIZE_WORD.is_match(w)));
            let has_key = |short: &str, long: &str| toks.iter().any(|t| matches!(t, Tok::Kv(k, _) if k.eq_ignore_ascii_case(short) || k.eq_ignore_ascii_case(long)));
            let has_w = has_size || has_key("w", "width");
            let has_h = has_size || has_key("h", "height");
            let w = |d: &'static str| if has_w { "" } else { d };
            // an element of the UI kit is as high as its content, not as a phone
            let component = l.get(..9).is_some_and(|p| p.eq_ignore_ascii_case("component")) && !l[9..].chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
            if component {
                return format!("{l}{}", w(" w=360"));
            }
            format!("{l}{}{}", w(" w=390"), if has_h { "" } else { " h=844" })
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn spot(b: &Board) -> SectionBoard {
    SectionBoard {
        id: b.header.id.clone(),
        name: b.header.name.clone(),
        x: b.header.x,
        y: b.header.y,
        w: root_width(b),
        h: b.nodes.first().and_then(|n| n.h).unwrap_or(0.0),
        section: b.header.section.clone(),
        screen: b.header.screen.clone(),
    }
}

impl Runner<'_> {
    pub(super) fn draw(&mut self, c: &Map<String, Value>) -> Result<(), Fail> {
        let scene = c.get("scene").and_then(Value::as_str).filter(|s| !js::trim(s).is_empty());
        let Some(scene) = scene else {
            self.err_hint(NO_SCENE, "text \"Привет\" / row gap=8 / comp Button label=\"Вперёд\"");
            return Ok(());
        };
        let into = c.get("into").and_then(Value::as_str).filter(|s| !s.is_empty());
        let board_ref = c.get("board").and_then(Value::as_str).filter(|s| !s.is_empty());
        if let (Some(base), Some(board)) = (c.get("base").and_then(Value::as_str), board_ref) {
            self.check_base(board, base);
        }
        let mut parent: Option<(Arc<Board>, String)> = None;
        if let Some(into) = into {
            let found = self.work.node_of(into);
            if let Some((board, _)) = &found {
                self.base_of(board);
            }
            if found.is_none() {
                self.err_hint(format!("draw: no node {into} to draw into"), "into = the id of a node; get {board} lists them");
                return Ok(());
            }
            parent = found;
        } else if let Some(reference) = board_ref
            && let Some(b) = self.work.find_board(reference)
        {
            parent = b.nodes.first().map(|root| (b.clone(), root.id.clone()));
        }
        let first_line = scene.split('\n').next().unwrap_or("");
        self.work.near = match &parent {
            Some((board, _)) => board.nodes.first().and_then(|n| n.w),
            None => Some(FIRST_WIDTH.captures(first_line).and_then(|m| m.get(1)).and_then(|m| m.as_str().parse().ok()).unwrap_or(390.0)),
        };
        match parent {
            None => {
                if !self.draw_boards(scene)? {
                    return Ok(());
                }
            }
            Some((board, node_id)) => {
                if !self.draw_into(scene, &board, &node_id)? {
                    return Ok(());
                }
            }
        }
        self.resolve_pending();
        Ok(())
    }

    /// New board(s): every top-level line is a screen. `false` when the scene has no lines.
    fn draw_boards(&mut self, scene: &str) -> Result<bool, Fail> {
        let text = root_words(scene);
        let tree = parse_scene_tree(&text);
        let res = expand_scene(&text, &mut self.work.ctx(), ExpandOptions::default());
        self.collect(&res.errors, &res.warnings);
        self.note_renames(&res.id_map);
        // the nodes of each root, in order
        let mut boards: Vec<Vec<Node>> = Vec::new();
        for n in res.nodes {
            if n.p.is_none() {
                boards.push(vec![n]);
            } else if let Some(last) = boards.last_mut() {
                last.push(n);
            }
        }
        if boards.is_empty() && res.errors.is_empty() {
            self.err("draw: the scene has no lines");
            return Ok(false);
        }
        for (ri, mut nodes) in boards.into_iter().enumerate() {
            let line = tree.roots.get(ri).and_then(|&i| tree.nodes.get(i));
            let no = line.map(|l| l.no);
            let root = nodes[0].clone();
            if !matches!(root.node_type, NodeType::Frame | NodeType::Component | NodeType::Section | NodeType::ComponentSet) {
                let got = root.node_type.as_str().to_lowercase();
                self.err_at(format!("draw: a new board starts with a frame line, got {got} {}", root.name), Some("wrap it: frame Экран 390x844 col / then your lines indented"), no);
                continue;
            }
            let kvs: IndexMap<String, &str> = line.map(|l| l.toks.iter().filter_map(|t| match t { Tok::Kv(k, v) => Some((k.to_lowercase(), v.as_str())), _ => None }).collect()).unwrap_or_default();
            let screen = kvs.get("screen").copied().filter(|s| !s.is_empty());
            if let Some(s) = screen
                && !screen_key(s)
            {
                self.warn_at(format!("screen={s} is not a screen key like screen:web/login: not set"), None, no);
            }
            let screen = screen.filter(|s| screen_key(s));
            let is_comp = matches!(root.node_type, NodeType::Component | NodeType::ComponentSet);
            let kit_board = is_comp || (screen.is_none() && nodes.iter().any(|n| n.node_type == NodeType::Component));
            let page = self.page_for(kit_board);
            if !kit_board {
                self.planned(screen, &root.name, no);
            }
            let mut final_root = root;
            if final_root.node_type == NodeType::Frame {
                if final_root.clips_content.is_none() {
                    final_root.clips_content = Some(true);
                }
                if final_root.fills.is_none()
                    && let Ok(fills) = parse_field(Field::Fills, &json!([{ "type": "SOLID", "color": "$bg" }]))
                {
                    final_root.set(fills);
                }
            }
            nodes[0] = final_root.clone();
            let page_boards: Vec<SectionBoard> = self.work.doc.boards.iter().filter(|b| b.header.page == page).map(|b| spot(b)).collect();
            let dev = match kvs.get("dev") {
                Some(d) => Some(d.to_string()),
                None if !is_comp => device(final_root.w.unwrap_or(0.0)).map(str::to_string),
                None => None,
            }
            .filter(|d| !d.is_empty());
            let wanted = kvs.get("section").map(|s| js_take(js::trim(s), 120).to_string()).filter(|s| !s.is_empty());
            let fresh = Board {
                header: BoardHeader { id: final_root.id.clone(), name: final_root.name.clone(), page, screen: screen.map(str::to_string), dev, status: Some(BoardStatus::Draft), ..BoardHeader::default() },
                nodes,
            };
            // the UI kit is laid out by the editor; a screen joins the section of its other size
            let (x, y, section, moves) = if kit_board {
                let x = page_boards.iter().fold(0.0, |m, b| js::max(m, b.x + b.w + 80.0));
                (x, 0.0, None, Vec::new())
            } else {
                let mut board = spot(&fresh);
                board.section = wanted.or(board.section);
                let at = place_new_board(&page_boards, &board);
                (at.x, at.y, at.section, at.moves)
            };
            let mut board = fresh;
            board.header.x = x;
            board.header.y = y;
            if let Some(section) = section.filter(|s| !s.is_empty()) {
                board.header.section = Some(section);
            }
            let phone = |b: &Board| root_width(b) < 700.0;
            if let Some(screen) = screen
                && self.work.doc.boards.iter().any(|b| b.header.screen.as_deref() == Some(screen) && phone(b) == phone(&board))
            {
                self.err_at(
                    format!("draw: the screen {screen} already has a board of this size"),
                    Some("a redraw replaces it: batch [{action:delete, board:..}, {action:draw, ..}]; or draw into it (board=...); a state of the screen takes no screen= key"),
                    no,
                );
                continue;
            }
            if board.nodes.len() > gora_canvas::format::limits::NODES {
                self.err(format!("draw: more than {} nodes", gora_canvas::format::limits::NODES));
                continue;
            }
            let most = gora_canvas::format::limits::BOARDS;
            if self.work.doc.boards.len() >= most {
                self.err(format!("draw: the canvas holds {most} boards, the most it can show: {} was not added. Remove boards nobody needs first", board.header.name));
                continue;
            }
            for m in moves {
                let Some(b) = self.work.board(&m.id) else { continue };
                let mut next = Board::clone(b);
                next.header.x = m.x;
                next.header.y = m.y;
                self.work.set_qa(next);
            }
            let nodes = board.nodes.clone();
            let id = board.header.id.clone();
            self.work.add_board(board);
            for n in nodes.iter().filter(|n| matches!(n.node_type, NodeType::Component | NodeType::ComponentSet)) {
                self.work.doc.components.insert(n.id.clone(), json!({ "name": n.name }));
                self.work.meta.components = true;
            }
            self.after_nodes(&nodes)?;
            if let Some(board) = self.work.board(&id).cloned() {
                self.against_kit(&board, &nodes);
            }
            let text = compact_tree(&nodes, &self.work.refs(), None);
            self.work.added_scenes.push(text);
        }
        Ok(true)
    }

    fn draw_into(&mut self, scene: &str, board: &Arc<Board>, node_id: &str) -> Result<bool, Fail> {
        let Some(node) = board.nodes.iter().find(|n| n.id == node_id) else { return Ok(false) };
        let web = root_width(board) >= WEB_FROM;
        let options = ExpandOptions { parent_id: Some(node.id.clone()), parent: Some(parent_of(node)), web };
        let res = expand_scene(scene, &mut self.work.ctx(), options);
        self.collect(&res.errors, &res.warnings);
        self.note_renames(&res.id_map);
        if !res.errors.is_empty() {
            return Ok(false);
        }
        if node.node_type == NodeType::Instance {
            self.err_hint("draw: an instance cannot hold nodes", "draw into the frame that holds it");
            return Ok(false);
        }
        let at = end_of_subtree(&board.nodes, &node.id);
        let mut nodes = board.nodes.clone();
        nodes.splice(at..at, res.nodes.iter().cloned());
        let most = gora_canvas::format::limits::NODES;
        if nodes.len() > most {
            self.err(format!("draw: the board would have more than {most} nodes"));
            return Ok(false);
        }
        let next = Board { header: board.header.clone(), nodes };
        self.work.replace(next);
        self.after_nodes(&res.nodes)?;
        if let Some(next) = self.work.board(&board.header.id).cloned() {
            self.against_kit(&next, &res.nodes);
        }
        let text = compact_tree(&res.nodes, &self.work.refs(), None);
        self.work.added_scenes.push(text);
        Ok(true)
    }

    /// After nodes were added: kit components they use are written into the document.
    pub(super) fn after_nodes(&mut self, nodes: &[Node]) -> Result<(), Fail> {
        let ids = kit_ids_used(nodes);
        if ids.is_empty() {
            return Ok(());
        }
        let w = &mut self.work;
        let before = w.doc.index.pages.len();
        let added = ensure_kit(&mut w.doc, &ids)?;
        for id in &added {
            let Some(b) = w.board(id).cloned() else { continue };
            w.orig.insert(id.clone(), None);
            w.touched.insert(id.clone());
            for n in &b.nodes {
                w.ids.used.insert(n.id.clone());
            }
        }
        if !added.is_empty() {
            w.meta.components = true;
            if w.doc.index.pages.len() != before {
                w.meta.index = true;
            }
        }
        Ok(())
    }

    fn note_renames(&mut self, id_map: &IndexMap<String, String>) {
        for (from, to) in id_map {
            if from != to {
                self.work.renamed.insert(from.clone(), to.clone());
            }
        }
    }

    fn collect(&mut self, errors: &[SceneIssue], warnings: &[SceneIssue]) {
        for e in errors {
            self.err_at(e.message.clone(), e.hint.as_deref(), Some(e.line));
        }
        for x in warnings {
            self.warn_at(x.message.clone(), x.hint.as_deref(), Some(x.line));
        }
    }

    /// Links written before their screen existed (`go=screen:x` with no board) are resolved when the board appears.
    pub(super) fn resolve_pending(&mut self) {
        let boards = self.work.doc.boards.clone();
        for b in boards {
            if b.header.page == "kit" {
                continue;
            }
            let mut changed: Vec<(usize, Node)> = Vec::new();
            for (i, n) in b.nodes.iter().enumerate() {
                let Some(go) = n.gora.as_ref().and_then(|g| g.go.as_deref()).filter(|g| !g.is_empty()) else { continue };
                let linked = n.interactions.iter().flatten().any(|i| i.actions.iter().flatten().any(|a| a.get("type").and_then(Value::as_str) == Some("NODE")));
                if linked {
                    continue;
                }
                self.work.near = b.nodes.first().and_then(|n| n.w);
                let Some(target) = self.work.find_board(go).map(|t| t.header.id.clone()) else { continue };
                let interactions = json!([{ "trigger": { "type": "ON_CLICK" }, "actions": [{ "type": "NODE", "destinationId": target, "navigation": "NAVIGATE" }] }]);
                let Ok(value) = parse_field(Field::Interactions, &interactions) else { continue };
                let mut next = n.clone();
                next.set(value);
                self.note_fields(n, &next, &[Field::Interactions]);
                changed.push((i, next));
            }
            if !changed.is_empty() {
                let mut next = Board::clone(&b);
                for (i, n) in changed {
                    next.nodes[i] = n;
                }
                self.work.replace(next);
            }
        }
    }

    pub(super) fn against_kit(&mut self, board: &Board, fresh: &[Node]) {
        if !self.gated() || is_ui_kit_board(board) {
            return;
        }
        let raw = raw_elements(board, fresh);
        if !raw.is_empty() {
            let n = raw.len();
            let list = raw.iter().take(12).map(|r| format!("{} ({}, {})", r.name, r.id, r.why)).collect::<Vec<_>>().join(", ");
            self.err_hint(
                format!("draw: {n} element{} drawn by hand on the screen {}: {list}", if n > 1 { "s are" } else { " is" }, board.header.name),
                "an element is born in the UI kit: draw {scene:\"component #Card Карточка w=360 col pad=m ..\"} (a ready kit element such as comp Button is fine as it is), shot {board:Карточка} and look at it beside the others and the brand, then on the screen: comp Карточка \"..\"",
            );
        }
        let unseen: Vec<(String, String, String)> = unseen_components(&self.work.doc.boards, fresh, |id| is_kit_id(Some(id)), |nodes| nodes_rev(nodes.iter().copied()))
            .into_iter()
            .map(|u| (u.name, u.id, u.board.header.id.clone()))
            .collect();
        for (name, id, board) in unseen {
            self.err_hint(format!("draw: nobody has looked at the component {name} ({id}) as it is now"), &format!("shot {{board:\"{board}\"}} in both themes: is it beautiful, does it fit the brand and the rest of the UI kit? Fix it there, then place it"));
        }
    }
}
