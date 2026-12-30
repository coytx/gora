//! The behaviour the TypeScript unit tests pin, and the wiring no golden covers: ffmpeg, the import host.
use gora_canvas::figma::{FontUse, ImportAssets, ImportHost, ImportProgress, Importer, PipelineInput, RunOptions, run_pipeline};
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::fs_write::CanvasWriter;
use gora_canvas::raster::{Raster, encode_png};
use gora_media::canvas_png::{BoardCapture, CaptureRequest, Captured};
use gora_media::chat_images::{self, ImageAssets, StoredAsset};
use gora_media::fidelity;
use gora_media::ffmpeg::Ffmpeg;
use gora_media::google_fonts::{self, FetchRequest, FetchResponse, FontEnv, FontFetch};
use gora_media::media_import::Transcoder;
use gora_media::{MediaImportHost, shots};
use serde_json::{Value, json};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

fn scratch() -> tempfile::TempDir {
    tempfile::Builder::new().prefix("media-").tempdir().expect("a temporary folder")
}

struct Net {
    css_url: String,
    css: String,
    asked: Mutex<Vec<String>>,
}

impl FontFetch for Net {
    fn fetch(&self, request: &FetchRequest<'_>) -> Result<FetchResponse, String> {
        self.asked.lock().unwrap().push(request.url.to_string());
        if request.url.starts_with(&self.css_url) {
            return Ok(FetchResponse { ok: request.url.contains("Roboto"), body: self.css.clone().into_bytes() });
        }
        Ok(FetchResponse { ok: true, body: b"wOF2-bytes".to_vec() })
    }
}

fn net() -> Net {
    let face = |url: &str| format!("/* latin */\n@font-face {{ font-family: 'Roboto'; font-style: normal; font-weight: 400; src: url({url}) format('woff2'); }}\n");
    Net {
        css_url: FontEnv::default().css_base,
        css: face("https://fonts.gstatic.com/s/roboto/a.woff2") + &face("https://evil.example/b.woff2") + &face("http://fonts.gstatic.com.evil.example/c.woff2"),
        asked: Mutex::new(Vec::new()),
    }
}

fn family(name: &str) -> FontUse {
    FontUse { family: name.into(), weights: vec![400.0], italic: false }
}

#[test]
fn fonts_come_from_the_font_host_only() {
    let root = scratch();
    let net = net();
    let uses = [family("Roboto"), family("Nope Sans"), family("../etc"), family("a&b")];
    let done = google_fonts::download_google_fonts(&CanvasWriter::new(), root.path(), &uses, &FontEnv::default(), &net, &|_, _| {}).unwrap();
    assert_eq!(done.found, ["Roboto"]);
    assert!(done.missing.contains(&"Nope Sans".to_string()));
    let asked = net.asked.lock().unwrap();
    assert!(asked.iter().all(|u| u.starts_with("https://fonts.googleapis.com/") || u.starts_with("https://fonts.gstatic.com/")), "{asked:?}");
    assert!(!asked.iter().any(|u| u.contains("etc") || u.contains("a&b")), "{asked:?}");
    let sheet = google_fonts::project_fonts(root.path());
    assert!(sheet.css.contains("Roboto") && sheet.css.contains("data:font/woff2;base64,"));
    assert_eq!(sheet.families, ["Roboto"]);
}

#[derive(Default)]
struct Assets {
    stored: Vec<StoredAsset>,
    broken: bool,
}

impl ImageAssets for Assets {
    fn list(&mut self, _: &str) -> Result<Vec<StoredAsset>, String> {
        if self.broken { Err("no runtime".into()) } else { Ok(self.stored.clone()) }
    }

    fn create(&mut self, _: &str, _: &str, _: &str, data: &[u8]) -> Result<String, String> {
        if self.broken {
            return Err("no runtime".into());
        }
        let id = format!("a{}", self.stored.len() + 1);
        let sha = gora_files::hash::sha256_hex(data);
        self.stored.push(StoredAsset { id: id.clone(), sha256: Some(sha), size: data.len() as u64, deleted: false });
        Ok(id)
    }

    fn resolve_file(&self, _: &str) -> Result<Option<PathBuf>, String> {
        Ok(None)
    }
}

