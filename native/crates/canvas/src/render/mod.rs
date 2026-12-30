//! `renderBoard`: the one drawing of a board, ported from `render.ts`. Resolve (instances), plan (the CSS of every node) and paint
//! (a plain tree). The CSS strings, the tree and the HTML are byte for byte what TypeScript writes; the browser lays the boxes out.
//! Differences: the downloaded fonts are a parameter (no module state), and instances that multiply past a limit are an error.
mod icons;
mod layout;
mod paint;
mod paint_tree;
mod resolve;
mod shapes;
pub mod svg;
mod text;
mod tree;
pub mod units;

pub use icons::{CANVAS_ICONS, icon_markup};
pub use paint_tree::icon_stroke;
pub use resolve::{Library, NodeRef, Resolved};
pub use text::{CANVAS_FONT, DISPLAY_FROM, default_leading};
pub use tree::{Child, Props, RNode, SafeList, Tag, node_to_html, react_style, safe_parts, svg_data_url};

use crate::model::*;
use crate::tokens::CanvasTheme;
use crate::variables::ColorResolver;
use std::fmt;
use std::sync::Arc;

/// Deeper nesting than this is not drawn.
pub const MAX_DEPTH: usize = 200;

/// The image address a `media/...` ref stands for (a data: URL); `None` when it cannot be had.
pub type Media<'a> = dyn Fn(&str) -> Option<String> + 'a;

/// The document a board is in: components of other boards, variables.
#[derive(Clone, Copy)]
pub struct DocRef<'a> {
    pub boards: &'a [Arc<Board>],
    pub variables: &'a VariablesFile,
}

impl<'a> From<&'a CanvasDocument> for DocRef<'a> {
    fn from(doc: &'a CanvasDocument) -> Self {
        DocRef { boards: &doc.boards, variables: &doc.variables }
    }
}

#[derive(Clone, Copy)]
pub struct RenderOptions<'a> {
    pub theme: CanvasTheme,
    pub doc: Option<DocRef<'a>>,
    pub media: Option<&'a Media<'a>>,
    /// Families whose @font-face the page carries.
    pub fonts: &'a [String],
    /// `Library::new(doc.boards)` of this very document: build it once and use it again for every board. Without it each call
    /// indexes the whole document (TypeScript keeps that index by the identity of the array; nothing here is global).
    pub library: Option<&'a Library<'a>>,
}

impl Default for RenderOptions<'_> {
    fn default() -> Self {
        RenderOptions { theme: CanvasTheme::Light, doc: None, media: None, fonts: &[], library: None }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RenderError {
    /// A board without nodes.
    EmptyBoard,
    /// The root is a `SLICE`, which draws nothing.
    NothingToDraw,
    /// Instances multiply past the limit.
    TooLarge,
}

impl fmt::Display for RenderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            RenderError::EmptyBoard => "the board has no nodes",
            RenderError::NothingToDraw => "the root of the board draws nothing",
            RenderError::TooLarge => "the board is too large to draw",
        })
    }
}

impl std::error::Error for RenderError {}

struct Env<'a> {
    pub colors: ColorResolver<'a>,
    pub media: Option<&'a Media<'a>>,
    pub fonts: text::Fonts<'a>,
}

fn env_of<'a>(o: &RenderOptions<'a>) -> Env<'a> {
    let variables = o.doc.map(|d| d.variables);
    Env { colors: ColorResolver::new(variables, o.theme), media: o.media, fonts: text::Fonts::new(o.fonts, variables) }
}

/// The resolved tree of a board: instances replaced by their component's nodes with the overrides applied.
pub fn resolve_board<'a>(board: &'a Board, options: &RenderOptions<'a>) -> Result<Resolved<'a>, RenderError> {
    let root = board.nodes.first().ok_or(RenderError::EmptyBoard)?;
    let own = options.doc.map_or(&[][..], |d| d.boards);
    if own.iter().any(|b| std::ptr::eq(Arc::as_ptr(b), board)) {
        return match options.library {
            Some(lib) => resolve::resolve(root, lib),
            None => resolve::resolve(root, &Library::for_board(own.iter().map(Arc::as_ref), board)),
        };
    }
    let others = own.iter().map(Arc::as_ref).filter(|b| b.header.id != board.header.id);
    resolve::resolve(root, &Library::for_board(others.chain(std::iter::once(board)), board))
}

#[derive(Debug)]
pub struct Flat<'r> {
    pub node: &'r Node,
    pub depth: usize,
    pub parent: Option<&'r str>,
}

/// The nodes of a resolved tree in drawing order with their depth and parent id.
pub fn flatten_resolved<'r>(rt: &'r Resolved<'_>) -> Vec<Flat<'r>> {
    fn walk<'r>(t: &'r Resolved<'_>, depth: usize, parent: Option<&'r str>, out: &mut Vec<Flat<'r>>) {
        out.push(Flat { node: &t.node, depth, parent });
        for k in &t.kids {
            walk(k, depth + 1, Some(&t.node.id), out);
        }
    }
    let mut out = Vec::new();
    walk(rt, 0, None, &mut out);
    out
}

/// The tree of a board: a sized box at the origin; its children are inside it.
pub fn render_board<'a>(board: &'a Board, options: &RenderOptions<'a>) -> Result<RNode, RenderError> {
    let resolved = resolve_board(board, options)?;
    let mut tree = paint_tree::paint_node(&resolved, None, &env_of(options), true).ok_or(RenderError::NothingToDraw)?;
    tree.style.set("font-family", CANVAS_FONT);
    tree.style.set("text-rendering", "geometricPrecision");
    tree.style.set("-webkit-font-smoothing", "antialiased");
    tree.style.set("isolation", "isolate");
    Ok(tree)
}

/// Any node of the document drawn as the root of a page: the reference render of the code generator. `options.doc` is replaced by `doc`.
pub fn render_node_root<'a>(doc: DocRef<'a>, node_id: &str, options: &RenderOptions<'a>) -> Result<Option<(RNode, Resolved<'a>)>, RenderError> {
    let built;
    let lib = match options.library {
        Some(lib) => lib,
        None => {
            built = Library::new(doc.boards);
            &built
        }
    };
    let Some(&node) = lib.by_id.get(node_id) else { return Ok(None) };
    let options = RenderOptions { doc: Some(doc), ..*options };
    let resolved = resolve::resolve(node, lib)?;
    Ok(paint_tree::paint_node(&resolved, None, &env_of(&options), true).map(|tree| (tree, resolved)))
}

/// A page of one board at its own size: what headless Chromium takes the PNG of. `font_css` is the embedded @font-face text.
pub fn board_document_html<'a>(board: &'a Board, options: &RenderOptions<'a>, font_css: &str) -> Result<String, RenderError> {
    let body = node_to_html(&render_board(board, options)?);
    Ok(format!("<!doctype html><html><head><meta charset=\"utf-8\"><style>{font_css}html,body{{margin:0;padding:0;background:transparent}}</style></head><body>{body}</body></html>"))
}

/// The box of a board root as stored.
pub fn board_size(board: &Board) -> (f64, f64) {
    let root = board.nodes.first();
    (root.and_then(|n| n.w).unwrap_or(0.0), root.and_then(|n| n.h).unwrap_or(0.0))
}
