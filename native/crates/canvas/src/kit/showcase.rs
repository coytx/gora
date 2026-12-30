//! A showcase of the kit: ten screens written only with the components, addable to a document as boards of the page `kit`.
use super::texts::KIT_SHOWCASE;
use super::{KIT_PAGE_ID, KitHook, NoComponents, kit_page};
use crate::compact::{CompHook, ExpandCtx, ExpandOptions, SceneRefs, expand_scene};
use crate::model::{Board, BoardHeader, CanvasDocument};
use std::collections::HashSet;
use std::sync::Arc;

struct Ids<'a> {
    used: &'a mut HashSet<String>,
    hook: KitHook<NoComponents>,
    n: u64,
}

impl SceneRefs for Ids<'_> {
    fn comp_hook(&self) -> Option<&dyn CompHook> {
        Some(&self.hook)
    }
}

impl ExpandCtx for Ids<'_> {
    fn new_id(&mut self, prefix: &str) -> String {
        loop {
            self.n += 1;
            let id = format!("{prefix}{}", self.n);
            if self.used.insert(id.clone()) {
                return id;
            }
        }
    }
    fn claim_id(&mut self, id: &str) -> String {
        self.used.insert(id.into());
        id.into()
    }
}

/// The showcase boards (page `kit`, side by side). Fails when a scene does not expand cleanly.
pub fn kit_showcase_boards() -> Result<Vec<Board>, String> {
    let mut used = HashSet::new();
    let mut out = Vec::new();
    for (i, (id, name, scene)) in KIT_SHOWCASE.iter().enumerate() {
        let r = expand_scene(scene, &mut Ids { used: &mut used, hook: KitHook(NoComponents), n: 0 }, ExpandOptions::default());
        if !r.errors.is_empty() {
            let why = r.errors.iter().map(|e| format!("line {}: {}", e.line, e.message)).collect::<Vec<_>>().join("; ");
            return Err(format!("kit showcase {id}: {why}"));
        }
        let mut nodes = r.nodes;
        let Some(root) = nodes.first().map(|n| n.id.clone()) else { return Err(format!("kit showcase {id}: ")) };
        for (at, n) in nodes.iter_mut().enumerate() {
            if at == 0 {
                n.id = id.to_string();
                n.name = name.to_string();
            } else if n.p.as_deref() == Some(root.as_str()) {
                n.p = Some(id.to_string());
            }
        }
        let header = BoardHeader { id: id.to_string(), name: name.to_string(), page: KIT_PAGE_ID.into(), x: (i * 450) as f64, y: 0.0, screen: None, dev: None, section: None, status: None, qa: None };
        out.push(Board { header, nodes });
    }
    Ok(out)
}

/// Adds the showcase to a document; returns the board ids added.
pub fn add_kit_showcase(doc: &mut CanvasDocument) -> Result<Vec<String>, String> {
    let mut boards = kit_showcase_boards()?;
    boards.retain(|b| !doc.boards.iter().any(|x| x.header.id == b.header.id));
    if !doc.index.pages.iter().any(|p| p.id == KIT_PAGE_ID) {
        doc.index.pages.push(kit_page());
    }
    let added = boards.iter().map(|b| b.header.id.clone()).collect();
    doc.boards.extend(boards.into_iter().map(Arc::new));
    Ok(added)
}
