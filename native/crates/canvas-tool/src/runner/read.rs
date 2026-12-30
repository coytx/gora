//! Looking at boards: which ones a call means, their pictures and measurements (side by side for a run of looking actions), and
//! `get`.
use super::{Runner, action_of, draws, lock, size_of};
use super::edit::str_of;
use crate::fonts::{ProjectFonts, not_asked, project_fonts, wanted_fonts};
use crate::host::Host;
use crate::render::{Measure, PictureCache, measure_board};
use crate::work::token_names;
use gora_canvas::compact::{compact_tree, subtree_of};
use gora_canvas::format::node_line;
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::kit::{CompNames, is_kit_id, kit_catalog, kit_help};
use gora_canvas::qa::nodes_rev;
use gora_canvas::render::{DocRef, Library, RenderOptions};
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::{Board, NodeType, VariablesFile, js};
use gora_jsval::{js_entries, js_len, js_take, number_to_string};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

/// Everything a picture is made of, shared by the threads of a run of pictures.
struct Studio<'a> {
    host: &'a dyn Host,
    store: &'a CanvasStore,
    pictures: &'a Mutex<PictureCache>,
    root: &'a Path,
    boards: &'a [Arc<Board>],
    variables: &'a VariablesFile,
    library: Library<'a>,
    fonts: &'a ProjectFonts,
}

/// A board drawn ahead: its picture, none without a browser, or why it failed.
type Taken = Result<Option<Arc<Measure>>, String>;

impl Studio<'_> {
    fn take(&self, board: &Board, theme: Option<CanvasTheme>, scale: Option<f64>) -> Result<Option<Arc<Measure>>, String> {
        if !self.host.browser_available() {
            return Ok(None);
        }
        // the pictures of this board and of the boards it may take components from, not of the whole canvas
        let shown: Vec<&Board> = self.boards.iter().map(|b| b.as_ref()).filter(|b| b.header.id == board.header.id || b.nodes.iter().any(|n| n.node_type == NodeType::Component)).collect();
        let media = self.store.media_of_boards(self.root, &shown).unwrap_or_default();
        let lookup = |src: &str| media.get(src).cloned();
        let with_fonts = !self.fonts.families.is_empty();
        let options = RenderOptions {
            theme: theme.unwrap_or(CanvasTheme::Light),
            doc: Some(DocRef { boards: self.boards, variables: self.variables }),
            media: Some(&lookup),
            fonts: &self.fonts.families,
            library: Some(&self.library),
        };
        measure_board(self.host, self.pictures, board, &options, scale.unwrap_or(1.0), if with_fonts { &self.fonts.css } else { "" }).map(Some)
    }
}

fn key_of(board: &Board, theme: Option<CanvasTheme>, scale: Option<f64>) -> String {
    let theme = theme.map_or("", CanvasTheme::as_str);
    format!("{}|{theme}|{}|{}", board.header.id, scale.map(number_to_string).unwrap_or_default(), nodes_rev(board.nodes.iter()))
}

/// `theme` of the call, or both.
pub(super) fn shot_themes(c: &Map<String, Value>) -> Vec<CanvasTheme> {
    match str_of(c, "theme") {
        Some("light") => vec![CanvasTheme::Light],
        Some("dark") => vec![CanvasTheme::Dark],
        _ => vec![CanvasTheme::Light, CanvasTheme::Dark],
    }
}

pub(super) fn shot_scale(c: &Map<String, Value>) -> f64 {
    js::min(3.0, js::max(1.0, super::edit::num(c.get("scale")).unwrap_or(2.0)))
}

/// `board` or `id` is given.
pub(super) fn has_ref(c: &Map<String, Value>) -> bool {
    str_of(c, "board").is_some() || str_of(c, "id").is_some()
}

/// A shot of several boards in one picture.
pub(super) fn wants_sheet(c: &Map<String, Value>) -> bool {
    c.get("sheet") == Some(&Value::Bool(true)) || (!has_ref(c) && c.get("sheet") != Some(&Value::Bool(false)))
}

