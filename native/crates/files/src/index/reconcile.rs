//! Matching what a walk saw with the records: an inode keeps its document id across renames, a file replaced at
//! the same path keeps it too, and a record whose file is gone turns `missing`.
use super::commit::is_retained_copy;
use super::scan::{ByPath, Digest, NEW, Scan, Scanner, Surroundings, YIELD_EVERY};
use super::table::{Ident, Table};
use super::{Config, Scope};
use crate::hash::version_of;
use crate::record::{ChangeKind, Error, Result, SharedCode, SharedFileChange, SharedFileRecord, State};
use hashbrown::{DefaultHashBuilder, HashTable};
use std::collections::{HashMap, HashSet};
use std::hash::BuildHasher;
use std::sync::Arc;

/// Which records a scoped pass may turn `missing`.
struct InScope {
    /// Per root: the scoped paths; `None` for a full pass.
    prefixes: Option<HashMap<u16, HashSet<String>>>,
    /// Per folder: it or a folder above it is scoped.
    dirs: Vec<bool>,
}

impl InScope {
    fn new(table: &mut Arc<Table>, scopes: Option<&[Scope]>) -> Self {
        let Some(scopes) = scopes else { return Self { prefixes: None, dirs: Vec::new() } };
        let mut prefixes: HashMap<u16, HashSet<String>> = HashMap::new();
        for scope in scopes {
            prefixes.entry(Table::root_of(table, &scope.root_id)).or_default().insert(scope.prefix.clone());
        }
        let dirs = (0..table.dir_count() as u32)
            .map(|dir| {
                let Some(wanted) = prefixes.get(&table.dir_root(dir)) else { return false };
                let prefix = table.dir_prefix(dir);
                wanted.contains("") || prefix.match_indices('/').any(|(at, _)| wanted.contains(&prefix[..at]))
            })
            .collect();
        Self { prefixes: Some(prefixes), dirs }
    }

    fn has(&self, table: &Table, slot: u32) -> bool {
        let Some(prefixes) = &self.prefixes else { return true };
        let Some(wanted) = prefixes.get(&table.root(slot)) else { return false };
        wanted.contains("") || self.dirs.get(table.dir(slot) as usize).copied().unwrap_or(false) || wanted.contains(&table.path(slot))
    }
}

/// Identity → the one path it was seen at this pass (or "several").
struct Seen {
    table: HashTable<(u32, bool)>,
    hasher: DefaultHashBuilder,
}

impl Seen {
    fn build(table: &Table, scan: &Scan) -> Self {
        let mut seen = Self { table: HashTable::with_capacity(scan.entries.len()), hasher: DefaultHashBuilder::default() };
        for &entry in &scan.entries {
            let key = (scan.root(table, entry), scan.ident(table, entry));
            let hasher = &seen.hasher;
            let hash = hasher.hash_one(key);
            match seen.table.find_mut(hash, |&(other, _)| (scan.root(table, other), scan.ident(table, other)) == key) {
                Some(found) => found.1 |= scan.dir_and_name(table, found.0) != scan.dir_and_name(table, entry),
                None => {
                    seen.table
                        .insert_unique(hash, (entry, false), |&(other, _)| hasher.hash_one((scan.root(table, other), scan.ident(table, other))));
                }
            }
        }
        seen
    }

    fn get(&self, table: &Table, scan: &Scan, root: u16, ident: Ident<'_>) -> Option<(u32, bool)> {
        self.table
            .find(self.hasher.hash_one((root, ident)), |&(other, _)| scan.root(table, other) == root && scan.ident(table, other) == ident)
            .copied()
    }
}

/// Identity → records, only for identities this pass saw.
struct Buckets {
    /// A slot, or `NEW | index` into `many`.
    table: HashTable<u32>,
    many: Vec<Vec<u32>>,
    hasher: DefaultHashBuilder,
}

impl Buckets {
    fn build(table: &Table, scan: &Scan, seen: &Seen) -> Self {
        let mut buckets = Self { table: HashTable::new(), many: Vec::new(), hasher: DefaultHashBuilder::default() };
        for &slot in &table.order {
            let (root, ident) = (table.root(slot), table.ident(slot));
            if seen.get(table, scan, root, ident).is_none() {
                continue;
            }
            let Buckets { table: index, many, hasher } = &mut buckets;
            let hash = hasher.hash_one((root, ident));
            let head = |value: u32, many: &[Vec<u32>]| if value & NEW != 0 { many[(value & !NEW) as usize][0] } else { value };
            match index.find_mut(hash, |&value| {
                let other = head(value, many);
                table.root(other) == root && table.ident(other) == ident
            }) {
                Some(value) if *value & NEW != 0 => many[(*value & !NEW) as usize].push(slot),
                Some(value) => {
                    let first = *value;
                    *value = NEW | many.len() as u32;
                    many.push(vec![first, slot]);
                }
                None => {
                    index.insert_unique(hash, slot, |&value| {
                        let other = head(value, many);
                        hasher.hash_one((table.root(other), table.ident(other)))
                    });
                }
            }
        }
        buckets
    }

