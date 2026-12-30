//! The records held in memory: about 64 bytes each plus the file name. Ids, hashes and versions stay in SQLite.
use crate::record::{SharedFileRecord, State};
use crate::stat::Stat;
use hashbrown::{DefaultHashBuilder, HashTable};
use std::collections::HashMap;
use std::hash::BuildHasher;
use std::sync::Arc;

const PRESENT: u8 = 1;
const HAS_TOKEN: u8 = 2;
/// The stored identity or token is not the text this code writes; it is kept beside the record.
const ODD: u8 = 4;

/// `rowid` of a slot that holds no record.
const FREE: i64 = -1;

#[derive(Clone, Copy)]
struct Rec {
    rowid: i64,
    ino: i64,
    btime: i64,
    ctime: i64,
    mtime: i64,
    size: i64,
    dir: u32,
    name_off: u32,
    dev: u32,
    name_len: u16,
    flags: u8,
}

#[derive(Clone)]
struct Dir {
    root: u16,
    /// Relative path with its trailing slash, "" for the root: `prefix + name` is the record's path.
    prefix: Box<str>,
}

#[derive(Default, Clone)]
struct Odd {
    identity: Option<Box<str>>,
    token: Option<Box<str>>,
}

/// The fields of a record the table keeps, borrowed from a row or a record.
pub(crate) struct Parts<'a> {
    pub root_id: &'a str,
    pub relative_path: &'a str,
    pub state: State,
    pub identity: &'a str,
    pub size: i64,
    pub stat_token: Option<&'a str>,
}

impl<'a> From<&'a SharedFileRecord> for Parts<'a> {
    fn from(r: &'a SharedFileRecord) -> Self {
        Self {
            root_id: &r.root_id,
            relative_path: &r.relative_path,
            state: r.state,
            identity: &r.identity,
            size: r.size,
            stat_token: r.stat_token.as_deref(),
        }
    }
}

/// An identity as it is compared: numbers, or the stored text when it is not canonical.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Ident<'a> {
    Numbers { dev: i64, ino: i64, btime: i128 },
    Text(&'a str),
}

#[derive(Default, Clone)]
pub(crate) struct Table {
    recs: Vec<Rec>,
    /// Released slots, taken again by the next records.
    free: Vec<u32>,
    /// Index order: what `page` and `snapshot` walk.
    pub order: Vec<u32>,
    names: Vec<u8>,
    dead_name_bytes: usize,
    dirs: Vec<Dir>,
    dir_lookup: HashTable<u32>,
    roots: Vec<Box<str>>,
    devs: Vec<i64>,
    odd: HashMap<u32, Odd>,
    /// Records whose state in memory differs from their row (never persisted, or the row was purged).
    pub overlay: HashMap<u32, Box<SharedFileRecord>>,
    hasher: DefaultHashBuilder,
}

fn numbers<const N: usize>(text: &str) -> Option<[i128; N]> {
    let mut out = [0i128; N];
    let mut parts = text.split(':');
    for slot in &mut out {
        let part = parts.next()?;
        let value: i128 = part.parse().ok()?;
        // Only the canonical decimal text stands for itself.
        let digits = part.strip_prefix('-').unwrap_or(part);
        if digits.starts_with('+') || part.starts_with('+') || (digits.len() > 1 && digits.starts_with('0')) || part == "-0" {
            return None;
        }
        *slot = value;
    }
    parts.next().is_none().then_some(out)
}

impl Table {
    pub fn slots(&self) -> usize {
        self.recs.len()
    }

    pub fn root_index(&mut self, id: &str) -> u16 {
        if let Some(at) = self.find_root(id) {
            return at;
        }
        // Root ids come from the configuration and from stored rows; a hostile file cannot exceed this.
        if self.roots.len() >= usize::from(u16::MAX) {
            return u16::MAX - 1;
        }
        self.roots.push(id.into());
        (self.roots.len() - 1) as u16
    }

    pub fn find_root(&self, id: &str) -> Option<u16> {
        self.roots.iter().position(|root| &**root == id).map(|at| at as u16)
    }

    fn dir_hash(&self, root: u16, prefix: &str) -> u64 {
        self.hasher.hash_one((root, prefix))
    }

    pub fn find_dir(&self, root: u16, prefix: &str) -> Option<u32> {
        let dirs = &self.dirs;
        self.dir_lookup
            .find(self.dir_hash(root, prefix), |&at| dirs[at as usize].root == root && &*dirs[at as usize].prefix == prefix)
            .copied()
    }

    pub fn intern_dir(&mut self, root: u16, prefix: &str) -> u32 {
        if let Some(at) = self.find_dir(root, prefix) {
            return at;
        }
        let at = self.dirs.len() as u32;
        let hash = self.dir_hash(root, prefix);
        self.dirs.push(Dir { root, prefix: prefix.into() });
        let (dirs, hasher) = (&self.dirs, &self.hasher);
        self.dir_lookup.insert_unique(hash, at, |&other| {
            let dir = &dirs[other as usize];
            hasher.hash_one((dir.root, &*dir.prefix))
        });
        at
    }

