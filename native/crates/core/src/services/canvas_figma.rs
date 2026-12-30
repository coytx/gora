//! `canvas.figmaOutline` and `canvas.figmaImport`: a Figma import done here. Node keeps the Figma token and the network
//! (`canvas.figma.*`), the browser (`canvas.figma.measure`) and the job the screen asks about (`canvas.figma.progress`).
use crate::host::Host as Node;
use crate::reply::{Reply, Request, fail, params};
use crate::services::canvas::writing;
use crate::services::canvas_tool::{node_fetch, tool};
use gora_canvas::figma::{
    FidelityRequest, FidelityResult, FigmaFileRef, FigmaSource, FontResult, FontUse, ImportHost, ImportProgress, Importer, InboxCache, RunOptions, import_from_inbox, import_from_rest, inbox_outline,
};
use gora_canvas::fs_write::CanvasWriter;
use gora_canvas::json as js_json;
use gora_media::canvas_png::{BoardCapture, CaptureRequest, Captured};
use gora_media::google_fonts::{FetchRequest, FetchResponse, FontEnv, FontFetch};
use gora_media::MediaImportHost;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

/// The export read for the outline is kept for the import that follows.
static INBOX: LazyLock<InboxCache> = LazyLock::new(InboxCache::default);

const ASK: Duration = Duration::from_secs(60);
/// A file of Figma comes in several pieces, with waits for its rate limit.
const NETWORK: Duration = Duration::from_secs(15 * 60);
/// A frame may wait behind the other pictures of Node's browser.
const PICTURE: Duration = Duration::from_secs(10 * 60);

#[derive(Deserialize)]
struct Outline {
    root: PathBuf,
    stamp: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fonts {
    css_base: Option<String>,
    file_hosts: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Import {
    /// Names this import in Node.
    call: u64,
    root: PathBuf,
    /// The inbox folder of a plugin export; absent: the file is read from Figma.
    stamp: Option<String>,
    #[serde(default)]
    frames: Vec<String>,
    file_key: Option<String>,
    #[serde(default)]
    node_ids: Vec<String>,
    fonts: bool,
    fidelity: bool,
    /// Node has a headless browser.
    #[serde(default)]
    browser: bool,
    font_env: Option<Fonts>,
}

struct NodeImport {
    node: Node,
    call: u64,
}

impl NodeImport {
    fn ask(&self, method: &str, mut params: Value, body: &[u8], timeout: Duration) -> Result<Reply, String> {
        params["call"] = self.call.into();
        self.node.call(method, &params, body, timeout).map_err(|e| e.message)
    }

    fn figma(&self, method: &str, params: Value) -> Result<Value, String> {
        self.ask(method, params, &[], NETWORK).map(|r| r.value)
    }
}

impl FigmaSource for NodeImport {
    fn get_file(&self, file: &FigmaFileRef) -> Result<Value, String> {
        let reply = self.ask("canvas.figma.getFile", json!({ "fileKey": file.file_key, "nodeIds": file.node_ids }), &[], NETWORK)?;
        gora_canvas::figma::parse_json(&String::from_utf8_lossy(&reply.body))
    }
    fn get_image_fills(&self, file_key: &str) -> Result<Map<String, Value>, String> {
        Ok(self.figma("canvas.figma.getImageFills", json!({ "fileKey": file_key }))?.as_object().cloned().unwrap_or_default())
    }
    fn get_variables(&self, file_key: &str) -> Result<Option<Value>, String> {
        let v = self.figma("canvas.figma.getVariables", json!({ "fileKey": file_key }))?;
        Ok((!v.is_null()).then_some(v))
    }
    fn get_renders(&self, file_key: &str, node_ids: &[String], scale: u32) -> Result<Map<String, Value>, String> {
        let v = self.figma("canvas.figma.getRenders", json!({ "fileKey": file_key, "nodeIds": node_ids, "scale": scale }))?;
        Ok(v.as_object().cloned().unwrap_or_default())
    }
    fn download(&self, url: &str) -> Result<Option<Vec<u8>>, String> {
        let reply = self.ask("canvas.figma.download", json!({ "url": url }), &[], NETWORK)?;
        Ok((reply.value == true).then_some(reply.body))
    }
}

impl FontFetch for NodeImport {
    fn fetch(&self, request: &FetchRequest<'_>) -> Result<FetchResponse, String> {
        node_fetch(&self.node, "canvas.figma.fetch", self.call, request)
    }
}

impl BoardCapture for NodeImport {
    fn capture(&self, request: &CaptureRequest) -> Result<Captured, String> {
        let params = json!({ "width": request.width, "height": request.height });
        let reply = self.ask("canvas.figma.measure", params, request.html.as_bytes(), PICTURE)?;
        let blocked = reply.value["blocked"].as_array().into_iter().flatten().filter_map(|u| u.as_str().map(str::to_string)).collect();
        Ok(Captured { evaluated: reply.value["evaluated"].clone(), png: reply.body, blocked })
    }
}

/// The host of `gora_media`, with the document written in the canvas's turn.
struct InTurn<'a>(MediaImportHost<'a>);

impl ImportHost for InTurn<'_> {
    fn progress(&self, progress: ImportProgress) {
        self.0.progress(progress);
    }
    fn download_fonts(&self, root: &Path, uses: &[FontUse], progress: &(dyn Fn(usize, usize) + Sync)) -> Result<FontResult, String> {
        self.0.download_fonts(root, uses, progress)
    }
    fn fidelity(&self, request: FidelityRequest<'_>, progress: &(dyn Fn(usize, usize) + Sync)) -> Result<FidelityResult, String> {
        self.0.fidelity(request, progress)
    }
    fn write_media(&self, writer: &CanvasWriter, root: &Path, bytes: &[u8], ext: &str) -> Result<String, String> {
        self.0.write_media(writer, root, bytes, ext)
    }
    fn in_turn(&self, root: &Path, step: &mut dyn FnMut()) {
        writing(root, step);
    }
}

