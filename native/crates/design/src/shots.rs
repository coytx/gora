//! `shots.ts` with the shot rules of `shared/design-pipeline.ts`: screenshots attached to screen states. The picture comes from
//! the preview folder of the calling chat, is checked, copied into the asset store and referenced from the profile store.
use crate::error::{DesignError, Result};
use crate::host::Host;
use crate::js;
use crate::keys::{is_word, rest_of};
use crate::profile::{SHOT, SHOT_THEMES, SHOT_VIEWPORTS, Shot, load_shots, pipeline_limits, retried, save_shots};
use crate::schema::SCREEN_STATES;
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};

pub const SHOT_ASSET_KIND: &str = "design-shot";
pub const SHOT_ASSET_OWNER: &str = "project";

fn refused(code: &str, message: impl Into<String>) -> DesignError {
    DesignError::new(&format!("SHOT_{}", code.to_uppercase()), message)
}

pub struct Added {
    pub shots: Vec<Shot>,
    pub replaced: Option<Shot>,
    pub evicted: Vec<Shot>,
}

fn oldest_first(a: &Shot, b: &Shot) -> std::cmp::Ordering {
    a.at.cmp(&b.at).then_with(|| js::cmp_utf16(&a.id, &b.id))
}

/// The same slot is replaced; over the per-screen or the project cap the oldest are dropped.
pub fn add_shot(current: &[Shot], shot: Shot, per_screen: usize, total: usize) -> Added {
    let replaced = current.iter().find(|s| s.slot() == shot.slot()).cloned();
    let mut next: Vec<Shot> = current.iter().filter(|s| s.slot() != shot.slot()).cloned().collect();
    next.push(shot.clone());
    let mut evicted: Vec<Shot> = Vec::new();
    let mut own: Vec<&Shot> = next.iter().filter(|s| s.screen == shot.screen && s.id != shot.id).collect();
    own.sort_by(|a, b| oldest_first(a, b));
    let over = (own.len() + 1).saturating_sub(per_screen);
    evicted.extend(own.into_iter().take(over).cloned());
    next.retain(|s| !evicted.contains(s));
    let mut rest: Vec<&Shot> = next.iter().filter(|s| s.id != shot.id).collect();
    rest.sort_by(|a, b| oldest_first(a, b));
    let over = next.len().saturating_sub(total);
    let dropped: Vec<Shot> = rest.into_iter().take(over).cloned().collect();
    next.retain(|s| !dropped.contains(s));
    evicted.extend(dropped);
    Added { shots: next, replaced, evicted }
}

/// The shots of one screen, newest first.
pub fn shots_of_screen<'a>(shots: &'a [Shot], screen: &str) -> Vec<&'a Shot> {
    let mut own: Vec<&Shot> = shots.iter().filter(|s| s.screen == screen).collect();
    own.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| js::cmp_utf16(&b.id, &a.id)));
    own
}

/// The picture that stands for a screen: the ready state first, the widest window, the light theme, the newest.
pub fn thumbnail_shot<'a>(shots: &'a [Shot], screen: &str) -> Option<&'a Shot> {
    let mut own = shots_of_screen(shots, screen);
    own.sort_by_key(|s| {
        let state = if s.state == "ready" { 0 } else if SCREEN_STATES.contains(&s.state.as_str()) { 1 } else { 2 };
        let viewport = ["desktop", "tablet", "phone"].iter().position(|v| *v == s.viewport).map_or(-1, |i| i as i32);
        (state, viewport, u8::from(s.theme != "light"), -s.at)
    });
    own.first().copied()
}

pub fn shot_url(s: &Shot) -> String {
    format!("gora-asset://{}", s.asset_id)
}

/// Screen key to the address the map shows.
pub fn thumbnail_map(shots: &[Shot]) -> HashMap<String, String> {
    let screens: HashSet<&str> = shots.iter().map(|s| s.screen.as_str()).collect();
    screens.into_iter().filter_map(|s| thumbnail_shot(shots, s).map(|p| (s.to_owned(), shot_url(p)))).collect()
}