    pub fn dir_count(&self) -> usize {
        self.dirs.len()
    }
    pub fn dir_prefix(&self, dir: u32) -> &str {
        &self.dirs[dir as usize].prefix
    }
    pub fn dir_root(&self, dir: u32) -> u16 {
        self.dirs[dir as usize].root
    }

    fn rec(&self, slot: u32) -> &Rec {
        &self.recs[slot as usize]
    }
    pub fn rowid(&self, slot: u32) -> i64 {
        self.rec(slot).rowid
    }
    pub fn dir(&self, slot: u32) -> u32 {
        self.rec(slot).dir
    }
    pub fn root(&self, slot: u32) -> u16 {
        self.dirs[self.rec(slot).dir as usize].root
    }
    pub fn root_id(&self, slot: u32) -> &str {
        &self.roots[usize::from(self.root(slot))]
    }
    pub fn root_name(&self, root: u16) -> &str {
        &self.roots[usize::from(root)]
    }
    pub fn name(&self, slot: u32) -> &str {
        let rec = self.rec(slot);
        let bytes = &self.names[rec.name_off as usize..rec.name_off as usize + usize::from(rec.name_len)];
        std::str::from_utf8(bytes).unwrap_or_default()
    }
    pub fn path(&self, slot: u32) -> String {
        [self.dir_prefix(self.dir(slot)), self.name(slot)].concat()
    }
    pub fn present(&self, slot: u32) -> bool {
        self.rec(slot).flags & PRESENT != 0
    }
    pub fn state(&self, slot: u32) -> State {
        if self.present(slot) { State::Present } else { State::Missing }
    }

    /// `(prefix, name)` of a path, as records store it.
    pub fn split(path: &str) -> (&str, &str) {
        match path.rfind('/') {
            // A name too long for its field stays with the folder part.
            Some(at) if path.len() - at - 1 <= usize::from(u16::MAX) => path.split_at(at + 1),
            None if path.len() <= usize::from(u16::MAX) => ("", path),
            _ => (path, ""),
        }
    }

