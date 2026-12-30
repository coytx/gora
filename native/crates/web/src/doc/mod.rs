//! The boards of a canvas, kept in the module: they arrive once as their file text, edits and drags change them here, and
//! the window gets back only what changed (`tree-cache.ts`, plus the edits of the editor).
mod changes;
mod drag;
mod edits;
mod patch;

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use gora_canvas::format::{parse_board, parse_variables, serialize_board};
use gora_canvas::render::{DocRef, RNode, RenderOptions, render_board};
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::write::to_json;
use gora_canvas::{Board, NodeType, VariablesFile};
use indexmap::{IndexMap, IndexSet};
use wasm_bindgen::prelude::*;

use crate::js_error;
use crate::tree_ops::Clip;

pub use drag::{DragItem, Keys};
pub use patch::patch;

/// Drawings kept, the last used ones.
const MAX_KEPT: usize = 140;

struct Stored {
    board: Arc<Board>,
    /// Changes whenever the nodes do; never used twice.
    rev: u64,
}

/// The images a drawing asked for, with what it got.
type Images = Vec<(String, Option<String>)>;

/// A drawing and what it was made from.
struct Kept {
    rev: u64,
    sources: Vec<u64>,
    variables: u64,
    fonts: u64,
    theme: CanvasTheme,
    used: Images,
    tree: RNode,
}

#[derive(Default)]
#[wasm_bindgen]
pub struct CanvasDoc {
    boards: IndexMap<String, Stored>,
    variables: VariablesFile,
    variables_rev: u64,
    fonts: Vec<String>,
    fonts_rev: u64,
    media: HashMap<String, String>,
    counter: u64,
    /// Node id to the board that holds it, over the boards that have components.
    owners: Option<HashMap<String, String>>,
    /// The components each board copies, as of a rev.
    wanted: HashMap<String, (u64, Vec<String>)>,
    kept: IndexMap<String, Kept>,
    drag: Option<drag::Drag>,
    clip: Option<Clip>,
}

/// Whether other boards may draw from this one.
fn holds_components(board: &Board) -> bool {
    board.nodes.iter().any(|n| matches!(n.node_type, NodeType::Component | NodeType::ComponentSet))
}

fn theme_of(name: &str) -> CanvasTheme {
    if name == "dark" { CanvasTheme::Dark } else { CanvasTheme::Light }
}

/// The components these nodes are copies of.
fn components_used(board: &Board) -> Vec<String> {
    let mut found: IndexSet<&str> = IndexSet::new();
    for n in &board.nodes {
        if let Some(id) = n.component_id.as_deref().filter(|id| !id.is_empty()) {
            found.insert(id);
        }
        for o in n.overrides.iter().flat_map(|o| o.values()) {
            if let Some(id) = o.get("componentId").and_then(|v| v.as_str()) {
                found.insert(id);
            }
        }
    }
    found.into_iter().map(str::to_owned).collect()
}

impl CanvasDoc {
    fn tick(&mut self) -> u64 {
        self.counter += 1;
        self.counter
    }

    /// The board as it is shown: the preview of a drag, else the stored one.
    fn live(&self, id: &str) -> Option<(&Arc<Board>, u64)> {
        match &self.drag {
            Some(d) if d.board_id == id => Some((&d.preview, d.rev)),
            _ => self.boards.get(id).map(|s| (&s.board, s.rev)),
        }
    }

    fn stored(&self, id: &str) -> Result<Arc<Board>, String> {
        self.boards.get(id).map(|s| s.board.clone()).ok_or_else(|| format!("no board {id}"))
    }

    fn put(&mut self, board: Board) {
        let id = board.header.id.clone();
        let rev = match self.boards.get(&id) {
            // a move of the board on its page draws nothing anew
            Some(old) if old.board.nodes == board.nodes => old.rev,
            old => {
                // the index only covers boards with components
                if holds_components(&board) || old.is_some_and(|old| holds_components(&old.board)) {
                    self.owners = None;
                }
                self.tick()
            }
        };
        self.boards.insert(id, Stored { board: Arc::new(board), rev });
    }

