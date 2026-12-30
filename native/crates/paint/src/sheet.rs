//! The contact sheet of `canvas-tool-render.ts` (`contactSheetPng`): the boards in a few columns, the name under each.
use crate::{Options, PaintError, Renderer, Unsupported};
use crate::css::style::{Style, TextStyle};
use base64::Engine;
use gora_canvas::js;
use gora_canvas::render::{Child, Props, RNode, Tag};
use gora_canvas::tokens::CanvasTheme;
use std::sync::Arc;

/// One board of the sheet: its picture, its size in CSS px and the label under it.
#[derive(Clone, Copy, Debug)]
pub struct SheetItem<'a> {
    pub png: &'a [u8],
    pub width: u32,
    pub height: u32,
    pub label: &'a str,
}

/// A contact sheet.
#[derive(Clone, Debug)]
pub struct Sheet {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
    /// A picture or a label that would not be drawn as it should.
    pub unsupported: Vec<Unsupported>,
}

fn div(style: Props, children: Vec<Child>) -> RNode {
    RNode { tag: Tag::Div, attrs: Props::default(), style, children: Some(children), html: None }
}

impl Renderer {
    /// The label cut to `width` with an ellipsis, as `text-overflow` cuts it.
    fn fit_label(&mut self, label: &str, width: f32) -> String {
        let block = Arc::new(TextStyle { families: Arc::from(["sans-serif".to_string()]), size: 11.0, weight: 600.0, white_space: crate::css::style::WhiteSpace::NoWrap, ..TextStyle::default() });
        let mut wide = |text: &str| {
            let span = crate::text::shape::Span { text: text.to_string(), style: block.clone(), underline: Style::default().underline, line_through: false };
            crate::text::Paragraph::new(&mut self.engine, block.clone(), &[span], None).max_content
        };
        let label: String = label.chars().take(400).collect();
        if wide(&label) <= width {
            return label;
        }
        let chars: Vec<char> = label.chars().collect();
        // the widest beginning that still has room for the ellipsis
        let (mut fits, mut over) = (0, chars.len());
        while over - fits > 1 {
            let middle = (fits + over) / 2;
            let cut: String = chars[..middle].iter().chain(['…'].iter()).collect();
            if wide(&cut) <= width { fits = middle } else { over = middle }
        }
        chars[..fits].iter().chain(['…'].iter()).collect()
    }

    /// All the boards side by side in one picture.
    pub fn contact_sheet(&mut self, items: &[SheetItem<'_>], theme: CanvasTheme) -> Result<Sheet, PaintError> {
        self.begin();
        let cols = items.len().min(if items.len() <= 3 { 3 } else { 6 }).max(1);
        let cell: f64 = if items.len() <= 3 { 260.0 } else { 195.0 };
        let (gap, label, pad) = (12.0, 22.0, 16.0);
        let scaled: Vec<f64> = items.iter().map(|i| js::round(f64::from(i.height) * cell / f64::from(i.width.max(1)))).collect();
        let mut height = pad * 2.0;
        for row in scaled.chunks(cols) {
            height += js::max_of(row.iter().copied()) + label + gap;
        }
        let width = pad * 2.0 + cols as f64 * cell + (cols - 1) as f64 * gap;
        let dark = theme == CanvasTheme::Dark;
        let (outline, ink, back) = if dark { ("#3a3d45", "#c8ccd4", "#0b0c0e") } else { ("#d4d7de", "#3a3f4b", "#eceef2") };
        let mut cells = Vec::with_capacity(items.len());
        for (item, scaled) in items.iter().zip(&scaled) {
            let data = base64::engine::general_purpose::STANDARD.encode(item.png);
            let picture = RNode {
                tag: Tag::Img,
                attrs: Props::from([("src", format!("data:image/png;base64,{data}"))]),
                style: Props::from([("display", "block".to_string()), ("width", format!("{cell}px")), ("height", format!("{scaled}px")), ("border-radius", "6px".to_string()), ("box-shadow", format!("0 0 0 1px {outline}"))]),
                children: None,
                html: None,
            };
            // line-height stays `normal`: the `font` shorthand of the original comes after it and resets it
            // the original names PT Sans but puts no @font-face on the page, so the browser draws the machine's sans-serif
            let name = self.fit_label(item.label, cell as f32);
            let name = div(Props::from([("height", format!("{label}px")), ("font-family", "sans-serif".to_string()), ("font-size", "11px".to_string()), ("font-weight", "600".to_string()), ("color", ink.to_string()), ("white-space", "nowrap".to_string()), ("overflow", "hidden".to_string())]), vec![Child::Text(name)]);
            cells.push(Child::Node(div(Props::from([("width", format!("{cell}px"))]), vec![Child::Node(picture), Child::Node(name)])));
        }
        let grid = div(
            Props::from([("padding", format!("{pad}px")), ("display", "grid".to_string()), ("grid-template-columns", format!("repeat({cols},{cell}px)")), ("gap", format!("{gap}px")), ("align-items", "start".to_string())]),
            cells,
        );
        let page = div(Props::from([("width", format!("{width}px")), ("height", format!("{height}px")), ("background", format!("linear-gradient({back},{back})"))]), vec![Child::Node(grid)]);
        let (width, height) = (width as u32, height as u32);
        let m = self.draw_tree(&page, width, Some(f64::from(height)), Options { scale: 1.0, band: None, no_png: false })?;
        Ok(Sheet { png: m.png, width, height, unsupported: m.unsupported })
    }
}
