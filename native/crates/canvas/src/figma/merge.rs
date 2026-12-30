//! A re-import must not cost the owner what Gora added: the Gora layer is put back by node id on the freshly imported document.
use super::document::{ImportedBoard, ImportedDoc};
use crate::model::*;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// An id Figma wrote (`12:34`, `I12:34;56:78`, the synthetic `12:34~board`): `^I?\d+:\d+(?:;\d+:\d+)*(?:~board)?$`.
pub fn is_figma_id(id: &str) -> bool {
    let id = id.strip_prefix('I').unwrap_or(id);
    let id = id.strip_suffix("~board").unwrap_or(id);
    let number = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit());
    id.split(';').all(|part| part.split_once(':').is_some_and(|(a, b)| number(a) && number(b)))
}

fn has_gora(n: &Node) -> bool {
    n.gora.as_ref().is_some_and(|g| crate::write::to_json(&**g) != "{}")
}

#[derive(Clone, Debug, PartialEq)]
pub struct Lost {
    pub board: String,
    pub node: String,
    pub name: String,
    /// `node-gone` or `parent-gone`
    pub why: &'static str,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct MergeStats {
    pub boards_new: usize,
    pub boards_updated: usize,
    pub boards_kept: usize,
    pub gora_kept: usize,
    pub nodes_added: usize,
    /// Gora layers and Gora-made nodes whose place is gone from Figma.
    pub lost: Vec<Lost>,
    pub links_kept: usize,
}

impl MergeStats {
    pub fn to_value(&self) -> Value {
        json!({
            "boardsNew": self.boards_new,
            "boardsUpdated": self.boards_updated,
            "boardsKept": self.boards_kept,
            "goraKept": self.gora_kept,
            "nodesAdded": self.nodes_added,
            "lost": self.lost.iter().map(|l| json!({"board": l.board, "node": l.node, "name": l.name, "why": l.why})).collect::<Vec<_>>(),
            "linksKept": self.links_kept,
        })
    }
}

pub fn merge_import(old: Option<&CanvasDocument>, fresh: ImportedDoc) -> (ImportedDoc, MergeStats) {
    let mut stats = MergeStats::default();
    let Some(old) = old else {
        stats.boards_new = fresh.boards.len();
        return (fresh, stats);
    };
    let old_boards: HashMap<&str, &Board> = old.boards.iter().map(|b| (b.header.id.as_str(), &**b)).collect();
    let fresh_ids: HashSet<String> = fresh.boards.iter().map(|b| b.board.header.id.clone()).collect();
    let mut boards = Vec::new();
    for new in fresh.boards {
        match old_boards.get(new.board.header.id.as_str()) {
            None => {
                boards.push(new);
                stats.boards_new += 1;
            }
            Some(old) => {
                boards.push(merge_board(old, new, &mut stats));
                stats.boards_updated += 1;
            }
        }
    }
    for ob in &old.boards {
        if !fresh_ids.contains(&ob.header.id) {
            boards.push(ImportedBoard::from((**ob).clone()));
            stats.boards_kept += 1;
        }
    }

    // pages: the old directory of a page stays (its files do not move); new pages get a free one
    let mut pages = old.index.pages.clone();
    let mut dirs: HashSet<String> = pages.iter().map(|p| p.dir.clone()).collect();
    for mut p in fresh.index.pages {
        match pages.iter_mut().find(|x| x.id == p.id) {
            Some(at) => {
                p.dir = std::mem::take(&mut at.dir);
                *at = p;
            }
            None => {
                let mut dir = p.dir.clone();
                let mut k = 2;
                while dirs.contains(&dir) {
                    dir = format!("{}-{k}", super::fnode::js_slice(&p.dir, 70));
                    k += 1;
                }
                dirs.insert(dir.clone());
                p.dir = dir;
                pages.push(p);
            }
        }
    }
    // collections by id, the old ones first
    let mut variables: Vec<Value> = old.variables.collections.iter().map(crate::write::to_value).collect();
    for c in fresh.variables {
        let id = c.get("id").cloned();
        match variables.iter_mut().find(|v| v.get("id") == id.as_ref()) {
            Some(at) => *at = c,
            None => variables.push(c),
        }
    }
    let mut components = old.components.clone();
    components.extend(fresh.components);
    let mut styles = old.styles.clone();
    styles.extend(fresh.styles);
    let doc = ImportedDoc { index: CanvasIndex { source: fresh.index.source, pages }, boards, variables, components, styles };
    (doc, stats)
}

fn merge_board(old: &Board, mut new: ImportedBoard, stats: &mut MergeStats) -> ImportedBoard {
    let old_by_id: HashMap<&str, &Node> = old.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let fresh_ids: HashSet<String> = new.board.nodes.iter().map(|n| n.id.clone()).collect();
    for n in &mut new.board.nodes {
        if let Some(o) = old_by_id.get(n.id.as_str())
            && has_gora(o)
        {
            stats.gora_kept += 1;
            n.gora.clone_from(&o.gora);
        }
    }
    // the nodes made in Gora: re-added in their old order once their parent is there
    let mut have = fresh_ids.clone();
    let mut pending: Vec<&Node> = old.nodes.iter().filter(|n| !is_figma_id(&n.id) && !fresh_ids.contains(&n.id)).collect();
    for _ in 0..50 {
        if pending.is_empty() {
            break;
        }
        let mut next = Vec::new();
        for n in &pending {
            if n.p.as_ref().is_some_and(|p| have.contains(p)) {
                new.board.nodes.push((*n).clone());
                have.insert(n.id.clone());
                stats.nodes_added += 1;
            } else {
                next.push(*n);
            }
        }
        if next.len() == pending.len() {
            break;
        }
        pending = next;
    }
    let lost = |n: &Node, why| Lost { board: old.header.id.clone(), node: n.id.clone(), name: n.name.clone(), why };
    stats.lost.extend(pending.iter().map(|n| lost(n, "parent-gone")));
    // a Gora layer on a Figma node that is gone from the file
    stats.lost.extend(old.nodes.iter().filter(|o| is_figma_id(&o.id) && !fresh_ids.contains(&o.id) && has_gora(o)).map(|o| lost(o, "node-gone")));
    let screen = old.header.screen.as_ref().filter(|s| !s.is_empty());
    if let Some(screen) = screen {
        new.board.header.screen = Some(screen.clone());
        stats.links_kept += 1;
    }
    if let Some(status) = old.header.status {
        new.board.header.status = Some(status);
    }
    new
}
