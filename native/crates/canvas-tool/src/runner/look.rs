//! The looking actions: `check`, `shot` (with the sheet of the UI kit after it) and `critic`.
use super::edit::str_of;
use super::read::{has_ref, shot_scale, shot_themes, wants_sheet};
use super::{Fail, Mark, Runner, issue_view, sha1_8};
use crate::critic::{PromptInput, critic_prompt, critic_rubric, parse_critic};
use crate::render::{Measure, SheetItem, contact_sheet, first_screen, markable, with_marks};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use gora_canvas::format::slug_of;
use gora_canvas::plan::pair_of;
use gora_canvas::qa::{nodes_rev, qa_rev};
use gora_canvas::render::{DocRef, Library};
use gora_canvas::review::{CheckInput, Issue, PageBoard, Severity, apply_safe_fixes, check_board, lint_page};
use gora_canvas::uikit::is_ui_kit_board;
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::{Board, Field, NodeType, js};
use gora_design::store::read_design_model;
use gora_jsval::js_take;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::PathBuf;
use std::sync::Arc;

struct Checked {
    board: Arc<Board>,
    id: String,
    measured: Option<Arc<Measure>>,
    issues: Vec<Issue>,
    fixed: Vec<String>,
    note: Option<String>,
}

fn rank(s: Severity) -> usize {
    match s {
        Severity::Error => 0,
        Severity::Warn => 1,
        Severity::Hint => 2,
    }
}

fn status_label(board: &Board) -> String {
    board.header.status.map(|s| format!(" · {}", s.as_str())).unwrap_or_default()
}

fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?.write_all(bytes)
}