    /// The only record of an identity, if there is exactly one left.
    fn single(&self, table: &Table, root: u16, ident: Ident<'_>) -> Option<u32> {
        let value = *self.table.find(self.hasher.hash_one((root, ident)), |&value| {
            let other = if value & NEW != 0 { self.many[(value & !NEW) as usize].first().copied() } else { Some(value) };
            other.is_some_and(|other| table.root(other) == root && table.ident(other) == ident)
        })?;
        if value & NEW == 0 {
            return Some(value);
        }
        match self.many[(value & !NEW) as usize][..] {
            [only] => Some(only),
            _ => None,
        }
    }

    fn remove(&mut self, table: &Table, slot: u32) {
        let (root, ident) = (table.root(slot), table.ident(slot));
        let Buckets { table: index, many, hasher } = self;
        let Ok(entry) = index.find_entry(hasher.hash_one((root, ident)), |&value| {
            let other = if value & NEW != 0 { many[(value & !NEW) as usize].first().copied() } else { Some(value) };
            other.is_some_and(|other| table.root(other) == root && table.ident(other) == ident)
        }) else {
            return;
        };
        let value = *entry.get();
        if value & NEW == 0 {
            if value == slot {
                entry.remove();
            }
            return;
        }
        let list = &mut many[(value & !NEW) as usize];
        if let Some(at) = list.iter().position(|&other| other == slot) {
            list.remove(at);
        }
        if list.is_empty() {
            entry.remove();
        }
    }
}

/// What a walk saw, and what it saw it with.
pub(super) struct Found {
    scan: Scan,
    present: ByPath,
    in_scope: InScope,
}

/// What a pass wants done to the records it started from.
pub(super) struct Outcome {
    pub changes: Vec<SharedFileChange>,
    /// The slot of each change's record; `None` for a new one.
    pub targets: Vec<Option<u32>>,
    /// The new index order: old slots, or `NEW | change` for a record that gets its slot when the pass commits.
    pub next: Vec<u32>,
    /// Records replaced in memory without a change to persist.
    pub quiet: Vec<(u32, SharedFileRecord)>,
}

/// Looks at the disk. With `scopes`, only those paths are observed and only records under them can become missing;
/// identity matching still sees every record, so a move between them stays a rename.
pub(super) fn walk(config: &Config, table: &mut Arc<Table>, around: &mut dyn Surroundings, scopes: Option<&[Scope]>) -> Result<Found> {
    let in_scope = InScope::new(table, scopes);
    let present = ByPath::build(table, |slot| in_scope.has(table, slot));
    let mut scan = Scan::default();
    let mut work = 0usize;
    let mut budget_reported = false;
    for root in &config.roots {
        let root_scopes: Option<Vec<&Scope>> = scopes.map(|scopes| scopes.iter().filter(|s| s.root_id == root.id).collect());
        if root_scopes.as_ref().is_some_and(Vec::is_empty) {
            continue;
        }
        if std::fs::canonicalize(&root.path)? != std::path::Path::new(&root.path) {
            return Err(Error::shared(SharedCode::PathOutsideRoot, "Shared roots cannot be symlinks"));
        }
        let root_index = Table::root_of(table, &root.id);
        let mut scanner = Scanner {
            table: &mut *table,
            root,
            root_index,
            present: &present,
            ignored_names: &config.ignored_names,
            ignore: &config.ignore,
            limits: &config.limits,
            around: &mut *around,
            scan: &mut scan,
            work: &mut work,
            budget_reported: &mut budget_reported,
        };
        match root_scopes {
            Some(list) if !list.iter().any(|scope| scope.prefix.is_empty()) => {
                for scope in list {
                    scanner.walk_scope(&scope.prefix)?;
                }
            }
            _ => scanner.walk("", 0)?,
        }
    }
    Ok(Found { scan, present, in_scope })
}