/// The project's shots, with the references whose picture is gone dropped (and stored that way). A store that cannot be
/// reached drops nothing.
pub fn live_shots(host: &dyn Host, project: &str) -> Vec<Shot> {
    let shots = load_shots(host.kv(), project);
    let Some(assets) = host.assets().filter(|_| !shots.is_empty()) else { return shots };
    let mut gone = HashSet::new();
    for s in &shots {
        match assets.exists(&s.asset_id) {
            Ok(true) => {}
            Ok(false) => {
                gone.insert(s.id.clone());
            }
            Err(_) => return shots,
        }
    }
    if gone.is_empty() {
        return shots;
    }
    let kept: Vec<Shot> = shots.into_iter().filter(|s| !gone.contains(&s.id)).collect();
    // when the store refuses the write the read still answers without them
    let _ = save_shots(host.kv(), project, &kept);
    kept
}

fn remove_assets(host: &dyn Host, shots: &[Shot]) {
    if let Some(assets) = host.assets() {
        for s in shots {
            assets.remove(&s.asset_id);
        }
    }
}

/// Forget the shots (and delete the pictures) of removed screens.
pub fn drop_shots(host: &dyn Host, project: &str, screens: &[String]) -> Result<usize> {
    let drop = retried(|| {
        let (drop, keep): (Vec<Shot>, Vec<Shot>) = load_shots(host.kv(), project).into_iter().partition(|s| screens.contains(&s.screen));
        if !drop.is_empty() {
            save_shots(host.kv(), project, &keep)?;
        }
        Ok(drop)
    })?;
    if drop.is_empty() {
        return Ok(0);
    }
    remove_assets(host, &drop);
    Ok(drop.len())
}

/// The preview tools' folder name for a chat.
pub fn preview_chat_dir_name(chat_id: &str) -> String {
    let mut name = String::new();
    for c in chat_id.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
            name.push(c);
        } else {
            // one `_` per UTF-16 unit, as the regex without the u flag does
            name.extend(std::iter::repeat_n('_', c.len_utf16()));
        }
        if name.len() >= 80 {
            break;
        }
    }
    name.truncate(80);
    if name.is_empty() { "chat".into() } else { name }
}

fn inside(root: &Path, candidate: &Path) -> bool {
    candidate
        .strip_prefix(root)
        .is_ok_and(|rel| rel.components().next().is_some_and(|c| !c.as_os_str().to_string_lossy().starts_with("..")))
}

/// The real path of a shot file: a regular file inside `<preview root>/<this chat>/`, not a link itself.
pub fn resolve_shot_path(path: &str, chat_id: &str, roots: &[String]) -> Result<PathBuf> {
    if path.is_empty() || path.contains('\0') {
        return Err(refused("path", "path must be the file path a preview tool returned"));
    }
    if !path.starts_with('/') {
        return Err(refused("path", "path must be absolute: use the path preview_screenshot returned"));
    }
    let Ok(link) = std::fs::symlink_metadata(path) else {
        return Err(refused("path", "no such file (preview keeps only the last 20 shots: take the screenshot again)"));
    };
    if link.file_type().is_symlink() {
        return Err(refused("path", "path is a symbolic link; use the file the preview tool wrote"));
    }
    let real = std::fs::canonicalize(path).map_err(|_| refused("path", "no such file"))?;
    for root in roots {
        let own = Path::new(root).join(preview_chat_dir_name(chat_id));
        // the chat's folder must be a real folder: a link there could stand in for another chat's
        if !std::fs::symlink_metadata(&own).is_ok_and(|m| m.is_dir()) {
            continue;
        }
        if std::fs::canonicalize(&own).is_ok_and(|dir| inside(&dir, &real)) {
            return Ok(real);
        }
    }
    Err(refused("path", "the file is not one of this chat's preview screenshots (<profile>/preview/<chat>/...)"))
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

/// Read once through one descriptor opened without following a link: what is checked and what is stored are the same bytes.
fn read_picture(path: &Path) -> Result<Vec<u8>> {
    use rustix::fs::{Mode, OFlags};
    let fd = rustix::fs::open(path, OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK, Mode::empty())
        .map_err(|_| refused("path", "the file cannot be opened (is it a link?)"))?;
    let file = std::fs::File::from(fd);
    let info = file.metadata()?;
    if !info.is_file() {
        return Err(refused("path", "the path is not a file"));
    }
    if info.len() < 1 {
        return Err(refused("size", "the file is empty"));
    }
    if info.len() > pipeline_limits::SHOT_BYTES {
        return Err(refused(
            "size",
            format!(
                "the picture is {} KB, the limit is {} MB: take the screenshot of the viewport, not the full page",
                (info.len() + 512) / 1024,
                pipeline_limits::SHOT_BYTES / 1024 / 1024
            ),
        ));
    }
    let mut bytes = Vec::with_capacity(info.len() as usize);
    file.take(info.len()).read_to_end(&mut bytes)?;
    Ok(bytes)
}

pub struct AttachInput<'a> {
    pub project_id: &'a str,
    /// Its preview folder is the only place a shot may come from.
    pub chat_id: &'a str,
    pub screen: &'a str,
    pub declared_states: &'a [String],
    pub state: &'a str,
    pub viewport: &'a str,
    pub theme: &'a str,
    pub path: &'a str,
}

