//! The outline of a board for a brief: one line per node (id, type, name, size, text), indented by depth.
use gora_canvas::render::{DocRef, Library, RenderError, RenderOptions, flatten_resolved, resolve_board, units};
use gora_canvas::{BindValue, Board, NodeType, js};

/// The default limit of lines.
pub const OUTLINE_LINES: usize = 80;

/// `library` is `Library::new(doc.boards)` when several boards of one document are outlined.
pub fn outline_of<'a>(board: &'a Board, doc: DocRef<'a>, max_lines: usize, library: Option<&'a Library<'a>>) -> Result<String, RenderError> {
    let resolved = resolve_board(board, &RenderOptions { doc: Some(doc), library, ..RenderOptions::default() })?;
    let rows: Vec<_> = flatten_resolved(&resolved).into_iter().filter(|r| !r.node.id.starts_with('I')).collect();
    let mut lines: Vec<String> = rows
        .iter()
        .take(max_lines)
        .map(|row| {
            let n = row.node;
            let mut line = format!("{}{} {} ", "  ".repeat(row.depth.min(8)), n.id, n.node_type.as_str());
            line.push_str(&units::take(&gora_canvas::write::to_json(n.name.as_str()), 40));
            if let (Some(w), Some(h)) = (n.w, n.h) {
                let number = |v: f64| gora_canvas::write::to_json(&js::round(v));
                line.push_str(&format!(" {}x{}", number(w), number(h)));
            }
            if n.node_type == NodeType::Text
                && let Some(text) = n.characters.as_deref().filter(|t| !t.is_empty())
            {
                line.push_str(&format!(" \"{}\"", units::take(&js::collapse_spaces(text), 40)));
            }
            if let Some(gora) = n.gora.as_deref() {
                if let Some(go) = gora.go.as_deref().filter(|g| !g.is_empty()) {
                    line.push_str(&format!(" go={go}"));
                }
                match &gora.bind {
                    Some(BindValue::Key(k)) if !k.is_empty() => line.push_str(&format!(" bind={k}")),
                    Some(BindValue::Bind(b)) => {
                        let parts = [Some(b.kind.as_str()), b.endpoint.as_deref().filter(|e| !e.is_empty())];
                        line.push_str(&format!(" bind={}", parts.into_iter().flatten().collect::<Vec<_>>().join(" ")));
                    }
                    _ => {}
                }
            }
            line
        })
        .collect();
    if rows.len() > max_lines {
        lines.push(format!("(+{} more nodes)", rows.len() - max_lines));
    }
    Ok(units::settle(lines.join("\n")))
}