#[test]
fn pasted_pictures_move_to_the_store_once() {
    let payload = "Bwc".repeat(1000);
    let message = json!({"id": "m", "role": "user", "parts": [{"type": "text", "text": "see"}, {"type": "data-image", "data": {"base64Data": payload, "mediaType": "image/png", "filename": "shot.png"}}]});
    let mut store = Assets::default();
    let first = chat_images::externalize_inline_images(std::slice::from_ref(&message), "sub", None, &mut store);
    assert_eq!(first.moved, 1);
    let data = &first.messages.as_ref().unwrap()[0]["parts"][1]["data"];
    assert_eq!(data["assetId"], "a1");
    assert_eq!(data.get("base64Data"), None);
    assert_eq!(chat_images::stored_image_digest(data, &store), Some(chat_images::base64_digest(&payload)));
    let again = chat_images::externalize_inline_images(std::slice::from_ref(&message), "sub", None, &mut store);
    assert_eq!(again.messages.unwrap()[0]["parts"][1]["data"]["assetId"], "a1");
    assert_eq!(store.stored.len(), 1);
    let small = json!({"parts": [{"type": "data-image", "data": {"base64Data": "AAAA", "mediaType": "image/png"}}]});
    assert_eq!(chat_images::externalize_inline_images(&[small], "sub", None, &mut store).messages, None);
    let mut broken = Assets { broken: true, ..Assets::default() };
    assert_eq!(chat_images::externalize_inline_images(&[message], "sub", None, &mut broken).moved, 0);
}

#[test]
fn a_shot_comes_from_this_chats_preview_folder_only() {
    let top = scratch();
    let preview = top.path().join("preview");
    let png = [137u8, 80, 78, 71, 13, 10, 26, 10, 1];
    let put = |chat: &str, name: &str| {
        std::fs::create_dir_all(preview.join(chat)).unwrap();
        let path = preview.join(chat).join(name);
        std::fs::write(&path, png).unwrap();
        path.to_string_lossy().into_owned()
    };
    let own = put("chat-1", "shot.png");
    let other = put("chat-2", "shot.png");
    put("a_b_c", "shot.png");
    let outside = top.path().join("secret.png");
    std::fs::write(&outside, png).unwrap();
    let roots = vec![preview.to_string_lossy().into_owned()];
    let code = |path: &str, chat: &str| shots::resolve_shot_path(path, chat, &roots).map_or_else(|e| e.code, |_| "ok");
    assert_eq!(code(&own, "chat-1"), "ok");
    assert_eq!(code(&preview.join("a_b_c/shot.png").to_string_lossy(), "a/b\\c"), "ok");
    let traversal = format!("{}/chat-1/../chat-2/shot.png", preview.display());
    let missing = format!("{}/chat-1/nope.png", preview.display());
    for path in ["shot.png", "", "/etc/passwd", &other, &outside.to_string_lossy(), &traversal, &missing, &format!("{own}\0")] {
        assert_eq!(code(path, "chat-1"), "path", "{path:?}");
    }
    symlink(&own, preview.join("chat-1/link.png")).unwrap();
    symlink(&outside, preview.join("chat-1/out.png")).unwrap();
    for name in ["link.png", "out.png"] {
        assert_eq!(code(&preview.join("chat-1").join(name).to_string_lossy(), "chat-1"), "path", "{name}");
    }
    std::fs::remove_dir_all(preview.join("chat-1")).unwrap();
    symlink(preview.join("chat-2"), preview.join("chat-1")).unwrap();
    assert_eq!(code(&other, "chat-1"), "path");
    assert_eq!(code(&format!("{}/chat-1/shot.png", preview.display()), "chat-1"), "path");
    assert_eq!(shots::sniff_image(b"<svg xmlns='http://www.w3.org/2000/svg'/>"), None);
    assert_eq!(shots::sniff_image(b""), None);
}

fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

#[test]
fn ffmpeg_runs_with_the_fixed_arguments_and_fails_in_words() {
    let dir = scratch();
    let run = |binary: PathBuf| Ffmpeg { binary, timeout: Duration::from_secs(1) }.to_webp(Path::new("/in"), Path::new("/out"));
    assert_eq!(run(dir.path().join("absent")), Err("ffmpeg is not installed on this machine".into()));
    let log = dir.path().join("args");
    assert_eq!(run(script(dir.path(), "ok", &format!("printf '%s\\n' \"$@\" > {}", log.display()))), Ok(()));
    let args: Vec<String> = std::fs::read_to_string(&log).unwrap().lines().map(str::to_string).collect();
    let expected = [
        "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-protocol_whitelist", "file,pipe", "-i", "/in", "-vf",
        "scale='min(2400,iw)':'min(2400,ih)':force_original_aspect_ratio=decrease", "-frames:v", "1", "-c:v", "libwebp", "-quality", "86", "-threads", "2", "/out",
    ];
    assert_eq!(args, expected);
    assert_eq!(run(script(dir.path(), "bad", "echo ' broken input ' >&2; exit 1")), Err("ffmpeg failed: broken input".into()));
    let long = run(script(dir.path(), "long", "i=0; while [ $i -lt 100 ]; do printf 'abcdefghij' >&2; i=$((i+1)); done; exit 1")).unwrap_err();
    assert_eq!(long.chars().count(), "ffmpeg failed: …".chars().count() + 600);
    assert_eq!(run(script(dir.path(), "slow", "exec sleep 20")), Err("ffmpeg did not finish in 1 s and was stopped".into()));
}

