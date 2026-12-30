//! A design document with boards linked to screens in, the files of the app out. Nothing here reads or writes the disk (`write`).
//!
//! ```text
//! src/styles/tokens.css             Tailwind v4 `@theme` from the colour variables (+ `[data-theme="dark"]`)
//! src/components/<Name>.tsx         one per COMPONENT_SET: typed variant props, text props
//! src/screens/<app>/<slug>/Screen.view.tsx    markup of the screen's frames, one view per frame, switched by breakpoint
//! src/screens/<app>/<slug>/Screen.tsx         the container (hooks, navigation): written once, then owned by agents and people
//! src/screens/<app>/<slug>/Screen.fixtures.ts sample data the frames show
//! src/api/<resource>.ts             TanStack Query hooks of the endpoints the screens bind to
//! ```
mod manifest;
mod screen;

pub use manifest::{CodegenManifest, GeneratedScreen, GeneratedView, ManifestFile};

use crate::CodegenError;
use crate::bindings::{ActionUse, API_CLIENT, DataUse, api_file, flatten_binds, resource_of};
use crate::components::Registry;
use crate::emit::Ctx;
use crate::fonts::{ProjectFonts, font_files};
use crate::jsx::kebab;
use crate::tokens::build_tokens;
use gora_canvas::render::{DocRef, Library, RenderOptions, units};
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::{Board, CanvasDocument, NodeType, format::serialize_board, js, locale_compare};
use indexmap::{IndexMap, IndexSet};
use sha2::{Digest, Sha256};
use std::borrow::Borrow;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub const GENERATOR_VERSION: &str = "gora-codegen/1";
pub const MANIFEST_PATH: &str = ".gora/design/codegen/manifest.json";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Target {
    #[default]
    Next,
    Vite,
}

impl Target {
    pub const fn as_str(self) -> &'static str {
        match self {
            Target::Next => "next",
            Target::Vite => "vite",
        }
    }
}

/// The bytes of a `media/...` ref of the document.
#[derive(Clone, Debug)]
pub struct MediaFile {
    pub bytes: Vec<u8>,
    pub ext: String,
}

/// `media/...` ref to its bytes.
pub type MediaSource<'a> = dyn Fn(&str) -> Option<MediaFile> + 'a;
/// Screen key to its route.
pub type RouteOf<'a> = dyn Fn(&str) -> Option<String> + 'a;

#[derive(Default)]
pub struct CodegenOptions<'a> {
    pub target: Target,
    /// `data-gora-node` on every element (the acceptance build).
    pub node_ids: bool,
    /// The theme of the screen views; components are always drawn light.
    pub theme: Option<CanvasTheme>,
    /// `None` when the file is missing (a placeholder is drawn). Asked once per ref.
    pub media: Option<&'a MediaSource<'a>>,
    /// The project's downloaded fonts; the ones used go into the app.
    pub fonts: Option<&'a ProjectFonts>,
    /// The route of a screen key; [`default_route`] when not given.
    pub route_of: Option<&'a RouteOf<'a>>,
    /// Endpoints (`POST /api/orders`) the server plan has not built yet: their hooks carry `TODO(server)`.
    pub planned_endpoints: &'a [String],
    /// Only these screens (keys); empty is every screen the boards are linked to.
    pub only: &'a [String],
    /// Boards that are not linked to a screen become screens of their own `screen:web/<slug>`.
    pub include_free: bool,
    /// One responsive view was asked for: not implemented, reported, one view per frame is written.
    pub merge_responsive: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileKind {
    Tokens,
    Component,
    View,
    Container,
    Fixtures,
    Api,
    Support,
    Media,
    Manifest,
}

impl FileKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            FileKind::Tokens => "tokens",
            FileKind::Component => "component",
            FileKind::View => "view",
            FileKind::Container => "container",
            FileKind::Fixtures => "fixtures",
            FileKind::Api => "api",
            FileKind::Support => "support",
            FileKind::Media => "media",
            FileKind::Manifest => "manifest",
        }
    }
}

/// `Generated` is rewritten on every run; `Agent` is written once and then left alone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Owner {
    Generated,
    Agent,
}

