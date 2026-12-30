//! Images of the canvas as data: URLs.
use super::{CanvasStore, StoreError, canvas_dir};
use crate::format::limits;
use crate::media::media_refs_of;
use crate::model::Board;
use base64::Engine;
use indexmap::{IndexMap, IndexSet};
use rayon::prelude::*;
use std::borrow::Borrow;
use std::path::Path;

/// `^media\/([A-Za-z0-9][A-Za-z0-9._-]{0,80})\.(png|jpe?g|webp|gif|svg)$` as the file name and its media type.
fn media_ref(src: &str) -> Option<(&str, &'static str)> {
    let name = src.strip_prefix("media/")?;
    let (stem, ext) = name.rsplit_once('.')?;
    let kind = match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        _ => return None,
    };
    let ok = stem.len() <= 81 && stem.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric()) && stem.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    ok.then_some((name, kind))
}

fn data_url(dir: &Path, src: &str) -> Option<String> {
    let (name, kind) = media_ref(src)?;
    let file = dir.join("media").join(name);
    let st = file.symlink_metadata().ok()?;
    if !st.is_file() || st.len() > limits::MEDIA_BYTES as u64 {
        return None;
    }
    let bytes = std::fs::read(&file).ok()?;
    let mut url = String::with_capacity(bytes.len().div_ceil(3) * 4 + 32);
    url.push_str("data:");
    url.push_str(kind);
    url.push_str(";base64,");
    base64::engine::general_purpose::STANDARD.encode_string(&bytes, &mut url);
    Some(url)
}

impl CanvasStore {
    /// A `media/...` ref as a data: URL (`None` when it is not there, not a plain file, too big or not a media ref).
    pub fn read_media(&self, root: &Path, src: &str) -> Result<Option<String>, StoreError> {
        if media_ref(src).is_none() {
            return Ok(None);
        }
        Ok(canvas_dir(root)?.and_then(|dir| data_url(&dir, src)))
    }

    /// The data: URLs of the given refs; a ref that cannot be read is left out.
    pub fn media_of_refs<S: AsRef<str>>(&self, root: &Path, refs: &[S]) -> Result<IndexMap<String, String>, StoreError> {
        let refs: IndexSet<&str> = refs.iter().map(AsRef::as_ref).filter(|r| media_ref(r).is_some()).collect();
        if refs.is_empty() {
            return Ok(IndexMap::new());
        }
        let Some(dir) = canvas_dir(root)? else { return Ok(IndexMap::new()) };
        let refs: Vec<&str> = refs.into_iter().collect();
        let urls: Vec<Option<String>> = refs.par_iter().map(|r| data_url(&dir, r)).collect();
        Ok(refs.into_iter().zip(urls).filter_map(|(r, url)| Some((r.to_string(), url?))).collect())
    }

    /// The data: URLs of every media ref the boards use.
    pub fn media_of_boards<B: Borrow<Board>>(&self, root: &Path, boards: &[B]) -> Result<IndexMap<String, String>, StoreError> {
        self.media_of_refs(root, &media_refs_of(boards))
    }
}