impl Runner<'_> {
    fn can_record(&self) -> bool {
        self.args.get("dry") != Some(&Value::Bool(true)) && !(self.task && self.own_folder_missing())
    }

    /// The cheap and the layout checks of one board as this call sees it.
    fn issues_of(&mut self, board: &Board, measured: Option<&Measure>) -> Vec<Issue> {
        let fonts = self.project_fonts();
        let library = Library::new(&self.work.doc.boards);
        let mut input = CheckInput::new(board, DocRef { boards: &self.work.doc.boards, variables: &self.work.doc.variables });
        input.library = Some(&library);
        input.fonts = &fonts.families;
        input.boxes = measured.map(|m| &m.boxes);
        input.text = measured.map(|m| &m.text);
        check_board(&input)
    }

    /// In a tool a long side list may be the work itself: the load rules only warn there.
    fn weigh(&self, mut issues: Vec<Issue>) -> Vec<Issue> {
        if matches!(&self.plan, Some(p) if p.kind.as_str() == "tool") {
            for i in &mut issues {
                if matches!(i.rule.as_str(), "menu-load" | "filter-load") {
                    i.severity = Severity::Warn;
                }
            }
        }
        issues
    }

    pub(super) fn check(&mut self, c: &Map<String, Value>) {
        let boards = self.boards_for(c, 40);
        if boards.is_empty() && self.problems.is_empty() {
            self.reads.insert("checks".into(), Value::Array(Vec::new()));
            return;
        }
        let mut done: Vec<Checked> = Vec::new();
        for first in boards {
            let mut board = first.clone();
            let mut note = None;
            let mut measured = self.measure(&board, None, None).unwrap_or_else(|e| {
                note = Some(e);
                None
            });
            let found = self.issues_of(&board, measured.as_deref());
            let mut issues = self.weigh(found);
            let mut fixed = Vec::new();
            if str_of(c, "fix") == Some("safe") {
                let mut next = Board::clone(&board);
                let applied = apply_safe_fixes(&mut next, &issues);
                if !applied.is_empty() {
                    for f in &applied {
                        let Some(fix) = &f.fix else { continue };
                        fixed.push(format!("{} {}: {}", f.id, f.rule.as_str(), fix.note));
                        let fields: Vec<Field> = fix.patch.keys().filter_map(|k| Field::from_name(k)).collect();
                        if let (Some(before), Some(after)) = (board.nodes.iter().find(|n| n.id == f.id), next.nodes.iter().find(|n| n.id == f.id)) {
                            self.note_fields(before, after, &fields);
                        }
                    }
                    board = Arc::new(next);
                    self.work.replace(Board::clone(&board));
                    if let Some(stored) = self.work.board(&board.header.id) {
                        board = stored.clone();
                    }
                    // pictures already taken of boards that use this component are stale
                    if board.nodes.iter().any(|n| n.node_type == NodeType::Component) {
                        self.drawn.clear();
                    }
                    if let Ok(again) = self.measure(&board, None, None) {
                        measured = again;
                    }
                    let found = self.issues_of(&board, measured.as_deref());
                    issues = self.weigh(found);
                }
            }
            done.push(Checked { id: first.header.id.clone(), board, measured, issues, fixed, note });
        }
        // the boards of one page side by side: the same bar in the same place, the same group of buttons built alike
        let pages: Vec<PageBoard<'_>> = done.iter().filter_map(|d| d.measured.as_ref().map(|m| PageBoard { board: &d.board, boxes: Some(&m.boxes) })).collect();
        let measured = pages.len();
        let found = if measured >= 2 { lint_page(&pages) } else { Vec::new() };
        let page_issues = found.len();
        for pi in found {
            if let Some(d) = done.iter_mut().find(|d| d.board.header.id == pi.board) {
                d.issues.push(pi.issue);
            }
        }
        for d in done {
            let mut counts = [0usize; 3];
            for i in &d.issues {
                counts[rank(i.severity)] += 1;
            }
            let mut sorted: Vec<&Issue> = d.issues.iter().collect();
            sorted.sort_by_key(|i| rank(i.severity));
            let mut entry = Map::new();
            entry.insert("board".into(), d.id.into());
            entry.insert("name".into(), d.board.header.name.clone().into());
            entry.insert("error".into(), counts[0].into());
            entry.insert("warn".into(), counts[1].into());
            entry.insert("hint".into(), counts[2].into());
            if !d.fixed.is_empty() {
                entry.insert("fixed".into(), d.fixed.into());
            }
            entry.insert("issues".into(), Value::Array(sorted.iter().take(40).map(|i| issue_view(i)).collect()));
            if sorted.len() > 40 {
                entry.insert("more".into(), (sorted.len() - 40).into());
            }
            let layout = match (&d.measured, d.note.as_deref().filter(|n| !n.is_empty())) {
                (Some(_), _) => "measured".to_string(),
                (None, Some(note)) => format!("not measured: {note}"),
                (None, None) => "not measured".to_string(),
            };
            entry.insert("layout".into(), layout.into());
            if counts[0] + counts[1] == 0 {
                entry.insert("clean".into(), true.into());
            }
            if self.can_record() {
                let mark = Mark::Check { errors: counts[0] as f64, warns: counts[1] as f64, measured: d.measured.is_some() };
                let recorded = self.record(&d.board, mark);
                let reasons = self.gate(&recorded);
                let review = if reasons.is_empty() { "ready: set {board, status:review} is allowed".to_string() } else { format!("not yet: {}", reasons.join("; ")) };
                entry.insert("review".into(), review.into());
            }
            self.checks.push(Value::Object(entry));
        }
        if measured >= 2 {
            self.reads.insert("pageChecked".into(), json!({ "boards": measured, "pageIssues": page_issues }));
        }
    }

    fn shot_dir(&self) -> PathBuf {
        self.host.shots_dir(&self.info.root).unwrap_or_else(|| self.info.root.join(".gora").join("design").join("canvas-shots"))
    }

    /// A picture file of the project folder; older pictures of the same board and theme are removed so the folder does not grow.
    fn write_shot(&self, stem: &str, theme: CanvasTheme, tag: &str, png: &[u8]) -> Result<String, Fail> {
        let dir = self.shot_dir();
        let io = |e: std::io::Error| Fail::from(e.to_string());
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir).map_err(io)?;
        let _ = write_private(&dir.join(".gitignore"), b"*\n");
        let name = format!("{stem}-{tag}-{}.png", theme.as_str());
        let file = dir.join(&name);
        write_private(&file, png).map_err(io)?;
        // the folder is only a convenience: what cannot be removed stays
        if let Ok(entries) = std::fs::read_dir(&dir) {
            let (head, tail) = (format!("{stem}-"), format!("-{}.png", theme.as_str()));
            for entry in entries.flatten() {
                let other = entry.file_name();
                let other = other.to_string_lossy();
                if other.starts_with(&head) && other.ends_with(&tail) && other != name {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
        Ok(file.to_string_lossy().into_owned())
    }

    pub(super) fn shot(&mut self, c: &Map<String, Value>) -> Result<(), Fail> {
        const NO_BROWSER: &str = "shot: no headless browser here, so no picture";
        const INSTEAD: &str = "get {board, format:map} lists the nodes with their boxes instead";
        let referred = has_ref(c);
        let sheet = wants_sheet(c);
        let boards = if referred {
            self.boards_for(c, 1)
        } else {
            let mut all = self.work.user_boards();
            all.truncate(24);
            all
        };
        if boards.is_empty() && self.problems.is_empty() {
            self.err("shot: there is no board to draw yet");
            return Ok(());
        }
        let themes = shot_themes(c);
        let scale = shot_scale(c);
        for &theme in &themes {
            if sheet && boards.len() > 1 {
                let mut items = Vec::new();
                let mut used: Vec<&Arc<Board>> = Vec::new();
                for board in &boards {
                    match self.measure(board, Some(theme), Some(1.0)) {
                        Err(e) => self.err(format!("shot {}: {e}", board.header.name)),
                        Ok(None) => {
                            self.err_hint(NO_BROWSER, INSTEAD);
                            return Ok(());
                        }
                        Ok(Some(measure)) => {
                            items.push(SheetItem { measure, label: format!("{}{}", board.header.name, status_label(board)) });
                            used.push(board);
                        }
                    }
                }
                if items.is_empty() {
                    continue;
                }
                let picture = contact_sheet(self.host, &items, theme)?;
                let tag = sha1_8(&used.iter().map(|b| format!("{}:{}", b.header.id, qa_rev(b))).collect::<Vec<_>>().join(","));
                let path = self.write_shot("sheet", theme, &tag, &picture.png)?;
                let ids: Vec<&str> = used.iter().map(|b| b.header.id.as_str()).collect();
                let entry = json!({ "sheet": true, "boards": ids, "path": path, "size": format!("{}x{}", picture.width, picture.height), "theme": theme.as_str(), "scale": 1 });
                self.shots.push(entry);
                if self.can_record() {
                    for b in used {
                        self.record(b, Mark::Shot { theme, scale: 1.0 });
                    }
                }
                continue;
            }
            for board in &boards {
                let measure = match self.measure(board, Some(theme), Some(scale)) {
                    Err(e) => {
                        self.err(format!("shot {}: {e}", board.header.name));
                        continue;
                    }
                    Ok(None) => {
                        self.err_hint(NO_BROWSER, INSTEAD);
                        continue;
                    }
                    Ok(Some(m)) => m,
                };
                let mut marked = None;
                let mut marks: Vec<Value> = Vec::new();
                if c.get("marks") == Some(&Value::Bool(true)) {
                    let picked = markable(board, &measure.boxes);
                    let places: Vec<_> = picked.iter().filter_map(|n| measure.boxes.get(&n.id).copied()).collect();
                    let lookup = self.work.lookup();
                    for (i, n) in picked.iter().enumerate() {
                        let label = match n.node_type {
                            NodeType::Text => gora_canvas::json::stringify(&Value::from(js_take(n.characters.as_deref().unwrap_or(""), 30))),
                            NodeType::Instance => {
                                use gora_canvas::kit::CompNames;
                                format!("comp {}", lookup.name_of(n.component_id.as_deref().unwrap_or("")).unwrap_or_default())
                            }
                            _ => {
                                let gora = n.gora.as_ref();
                                gora.and_then(|g| g.role.clone()).or_else(|| gora.and_then(|g| g.icon.clone())).unwrap_or_else(|| n.name.clone())
                            }
                        };
                        marks.push(json!({ "n": i + 1, "id": n.id, "label": label }));
                    }
                    if !places.is_empty() {
                        marked = self.measure(&with_marks(board, &places), Some(theme), Some(scale))?;
                    }
                }
                let png = &marked.as_ref().unwrap_or(&measure).png;
                let id: String = board.header.id.chars().filter(char::is_ascii_alphanumeric).collect();
                let tag = format!("{}{}", qa_rev(board), if marks.is_empty() { "" } else { "-marks" });
                let path = self.write_shot(&format!("{}-{id}", slug_of(&board.header.name)), theme, &tag, png)?;
                let mut entry = Map::new();
                entry.insert("board".into(), board.header.id.clone().into());
                entry.insert("name".into(), board.header.name.clone().into());
                entry.insert("path".into(), path.into());
                entry.insert("size".into(), format!("{}x{}", measure.width, measure.height).into());
                entry.insert("theme".into(), theme.as_str().into());
                entry.insert("scale".into(), scale.into());
                if !marks.is_empty() {
                    entry.insert("marks".into(), marks.into());
                }
                self.shots.push(Value::Object(entry));
                if self.can_record() {
                    self.record(board, Mark::Shot { theme, scale });
                }
            }
        }
        if referred
            && boards.len() == 1
            && is_ui_kit_board(&boards[0])
            && let Some(&theme) = themes.first()
        {
            self.kit_shown.push((boards[0].header.id.clone(), theme));
        }
        Ok(())
    }

    /// An element is judged beside its family: the UI kit in one picture, once per call however many elements it drew.
    pub(super) fn kit_sheet(&mut self) {
        let Some(&(_, theme)) = self.kit_shown.first() else { return };
        let asked: HashSet<&str> = self.kit_shown.iter().map(|k| k.0.as_str()).collect();
        let (mut shown, others): (Vec<_>, Vec<_>) = self.work.user_boards().into_iter().filter(|b| is_ui_kit_board(b)).partition(|b| asked.contains(b.header.id.as_str()));
        shown.extend(others);
        if shown.len() < 2 {
            return;
        }
        shown.truncate(12);
        if let Err(e) = self.draw_kit(&shown, theme) {
            self.warn(format!("the UI kit beside it could not be drawn: {}", e.message));
        }
    }

    fn draw_kit(&mut self, shown: &[Arc<Board>], theme: CanvasTheme) -> Result<(), Fail> {
        let mut items = Vec::new();
        for b in shown {
            if let Some(measure) = self.measure(b, Some(theme), Some(1.0))? {
                items.push(SheetItem { measure, label: b.header.name.clone() });
            }
        }
        if items.len() < 2 {
            return Ok(());
        }
        let picture = contact_sheet(self.host, &items, theme)?;
        let tag = sha1_8(&shown.iter().map(|b| format!("{}:{}", b.header.id, nodes_rev(b.nodes.iter()))).collect::<Vec<_>>().join(","));
        let path = self.write_shot("ui-kit", theme, &tag, &picture.png)?;
        self.shots.push(json!({ "kit": true, "note": "the elements of this call first, beside the rest of the UI kit: one family?", "path": path, "size": format!("{}x{}", picture.width, picture.height), "theme": theme.as_str(), "scale": 1 }));
        Ok(())
    }

    fn brand_text(&self) -> String {
        let Some(model) = self.info.root.to_str().and_then(|r| read_design_model(r).ok()) else { return String::new() };
        let Some(brand) = &model.brand else { return String::new() };
        let array = |k: &str| brand.get(k).and_then(Value::as_array);
        let rules = array("directionRules").map(|a| a.iter().map(js::string).collect::<Vec<_>>().join(" ")).unwrap_or_default();
        let list = |k: &str| {
            array(k)
                .map(|a| {
                    a.iter()
                        .map(|x| x.as_str().map_or_else(|| x.get("text").filter(|t| !t.is_null()).map(js::string).unwrap_or_default(), str::to_string))
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join("; ")
                })
                .unwrap_or_default()
        };
        let (banned, own) = (list("prohibitions"), list("rules"));
        // the prohibitions first: a long brand is cut from the end
        let mut parts = Vec::new();
        if !banned.is_empty() {
            parts.push(format!("FORBIDDEN by the brand (a board that does any of these has a blocker): {banned}."));
        }
        if !own.is_empty() {
            parts.push(format!("Rules of the brand: {own}."));
        }
        parts.extend(["essence", "summary", "mood"].iter().filter_map(|k| brand.get(*k).and_then(Value::as_str)).map(str::to_string));
        parts.push(rules);
        parts.retain(|p| !p.is_empty());
        parts.join(" ")
    }

    pub(super) fn critic(&mut self, c: &Map<String, Value>) {
        let referred = has_ref(c);
        let asked = if referred {
            self.boards_for(c, 1)
        } else {
            let mut all = self.work.user_boards();
            all.truncate(24);
            all
        };
        let Some(one) = asked.first().cloned() else {
            if self.problems.is_empty() {
                self.err("critic: there is no board to look at yet");
            }
            return;
        };
        // an element is judged with its whole kit, a screen with its other size
        let kit = referred && is_ui_kit_board(&one);
        let users = self.work.user_boards();
        let pair = if referred && !kit { pair_of(&one, users.iter().map(|b| b.as_ref())).and_then(|p| users.iter().find(|b| std::ptr::eq(b.as_ref(), p))).cloned() } else { None };
        let boards: Vec<Arc<Board>> = if kit {
            std::iter::once(one.clone()).chain(users.iter().filter(|b| !Arc::ptr_eq(b, &one) && is_ui_kit_board(b)).cloned()).take(12).collect()
        } else {
            match pair {
                Some(pair) => vec![one.clone(), pair],
                None => asked,
            }
        };
        let mut images: Vec<String> = Vec::new();
        let mut pictures: Vec<String> = Vec::new();
        for theme in [CanvasTheme::Light, CanvasTheme::Dark] {
            let t = theme.as_str();
            let mut items = Vec::new();
            for board in &boards {
                let scale = if boards.len() == 1 && board.nodes.first().and_then(|n| n.h).unwrap_or(0.0) <= 3600.0 { 2.0 } else { 1.0 };
                match self.measure(board, Some(theme), Some(scale)) {
                    Err(e) => return self.err(format!("critic {}: {e}", board.header.name)),
                    Ok(None) => return self.err("critic: no headless browser here, so there is nothing to show the reviewer"),
                    Ok(Some(measure)) => items.push(SheetItem { measure, label: format!("{} #{}{}", board.header.name, board.header.id, status_label(board)) }),
                }
            }
            let mut show = |png: &[u8], what: String| {
                images.push(STANDARD.encode(png));
                pictures.push(what);
            };
            if referred && !kit {
                // what a person sees before the first scroll comes alone: that is where they decide to stay
                if theme == CanvasTheme::Light {
                    for it in &items {
                        if let Some(top) = first_screen(&it.measure) {
                            show(&top, format!("{}: the first screen without scrolling", it.label));
                        }
                    }
                }
                for it in &items {
                    show(&it.measure.png, format!("{}, {t} theme", it.label));
                }
                continue;
            }
            let sheet = match items.as_slice() {
                [_] => None,
                _ => match contact_sheet(self.host, &items, theme) {
                    Ok(p) => Some(p.png),
                    Err(e) => return self.err(e),
                },
            };
            let Some(first) = items.first() else { continue };
            if kit && items.len() > 1 {
                show(&first.measure.png, format!("{} alone, {t} theme", first.label));
            }
            match &sheet {
                None => show(&first.measure.png, format!("{}, {t} theme", first.label)),
                Some(png) => show(png, format!("{}, {t} theme", if kit { "the whole UI kit" } else { "all boards" })),
            }
        }
        let mut lint: Vec<String> = Vec::new();
        for b in boards.iter().take(12) {
            // without boxes when the board cannot be measured
            let measured = self.measure(b, None, None).ok().flatten();
            let issues = self.issues_of(b, measured.as_deref());
            lint.extend(issues.iter().filter(|i| i.severity != Severity::Hint).take(6).map(|i| format!("{} #{} {}: {}", b.header.id, i.id, i.rule.as_str(), js_take(&i.message, 140))));
        }
        let brand = self.brand_text();
        let brief = str_of(c, "brief").or_else(|| str_of(c, "props")).unwrap_or("");
        let system = critic_rubric(&boards);
        let user = critic_prompt(&PromptInput { boards: &boards, plan: self.plan.as_ref(), brand: &brand, pictures: &pictures, brief, lint: &lint });
        let answer = match self.host.critic(&system, &user, &images) {
            Ok(answer) => answer,
            Err(e) => return self.err_hint(format!("critic: no reviewer with eyes answered ({e})"), "the layout check and the pictures still stand; look at the pictures yourself"),
        };
        let ids: Vec<&str> = boards.iter().map(|b| b.header.id.as_str()).collect();
        let parsed = parse_critic(&answer, &ids);
        let raw = parsed.raw.as_deref().filter(|r| !r.is_empty());
        let mut per = Vec::new();
        for b in &boards {
            let mine: Vec<_> = parsed.findings.iter().filter(|f| f.board.as_ref().is_none_or(|id| *id == b.header.id)).collect();
            let blockers = mine.iter().filter(|f| f.severity == "blocker").count();
            let majors = mine.iter().filter(|f| f.severity == "major").count();
            if self.can_record() && raw.is_none() {
                let mut summary = mine.iter().filter(|f| f.severity != "minor").take(6).map(|f| f.what.as_str()).collect::<Vec<_>>().join("; ");
                if summary.is_empty() {
                    summary = parsed.summary.clone();
                }
                self.record(b, Mark::Critic { blockers: blockers as f64, majors: majors as f64, summary });
            }
            per.push(json!({ "board": b.header.id, "name": b.header.name, "blockers": blockers, "majors": majors, "minors": mine.len() - blockers - majors }));
        }
        let findings: Vec<Value> = parsed.findings.iter().take(40).map(|f| json!({ "board": f.board, "severity": f.severity, "what": f.what, "fix": f.fix })).collect();
        let mut out = Map::new();
        out.insert("summary".into(), parsed.summary.clone().into());
        out.insert("boards".into(), per.into());
        out.insert("findings".into(), findings.into());
        if let Some(raw) = raw {
            out.insert("note".into(), "the answer was not the expected JSON, shown as text".into());
            out.insert("raw".into(), js_take(raw, 3000).into());
        }
        self.reads.insert("critic".into(), Value::Object(out));
    }
}