/// Matches what was seen with the records. `full` reads a record whole; `pause` is called every few items.
pub(super) fn compare(
    table: &Table,
    found: Found,
    full: &mut dyn FnMut(u32) -> Result<SharedFileRecord>,
    pause: &mut dyn FnMut(&Table),
) -> Result<Outcome> {
    let Found { scan, present, in_scope } = found;
    let seen = Seen::build(table, &scan);
    let mut identities = Buckets::build(table, &scan, &seen);
    let mut used = vec![false; table.slots()];
    let mut next: Vec<u32> = Vec::with_capacity(scan.entries.len().max(table.order.len()));
    let mut changes: Vec<SharedFileChange> = Vec::new();
    let mut targets: Vec<Option<u32>> = Vec::new();
    let mut quiet: Vec<(u32, SharedFileRecord)> = Vec::new();
    let mut work = 0usize;
    let mut tick = || {
        work += 1;
        if work.is_multiple_of(YIELD_EVERY) {
            pause(table);
        }
    };

    // Established inode identities first, then same-path atomic replacements.
    for &entry in &scan.entries {
        tick();
        let root = scan.root(table, entry);
        let (dir, name) = scan.dir_and_name(table, entry);
        // The old inode a save kept is not the document moved: its id stays at its path, also when the process died
        // before the index learnt of the new inode there.
        let kept = |slot: u32, at: (u32, &str)| at.0 == table.dir(slot) && is_retained_copy(at.1, table.name(slot));
        let previous = identities.single(table, root, scan.ident(table, entry)).filter(|&slot| !kept(slot, (dir, name))).or_else(|| {
            present.all(table, dir, name).find(|&slot| {
                // A replacement at the old path must not steal the ID of an inode renamed elsewhere.
                !used[slot as usize]
                    && seen.get(table, &scan, table.root(slot), table.ident(slot)).is_none_or(|(at, several)| {
                        let at = scan.dir_and_name(table, at);
                        !several && (at == (table.dir(slot), table.name(slot)) || kept(slot, at))
                    })
            })
        });
        if let Some(slot) = previous {
            used[slot as usize] = true;
            identities.remove(table, slot);
        }
        // The file is its own record: nothing changed, nothing is allocated.
        if previous == Some(entry) {
            next.push(entry);
            continue;
        }
        let mut after = if entry & NEW != 0 {
            let observed = &scan.new[(entry & !NEW) as usize];
            let token = observed.stat.stat_token();
            let (sha256, version) = match &observed.digest {
                Digest::Fresh(sha256) => (sha256.clone(), version_of(&token, sha256)),
                Digest::Cached(slot) => {
                    let cached = full(*slot)?;
                    (cached.sha256, cached.version)
                }
            };
            SharedFileRecord {
                id: String::new(),
                root_id: table.root_name(root).to_owned(),
                relative_path: [table.dir_prefix(dir), name].concat(),
                state: State::Present,
                identity: observed.stat.identity(),
                size: observed.stat.size,
                sha256,
                version,
                stat_token: Some(token),
            }
        } else {
            full(entry)?
        };
        let before = previous.map(&mut *full).transpose()?;
        after.id = before.as_ref().map_or_else(|| uuid::Uuid::new_v4().to_string(), |b| b.id.clone());
        after.state = State::Present;
        let changed = before.as_ref().is_none_or(|b| {
            b.state == State::Missing || b.version != after.version || b.relative_path != after.relative_path
        });
        if changed {
            let kind = match &before {
                None => ChangeKind::Added,
                Some(b) if b.relative_path != after.relative_path => ChangeKind::Renamed,
                Some(_) => ChangeKind::Changed,
            };
            next.push(previous.unwrap_or(NEW | changes.len() as u32));
            targets.push(previous);
            changes.push(SharedFileChange { before, after, kind });
        } else if let Some(slot) = previous {
            next.push(slot);
            quiet.push((slot, after));
        }
    }
    // Newly vanished files go last: the missing records stay ordered oldest first.
    let mut vanished: Vec<u32> = Vec::new();
    for &slot in &table.order {
        tick();
        if used[slot as usize] {
            continue;
        }
        if !in_scope.has(table, slot) || !table.present(slot) || scan.skipped(table, slot) {
            next.push(slot);
            continue;
        }
        let before = full(slot)?;
        let mut after = before.clone();
        after.state = State::Missing;
        vanished.push(slot);
        targets.push(Some(slot));
        changes.push(SharedFileChange { before: Some(before), after, kind: ChangeKind::Missing });
    }
    next.append(&mut vanished);
    Ok(Outcome { changes, targets, next, quiet })
}
