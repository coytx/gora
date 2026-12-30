//! What `plan_build` and the closing gate know about the code of a screen: the generated view of its frames, the outline, the
//! bindings, the frame pictures, and the last acceptance.
use crate::CodegenError;
use crate::fonts::{decode_base64, project_fonts};
use crate::generate::{CodegenOptions, MediaFile, RouteOf, generate};
use crate::outline::outline_of;
use crate::write::{normalize, read_json, read_manifest, write_generated};
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::render::{DocRef, Library};
use gora_canvas::{Board, BoardStatus, CanvasDocument, NodeType, js};
use indexmap::{IndexMap, IndexSet};
use serde_json::Value;
use std::path::Path;

pub const ACCEPTANCE_PATH: &str = ".gora/design/codegen/acceptance.json";
const FRAME_DIR: &str = ".gora/design/codegen/frames";

/// What the picture of a frame is taken from (`canvas-png.ts: renderBoardPng`).
pub struct FrameRender<'a> {
    pub board: &'a Board,
    pub doc: DocRef<'a>,
    /// `media/...` refs to data: URLs.
    pub media: &'a IndexMap<String, String>,
    pub fonts: &'a [String],
    pub extra_font_css: &'a str,
}

/// The headless browser of the host.
pub trait FrameRenderer {
    fn render_board_png(&self, frame: &FrameRender<'_>) -> Result<Vec<u8>, String>;
}

pub struct FrameView {
    pub board: String,
    pub dev: String,
    pub export: String,
    pub width: f64,
    pub height: f64,
    pub outline: String,
    pub png_path: Option<String>,
}

pub struct CodegenFacts {
    /// Changes when any frame of the screen or the generator does (goes into the task key).
    pub hash: String,
    pub view_path: String,
    pub container_path: String,
    pub views: Vec<FrameView>,
    pub bindings: Vec<String>,
    /// The text the brief shows as data (outline and bindings).
    pub text: String,
}

/// How much of a screen's mockup the owner approved: only approved frames are built.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MockupApproval {
    Approved,
    Partial,
    Unapproved,
}

impl MockupApproval {
    pub const fn as_str(self) -> &'static str {
        match self {
            MockupApproval::Approved => "approved",
            MockupApproval::Partial => "partial",
            MockupApproval::Unapproved => "unapproved",
        }
    }
}

#[derive(Default)]
pub struct CodegenRun {
    pub facts: IndexMap<String, CodegenFacts>,
    pub written: Vec<String>,
    /// Generated files that were left alone because someone else's text is in them.
    pub conflicts: Vec<String>,
    pub warnings: Vec<String>,
    /// By screen key, for the screens that have frames.
    pub mockups: IndexMap<String, MockupApproval>,
}

#[derive(Default)]
pub struct FactsOptions<'a> {
    /// Write the generated files and the frame pictures into the project.
    pub write: bool,
    pub route_of: Option<&'a RouteOf<'a>>,
    /// `None` when there is no browser: no pictures.
    pub renderer: Option<&'a dyn FrameRenderer>,
}

fn is_component_board(b: &Board) -> bool {
    b.nodes.first().is_some_and(|n| matches!(n.node_type, NodeType::Component | NodeType::ComponentSet))
}

/// `^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,(.+)$`
fn media_file(url: &str) -> Option<MediaFile> {
    let (kind, data) = url.strip_prefix("data:image/")?.split_once(";base64,")?;
    let ext = match kind {
        "jpeg" => "jpg",
        "svg+xml" => "svg",
        "png" | "webp" | "gif" => kind,
        _ => return None,
    };
    (!data.is_empty() && !data.contains(['\n', '\r'])).then(|| MediaFile { bytes: decode_base64(data), ext: ext.to_string() })
}

/// Where the picture of a frame goes. The device key comes from a board file: it must not name another folder.
fn frame_file(screen_key: &str, dev: &str) -> String {
    let mut name = String::with_capacity(dev.len());
    let mut dash = false;
    // `dev.replace(/[\\/\0]+/g, "-")`
    for c in dev.chars() {
        let cut = matches!(c, '\\' | '/' | '\0');
        if !cut {
            name.push(c);
        } else if !dash {
            name.push('-');
        }
        dash = cut;
    }
    format!("{FRAME_DIR}/{}-{name}.png", frame_file_stem(screen_key))
}