    pub fn ident(&self, slot: u32) -> Ident<'_> {
        let rec = self.rec(slot);
        if rec.flags & ODD != 0
            && let Some(text) = self.odd.get(&slot).and_then(|odd| odd.identity.as_deref())
        {
            return Ident::Text(text);
        }
        Ident::Numbers { dev: self.devs[rec.dev as usize], ino: rec.ino, btime: i128::from(rec.btime) }
    }

    pub fn has_token(&self, slot: u32) -> bool {
        self.rec(slot).flags & HAS_TOKEN != 0
    }

    /// `cached.statToken === <token of this stat>`.
    pub fn token_matches(&self, slot: u32, stat: &Stat) -> bool {
        let rec = self.rec(slot);
        if rec.flags & HAS_TOKEN == 0 {
            return false;
        }
        if rec.flags & ODD != 0
            && let Some(text) = self.odd.get(&slot).and_then(|odd| odd.token.as_deref())
        {
            return text == stat.stat_token();
        }
        self.devs[rec.dev as usize] == stat.dev
            && rec.ino == stat.ino
            && rec.size == stat.size
            && i128::from(rec.ctime) == stat.ctime.ns()
            && i128::from(rec.mtime) == stat.mtime.ns()
    }

    fn dev_index(&mut self, dev: i64) -> u32 {
        match self.devs.iter().position(|d| *d == dev) {
            Some(at) => at as u32,
            None => {
                self.devs.push(dev);
                (self.devs.len() - 1) as u32
            }
        }
    }

    fn append_name(&mut self, name: &str) -> (u32, u16) {
        let off = u32::try_from(self.names.len()).unwrap_or(u32::MAX);
        // 4 GB of names is beyond any index this process can hold.
        if off == u32::MAX {
            return (0, 0);
        }
        self.names.extend_from_slice(name.as_bytes());
        (off, name.len() as u16)
    }

    fn encode(&mut self, slot: u32, record: &Parts<'_>, rowid: i64, name: (u32, u16), dir: u32) -> Rec {
        let mut rec = Rec {
            rowid,
            ino: 0,
            btime: 0,
            ctime: 0,
            mtime: 0,
            size: record.size,
            dir,
            name_off: name.0,
            dev: 0,
            name_len: name.1,
            flags: if record.state == State::Present { PRESENT } else { 0 },
        };
        let mut odd = Odd::default();
        let mut dev = 0i64;
        let fits = |v: i128| i64::try_from(v).ok();
        let identity = numbers::<3>(record.identity).and_then(|[d, i, b]| Some((fits(d)?, fits(i)?, fits(b)?)));
        match identity {
            Some((d, ino, btime)) => (dev, rec.ino, rec.btime) = (d, ino, btime),
            None => odd.identity = Some(record.identity.into()),
        }
        if let Some(token) = record.stat_token {
            if !token.is_empty() {
                rec.flags |= HAS_TOKEN;
            }
            let parsed = numbers::<5>(token).and_then(|[d, i, c, m, s]| Some((fits(d)?, fits(i)?, fits(c)?, fits(m)?, fits(s)?)));
            match parsed {
                Some((d, i, c, m, s)) if odd.identity.is_none() && d == dev && i == rec.ino && s == rec.size => (rec.ctime, rec.mtime) = (c, m),
                _ => odd.token = Some(token.into()),
            }
        }
        rec.dev = self.dev_index(dev);
        if odd.identity.is_some() || odd.token.is_some() {
            rec.flags |= ODD;
            self.odd.insert(slot, odd);
        } else {
            self.odd.remove(&slot);
        }
        rec
    }

    /// Takes a slot for a record (the caller places it in `order`).
    pub fn push(&mut self, record: Parts<'_>, rowid: i64) -> u32 {
        let reused = self.free.pop();
        let slot = reused.unwrap_or(self.recs.len() as u32);
        let (prefix, name) = Self::split(record.relative_path);
        let root = self.root_index(record.root_id);
        let dir = self.intern_dir(root, prefix);
        let name = self.append_name(name);
        let rec = self.encode(slot, &record, rowid, name, dir);
        match reused {
            Some(_) => self.recs[slot as usize] = rec,
            None => self.recs.push(rec),
        }
        slot
    }

    /// Forgets the record of a slot that the caller has taken out of `order`.
    pub fn release(&mut self, slot: u32) {
        let rec = &mut self.recs[slot as usize];
        self.dead_name_bytes += usize::from(rec.name_len);
        (rec.rowid, rec.flags, rec.name_off, rec.name_len) = (FREE, 0, 0, 0);
        self.odd.remove(&slot);
        self.overlay.remove(&slot);
        self.free.push(slot);
    }

    /// The index of a root; a shared table is copied only when the root is new.
    pub fn root_of(table: &mut Arc<Table>, id: &str) -> u16 {
        table.find_root(id).unwrap_or_else(|| Arc::make_mut(table).root_index(id))
    }

    /// The directory of a prefix; a shared table is copied only when the directory is new.
    pub fn dir_id(table: &mut Arc<Table>, root: u16, prefix: &str) -> u32 {
        table.find_dir(root, prefix).unwrap_or_else(|| Arc::make_mut(table).intern_dir(root, prefix))
    }

    pub fn set(&mut self, slot: u32, record: &SharedFileRecord, rowid: i64) {
        let (prefix, name) = Self::split(&record.relative_path);
        let root = self.root_index(&record.root_id);
        let dir = self.intern_dir(root, prefix);
        let old = *self.rec(slot);
        let name = if self.name(slot) == name {
            (old.name_off, old.name_len)
        } else {
            self.dead_name_bytes += usize::from(old.name_len);
            self.append_name(name)
        };
        let rec = self.encode(slot, &Parts::from(record), rowid, name, dir);
        self.recs[slot as usize] = rec;
    }

    /// Drops the bytes of names that renames left behind once they outweigh the live ones.
    pub fn compact_names(&mut self) {
        if self.dead_name_bytes < 1 << 20 || self.dead_name_bytes * 2 < self.names.len() {
            return;
        }
        let mut names = Vec::with_capacity(self.names.len() - self.dead_name_bytes);
        for rec in &mut self.recs {
            let off = names.len() as u32;
            names.extend_from_slice(&self.names[rec.name_off as usize..rec.name_off as usize + usize::from(rec.name_len)]);
            rec.name_off = off;
        }
        self.names = names;
        self.dead_name_bytes = 0;
    }

    /// Slots whose row is `rowid` (a purged row's id can be given to a later one).
    pub fn with_rowid(&self, rowid: i64) -> impl Iterator<Item = u32> {
        self.recs.iter().enumerate().filter(move |(_, rec)| rec.rowid == rowid).map(|(at, _)| at as u32)
    }

    pub fn shrink(&mut self) {
        self.recs.shrink_to_fit();
        self.order.shrink_to_fit();
        self.names.shrink_to_fit();
    }

    /// Approximate heap held by the table.
    pub fn memory_bytes(&self) -> usize {
        self.recs.capacity() * size_of::<Rec>()
            + self.order.capacity() * 4
            + self.names.capacity()
            + self.dirs.capacity() * size_of::<Dir>()
            + self.dirs.iter().map(|dir| dir.prefix.len()).sum::<usize>()
            + self.dir_lookup.capacity() * 5
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn odd_stored_texts_compare_as_text() {
        let mut table = Table::default();
        let record = SharedFileRecord {
            id: "a".into(),
            root_id: "workspaces".into(),
            relative_path: "d/e.txt".into(),
            state: State::Present,
            identity: "01:2:3".into(),
            size: 4,
            sha256: String::new(),
            version: String::new(),
            stat_token: Some("x".into()),
        };
        let slot = table.push(Parts::from(&record), 1);
        assert!(matches!(table.ident(slot), Ident::Text("01:2:3")));
        assert_eq!(table.path(slot), "d/e.txt");
        assert!(table.has_token(slot));
        assert_eq!(size_of::<Rec>(), 64);
        table.release(slot);
        assert_eq!(table.with_rowid(1).count(), 0);
        assert_eq!(table.push(Parts::from(&record), 2), slot);
        assert_eq!((table.slots(), table.path(slot).as_str()), (1, "d/e.txt"));
    }
}
