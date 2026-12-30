//! A v1 frame as a v2 board. Read only: v1 files are never written again. `text/rect/image` become TEXT/RECTANGLE (image = an IMAGE
//! fill), `button` and `input` a FRAME with auto-layout and a TEXT, `icon` a FRAME that names its Gora icon; `go` becomes a prototype
//! `interactions` entry (and stays in `gora.go` until a destination is linked).
use crate::format_v1::{CanvasElement, CanvasFrame, ElementType, screen_parts};
use crate::js;
use crate::model::*;

fn solid(color: Option<&str>, default: &str) -> Vec<Paint> {
    vec![Paint::solid(normalize_color_str(color.unwrap_or(default)))]
}

#[allow(clippy::too_many_arguments)]
fn text_node(id: String, p: &str, el: &CanvasElement, w: f64, h: f64, text: &str, color: Option<&str>, resize: TextAutoResize, align: TextAlignHorizontal) -> Node {
    let size = el.size.unwrap_or(16.0);
    let style = TypeStyle {
        font_family: Some("PT Sans".into()),
        font_weight: Some(el.weight.unwrap_or(if el.t == ElementType::Button { 700.0 } else { 400.0 })),
        font_size: Some(size),
        line_height_px: Some(js::round(size * 1.3 * 100.0) / 100.0),
        line_height_unit: Some(LineHeightUnit::Pixels),
        text_align_horizontal: Some(align),
        text_auto_resize: Some(resize),
        ..Default::default()
    };
    let mut n = Node::new(id, NodeType::Text, "text");
    n.p = Some(p.into());
    (n.x, n.y, n.w, n.h) = (Some(el.x), Some(el.y), Some(w), Some(h));
    n.characters = Some(text.into());
    n.style = Some(Box::new(style));
    n.fills = Some(solid(color, "$fg"));
    n
}

fn box_node(el: &CanvasElement, p: &str, node_type: NodeType, name: &str) -> Node {
    let mut n = Node::new(el.id.clone(), node_type, name);
    n.p = Some(p.into());
    (n.x, n.y, n.w, n.h) = (Some(el.x), Some(el.y), Some(el.w), Some(el.h));
    n
}

fn filled(s: &Option<String>) -> Option<String> {
    s.clone().filter(|s| !s.is_empty())
}

/// The layer of the node itself (`own`) over what the element carries.
fn with_gora(mut n: Node, el: &CanvasElement) -> Node {
    let mut gora = Gora { go: filled(&el.go), bind: filled(&el.bind).map(BindValue::Key), note: filled(&el.note), ..Default::default() };
    if gora.go.is_some() || gora.bind.is_some() || gora.note.is_some() {
        if let Some(own) = n.gora.take() {
            gora.icon = own.icon;
        }
        n.gora = Some(Box::new(gora));
    }
    if filled(&el.go).is_some() {
        let mut trigger = serde_json::Map::new();
        trigger.insert("type".into(), "ON_CLICK".into());
        let mut action = serde_json::Map::new();
        action.insert("type".into(), "NODE".into());
        action.insert("destinationId".into(), serde_json::Value::Null);
        action.insert("navigation".into(), "NAVIGATE".into());
        action.insert("transition".into(), serde_json::Value::Null);
        n.interactions = Some(vec![Interaction { trigger: Some(trigger), actions: Some(vec![action]), ..Default::default() }]);
    }
    n
}

fn hide_lock(n: &mut Node, el: &CanvasElement) {
    if el.hide == Some(true) {
        n.visible = Some(false);
    }
    if el.lock == Some(true) {
        n.locked = Some(true);
    }
}

