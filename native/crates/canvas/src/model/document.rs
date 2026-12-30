//! The whole canvas: index, pages, boards, variables, components and styles.
use super::board::Board;
use super::variables_file::VariablesFile;
use serde_json::{Map, Value};
use std::sync::Arc;

#[derive(Clone, Debug, PartialEq, Default)]
pub struct PageInfo {
    pub id: String,
    pub name: String,
    /// Folder under `pages/`.
    pub dir: String,
    pub background_color: Option<String>,
    /// `{nodeId, name}` entries, kept as they are in the file.
    pub flow_starting_points: Option<Vec<Value>>,
    pub prototype_device: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct CanvasIndex {
    /// `{fileKey, name?, version?, importedAt?}`, kept as it is in the file.
    pub source: Option<Value>,
    pub pages: Vec<PageInfo>,
}

/// Boards are shared (`Arc`): a cached document is handed out without copying, and `Arc::make_mut` copies the board that is edited.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct CanvasDocument {
    pub index: CanvasIndex,
    pub boards: Vec<Arc<Board>>,
    pub variables: VariablesFile,
    /// id to `{name, key?, description?, componentSetId?}`.
    pub components: Map<String, Value>,
    /// id to `{name, styleType, key?, description?}`.
    pub styles: Map<String, Value>,
}

impl CanvasDocument {
    pub fn board(&self, id: &str) -> Option<&Board> {
        self.boards.iter().find(|b| b.header.id == id).map(Arc::as_ref)
    }

    /// The board with this id, for editing (copied first when it is shared).
    pub fn board_mut(&mut self, id: &str) -> Option<&mut Board> {
        self.boards.iter_mut().find(|b| b.header.id == id).map(Arc::make_mut)
    }
}