impl Owner {
    pub const fn as_str(self) -> &'static str {
        match self {
            Owner::Generated => "generated",
            Owner::Agent => "agent",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Content {
    Text(String),
    Bytes(Vec<u8>),
}

impl Content {
    pub fn bytes(&self) -> &[u8] {
        match self {
            Content::Text(s) => s.as_bytes(),
            Content::Bytes(b) => b,
        }
    }

    /// The hash the manifest holds: a binary file is hashed as the Latin-1 reading of its bytes.
    pub fn sha256(&self) -> String {
        match self {
            Content::Text(s) => sha256_hex(s),
            Content::Bytes(b) => latin1_sha256(b),
        }
    }
}

#[derive(Clone, Debug)]
pub struct GeneratedFile {
    pub path: String,
    pub content: Content,
    pub kind: FileKind,
    pub owner: Owner,
    pub screen: Option<String>,
}

impl GeneratedFile {
    pub(crate) fn generated(path: String, content: String, kind: FileKind) -> Self {
        GeneratedFile { path, content: Content::Text(content), kind, owner: Owner::Generated, screen: None }
    }
}

pub struct GenerateResult {
    /// Sorted by path, the manifest last.
    pub files: Vec<GeneratedFile>,
    pub manifest: CodegenManifest,
}

impl GenerateResult {
    pub fn screens(&self) -> &[GeneratedScreen] {
        &self.manifest.screens
    }

    pub fn warnings(&self) -> &[String] {
        &self.manifest.warnings
    }
}

pub fn sha256_hex(s: &str) -> String {
    hex(&Sha256::digest(s.as_bytes()))
}

pub(crate) fn latin1_sha256(bytes: &[u8]) -> String {
    let mut hash = Sha256::new();
    let mut buf = Vec::with_capacity(8192);
    for chunk in bytes.chunks(4096) {
        buf.clear();
        for &b in chunk {
            if b < 0x80 {
                buf.push(b);
            } else {
                buf.extend([0xC0 | (b >> 6), 0x80 | (b & 0x3F)]);
            }
        }
        hash.update(&buf);
    }
    hex(&hash.finalize())
}

fn hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    bytes.iter().flat_map(|b| [HEX[usize::from(b >> 4)] as char, HEX[usize::from(b & 15)] as char]).collect()
}

pub fn frame_hash(board: &Board) -> String {
    let mut h = sha256_hex(&serialize_board(board));
    h.truncate(16);
    h
}

/// `screen:web/orders.list` to `("web", "orders.list")`.
pub fn split_screen_key(key: &str) -> (&str, &str) {
    let parts = key.strip_prefix("screen:").and_then(|r| r.split_once('/'));
    match parts {
        Some((app, slug)) if !app.is_empty() && !slug.is_empty() && !slug.contains(['\n', '\r', '\u{2028}', '\u{2029}']) => (app, slug),
        _ => ("web", key.strip_prefix("screen:").unwrap_or(key)),
    }
}

pub fn default_route(key: &str) -> String {
    let (_, slug) = split_screen_key(key);
    if slug == "home" || slug == "index" { "/".into() } else { format!("/{}", slug.split('.').map(kebab).collect::<Vec<_>>().join("/")) }
}

fn root_width(b: &Board) -> Option<f64> {
    b.nodes.first().and_then(|n| n.w)
}

pub(crate) fn dev_of(b: &Board) -> String {
    if let Some(dev) = &b.header.dev {
        return dev.clone();
    }
    let w = root_width(b);
    let (prefix, default) = if w.unwrap_or(0.0) <= 500.0 { ("m", 390.0) } else { ("web", 1200.0) };
    format!("{prefix}{}", gora_canvas::write::to_json(&js::round(w.unwrap_or(default))))
}

pub(crate) fn dev_rank(dev: &str) -> u8 {
    if dev.starts_with('m') {
        0
    } else if dev.starts_with('t') {
        1
    } else {
        2
    }
}

pub struct ScreenBoards<'d> {
    pub key: String,
    pub boards: Vec<&'d Board>,
}

