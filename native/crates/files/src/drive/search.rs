//! Name search: the catalog when it is ready (closest names first), otherwise a breadth-first walk.
use super::{Drive, DriveError, EntryKind, FileCategory, FileEntry, Result, clean, file_category, join_drive};
use crate::catalog::{HitKind, NameCatalogHit, NameQuery};
use crate::jsutil::{basename, js_trim};
use gora_jsval::js_len;
use crate::stat::read_dir_sorted;
use serde::Deserialize;
use std::collections::VecDeque;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchInput {
    pub query: String,
    pub path: Option<String>,
    pub limit: Option<usize>,
    pub kind: Option<EntryKind>,
    pub categories: Vec<FileCategory>,
    pub min_size: Option<i64>,
    pub max_size: Option<i64>,
    pub modified_after: Option<f64>,
    pub modified_before: Option<f64>,
    pub show_hidden: bool,
}

impl SearchInput {
    fn matches(&self, entry: &FileEntry) -> bool {
        if self.kind.is_some_and(|kind| entry.kind != kind) {
            return false;
        }
        if !self.categories.is_empty() && !self.categories.contains(&file_category(&entry.name, entry.kind == EntryKind::Dir)) {
            return false;
        }
        if entry.kind == EntryKind::File {
            if self.min_size.is_some_and(|min| entry.size < min) || self.max_size.is_some_and(|max| entry.size > max) {
                return false;
            }
        } else if self.min_size.is_some() || self.max_size.is_some() {
            return false;
        }
        if self.modified_after.is_some_and(|after| (entry.mtime_ms as f64) < after) {
            return false;
        }
        !self.modified_before.is_some_and(|before| entry.mtime_ms as f64 > before)
    }
}

impl Drive {
    pub fn search(&self, input: &SearchInput) -> Result<Vec<FileEntry>> {
        let needle = js_trim(&input.query).to_lowercase();
        let filtered = input.kind.is_some()
            || !input.categories.is_empty()
            || input.min_size.is_some()
            || input.max_size.is_some()
            || input.modified_after.is_some()
            || input.modified_before.is_some();
        if needle.is_empty() && !filtered {
            return Ok(Vec::new());
        }
        let limit = input.limit.unwrap_or(200).min(500);
        let path = input.path.as_deref().filter(|p| !p.is_empty());
        let starts: Vec<String> = match path {
            Some(path) => vec![clean(path).to_owned()],
            None => self.root_ids().map(str::to_owned).collect(),
        };
        for start in &starts {
            self.require_dir(start)?;
        }
        let catalog = self.catalog.as_ref().filter(|c| c.ready() && needle.chars().count() >= 3);
        let Some(catalog) = catalog else { return self.walk_search(input, &needle, limit, starts) };
        let scope = path.map(|path| self.split(path)).transpose()?;
        let mut hits = catalog
            .search_names(&NameQuery {
                needle: &needle,
                root_id: scope.as_ref().map(|(root, _)| root.as_str()),
                prefix: scope.as_ref().map(|(_, rel)| rel.as_str()).filter(|rel| !rel.is_empty()),
                kind: input.kind.map(|kind| if kind == EntryKind::Dir { HitKind::Dir } else { HitKind::File }),
                min_size: input.min_size,
                max_size: input.max_size,
                limit: (limit * 10).min(5000) as i64,
            })
            .map_err(DriveError::catalog)?;
        // Closest names first: exact, then prefix, then shorter names.
        hits.sort_by_cached_key(|hit: &NameCatalogHit| {
            let name = basename(&hit.relative_path).to_lowercase();
            let rank = if name == needle {
                0
            } else if name.starts_with(&needle) {
                1
            } else {
                2
            };
            rank * 10_000 + js_len(&name)
        });
        let mut found = Vec::new();
        for hit in hits {
            if found.len() >= limit {
                break;
            }
            if !basename(&hit.relative_path).to_lowercase().contains(&needle)
                || hit.relative_path.split('/').any(|part| !Self::visible(part, input.show_hidden))
            {
                continue;
            }
            let forget = || {
                if hit.kind == HitKind::Dir {
                    catalog.forget_directory(&hit.root_id, &hit.relative_path);
                }
            };
            let path = format!("{}/{}", hit.root_id, hit.relative_path);
            let Ok(target) = self.resolve(&path, true) else {
                forget();
                continue;
            };
            if self.hidden(&target.abs) {
                continue;
            }
            let Some(entry) = self.entry_of(&path, &target.abs)? else {
                forget();
                continue;
            };
            if input.matches(&entry) {
                found.push(entry);
            }
        }
        Ok(found)
    }

    fn walk_search(&self, input: &SearchInput, needle: &str, limit: usize, starts: Vec<String>) -> Result<Vec<FileEntry>> {
        let mut found = Vec::new();
        let mut visited = 0usize;
        let mut queue: VecDeque<String> = starts.into();
        while found.len() < limit && visited < 100_000 {
            let Some(dir) = queue.pop_front() else { break };
            let Ok(target) = self.resolve(&dir, true) else { continue };
            let Ok(entries) = read_dir_sorted(&target.abs) else { continue };
            for entry in entries {
                visited += 1;
                let Some(name) = entry.name.to_str() else { continue };
                if entry.kind.is_symlink() || !Self::visible(name, input.show_hidden) {
                    continue;
                }
                let abs = format!("{}/{name}", target.abs.trim_end_matches('/'));
                if self.hidden(&abs) {
                    continue;
                }
                let child = join_drive(&dir, name);
                if needle.is_empty() || name.to_lowercase().contains(needle) {
                    if let Some(found_entry) = self.entry_of(&child, &abs)?.filter(|e| input.matches(e)) {
                        found.push(found_entry);
                    }
                    if found.len() >= limit {
                        break;
                    }
                }
                if entry.kind.is_dir() && !self.ignored.contains(name) {
                    queue.push_back(child);
                }
            }
        }
        Ok(found)
    }
}