/// `key.replace(/[^a-z0-9.]+/gi, "-").replace(/^screen-/, "")`
fn frame_file_stem(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    let mut dash = false;
    for c in key.chars() {
        if c.is_ascii_alphanumeric() || c == '.' {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    match out.strip_prefix("screen-") {
        Some(rest) => rest.to_string(),
        None => out,
    }
}

fn write_picture(root: &Path, rel: &str, png: &[u8]) -> std::io::Result<()> {
    let file = normalize(&root.join(rel));
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(file, png)
}

/// The facts of every screen that has frames in the canvas.
pub fn codegen_facts_for(store: &CanvasStore, root: &Path, screens: &[String], options: &FactsOptions<'_>) -> Result<CodegenRun, CodegenError> {
    let mut run = CodegenRun::default();
    let Ok(loaded) = store.read_canvas(root) else { return Ok(run) };
    if loaded.doc.boards.is_empty() {
        return Ok(run);
    }
    // code is made from what the owner approved: a frame still in draft is not built (components come along)
    let approved = |b: &Board| b.header.status == Some(BoardStatus::Approved);
    let mut counts: IndexMap<&str, (usize, usize)> = IndexMap::new();
    for b in loaded.doc.boards.iter().filter(|b| !is_component_board(b)) {
        if let Some(screen) = b.header.screen.as_deref() {
            let c = counts.entry(screen).or_default();
            c.0 += 1;
            c.1 += usize::from(approved(b));
        }
    }
    for key in screens {
        if let Some(&(frames, ok)) = counts.get(key.as_str()) {
            let state = if ok == frames {
                MockupApproval::Approved
            } else if ok > 0 {
                MockupApproval::Partial
            } else {
                MockupApproval::Unapproved
            };
            run.mockups.insert(key.clone(), state);
        }
    }
    let doc = CanvasDocument {
        index: loaded.doc.index.clone(),
        boards: loaded.doc.boards.iter().filter(|b| approved(b) || is_component_board(b)).cloned().collect(),
        variables: loaded.doc.variables.clone(),
        components: loaded.doc.components.clone(),
        styles: loaded.doc.styles.clone(),
    };
    let present: IndexSet<&str> = doc.boards.iter().filter_map(|b| b.header.screen.as_deref()).collect();
    let linked: Vec<String> = screens.iter().filter(|k| present.contains(k.as_str())).cloned().collect();
    if linked.is_empty() {
        return Ok(run);
    }
    let media = store.media_of_boards(root, &doc.boards).unwrap_or_default();
    let bytes = |src: &str| media.get(src).and_then(|u| media_file(u));
    // the brand's downloaded fonts: the mockups are drawn in them, so the code and the frame pictures must be too
    let fonts = project_fonts(root);
    let result = generate(&doc, &CodegenOptions { only: &linked, media: Some(&bytes), route_of: options.route_of, fonts: Some(&fonts), ..CodegenOptions::default() })?;
    if options.write {
        let report = write_generated(root, &result, false)?;
        run.written.extend(report.written);
        run.conflicts.extend(report.conflicts);
    }
    let by_id: IndexMap<&str, &Board> = doc.boards.iter().rev().map(|b| (b.header.id.as_str(), b.as_ref())).collect();
    let library = Library::new(&doc.boards);
    let doc_ref = DocRef { boards: &doc.boards, variables: &doc.variables };
    for s in result.screens() {
        let mut views = Vec::new();
        for v in &s.views {
            let Some(&board) = by_id.get(v.board.as_str()) else { continue };
            let mut png_path = None;
            if options.write
                && let Some(renderer) = options.renderer
            {
                let rel = frame_file(&s.key, &v.dev);
                let png = renderer.render_board_png(&FrameRender { board, doc: doc_ref, media: &media, fonts: &fonts.families, extra_font_css: &fonts.css });
                if png.is_ok_and(|png| write_picture(root, &rel, &png).is_ok()) {
                    run.written.push(rel.clone());
                    png_path = Some(rel);
                }
            }
            let outline = outline_of(board, doc_ref, 60, Some(&library))?;
            views.push(FrameView { board: v.board.clone(), dev: v.dev.clone(), export: v.export_name.clone(), width: v.width, height: v.height, outline, png_path });
        }
        let number = |n: f64| gora_canvas::write::to_json(&n);
        let exports = s.views.iter().map(|v| v.export_name.as_str()).collect::<Vec<_>>().join(", ");
        let mut text = vec![format!("Generated view: {} (exports {exports}); container to write: {}.", s.view_path, s.container_path)];
        text.extend(views.iter().map(|v| {
            let picture = v.png_path.as_ref().map_or_else(String::new, |p| format!(", picture {p}"));
            format!("Frame {} ({}x{}){picture}, outline:\n{}", v.dev, number(v.width), number(v.height), v.outline)
        }));
        text.push(if s.bindings.is_empty() { "Bindings: none".to_string() } else { format!("Bindings:\n{}", s.bindings.join("\n")) });
        let facts = CodegenFacts { hash: s.hash.clone(), view_path: s.view_path.clone(), container_path: s.container_path.clone(), views, bindings: s.bindings.clone(), text: text.join("\n") };
        run.facts.insert(s.key.clone(), facts);
    }
    run.warnings = result.manifest.warnings;
    Ok(run)
}

/// A finding of the closing gate (`DesignFinding`, always blocking).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesignFinding {
    pub rule: &'static str,
    pub severity: &'static str,
    pub location: String,
    pub message: String,
    pub fix: &'static str,
}

fn screen_of<'v>(report: &'v Value, key: &str) -> Result<Option<&'v Value>, CodegenError> {
    let list = report.get("screens").and_then(Value::as_array).ok_or(CodegenError::Malformed("the acceptance report or manifest"))?;
    Ok(list.iter().find(|s| s.get("key").and_then(Value::as_str) == Some(key)))
}