struct Browser;

impl BoardCapture for Browser {
    fn capture(&self, request: &CaptureRequest) -> Result<Captured, String> {
        let (width, height) = (request.width as u32, request.height as u32);
        let png = encode_png(&Raster { width, height, data: vec![255; (width * height * 4) as usize] }).map_err(|e| e.0)?;
        Ok(Captured { png, evaluated: json!({"boxes": {"1:1": [0, 0, width, height]}, "ran": false}), blocked: Vec::new() })
    }
}

struct Pictures;

impl ImportAssets for Pictures {
    fn image_bytes(&self, _: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(None)
    }

    fn reference(&self, _: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(Some(encode_png(&Raster { width: 100, height: 50, data: vec![255; 100 * 50 * 4] }).map_err(|e| e.0)?))
    }
}

#[test]
fn an_import_gets_its_fonts_and_its_report_from_the_host() {
    let root = scratch();
    let file: Value = json!({"name": "f", "document": {"id": "0:0", "type": "DOCUMENT", "name": "Document", "children": [
        {"id": "0:1", "type": "CANVAS", "name": "Page 1", "children": [
            {"id": "1:1", "type": "FRAME", "name": "A", "absoluteBoundingBox": {"x": 0, "y": 0, "width": 100, "height": 50}, "children": [
                {"id": "1:2", "type": "TEXT", "name": "t", "characters": "hi", "absoluteBoundingBox": {"x": 0, "y": 0, "width": 40, "height": 20}, "style": {"fontFamily": "Roboto", "fontWeight": 400, "fontSize": 16}}
            ]}
        ]}
    ]}});
    let (writer, store, net) = (CanvasWriter::new(), CanvasStore::new(), net());
    let phases = Mutex::new(Vec::new());
    let note = |p: ImportProgress| phases.lock().unwrap().push(p.phase);
    let host = MediaImportHost { writer: &writer, store: &store, fetch: &net, fonts: FontEnv::default(), browser: Some(&Browser), progress: &note };
    let importer = Importer { store: &store, writer: &writer, host: &host as &dyn ImportHost };
    let input = PipelineInput { root: root.path(), file: &file, variables: None, file_key: "KEY".into(), only: Vec::new(), options: RunOptions { fonts: true, fidelity: true }, source: "plugin", warnings: Vec::new() };
    run_pipeline(importer, input, &Pictures).unwrap();
    let report = fidelity::read_report(root.path()).expect("a report");
    assert_eq!(report["frames"][0]["status"], "ok", "{report}");
    assert_eq!(report["frames"][0]["thumbs"]["diff"], "1-1-diff.png");
    assert!(fidelity::read_thumb(root.path(), "1-1-gora.png").is_some_and(|u| u.starts_with("data:image/png;base64,")));
    for name in ["../report.json", "report.json", "1-1-other.png", "/etc/x-gora.png", "-gora.png"] {
        assert_eq!(fidelity::read_thumb(root.path(), name), None, "{name}");
    }
    assert_eq!(google_fonts::project_fonts(root.path()).families, ["Roboto"]);
    assert!(phases.lock().unwrap().contains(&"fidelity"));
}

#[test]
fn a_link_in_place_of_the_report_folder_is_not_emptied() {
    let root = scratch();
    let elsewhere = scratch();
    std::fs::write(elsewhere.path().join("precious.png"), "x").unwrap();
    let canvas = root.path().join(".gora/design/canvas");
    std::fs::create_dir_all(&canvas).unwrap();
    symlink(elsewhere.path(), canvas.join("fidelity")).unwrap();
    let written = fidelity::run_fidelity(&CanvasWriter::new(), &fidelity::FidelityInput {
        root: root.path(),
        boards: &[],
        reference: &|_| Ok(None),
        figma_node: &|_| None,
        measure: &|_| Err("unused".into()),
        source: "rest",
        fonts_missing: &[],
        notes: &[],
        limit: None,
        now_ms: 0,
        progress: &|_, _| {},
    });
    assert!(written.is_err(), "writing through a linked folder is refused");
    assert!(elsewhere.path().join("precious.png").exists());
    assert!(!elsewhere.path().join("report.json").exists());
}
