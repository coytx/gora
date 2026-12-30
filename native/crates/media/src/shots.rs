//! The file half of `shots.ts` (`attach_shot`): the picture must be a real image inside the calling chat's preview folder. The
//! asset store and the references in the profile stay with the caller; [`intake_shot`] gives it the checked bytes.
use crate::node;
use gora_canvas::js;
use std::fmt;
use std::io::Read;
use std::path::{Path, PathBuf};

pub const SHOT_BYTES: u64 = 8 * 1024 * 1024;
pub const SHOT_VIEWPORTS: [&str; 3] = ["phone", "tablet", "desktop"];
pub const SHOT_THEMES: [&str; 2] = ["light", "dark"];
pub const SCREEN_STATES: [&str; 5] = ["ready", "loading", "empty", "error", "edge"];
/// The kind and owner of the managed asset.
pub const SHOT_ASSET_KIND: &str = "design-shot";
pub const SHOT_ASSET_OWNER: &str = "project";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShotError {
    /// `path`, `type`, `size` or `state`.
    pub code: &'static str,
    pub message: String,
}

impl fmt::Display for ShotError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ShotError {}

fn fail(code: &'static str, message: impl Into<String>) -> ShotError {
    ShotError { code, message: message.into() }
}

/// The image type and extension from the first bytes, never from the file name.
pub fn sniff_image(b: &[u8]) -> Option<(&'static str, &'static str)> {
    if b.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some(("image/png", "png"));
    }
    if b.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some(("image/jpeg", "jpg"));
    }
    (b.len() >= 12 && b.starts_with(b"RIFF") && &b[8..12] == b"WEBP").then_some(("image/webp", "webp"))
}

/// `value.replace(/[^...]/g, fill)` over UTF-16 units, as a pattern without the `u` flag sees them.
fn replace_units(value: &str, keep: impl Fn(char) -> bool) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        if keep(c) {
            out.push(c);
        } else {
            out.extend(std::iter::repeat_n('_', c.len_utf16()));
        }
    }
    out
}

/// The preview tools' folder for a chat.
pub fn preview_chat_dir_name(chat_id: &str) -> String {
    let mut name = replace_units(chat_id, |c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    name.truncate(80); // ASCII only by now
    if name.is_empty() { "chat".into() } else { name }
}

/// `<GORA_PROFILE or tmp>/preview`, plus `<profile root>/preview` of the running runtime.
pub fn default_preview_roots(gora_profile: Option<&str>, tmpdir: &str, profile_root: Option<&str>) -> Vec<String> {
    let base = gora_profile.map(js::trim).filter(|p| !p.is_empty()).unwrap_or(tmpdir);
    let mut roots = vec![node::join(&[base, "preview"])];
    if let Some(profile) = profile_root.filter(|p| !p.is_empty()) {
        let own = node::join(&[profile, "preview"]);
        if !roots.contains(&own) {
            roots.push(own);
        }
    }
    roots
}

fn inside(dir: &Path, real: &Path) -> bool {
    real.strip_prefix(dir).is_ok_and(|rest| !rest.as_os_str().is_empty() && !rest.as_os_str().as_encoded_bytes().starts_with(b".."))
}

/// The real path of a shot file: absolute, not a link itself, a file inside `<preview root>/<this chat>/` once links are followed.
pub fn resolve_shot_path(path: &str, chat_id: &str, roots: &[String]) -> Result<PathBuf, ShotError> {
    if path.is_empty() || path.contains('\0') {
        return Err(fail("path", "path must be the file path a preview tool returned"));
    }
    if !path.starts_with('/') {
        return Err(fail("path", "path must be absolute: use the path preview_screenshot returned"));
    }
    let Ok(link) = std::fs::symlink_metadata(path) else { return Err(fail("path", "no such file (preview keeps only the last 20 shots: take the screenshot again)")) };
    if link.is_symlink() {
        return Err(fail("path", "path is a symbolic link; use the file the preview tool wrote"));
    }
    let real = std::fs::canonicalize(path).map_err(|_| fail("path", "no such file"))?;
    let name = preview_chat_dir_name(chat_id);
    for root in roots {
        let own = node::join(&[root, &name]);
        // the chat's folder itself must be a real folder: a link there could stand in for another chat's
        if !std::fs::symlink_metadata(&own).is_ok_and(|m| m.is_dir()) {
            continue;
        }
        if std::fs::canonicalize(&own).is_ok_and(|dir| inside(&dir, &real)) {
            return Ok(real);
        }
    }
    Err(fail("path", "the file is not one of this chat's preview screenshots (<profile>/preview/<chat>/...)"))
}

/// The bytes of the picture, read through one descriptor opened without following a link: what is checked is what is stored.
pub fn read_picture(path: &Path) -> Result<Vec<u8>, ShotError> {
    let file = node::open_nonblocking(path, rustix::fs::OFlags::NOFOLLOW).map_err(|_| fail("path", "the file cannot be opened (is it a link?)"))?;
    let info = file.metadata().map_err(|e| fail("path", node::fs_message(&e, "fstat", None)))?;
    if !info.is_file() {
        return Err(fail("path", "the path is not a file"));
    }
    if info.len() < 1 {
        return Err(fail("size", "the file is empty"));
    }
    if info.len() > SHOT_BYTES {
        let kb = js::round(info.len() as f64 / 1024.0);
        return Err(fail("size", format!("the picture is {kb} KB, the limit is {} MB: take the screenshot of the viewport, not the full page", SHOT_BYTES / 1024 / 1024)));
    }
    let mut out = Vec::with_capacity(info.len() as usize);
    file.take(info.len()).read_to_end(&mut out).map_err(|e| fail("path", node::fs_message(&e, "read", None)))?;
    Ok(out)
}

#[derive(Clone, Copy, Debug)]
pub struct ShotRequest<'a> {
    /// The calling chat: its preview folder is the only place a shot may come from.
    pub chat_id: &'a str,
    pub screen: &'a str,
    /// The states the screen declares, for the check of `state`.
    pub declared_states: &'a [String],
    pub state: &'a str,
    pub viewport: &'a str,
    pub theme: &'a str,
    pub path: &'a str,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ShotFile {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
    /// The name of the asset to make.
    pub name: String,
    pub sha256: String,
}