fn frame_detail(f: &Value) -> Option<String> {
    let number = |v: Option<&Value>| v.and_then(Value::as_f64).unwrap_or(f64::NAN);
    let text = |v: Option<&Value>| v.map_or_else(|| "undefined".to_string(), js::string);
    let limits = f.get("thresholds")?;
    let over = f.get("boxesOver")?.as_array()?;
    let mut out = format!(
        "{}: {}% pixels differ (limit {}%)",
        text(f.get("dev")),
        js::to_fixed(number(f.get("pixelRatio")) * 100.0, 2),
        js::to_fixed(number(limits.get("pixelRatio")) * 100.0, 1)
    );
    if let Some(worst) = over.first() {
        out.push_str(&format!(", {} boxes off by more than {}px, worst {} ({}px)", over.len(), text(limits.get("boxPx")), text(worst.get("id")), text(worst.get("px"))));
    }
    Some(out)
}

/// The red acceptance of the claimed screens, as blocking findings (the gate of `task_report`). Stale or missing reports block nothing.
pub fn codegen_acceptance_findings(root: &Path, claimed: &[String]) -> Result<Vec<DesignFinding>, CodegenError> {
    let report = read_json(&normalize(&std::path::absolute(root)?).join(ACCEPTANCE_PATH)).filter(js::truthy);
    let (Some(report), Some(manifest)) = (report, read_manifest(root).filter(js::truthy)) else { return Ok(Vec::new()) };
    let mut out = Vec::new();
    for key in claimed {
        let (Some(acceptance), Some(current)) = (screen_of(&report, key)?, screen_of(&manifest, key)?) else { continue };
        if acceptance.get("hash") != current.get("hash") || acceptance.get("pass").is_some_and(js::truthy) {
            continue;
        }
        let bad = CodegenError::Malformed("the acceptance report");
        let frames = acceptance.get("frames").and_then(Value::as_array).ok_or(bad)?;
        let detail: Option<Vec<String>> = frames.iter().filter(|f| !f.get("pass").is_some_and(js::truthy)).map(frame_detail).collect();
        let detail = detail.ok_or(CodegenError::Malformed("the acceptance report"))?.join("; ");
        out.push(DesignFinding {
            rule: "codegen.acceptance",
            severity: "block",
            location: key.clone(),
            message: format!("the built screen does not match its frame: {detail}"),
            fix: "do not edit Screen.view.tsx by hand: fix the container, or change the frame and generate again, then run the acceptance again",
        });
    }
    Ok(out)
}
