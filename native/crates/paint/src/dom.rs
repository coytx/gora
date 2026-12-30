//! The drawn tree of a board as the page would hold it: only what the allow-list lets through, styles parsed once.
use crate::css::style::{Style, TextStyle, parse};
use crate::svg::{Svg, Xml};
use crate::text::shape::{Span, is_rtl};
use gora_canvas::render::{Child, RNode, Tag, safe_parts};
use std::sync::Arc;

/// Past these a tree is refused: far beyond any board, small enough to lay out.
const MAX_ELEMENTS: usize = 120_000;
pub const MAX_NESTING: usize = 1000;

#[derive(Debug)]
pub enum Content {
    Box,
    /// An inline formatting context.
    Text(Vec<Span>),
    Svg(Box<Svg>),
    Image(String),
}

#[derive(Debug)]
pub struct El {
    pub id: Option<String>,
    /// The `data-text` block the overflow figures are taken of.
    pub text_mark: bool,
    pub style: Style,
    pub text: Arc<TextStyle>,
    pub kids: Vec<usize>,
    pub content: Content,
}

/// What cannot be drawn faithfully, with the node it was found on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Unsupported {
    pub node: String,
    pub what: String,
}

#[derive(Debug, Default)]
pub struct Dom {
    /// The root is first; children come after their parent.
    pub els: Vec<El>,
    pub unsupported: Vec<Unsupported>,
    pub depth: usize,
}

impl Dom {
    pub fn report(&mut self, node: &str, what: impl Into<String>) {
        let what = what.into();
        if self.unsupported.len() < 200 && !self.unsupported.iter().any(|u| u.what == what) {
            self.unsupported.push(Unsupported { node: node.to_string(), what });
        }
    }
}

fn is_inline(n: &RNode) -> bool {
    n.html.is_none() && n.children.as_ref().is_some_and(|c| !c.is_empty() && c.iter().all(|c| matches!(c, Child::Text(_)) || matches!(c, Child::Node(n) if n.tag == Tag::Span)))
}

fn spans_of(n: &RNode, style: &Arc<TextStyle>, underline: bool, line_through: bool, node: &str, dom: &mut Dom) -> Vec<Span> {
    let mut out = Vec::new();
    for child in n.children.iter().flatten() {
        match child {
            Child::Text(t) => out.push(Span { text: t.clone(), style: style.clone(), underline, line_through }),
            Child::Node(span) => {
                let (_, decls) = safe_parts(span);
                let mut text = TextStyle::clone(style);
                let mut unknown = Vec::new();
                let own = parse(decls.iter().map(|(k, v)| (*k, v.as_ref())), &mut text, &mut unknown);
                for u in unknown {
                    dom.report(node, u);
                }
                let text = Arc::new(text);
                for c in span.children.iter().flatten() {
                    match c {
                        Child::Text(t) => out.push(Span { text: t.clone(), style: text.clone(), underline: underline || own.underline, line_through: line_through || own.line_through }),
                        Child::Node(_) => dom.report(node, "nested span"),
                    }
                }
            }
        }
    }
    out
}

/// (node, parent element, inherited text style, depth, node id for reports)
type Pending<'a> = (&'a RNode, Option<usize>, Arc<TextStyle>, usize, String);

/// Builds the page's view of `root`.
pub fn build(root: &RNode) -> Dom {
    let mut dom = Dom::default();
    let mut stack: Vec<Pending<'_>> = vec![(root, None, Arc::new(TextStyle::default()), 1, String::new())];
    while let Some((node, parent, inherited, depth, mut owner)) = stack.pop() {
        if dom.els.len() >= MAX_ELEMENTS || depth > MAX_NESTING {
            dom.report(&owner, "the board is too large to draw");
            break;
        }
        dom.depth = dom.depth.max(depth);
        let (attrs, decls) = safe_parts(node);
        let attr = |name: &str| attrs.iter().find(|(k, _)| *k == name).map(|(_, v)| v.as_ref());
        let id = attr("data-id").map(str::to_string);
        if let Some(id) = &id {
            owner.clone_from(id);
        }
        let mut text = TextStyle::clone(&inherited);
        let mut unknown = Vec::new();
        let mut style = parse(decls.iter().map(|(k, v)| (*k, v.as_ref())), &mut text, &mut unknown);
        for u in unknown {
            dom.report(&owner, u);
        }
        let text = if text == *inherited { inherited } else { Arc::new(text) };
        let mut kids_of_box = false;
        let content = match node.tag {
            Tag::Svg => {
                let svg = Svg::new(&Xml::of(node), text.color);
                for u in &svg.unsupported {
                    dom.report(&owner, u.clone());
                }
                Content::Svg(Box::new(svg))
            }
            Tag::Img => Content::Image(attr("src").unwrap_or_default().to_string()),
            Tag::Div | Tag::Span if is_inline(node) => {
                let spans = spans_of(node, &text, style.underline, style.line_through, &owner, &mut dom);
                if spans.iter().any(|s| s.text.chars().any(is_rtl)) {
                    dom.report(&owner, "right-to-left text");
                }
                if spans.iter().any(|s| s.style.caps != crate::css::style::Caps::Normal) {
                    dom.report(&owner, "small caps");
                }
                Content::Text(spans)
            }
            Tag::Div | Tag::Span => {
                kids_of_box = true;
                Content::Box
            }
            _ => {
                dom.report(&owner, format!("<{}> outside of svg", node.tag.as_str()));
                Content::Box
            }
        };
        if style.clip_text && !matches!(content, Content::Text(_)) {
            dom.report(&owner, "background-clip: text on a box");
            style.clip_text = false;
        }
        let at = dom.els.len();
        dom.els.push(El { id, text_mark: attr("data-text").is_some(), style, text: text.clone(), kids: Vec::new(), content });
        if let Some(p) = parent {
            dom.els[p].kids.push(at);
        }
        if kids_of_box {
            for child in node.children.iter().flatten().rev() {
                match child {
                    Child::Node(c) => stack.push((c, Some(at), text.clone(), depth + 1, owner.clone())),
                    Child::Text(t) if t.trim().is_empty() => {}
                    Child::Text(_) => dom.report(&owner, "text beside elements"),
                }
            }
        }
    }
    dom
}