fn element_nodes(el: &CanvasElement, root: &str, out: &mut Vec<Node>) {
    let p = el.p.as_deref().unwrap_or(root);
    let radius = |n: &mut Node, r: f64| {
        if r != 0.0 {
            n.corner_radius = Some(r);
        }
    };
    let align_of = |a: Option<&str>| match a {
        Some("center") => TextAlignHorizontal::Center,
        Some("right") => TextAlignHorizontal::Right,
        _ => TextAlignHorizontal::Left,
    };
    match el.t {
        ElementType::Text => {
            let mut n = text_node(el.id.clone(), p, el, el.w, if el.h > 0.0 { el.h } else { 0.0 }, el.text.as_deref().unwrap_or(""), el.color.as_deref(), TextAutoResize::Height, align_of(el.align.as_deref()));
            hide_lock(&mut n, el);
            out.push(with_gora(n, el));
        }
        ElementType::Rect => {
            let mut n = box_node(el, p, NodeType::Rectangle, "rect");
            n.fills = Some(solid(el.fill.as_deref(), "$surface"));
            hide_lock(&mut n, el);
            radius(&mut n, el.r.unwrap_or(0.0));
            if let Some(stroke) = el.stroke.as_deref().filter(|s| !s.is_empty()) {
                n.strokes = Some(solid(Some(stroke), "$border"));
                n.stroke_weight = Some(el.sw.unwrap_or(1.0));
                n.stroke_align = Some(StrokeAlign::Inside);
            }
            out.push(with_gora(n, el));
        }
        ElementType::Image => {
            let mut n = box_node(el, p, NodeType::Rectangle, "image");
            n.fills = Some(match el.src.as_deref().filter(|s| !s.is_empty()) {
                Some(src) => {
                    let mut paint = Paint::new(PaintType::Image);
                    paint.image_ref = Some(src.into());
                    paint.scale_mode = Some(if el.fit.as_deref() == Some("contain") { ScaleMode::Fit } else { ScaleMode::Fill });
                    vec![paint]
                }
                None => solid(Some("$surface"), "$surface"),
            });
            hide_lock(&mut n, el);
            radius(&mut n, el.r.unwrap_or(0.0));
            out.push(with_gora(n, el));
        }
        ElementType::Icon => {
            let mut n = box_node(el, p, NodeType::Frame, el.name.as_deref().unwrap_or("icon"));
            n.strokes = Some(solid(el.color.as_deref(), "$fg"));
            n.gora = Some(Box::new(Gora { icon: Some(el.name.clone().unwrap_or_default()), ..Default::default() }));
            hide_lock(&mut n, el);
            out.push(with_gora(n, el));
        }
        ElementType::Button => {
            let mut n = box_node(el, p, NodeType::Frame, "button");
            n.layout_mode = Some(LayoutMode::Horizontal);
            n.primary_axis_align_items = Some(match el.align.as_deref() {
                Some("left") => PrimaryAlign::Min,
                Some("right") => PrimaryAlign::Max,
                _ => PrimaryAlign::Center,
            });
            n.counter_axis_align_items = Some(CounterAlign::Center);
            (n.padding_left, n.padding_right) = (Some(16.0), Some(16.0));
            n.fills = Some(solid(el.fill.as_deref(), "$accent"));
            n.clips_content = Some(true);
            hide_lock(&mut n, el);
            radius(&mut n, el.r.unwrap_or(8.0));
            let color = el.color.as_deref().unwrap_or("$accentFg");
            let t = text_node(format!("{}.t", el.id), &el.id, el, 0.0, 0.0, el.text.as_deref().unwrap_or(""), Some(color), TextAutoResize::WidthAndHeight, TextAlignHorizontal::Center);
            out.push(with_gora(n, el));
            out.push(t);
        }
        ElementType::Input => {
            let mut n = box_node(el, p, NodeType::Frame, "input");
            n.layout_mode = Some(LayoutMode::Horizontal);
            n.counter_axis_align_items = Some(CounterAlign::Center);
            (n.padding_left, n.padding_right) = (Some(12.0), Some(12.0));
            n.fills = Some(solid(el.fill.as_deref(), "$bg"));
            n.strokes = Some(solid(el.stroke.as_deref(), "$border"));
            n.stroke_weight = Some(1.0);
            n.stroke_align = Some(StrokeAlign::Inside);
            n.clips_content = Some(true);
            hide_lock(&mut n, el);
            radius(&mut n, el.r.unwrap_or(8.0));
            let typed = el.text.as_deref().filter(|t| !t.is_empty());
            let shown = typed.or(el.ph.as_deref()).unwrap_or("");
            let color = if typed.is_some() { el.color.as_deref().unwrap_or("$fg") } else { "$muted" };
            let t = text_node(format!("{}.t", el.id), &el.id, el, 0.0, 0.0, shown, Some(color), TextAutoResize::WidthAndHeight, TextAlignHorizontal::Left);
            out.push(with_gora(n, el));
            out.push(t);
        }
    }
}

pub fn migrate_v1_frame(frame: &CanvasFrame) -> Board {
    let meta = &frame.meta;
    let id = match screen_parts(&meta.screen) {
        Some((app, slug)) => format!("{app}_{slug}_{}", meta.dev),
        None => format!("v1_{}", meta.dev),
    };
    let name = if meta.title.is_empty() { meta.screen.clone() } else { meta.title.clone() };
    let mut root = Node::new(id.clone(), NodeType::Frame, name.clone());
    (root.x, root.y, root.w, root.h) = (Some(0.0), Some(0.0), Some(meta.w), Some(meta.h));
    root.clips_content = Some(true);
    root.fills = Some(solid(Some(&meta.bg), "$bg"));
    let mut nodes = vec![root];
    for el in &frame.elements {
        element_nodes(el, &id, &mut nodes);
    }
    let header = BoardHeader { id, name, page: "v1".into(), x: meta.x, y: meta.y, screen: Some(meta.screen.clone()), dev: Some(meta.dev.clone()), ..Default::default() };
    Board { header, nodes }
}
