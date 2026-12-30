//! A cheap fingerprint of the canvas on disk: the stat of the four metadata files and of every board file, no content read.
use super::load::{Stamp, key_of, list};
use super::{CanvasStore, StoreError, canvas_dir, lock};
use crate::design_keys::is_slug;
use crate::format::{CANVAS_DIR, is_page_dir};
use crate::js;
use crate::write::{Obj, WriteJson};
use indexmap::IndexMap;
use rayon::prelude::*;
use sha1::{Digest, Sha1};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq)]
pub struct Revision {
    pub rev: String,
    /// Path to `mtime-size`, in the order the files were found.
    pub files: IndexMap<String, String>,
}

pub(super) struct Seen {
    /// The fingerprint of the keys alone: the revision as long as they tell every change.
    keys: String,
    stamps: Vec<Stamp>,
    rev: String,
}

fn fingerprint(text: &str) -> String {
    let mut out: String = Sha1::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    out.truncate(16);
    out
}

impl WriteJson for Revision {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("rev", &self.rev).field("files", &self.files);
        o.end();
    }
}

impl CanvasStore {
    pub fn canvas_revision(&self, root: &Path) -> Result<Revision, StoreError> {
        let Some(dir) = canvas_dir(root)? else { return Ok(Revision { rev: "empty".into(), files: IndexMap::new() }) };
        let mut found: Vec<(String, PathBuf)> = ["index.json", "variables.json", "components.json", "styles.json"].iter().map(|name| (name.to_string(), dir.join(name))).collect();
        for page in list(&dir.join("pages")) {
            if !page.is_dir || !is_page_dir(&page.name) {
                continue;
            }
            for f in list(&page.path) {
                if f.is_file && f.name.ends_with(".jsonl") {
                    found.push((format!("{CANVAS_DIR}/pages/{}/{}", page.name, f.name), f.path));
                }
            }
        }
        for app in list(&dir) {
            if app.name == "pages" || app.name == "media" || app.name.starts_with('.') || !app.is_dir || !is_slug(&app.name) {
                continue;
            }
            for f in list(&app.path) {
                if f.is_file && f.name.ends_with(".jsonl") {
                    found.push((format!("{CANVAS_DIR}/{}/{}", app.name, f.name), f.path));
                }
            }
        }
        let stats: Vec<Option<(String, Stamp)>> = found
            .par_iter()
            .with_min_len(32)
            .map(|(_, path)| path.symlink_metadata().ok().filter(|m| m.is_file()).map(|m| (key_of(&m), Stamp::of(path, &m))))
            .collect();
        let mut stamps = Vec::with_capacity(stats.len());
        let files: IndexMap<String, String> = found
            .into_iter()
            .zip(stats)
            .filter_map(|((name, _), stat)| {
                let (key, stamp) = stat?;
                stamps.push(stamp);
                Some((name, key))
            })
            .collect();
        let mut sorted: Vec<(&String, &String)> = files.iter().collect();
        sorted.sort_by(|a, b| js::cmp_utf16(a.0, b.0));
        let text = sorted.into_iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("\n");
        Ok(Revision { rev: self.rev_of(dir, &text, stamps), files })
    }

    /// The revision is the fingerprint of the `mtime-size` keys. A rewrite that leaves them as they were (same length,
    /// same millisecond) shows in the stamps, and then the revision a caller holds must not stand.
    fn rev_of(&self, dir: PathBuf, text: &str, stamps: Vec<Stamp>) -> String {
        let keys = fingerprint(text);
        let mut seen = lock(&self.revisions);
        let rev = match seen.get(&dir) {
            Some(s) if s.keys == keys && s.stamps == stamps => return s.rev.clone(),
            Some(s) if s.keys == keys => fingerprint(&format!("{text}\n{stamps:?}")),
            _ => keys.clone(),
        };
        seen.insert(dir, Seen { keys, stamps, rev: rev.clone() });
        rev
    }
}