/// The screens of a document: boards grouped by the screen they are linked to, frames of one screen ordered phone first.
pub fn screens_of<'d, B: Borrow<Board>>(boards: &'d [B], only: &[String], include_free: bool) -> Vec<ScreenBoards<'d>> {
    let mut groups: IndexMap<String, Vec<&'d Board>> = IndexMap::new();
    for b in boards.iter().map(Borrow::borrow) {
        let Some(root) = b.nodes.first() else { continue };
        if matches!(root.node_type, NodeType::ComponentSet | NodeType::Component) {
            continue;
        }
        let key = match b.header.screen.as_deref().filter(|s| !s.is_empty()) {
            Some(key) => key.to_string(),
            None if include_free => format!("screen:web/{}", kebab(&b.header.name)),
            None => continue,
        };
        groups.entry(key).or_default().push(b);
    }
    let wanted: HashSet<&str> = only.iter().map(String::as_str).collect();
    let mut out: Vec<ScreenBoards<'d>> = groups
        .into_iter()
        .filter(|(key, _)| wanted.is_empty() || wanted.contains(key.as_str()))
        .map(|(key, mut boards)| {
            boards.sort_by(|a, b| dev_rank(&dev_of(a)).cmp(&dev_rank(&dev_of(b))).then_with(|| locale_compare(&a.header.id, &b.header.id)));
            ScreenBoards { key, boards }
        })
        .collect();
    out.sort_by(|a, b| locale_compare(&a.key, &b.key));
    out
}

/// Variable names the boards reference (`$color/surface` as `color/surface`).
fn used_tokens(boards: &[Arc<Board>]) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut scan = |v: Option<&str>| {
        if let Some(name) = v.and_then(|v| v.strip_prefix('$')) {
            out.insert(name.to_string());
        }
    };
    for n in boards.iter().flat_map(|b| &b.nodes) {
        for p in n.fills.iter().flatten().chain(n.strokes.iter().flatten()) {
            scan(p.color.as_deref());
            for s in p.gradient_stops.iter().flatten() {
                scan(Some(&s.color));
            }
        }
        for e in n.effects.iter().flatten() {
            scan(e.color.as_deref());
        }
    }
    out
}