pub(crate) fn outline(request: &Request) -> anyhow::Result<Reply> {
    let p: Outline = params(&request.params)?;
    let outline = inbox_outline(&INBOX, &p.root, &p.stamp).map_err(|e| fail("FIGMA", e))?;
    Ok(Reply::json(js_json::stringify(&outline.to_value())))
}

pub(crate) fn import(request: Request) -> anyhow::Result<Reply> {
    let Request { params: p, host, .. } = request;
    let p: Import = params(&p)?;
    let node = NodeImport { node: host, call: p.call };
    let mut fonts = FontEnv::default();
    if let Some(env) = p.font_env {
        if let Some(base) = env.css_base {
            fonts.css_base = base;
        }
        if let Some(hosts) = env.file_hosts {
            fonts.file_hosts = hosts;
        }
    }
    let progress = |at: ImportProgress| {
        let params = json!({ "phase": at.phase, "done": at.done, "total": at.total });
        // a screen that shows nothing new is no reason to stop
        let _ = node.ask("canvas.figma.progress", params, &[], ASK);
    };
    let media = InTurn(MediaImportHost { writer: &tool().writer, store: &tool().store, fetch: &node, fonts, browser: p.browser.then_some(&node as _), progress: &progress });
    let importer = Importer { store: &tool().store, writer: &tool().writer, host: &media };
    let options = RunOptions { fonts: p.fonts, fidelity: p.fidelity };
    let done = match p.stamp {
        Some(stamp) => import_from_inbox(importer, &INBOX, &p.root, &stamp, &p.frames, options),
        None => {
            let file = FigmaFileRef { file_key: p.file_key.unwrap_or_default(), node_ids: p.node_ids };
            import_from_rest(importer, &node, &p.root, &file, options)
        }
    };
    INBOX.clear();
    let summary = done.map_err(|e| fail(e.code, e.message))?;
    Ok(Reply::json(js_json::stringify(&summary.to_value())))
}