    /// The boards `id` draws from: those of its components, and of the components inside them.
    fn sources_of(&mut self, id: &str) -> Vec<String> {
        if self.owners.is_none() {
            let mut owners = HashMap::new();
            for key in self.boards.keys() {
                let Some((board, _)) = self.live(key) else { continue };
                if holds_components(board) {
                    for n in &board.nodes {
                        owners.entry(n.id.clone()).or_insert_with(|| key.clone());
                    }
                }
            }
            self.owners = Some(owners);
        }
        let mut out: IndexSet<String> = IndexSet::new();
        let mut seen: HashSet<String> = HashSet::new();
        // depth first, a source right before what it takes from
        let mut stack = vec![id.to_owned()];
        while let Some(at) = stack.pop() {
            if !seen.insert(at.clone()) {
                continue;
            }
            if at != id {
                out.insert(at.clone());
            }
            let Some((board, rev)) = self.live(&at) else { continue };
            if self.wanted.get(&at).is_none_or(|w| w.0 != rev) {
                let used = components_used(board);
                self.wanted.insert(at.clone(), (rev, used));
            }
            let Some(owners) = &self.owners else { continue };
            let next: Vec<&String> = self.wanted[&at].1.iter().filter_map(|c| owners.get(c)).filter(|from| *from != id && !seen.contains(*from)).collect();
            stack.extend(next.into_iter().rev().cloned());
        }
        out.into_iter().collect()
    }

    fn holds(&self, old: &Kept, rev: u64, sources: &[String], theme: CanvasTheme) -> bool {
        old.rev == rev
            && old.variables == self.variables_rev
            && old.fonts == self.fonts_rev
            && old.theme == theme
            && old.sources.len() == sources.len()
            && sources.iter().zip(&old.sources).all(|(s, rev)| self.live(s).is_some_and(|l| l.1 == *rev))
            && old.used.iter().all(|(src, url)| self.media.get(src) == url.as_ref())
    }

    fn draw(&self, boards: &[Arc<Board>], board: &Board, theme: CanvasTheme) -> Result<(RNode, Images), String> {
        let used = RefCell::new(IndexMap::new());
        let media = |src: &str| {
            let url = self.media.get(src).cloned();
            used.borrow_mut().insert(src.to_owned(), url.clone());
            url
        };
        let options = RenderOptions { theme, doc: Some(DocRef { boards, variables: &self.variables }), media: Some(&media), fonts: &self.fonts, library: None };
        let tree = render_board(board, &options).map_err(|e| e.to_string())?;
        Ok((tree, used.into_inner().into_iter().collect()))
    }

    /// The drawing of a board as a patch of the one given before (`have`: the window still holds it).
    pub fn draw_patch(&mut self, id: &str, theme: CanvasTheme, have: bool) -> Result<String, String> {
        let sources = self.sources_of(id);
        let (board, rev) = self.live(id).map(|(b, rev)| (b.clone(), rev)).ok_or_else(|| format!("no board {id}"))?;
        // out and back in: the last used drawing is the last to be dropped
        let old = self.kept.shift_remove(id);
        let old = match old {
            Some(old) if self.holds(&old, rev, &sources, theme) => {
                let out = if have { "0".to_owned() } else { to_json(&old.tree) };
                self.kept.insert(id.to_owned(), old);
                return Ok(out);
            }
            old => old,
        };
        let mut boards = vec![board.clone()];
        let mut revs = Vec::with_capacity(sources.len());
        for s in &sources {
            if let Some((b, rev)) = self.live(s) {
                boards.push(b.clone());
                revs.push(rev);
            }
        }
        let (tree, used) = self.draw(&boards, &board, theme)?;
        let out = match old.as_ref().filter(|_| have) {
            Some(old) => patch(&old.tree, &tree),
            None => to_json(&tree),
        };
        self.kept.insert(id.to_owned(), Kept { rev, sources: revs, variables: self.variables_rev, fonts: self.fonts_rev, theme, used, tree });
        while self.kept.len() > MAX_KEPT {
            self.kept.shift_remove_index(0);
        }
        Ok(out)
    }

    /// The stored board (not the preview of a drag).
    pub fn board(&self, id: &str) -> Option<Arc<Board>> {
        self.boards.get(id).map(|s| s.board.clone())
    }

