//! What the importer makes: a document whose boards may hold a few values the node model has no type for, and its written form.
use crate::format::{header_line, node_line, serialize_index, serialize_record, serialize_variables};
use crate::model::*;
use crate::schema::Cx;
use crate::{json, schema};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::Arc;

/// A board of an import.
#[derive(Clone, Debug, Default)]
pub struct ImportedBoard {
    pub board: Board,
    /// Values Figma gave that the model cannot hold (an unknown blend mode, `componentProperties` that is no object, a reaction
    /// of another shape): by node index, written to the file exactly as they came. A later read reports and drops them.
    pub loose: Vec<(usize, Field, Value)>,
}

impl From<Board> for ImportedBoard {
    fn from(board: Board) -> Self {
        ImportedBoard { board, loose: Vec::new() }
    }
}

/// The line of a node with the loose values put where the registry has their keys.
fn loose_line(node: &Node, loose: &[(usize, Field, Value)], index: usize) -> String {
    let line = node_line(node);
    let Ok(Value::Object(mut written)) = super::parse::parse_json(&line) else { return line };
    let mut out = Map::new();
    for key in ["id", "type", "name", "p"] {
        if let Some(v) = written.remove(key) {
            out.insert(key.into(), v);
        }
    }
    for &field in Field::ALL {
        match loose.iter().find(|(i, f, _)| *i == index && *f == field) {
            Some((_, _, v)) => {
                out.insert(field.name().into(), v.clone());
            }
            None => {
                if let Some(v) = written.remove(field.name()) {
                    out.insert(field.name().into(), v);
                }
            }
        }
    }
    json::stringify(&Value::Object(out))
}

impl ImportedBoard {
    /// The board file: `serializeBoard`.
    pub fn text(&self) -> String {
        let mut out = header_line(&self.board.header);
        for (i, node) in self.board.nodes.iter().enumerate() {
            out.push('\n');
            if self.loose.iter().any(|l| l.0 == i) {
                out.push_str(&loose_line(node, &self.loose, i));
            } else {
                out.push_str(&node_line(node));
            }
        }
        out.push('\n');
        out
    }
}

/// The document of an import.
#[derive(Clone, Debug, Default)]
pub struct ImportedDoc {
    pub index: CanvasIndex,
    pub boards: Vec<ImportedBoard>,
    /// The variable collections as they were read: the schema normalises them when they are written.
    pub variables: Vec<Value>,
    pub components: Map<String, Value>,
    pub styles: Map<String, Value>,
}

impl ImportedDoc {
    fn typed_variables(&self) -> Result<VariablesFile, String> {
        let mut raw = Map::new();
        raw.insert("collections".into(), Value::Array(self.variables.clone()));
        let mut cx = Cx::default();
        match VariablesFile::parse(&Value::Object(raw), &mut cx) {
            Some(v) if cx.count == 0 => Ok(v),
            _ => Err(issues(&cx.issues)),
        }
    }

    pub fn index_text(&self) -> String {
        serialize_index(&self.index)
    }

    /// `serializeVariables`: fails on what the schema refuses.
    pub fn variables_text(&self) -> Result<String, String> {
        serialize_variables(&self.typed_variables()?)
    }

    pub fn components_text(&self) -> String {
        serialize_record(&self.components)
    }

    pub fn styles_text(&self) -> String {
        serialize_record(&self.styles)
    }

    /// The typed document (loose values left out; variables the schema refuses give an empty file).
    pub fn to_document(&self) -> CanvasDocument {
        CanvasDocument {
            index: self.index.clone(),
            boards: self.boards.iter().map(|b| Arc::new(b.board.clone())).collect(),
            variables: self.typed_variables().unwrap_or_default(),
            components: self.components.clone(),
            styles: self.styles.clone(),
        }
    }

    /// Replaces the `fig:<hash>` placeholders of images with the `media/...` files they were downloaded to.
    pub fn rewrite_image_refs(&mut self, files: &HashMap<String, String>) -> usize {
        let file_of = |r: &str| r.strip_prefix("fig:").and_then(|hash| files.get(hash)).filter(|f| !f.is_empty());
        let mut n = 0;
        for board in &mut self.boards {
            for node in &mut board.board.nodes {
                for paint in node.fills.iter_mut().chain(node.strokes.iter_mut()).flatten() {
                    if paint.paint_type == PaintType::Image
                        && let Some(file) = paint.image_ref.as_deref().and_then(file_of)
                    {
                        paint.image_ref = Some(file.clone());
                        n += 1;
                    }
                }
                for o in node.overrides.iter_mut().flat_map(|o| o.values_mut()) {
                    for key in ["fills", "strokes"] {
                        let Some(Value::Array(paints)) = o.get_mut(key) else { continue };
                        for paint in paints {
                            if paint.get("type").and_then(Value::as_str) == Some("IMAGE")
                                && let Some(file) = paint.get("imageRef").and_then(Value::as_str).and_then(file_of)
                            {
                                paint["imageRef"] = Value::String(file.clone());
                                n += 1;
                            }
                        }
                    }
                }
            }
        }
        n
    }
}

/// The issues of a schema as one line each.
fn issues(list: &[schema::Issue]) -> String {
    list.iter().map(|i| if i.path.is_empty() { i.message.clone() } else { format!("{}: {}", i.path, i.message) }).collect::<Vec<_>>().join("\n")
}