pub struct Attached {
    pub shot: Shot,
    pub replaced: Option<Shot>,
    pub evicted: usize,
    pub screen_shots: usize,
}

/// Validate, copy and record one screenshot.
pub fn attach_shot(host: &dyn Host, input: &AttachInput) -> Result<Attached> {
    if !is_word(input.state) || input.state.len() > 48 {
        return Err(refused("state", "state must be a state id such as ready, loading, empty, error or edge"));
    }
    let declared = input.declared_states.iter().map(String::as_str);
    if !SCREEN_STATES.contains(&input.state) && !declared.clone().any(|s| s == input.state) {
        let mut all: Vec<&str> = Vec::new();
        for s in SCREEN_STATES.iter().copied().chain(declared) {
            if !all.contains(&s) {
                all.push(s);
            }
        }
        return Err(refused("state", format!("state \"{}\" is not one of the screen's states ({})", input.state, all.join(", "))));
    }
    if !SHOT_VIEWPORTS.contains(&input.viewport) {
        return Err(refused("state", format!("viewport must be one of {}", SHOT_VIEWPORTS.join(", "))));
    }
    if !SHOT_THEMES.contains(&input.theme) {
        return Err(refused("state", format!("theme must be one of {}", SHOT_THEMES.join(", "))));
    }
    let real = resolve_shot_path(input.path, input.chat_id, &host.preview_roots())?;
    let bytes = read_picture(&real)?;
    let Some((mime, ext)) = sniff_image(&bytes) else { return Err(refused("type", "the file is not a PNG, JPEG or WebP picture")) };
    let Some(assets) = host.assets() else { return Err(refused("storage", "the asset store is not available")) };

    let mut slug = String::new();
    let mut gap = false;
    for c in rest_of(input.screen).chars() {
        if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
            slug.push(c);
            gap = false;
        } else if !gap {
            slug.push('-');
            gap = true;
        }
    }
    slug.truncate(60);
    let name = format!("{slug}-{}-{}-{}.{ext}", input.state, input.viewport, input.theme);
    let (asset_id, size, sha256) = assets
        .create(SHOT_ASSET_KIND, SHOT_ASSET_OWNER, input.project_id, &bytes, &name, mime)
        .map_err(|e| refused("storage", format!("could not store the picture: {}", js::take(&e, 120))))?;
    let Some(sha256) = sha256.filter(|s| !s.is_empty()) else {
        assets.remove(&asset_id);
        return Err(refused("storage", "the stored picture has no hash"));
    };
    let raw = json!({
        "id": format!("shot-{}", host.random_hex(6)), "screen": input.screen, "state": input.state, "viewport": input.viewport,
        "theme": input.theme, "assetId": asset_id, "sha256": sha256, "bytes": size, "mime": mime, "at": host.now(),
        "by": js::take(input.chat_id, 120),
    });
    let shot = SHOT
        .safe_parse(&raw)
        .ok()
        .and_then(|v| Shot::deserialize(v).ok())
        .ok_or_else(|| DesignError::plain("the picture reference is invalid"))?;
    let saved = retried(|| {
        let added = add_shot(&load_shots(host.kv(), input.project_id), shot.clone(), pipeline_limits::SHOTS_PER_SCREEN, pipeline_limits::SHOTS);
        save_shots(host.kv(), input.project_id, &added.shots)?;
        Ok(added)
    });
    let added = match saved {
        Ok(added) => added,
        Err(e) => {
            remove_assets(host, std::slice::from_ref(&shot));
            return Err(refused("storage", format!("could not record the picture: {}", js::take(&e.message, 120))));
        }
    };
    let mut gone: Vec<Shot> = added.replaced.iter().cloned().collect();
    gone.extend(added.evicted.iter().cloned());
    remove_assets(host, &gone);
    Ok(Attached {
        screen_shots: added.shots.iter().filter(|s| s.screen == input.screen).count(),
        evicted: added.evicted.len(),
        replaced: added.replaced,
        shot,
    })
}