    pub fn load_board(&mut self, text: &str) -> Result<String, String> {
        let parsed = parse_board(text);
        let Some(board) = parsed.board else {
            return Err(parsed.errors.first().map_or_else(|| "not a board".to_owned(), |e| e.message.clone()));
        };
        let id = board.header.id.clone();
        self.put(board);
        Ok(id)
    }

    pub fn board_file(&self, id: &str) -> Result<String, String> {
        self.live(id).map(|(b, _)| serialize_board(b)).ok_or_else(|| format!("no board {id}"))
    }

    pub fn load_variables(&mut self, text: &str) {
        self.variables = parse_variables(Some(text));
        self.variables_rev = self.tick();
    }

    pub fn put_media(&mut self, src: &str, url: Option<String>) {
        match url {
            Some(url) => self.media.insert(src.to_owned(), url),
            None => self.media.remove(src),
        };
    }
}

#[wasm_bindgen]
impl CanvasDoc {
    #[wasm_bindgen(constructor)]
    pub fn new() -> CanvasDoc {
        CanvasDoc::default()
    }

    /// Adds or replaces a board from its file text; its id.
    #[wasm_bindgen(js_name = setBoard)]
    pub fn set_board(&mut self, text: &str) -> Result<String, JsError> {
        self.load_board(text).map_err(js_error)
    }

    #[wasm_bindgen(js_name = removeBoard)]
    pub fn remove_board(&mut self, id: &str) {
        if self.boards.shift_remove(id).is_some_and(|old| holds_components(&old.board)) {
            self.owners = None;
        }
        self.kept.shift_remove(id);
        self.wanted.remove(id);
    }

    /// The order of the boards in the document (who owns a component id that stands twice).
    #[wasm_bindgen(js_name = setOrder)]
    pub fn set_order(&mut self, ids: Vec<String>) {
        let at: HashMap<&str, usize> = ids.iter().enumerate().map(|(i, id)| (id.as_str(), i)).collect();
        self.boards.sort_by_key(|id, _| at.get(id.as_str()).copied().unwrap_or(usize::MAX));
        self.owners = None;
    }

    /// The file text of a board, as it is saved.
    #[wasm_bindgen(js_name = boardText)]
    pub fn board_text(&self, id: &str) -> Result<String, JsError> {
        self.board_file(id).map_err(js_error)
    }

    #[wasm_bindgen(js_name = setVariables)]
    pub fn set_variables(&mut self, text: &str) {
        self.load_variables(text);
    }

    /// The downloaded font families.
    #[wasm_bindgen(js_name = setFonts)]
    pub fn set_fonts(&mut self, fonts: Vec<String>) {
        if self.fonts != fonts {
            self.fonts = fonts;
            self.fonts_rev = self.tick();
        }
    }

    /// The address an image ref stands for; `undefined` forgets it.
    #[wasm_bindgen(js_name = setMedia)]
    pub fn set_media(&mut self, src: &str, url: Option<String>) {
        self.put_media(src, url);
    }

    /// `renderBoard` for the editor: `0` when the window's tree still holds, else a patch of it (or the whole tree).
    pub fn render(&mut self, id: &str, theme: &str, have: bool) -> Result<String, JsError> {
        self.draw_patch(id, theme_of(theme), have).map_err(js_error)
    }

    /// The board was drawn before and something it draws from changed since, not itself.
    pub fn outdated(&mut self, id: &str, theme: &str) -> bool {
        let sources = self.sources_of(id);
        let theme = theme_of(theme);
        let Some((_, rev)) = self.live(id) else { return false };
        self.kept.get(id).is_some_and(|old| old.rev == rev && old.theme == theme && !self.holds(old, rev, &sources, theme))
    }

    /// `renderBoard` over the whole document (thumbnails), not kept.
    #[wasm_bindgen(js_name = renderWhole)]
    pub fn render_whole(&self, id: &str, theme: &str) -> Result<String, JsError> {
        let (board, _) = self.live(id).ok_or_else(|| js_error(format!("no board {id}")))?;
        let boards: Vec<Arc<Board>> = self.boards.keys().filter_map(|k| self.live(k).map(|l| l.0.clone())).collect();
        let (tree, _) = self.draw(&boards, board, theme_of(theme)).map_err(js_error)?;
        Ok(to_json(&tree))
    }
}