impl Runner<'_> {
    pub(super) fn boards_for(&mut self, c: &Map<String, Value>, cap: usize) -> Vec<Arc<Board>> {
        if let Some(reference) = str_of(c, "board").filter(|r| !r.is_empty()) {
            if let Some(b) = self.work.find_board(reference) {
                return vec![b.clone()];
            }
            let names: Vec<&str> = self.work.doc.boards.iter().map(|b| b.header.name.as_str()).collect();
            let hint = match gora_canvas::tokens::suggest_token(reference, names) {
                Some(near) => format!("did you mean {near}?"),
                None => "get lists the boards".into(),
            };
            self.err_hint(format!("no board {reference}"), &hint);
            return Vec::new();
        }
        if let Some(b) = str_of(c, "id").and_then(|id| self.work.board_of_node(id)) {
            return vec![b.clone()];
        }
        let mut all = self.work.user_boards();
        all.truncate(cap);
        all
    }

    /// The project's downloaded fonts: read once per call, handed to the page of every picture and to the check.
    pub(super) fn project_fonts(&mut self) -> Arc<ProjectFonts> {
        if let Some(fonts) = &self.fonts {
            return fonts.clone();
        }
        let wanted = wanted_fonts(&self.work.doc);
        let todo = not_asked(&mut lock(&self.tool.asked_fonts), &self.info.root, wanted);
        if !todo.is_empty() {
            self.host.download_fonts(&self.info.root, &todo);
        }
        let fonts = Arc::new(project_fonts(&self.info.root));
        self.fonts = Some(fonts.clone());
        fonts
    }

    fn studio<'s>(&'s self, fonts: &'s ProjectFonts) -> Studio<'s> {
        Studio {
            host: self.host,
            store: &self.tool.store,
            pictures: &self.tool.pictures,
            root: &self.info.root,
            boards: &self.work.doc.boards,
            variables: &self.work.doc.variables,
            library: Library::new(&self.work.doc.boards),
            fonts,
        }
    }

    /// The picture of a board, asked for once per content: a bad one is not waited for twice.
    pub(super) fn measure(&mut self, board: &Board, theme: Option<CanvasTheme>, scale: Option<f64>) -> Result<Option<Arc<Measure>>, String> {
        let key = key_of(board, theme, scale);
        if let Some(done) = self.drawn.get(&key) {
            return done.clone();
        }
        let fonts = self.project_fonts();
        let taken = self.studio(&fonts).take(board, theme, scale);
        self.drawn.insert(key, taken.clone());
        taken
    }

    /// Takes the pictures of the `shot` and `check` actions from `from` on side by side; the actions then use them in their order.
    pub(super) fn draw_ahead(&mut self, from: usize) {
        let calls = self.calls.clone();
        let mut todo: Vec<(Arc<Board>, Option<CanvasTheme>, Option<f64>)> = Vec::new();
        for c in calls.iter().skip(from).take_while(|c| draws(&action_of(c))) {
            let referred = has_ref(c);
            let one = match (str_of(c, "board"), str_of(c, "id")) {
                (Some(reference), _) => self.work.find_board(reference).cloned(),
                (None, Some(id)) => self.work.board_of_node(id).cloned(),
                _ => None,
            };
            let mut boards: Vec<Arc<Board>> = if referred { one.into_iter().collect() } else { self.work.user_boards() };
            if action_of(c) == "check" {
                boards.truncate(40);
                todo.extend(boards.into_iter().map(|b| (b, None, None)));
                continue;
            }
            boards.truncate(24);
            let scale = if wants_sheet(c) && boards.len() > 1 { 1.0 } else { shot_scale(c) };
            for theme in shot_themes(c) {
                todo.extend(boards.iter().map(|b| (b.clone(), Some(theme), Some(scale))));
            }
        }
        let mut seen = HashSet::new();
        let todo: Vec<_> = todo.into_iter().map(|t| (key_of(&t.0, t.1, t.2), t)).filter(|(key, _)| !self.drawn.contains_key(key) && seen.insert(key.clone())).collect();
        // one picture is taken where it is asked for
        if todo.len() < 2 {
            return;
        }
        let fonts = self.project_fonts();
        let studio = self.studio(&fonts);
        let next = AtomicUsize::new(0);
        let done: Mutex<HashMap<String, Taken>> = Mutex::default();
        let workers = self.host.browser_parallel().clamp(1, todo.len());
        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| {
                    while !self.stopped() {
                        let Some((key, (board, theme, scale))) = todo.get(next.fetch_add(1, Ordering::Relaxed)) else { break };
                        let taken = studio.take(board, *theme, *scale);
                        lock(&done).insert(key.clone(), taken);
                    }
                });
            }
        });
        drop(studio);
        let done = done.into_inner().unwrap_or_else(std::sync::PoisonError::into_inner);
        self.drawn.extend(done);
    }

    pub(super) fn get(&mut self, c: &Map<String, Value>) {
        let format = str_of(c, "format").unwrap_or("scene");
        if format == "kit" {
            self.reads.insert("kit".into(), kit_catalog().to_value());
            return;
        }
        if format == "skill" {
            self.give_skill();
            return;
        }
        if !has_ref(c) {
            self.get_canvas();
            return;
        }
        let Some(board) = self.boards_for(c, 1).into_iter().next() else { return };
        let Some(root) = board.nodes.first() else { return };
        let focus = str_of(c, "id").filter(|id| *id != root.id).unwrap_or(&root.id).to_string();
        if !board.nodes.iter().any(|n| n.id == focus) {
            self.err(format!("get: no node {focus} on {}", board.header.name));
            return;
        }
        let sub = subtree_of(&board.nodes, &focus);
        let mut entry = Map::new();
        entry.insert("id".into(), board.header.id.clone().into());
        entry.insert("name".into(), board.header.name.clone().into());
        entry.insert("rev".into(), self.tool.board_rev(&board).to_string().into());
        entry.insert("nodes".into(), board.nodes.len().into());
        match format {
            "raw" => {
                entry.insert("raw".into(), sub.iter().map(|n| node_line(n)).collect::<Vec<_>>().join("\n").into());
            }
            "map" => {
                let boxes = self.measure(&board, None, None).ok().flatten();
                let by_id: HashMap<&str, &str> = board.nodes.iter().map(|n| (n.id.as_str(), n.name.as_str())).collect();
                let lookup = self.work.lookup();
                let lines: Vec<String> = sub
                    .iter()
                    .map(|n| {
                        let side = |v: Option<f64>, or: &str| v.map_or_else(|| or.to_string(), number_to_string);
                        let spot = match boxes.as_ref().and_then(|m| m.boxes.get(&n.id)) {
                            Some(b) => {
                                let r = |v: f64| number_to_string(js::round(v));
                                format!("{},{} {}x{}", r(b.x), r(b.y), r(b.w), r(b.h))
                            }
                            None => format!("{},{} {}x{}", side(n.x, ""), side(n.y, ""), side(n.w, "?"), side(n.h, "?")),
                        };
                        let quote = |s: &str| gora_canvas::json::stringify(&Value::from(s));
                        let label = match n.node_type {
                            NodeType::Text => format!(" {}", quote(js_take(n.characters.as_deref().unwrap_or(""), 40))),
                            NodeType::Instance => {
                                let texts: Vec<&str> = n.overrides.iter().flat_map(|o| o.values()).filter_map(|o| o.get("characters").and_then(Value::as_str)).collect();
                                let texts = if texts.is_empty() { String::new() } else { format!(" {}", quote(js_take(&texts.join(" | "), 60))) };
                                format!(" {}{texts}", lookup.name_of(n.component_id.as_deref().unwrap_or("")).unwrap_or_default())
                            }
                            _ => String::new(),
                        };
                        let parent = match n.p.as_deref() {
                            Some(p) if !p.is_empty() && n.id != focus => format!(" in {}", by_id.get(p).copied().unwrap_or(p)),
                            _ => String::new(),
                        };
                        let kind = n.gora.as_ref().and_then(|g| g.role.clone()).unwrap_or_else(|| n.node_type.as_str().to_lowercase());
                        format!("{} {kind}{label} {spot}{parent}", n.id)
                    })
                    .collect();
                entry.insert("map".into(), lines.join("\n").into());
                entry.insert("boxes".into(), if boxes.is_some() { "measured" } else { "from the model (no browser)" }.into());
            }
            _ => {
                let text = compact_tree(&board.nodes, &self.work.refs(), Some(&focus));
                let text = if js_len(&text) > 24_000 { format!("{}\n... (cut: get with id= for a part)", js_take(&text, 24_000)) } else { text };
                entry.insert("scene".into(), text.into());
            }
        }
        self.reads.insert("board".into(), Value::Object(entry));
    }

    /// `get` with no board: what the canvas holds.
    fn get_canvas(&mut self) {
        let boards: Vec<Value> = self
            .work
            .user_boards()
            .iter()
            .map(|b| {
                let h = &b.header;
                let mut m = Map::new();
                m.insert("id".into(), h.id.clone().into());
                m.insert("name".into(), h.name.clone().into());
                m.insert("page".into(), h.page.clone().into());
                m.insert("size".into(), size_of(b.nodes.first()).into());
                if let Some(dev) = h.dev.as_ref().filter(|d| !d.is_empty()) {
                    m.insert("dev".into(), dev.clone().into());
                }
                if let Some(screen) = h.screen.as_ref().filter(|s| !s.is_empty()) {
                    m.insert("screen".into(), screen.clone().into());
                }
                if let Some(status) = h.status {
                    m.insert("status".into(), status.as_str().into());
                }
                m.insert("nodes".into(), b.nodes.len().into());
                m.insert("rev".into(), self.tool.board_rev(b).to_string().into());
                Value::Object(m)
            })
            .collect();
        let pages: Vec<Value> = self.work.doc.index.pages.iter().map(|p| json!({ "id": p.id, "name": p.name })).collect();
        let components: Vec<Value> = js_entries(&self.work.doc.components)
            .into_iter()
            .filter(|(id, _)| !is_kit_id(Some(id)))
            .take(60)
            .map(|(id, m)| {
                let mut out = Map::new();
                out.insert("id".into(), id.clone().into());
                if let Some(name) = m.get("name") {
                    out.insert("name".into(), name.clone());
                }
                Value::Object(out)
            })
            .collect();
        let tokens: Vec<String> = token_names(&self.work.doc).iter().map(|n| format!("${n}")).collect();
        self.reads.insert("boards".into(), boards.into());
        self.reads.insert("pages".into(), pages.into());
        self.reads.insert("components".into(), components.into());
        self.reads.insert("tokens".into(), tokens.into());
        self.reads.insert("kit".into(), kit_help().into());
    }
}