/// `^[a-z0-9]+(?:-[a-z0-9]+)*$`
fn is_state_id(state: &str) -> bool {
    state.split('-').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

/// The asset name: the screen with runs of other characters as `-`, at most 60, then state, window and theme.
fn asset_name(r: &ShotRequest<'_>, ext: &str) -> String {
    let screen = r.screen.strip_prefix("screen:").unwrap_or(r.screen);
    let mut slug = String::new();
    let mut gap = false;
    for c in screen.chars() {
        if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
            slug.push(c);
            gap = false;
        } else if !gap {
            slug.push('-');
            gap = true;
        }
    }
    slug.truncate(60); // ASCII only
    format!("{slug}-{}-{}-{}.{ext}", r.state, r.viewport, r.theme)
}

/// Every check of `attach_shot` that needs no store, in its order.
pub fn intake_shot(r: &ShotRequest<'_>, preview_roots: &[String]) -> Result<ShotFile, ShotError> {
    if !is_state_id(r.state) || r.state.len() > 48 {
        return Err(fail("state", "state must be a state id such as ready, loading, empty, error or edge"));
    }
    if !SCREEN_STATES.contains(&r.state) && !r.declared_states.iter().any(|s| s == r.state) {
        let mut all: Vec<&str> = Vec::new();
        for s in SCREEN_STATES.into_iter().chain(r.declared_states.iter().map(String::as_str)) {
            if !all.contains(&s) {
                all.push(s);
            }
        }
        return Err(fail("state", format!("state \"{}\" is not one of the screen's states ({})", r.state, all.join(", "))));
    }
    if !SHOT_VIEWPORTS.contains(&r.viewport) {
        return Err(fail("state", format!("viewport must be one of {}", SHOT_VIEWPORTS.join(", "))));
    }
    if !SHOT_THEMES.contains(&r.theme) {
        return Err(fail("state", format!("theme must be one of {}", SHOT_THEMES.join(", "))));
    }
    let real = resolve_shot_path(r.path, r.chat_id, preview_roots)?;
    let bytes = read_picture(&real)?;
    let (mime, ext) = sniff_image(&bytes).ok_or_else(|| fail("type", "the file is not a PNG, JPEG or WebP picture"))?;
    let sha256 = node::sha256_hex(&bytes);
    Ok(ShotFile { mime, name: asset_name(r, ext), sha256, bytes })
}