pub fn generate(doc: &CanvasDocument, options: &CodegenOptions<'_>) -> Result<GenerateResult, CodegenError> {
    let boards = flatten_binds(&doc.boards);
    let tokens = build_tokens(&doc.variables, Some(&used_tokens(&boards)));
    let media_files: RefCell<IndexMap<String, MediaFile>> = RefCell::default();
    let marker = |src: &str| -> Option<String> {
        if !media_files.borrow().contains_key(src) {
            let file = options.media?(src)?;
            media_files.borrow_mut().insert(src.to_string(), file);
        }
        Some(format!("gora:{src}"))
    };
    let library = Library::new(&boards);
    let doc_ref = DocRef { boards: &boards, variables: &doc.variables };
    let families: &[String] = options.fonts.map_or(&[], |f| &f.families);

    let mut board_screen: HashMap<String, String> = HashMap::new();
    for b in &boards {
        if let Some(screen) = b.header.screen.as_ref().filter(|s| !s.is_empty()) {
            board_screen.insert(b.header.id.clone(), screen.clone());
        }
    }
    for b in &boards {
        if let Some(root) = b.nodes.first() {
            board_screen.insert(root.id.clone(), b.header.screen.clone().unwrap_or_default());
        }
    }
    let fallback = |key: &str| Some(default_route(key));
    let route_of: &dyn Fn(&str) -> Option<String> = match options.route_of {
        Some(f) => f,
        None => &fallback,
    };
    let mut ctx = Ctx {
        tokens: &tokens.class_of,
        node_ids: options.node_ids,
        warnings: Vec::new(),
        fonts: IndexSet::new(),
        media: IndexSet::new(),
        route_of,
        board_screen: &board_screen,
    };
    let component_options = RenderOptions { media: Some(&marker), fonts: families, library: Some(&library), ..RenderOptions::default() };
    let registry = Registry::new(doc_ref, &component_options, &mut ctx.warnings)?;
    let render_options = RenderOptions { theme: options.theme.unwrap_or(CanvasTheme::Light), doc: Some(doc_ref), ..component_options };

    let mut files: Vec<GeneratedFile> = Vec::new();
    let mut screens = Vec::new();
    let mut reads: Vec<DataUse> = Vec::new();
    let mut actions: Vec<ActionUse> = Vec::new();
    for screen in screens_of(&boards, options.only, options.include_free) {
        let made = screen::screen(&screen, &mut ctx, &registry, &render_options, options)?;
        reads.extend(made.env.data.into_values());
        actions.extend(made.env.actions.into_values());
        files.extend(made.files);
        screens.push(made.screen);
    }

    // components are written after the screens (so every instance has been seen), whether or not they are used
    for (path, content) in registry.files(&mut ctx) {
        files.push(GeneratedFile::generated(path, content, FileKind::Component));
    }
    let media_files = media_files.into_inner();
    let mut public: HashSet<String> = files.iter().map(|f| f.path.clone()).collect();
    let used_first = ctx.media.iter().filter_map(|m| media_files.get_key_value(m));
    let unused = media_files.iter().filter(|(src, _)| !ctx.media.contains(*src));
    for (src, file) in used_first.chain(unused) {
        let path = format!("public/{src}");
        if public.insert(path.clone()) {
            files.push(GeneratedFile { path, content: Content::Bytes(file.bytes.clone()), kind: FileKind::Media, owner: Owner::Generated, screen: None });
        }
    }

    data_layer(&reads, &actions, options.planned_endpoints, &mut files);
    let faces = font_files(options.fonts.map_or("", |f| &f.css), &ctx.fonts);
    for (path, bytes) in faces.files {
        files.push(GeneratedFile { path, content: Content::Bytes(bytes), kind: FileKind::Media, owner: Owner::Generated, screen: None });
    }
    let css = if faces.css.is_empty() { tokens.css.clone() } else { format!("{}\n{}\n", tokens.css, faces.css) };
    files.push(GeneratedFile::generated("src/styles/tokens.css".into(), css, FileKind::Tokens));
    files.push(GeneratedFile::generated(
        "src/lib/cx.ts".into(),
        "// @gora-generated: joins class names\nexport const cx = (...parts: Array<string | false | null | undefined>): string => parts.filter(Boolean).join(\" \")\n".into(),
        FileKind::Support,
    ));
    let globals = "@import \"tailwindcss\";\n@import \"./tokens.css\";\n\n/* the project's own global styles go below: this file is yours */\n";
    files.push(GeneratedFile { owner: Owner::Agent, ..GeneratedFile::generated("src/styles/globals.css".into(), globals.into(), FileKind::Support) });
    // a half surrogate of the document is U+FFFD in the file, as when Node encodes the text
    for f in &mut files {
        if let Content::Text(s) = &mut f.content {
            *s = units::settle(std::mem::take(s));
        }
    }
    files.sort_by(|a, b| locale_compare(&a.path, &b.path));

    let mut fonts: Vec<String> = ctx.fonts.into_iter().collect();
    fonts.sort_by(|a, b| js::cmp_utf16(a, b));
    let warnings: IndexSet<String> = ctx.warnings.into_iter().collect();
    let manifest = CodegenManifest {
        generator: GENERATOR_VERSION,
        target: options.target,
        screens,
        files: files.iter().map(|f| ManifestFile { path: f.path.clone(), sha256: f.content.sha256(), kind: f.kind, owner: f.owner, screen: f.screen.clone() }).collect(),
        fonts,
        warnings: warnings.into_iter().collect(),
    };
    files.push(GeneratedFile::generated(MANIFEST_PATH.into(), manifest.to_json(), FileKind::Manifest));
    Ok(GenerateResult { files, manifest })
}

/// One file of hooks per resource: the reads and actions of every screen.
fn data_layer(reads: &[DataUse], actions: &[ActionUse], planned: &[String], files: &mut Vec<GeneratedFile>) {
    let mut by_resource: IndexMap<String, (Vec<&DataUse>, Vec<&ActionUse>)> = IndexMap::new();
    for r in reads {
        by_resource.entry(resource_of(&r.endpoint)).or_default().0.push(r);
    }
    let mut seen: HashSet<(String, &str)> = HashSet::new();
    for a in actions {
        let resource = resource_of(&a.endpoint);
        let bucket = by_resource.entry(resource.clone()).or_default();
        // repeated hooks are dropped
        if seen.insert((resource, a.name.as_str())) {
            bucket.1.push(a);
        }
    }
    if !by_resource.is_empty() {
        files.push(GeneratedFile::generated("src/api/client.ts".into(), API_CLIENT.into(), FileKind::Api));
    }
    by_resource.sort_by(|a, _, b, _| js::cmp_utf16(a, b));
    let planned: HashSet<&str> = planned.iter().map(String::as_str).collect();
    for (resource, (reads, actions)) in &by_resource {
        files.push(GeneratedFile::generated(format!("src/api/{resource}.ts"), api_file(resource, reads, actions, &planned), FileKind::Api));
    }
}
