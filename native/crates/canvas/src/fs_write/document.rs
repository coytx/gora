//! Boards and whole documents.
use super::{BLOCKED, CanvasWriter, WriteError, canvas_dir, descend, keep_unread, note_written, random_name, safe, write_in_turn};
use crate::format::{CANVAS_DIR, FrameIssue, board_file_name, header_line, id_to_file, is_page_dir, limits, parse_board, parse_index, serialize_board, serialize_index, serialize_record, serialize_variables};
use crate::fs_store::CanvasStore;
use crate::model::*;
use crate::write::{Obj, WriteJson};
use indexmap::IndexMap;
use safe::{Dir, Kind};
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Clone, Debug)]
pub struct WrittenBoard {
    /// Relative to `.gora/design/`.
    pub path: String,
    pub text: String,
    pub board: Board,
    pub warnings: Vec<FrameIssue>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SkippedBoard {
    pub id: String,
    pub name: String,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct WrittenDocument {
    pub boards: usize,
    /// Boards that were not written (over the size limit, a page missing from the index), with the reason.
    pub skipped: Vec<SkippedBoard>,
    pub removed: usize,
}

impl WriteJson for WrittenDocument {
    fn write(&self, out: &mut String) {
        let skipped: Vec<serde_json::Value> = self.skipped.iter().map(|s| serde_json::json!({"id": s.id, "name": s.name, "reason": s.reason})).collect();
        let mut o = Obj::new(out);
        (self.boards as f64).write(o.key("boards"));
        o.field("skipped", &skipped);
        (self.removed as f64).write(o.key("removed"));
        o.end();
    }
}

/// A document ready to be written: every file as text.
pub struct DocumentFiles<'a> {
    pub index: &'a CanvasIndex,
    pub index_text: String,
    /// `Err` is what `serializeVariables` refused: nothing is written.
    pub variables_text: Result<String, String>,
    pub components_text: String,
    pub styles_text: String,
    pub boards: Vec<(&'a BoardHeader, String)>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct BoardMove {
    pub id: String,
    pub x: f64,
    pub y: f64,
    /// `None` keeps the section, `Some(None)` takes the board out of it.
    pub section: Option<Option<String>>,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct Placed {
    pub rev: String,
    /// The new keys of the files that were written.
    pub keys: IndexMap<String, String>,
    pub moved: usize,
}

impl WriteJson for Placed {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("rev", &self.rev).field("keys", &self.keys);
        (self.moved as f64).write(o.key("moved"));
        o.end();
    }
}

fn not_a_page() -> WriteError {
    WriteError::unsafe_path("Not a page folder")
}

/// `^[A-Za-z0-9._-]{1,80}$`, without the two names that lead elsewhere.
fn page_dir(dir: &str) -> bool {
    is_page_dir(dir) && dir != "." && dir != ".."
}

/// `name.replace(/^.*\.([^.]+)\.jsonl$/, "$1")`
fn id_of_file(name: &str) -> &str {
    match name.strip_suffix(".jsonl").and_then(|s| s.rsplit_once('.')) {
        Some((_, id)) if !id.is_empty() => id,
        _ => name,
    }
}

impl CanvasWriter {
    /// Board text validated and written in canonical form under its page folder. Text with any error is refused.
    pub fn write_canvas_board(&self, root: &Path, dir_name: &str, text: &str, expect_id: Option<&str>) -> Result<WrittenBoard, WriteError> {
        if !page_dir(dir_name) {
            return Err(not_a_page());
        }
        let parsed = parse_board(text);
        let board = match parsed.board {
            Some(board) if parsed.ok => board,
            _ => {
                let lines: Vec<String> = parsed
                    .errors
                    .iter()
                    .take(40)
                    .map(|e| {
                        let field = e.field.as_ref().filter(|f| !f.is_empty()).map(|f| format!(" {f}")).unwrap_or_default();
                        format!("line {}{field}: {}", e.line, e.message)
                    })
                    .collect();
                let message = lines.join("\n");
                return Err(WriteError::invalid(if message.is_empty() { "the board is empty".into() } else { message }));
            }
        };
        if expect_id.is_some_and(|id| id != board.header.id) {
            return Err(WriteError::invalid("the header does not name the board that is being saved"));
        }
        // a board lives on a page of the index, in that page's folder: anything else would be written where nothing reads it
        let index_text = canvas_dir(root)?.and_then(|dir| dir.read("index.json", limits::META_BYTES)).map(|b| String::from_utf8_lossy(&b).into_owned());
        let index = parse_index(index_text.as_deref());
        let Some(page) = index.pages.iter().find(|p| p.dir == dir_name) else {
            return Err(WriteError::invalid(format!("no page of the canvas has the folder \"{dir_name}\"")));
        };
        if board.header.page != page.id {
            return Err(WriteError::invalid(format!("the header names the page \"{}\", the folder \"{dir_name}\" is the page \"{}\"", board.header.page, page.id)));
        }
        self.write_parsed_board(root, dir_name, board, parsed.warnings)
    }

    /// The canonical file of a board; an older file of the same board (another name) is removed.
    pub fn write_parsed_board(&self, root: &Path, dir_name: &str, board: Board, warnings: Vec<FrameIssue>) -> Result<WrittenBoard, WriteError> {
        if !page_dir(dir_name) {
            return Err(not_a_page());
        }
        let text = serialize_board(&board);
        let name = board_file_name(&board.header);
        safe::plain_name(&name)?;
        let path = format!("{CANVAS_DIR}/pages/{dir_name}/{name}");
        let _turn = self.lock(root);
        let folder = match canvas_dir(root)? {
            Some(dir) => descend(&dir, &["pages", dir_name])?,
            None => None,
        };
        let suffix = format!(".{}.jsonl", id_to_file(&board.header.id));
        let stale: Vec<String> = folder.as_ref().map(|f| f.names().into_iter().filter(|f| f.ends_with(&suffix) && *f != name).collect()).unwrap_or_default();
        if let Some(folder) = &folder {
            stale.iter().try_for_each(|f| keep_unread(folder, f))?;
        }
        write_in_turn(root, &path, text.as_bytes(), limits::FILE_BYTES)?;
        if let Some(folder) = folder {
            for f in stale {
                let _ = folder.remove(&f);
            }
        }
        Ok(WrittenBoard { path, text, board, warnings })
    }

    /// The whole document: metadata and every board, all or nothing. With `replace` the boards of the old canvas that the new one
    /// does not have are gone; without it they stay. Media and v1 frames are never touched.
    pub fn write_canvas_document(&self, root: &Path, doc: &CanvasDocument, replace: bool) -> Result<WrittenDocument, WriteError> {
        let files = DocumentFiles {
            index: &doc.index,
            index_text: serialize_index(&doc.index),
            variables_text: serialize_variables(&doc.variables),
            components_text: serialize_record(&doc.components),
            styles_text: serialize_record(&doc.styles),
            boards: doc.boards.iter().map(|b| (&b.header, serialize_board(b))).collect(),
        };
        self.write_document_files(root, files, replace)
    }

    pub fn write_document_files(&self, root: &Path, doc: DocumentFiles<'_>, replace: bool) -> Result<WrittenDocument, WriteError> {
        let dir_of: HashMap<&str, &str> = doc.index.pages.iter().map(|p| (p.id.as_str(), p.dir.as_str())).collect();
        let mut out = WrittenDocument::default();
        let mut files: Vec<(&str, String, String)> = Vec::new();
        for (header, text) in doc.boards {
            let skip = |reason: String| SkippedBoard { id: header.id.clone(), name: header.name.clone(), reason };
            let Some(dir) = dir_of.get(header.page.as_str()).copied().filter(|d| page_dir(d)) else {
                out.skipped.push(skip("its page is not in the index".into()));
                continue;
            };
            if text.len() > limits::FILE_BYTES {
                out.skipped.push(skip(format!("larger than {} bytes", limits::FILE_BYTES)));
                continue;
            }
            let name = board_file_name(header);
            // an id with a slash would leave the page folder
            safe::plain_name(&name)?;
            files.push((dir, name, text));
        }
        out.boards = files.len();
        let _turn = self.lock(root);
        let stage = random_name(".stage-", "")?;
        let meta = [
            ("index.json", doc.index_text),
            ("variables.json", doc.variables_text.map_err(WriteError::invalid)?),
            ("components.json", doc.components_text),
            ("styles.json", doc.styles_text),
        ];
        let result = swap_in(root, &stage, &meta, &files, replace);
        if let Ok(Some(dir)) = canvas_dir(root) {
            dir.remove_tree(&stage);
        }
        out.removed = result?;
        Ok(out)
    }

    /// Boards get another place (and section): only the header line of each file is written anew. A board that is gone or of the
    /// first format is skipped.
    pub fn place_canvas_boards(&self, store: &CanvasStore, root: &Path, moves: &[BoardMove]) -> Result<Placed, WriteError> {
        let dir = canvas_dir(root)?;
        let loaded = store.read_canvas(root)?;
        let files: HashMap<&str, &str> = loaded.files.iter().filter(|f| !f.v1).map(|f| (f.id.as_str(), f.path.as_str())).collect();
        let boards: HashMap<&str, &Board> = loaded.doc.boards.iter().map(|b| (b.header.id.as_str(), &**b)).collect();
        let mut written: Vec<&str> = Vec::new();
        for m in moves {
            let (Some(dir), Some(path), Some(board)) = (&dir, files.get(m.id.as_str()).copied(), boards.get(m.id.as_str())) else { continue };
            let mut header = BoardHeader { x: m.x, y: m.y, ..board.header.clone() };
            if let Some(section) = &m.section {
                header.section.clone_from(section);
            }
            let line = header_line(&header);
            if line == header_line(&board.header) {
                continue;
            }
            let _turn = self.lock(root);
            let parts: Vec<&str> = path.split('/').skip(1).collect();
            let Some((name, folders)) = parts.split_last() else { continue };
            let Some(folder) = descend(dir, folders)? else { continue };
            let Some(bytes) = folder.read(name, limits::FILE_BYTES) else { continue };
            let text = String::from_utf8_lossy(&bytes);
            let Some(end) = text.find('\n') else { continue };
            write_in_turn(root, path, format!("{line}{}", &text[end..]).as_bytes(), limits::FILE_BYTES)?;
            written.push(path);
        }
        let now = store.canvas_revision(root)?;
        let keys = written.iter().filter_map(|p| Some((p.to_string(), now.files.get(*p)?.clone()))).collect();
        Ok(Placed { rev: now.rev, keys, moved: written.len() })
    }

    /// True when the file was there.
    pub fn delete_canvas_board(&self, root: &Path, dir_name: &str, id: &str, name: &str) -> Result<bool, WriteError> {
        if !page_dir(dir_name) {
            return Err(not_a_page());
        }
        let file = crate::format::file_name_for(id, name);
        safe::plain_name(&file)?;
        let _turn = self.lock(root);
        let Some(dir) = canvas_dir(root)? else { return Ok(false) };
        let Some(folder) = descend(&dir, &["pages", dir_name])? else { return Ok(false) };
        match folder.kind(&file)? {
            None => Ok(false),
            Some(Kind::File) => folder.remove(&file).map(|()| true),
            Some(_) => Err(WriteError::unsafe_path("A folder is in the way of the file")),
        }
    }
}

/// Everything into the stage folder first, then swapped in by renames. Returns how many old boards are gone.
fn swap_in(root: &Path, stage: &str, meta: &[(&str, String); 4], files: &[(&str, String, String)], replace: bool) -> Result<usize, WriteError> {
    for (name, text) in meta {
        write_in_turn(root, &format!("{CANVAS_DIR}/{stage}/{name}"), text.as_bytes(), limits::META_BYTES)?;
    }
    for (dir, name, text) in files {
        write_in_turn(root, &format!("{CANVAS_DIR}/{stage}/pages/{dir}/{name}"), text.as_bytes(), limits::FILE_BYTES)?;
    }
    let gone = || WriteError::unsafe_path("the canvas folder is not there");
    let dir = canvas_dir(root)?.ok_or_else(gone)?;
    let staged: Dir = dir.child(stage, BLOCKED)?.ok_or_else(gone)?;
    let new_pages = staged.kind("pages")?.is_some();
    let old = dir.kind("pages")?;
    if old.is_some_and(|k| k != Kind::Dir) {
        return Err(WriteError::unsafe_path("A file is in the way of the pages folder"));
    }
    let mut removed = 0;
    if replace {
        let mut had = Vec::new();
        if old.is_some()
            && let Some(pages) = dir.child("pages", BLOCKED)?
        {
            pages.walk("", &mut had, 0);
        }
        let kept: HashSet<String> = files.iter().map(|(d, n, _)| format!("{d}/{n}")).collect();
        if old.is_some() {
            dir.rename("pages", &staged, "old-pages")?;
        }
        let swapped = if new_pages { Ok(()) } else { staged.make("pages", BLOCKED).map(drop) };
        if let Err(e) = swapped.and_then(|()| staged.rename("pages", &dir, "pages")) {
            if old.is_some() {
                let _ = staged.rename("old-pages", &dir, "pages");
            }
            return Err(e);
        }
        removed = had.iter().filter(|f| f.ends_with(".jsonl") && !kept.contains(*f)).count();
    } else if !files.is_empty() {
        // merge: new files over old ones, old boards that the file does not have stay
        let blocked = "A file is in the way of the pages folder";
        let pages = dir.make("pages", blocked)?;
        let from = staged.child("pages", BLOCKED)?.ok_or_else(gone)?;
        // looked at before anything is moved: all or nothing
        for (page, name, _) in files {
            let suffix = format!(".{}.jsonl", id_of_file(name));
            if let Some(target) = descend(&pages, &[page])? {
                target.names().iter().filter(|n| n.ends_with(&suffix)).try_for_each(|n| keep_unread(&target, n))?;
            }
        }
        for (name, _) in meta {
            keep_unread(&dir, name)?;
        }
        for (page, name, _) in files {
            let target = pages.make(page, blocked)?;
            let suffix = format!(".{}.jsonl", id_of_file(name));
            for stale in target.names() {
                if stale.ends_with(&suffix) && stale != *name {
                    let _ = target.remove(&stale);
                }
            }
            from.child(page, BLOCKED)?.ok_or_else(gone)?.rename(name, &target, name)?;
        }
    }
    for (name, _) in meta {
        staged.rename(name, &dir, name)?;
        note_written(root, &format!("{CANVAS_DIR}/{name}"));
    }
    // moved out of the stage, where they were noted under other names
    for (page, name, _) in files {
        note_written(root, &format!("{CANVAS_DIR}/pages/{page}/{name}"));
    }
    Ok(removed)
}
