//! The last step of every change: store it (in batches, serving whoever waits between them), then change the
//! records in memory. A full pass that walked beside the lock keeps what reads and saves recorded meanwhile.
use super::reconcile::Outcome;
use super::scan::NEW;
use super::table::{Parts, Table};
use super::{SharedFileIndex, pause};
use crate::record::{Error, Result, SharedFileChange, SharedFileRecord, State};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// Changes one write persists; a checkout or a rebuild changes tens of thousands of files in one pass.
pub const PERSIST_BATCH: usize = 1000;

/// What reads and saves changed while a full pass walked: newer than what the pass saw.
#[derive(Default)]
pub(super) struct Touched {
    ids: HashSet<String>,
    /// Root id → relative paths.
    paths: HashMap<String, HashSet<String>>,
    /// Records as they were when the pass began, for slots whose rows were rewritten since.
    pub before: HashMap<u32, SharedFileRecord>,
}

impl Touched {
    pub fn note(&mut self, record: &SharedFileRecord) {
        self.ids.insert(record.id.clone());
        self.paths.entry(record.root_id.clone()).or_default().insert(record.relative_path.clone());
    }

    fn newer(&self, record: &SharedFileRecord) -> bool {
        self.ids.contains(&record.id) || self.paths.get(&record.root_id).is_some_and(|paths| paths.contains(&record.relative_path))
    }

    fn outdates(&self, change: &SharedFileChange) -> bool {
        self.newer(&change.after) || change.before.as_ref().is_some_and(|before| self.newer(before))
    }
}

/// A missing row old enough for the purge stays whole in memory.
pub(super) fn keep_if_purgeable(table: &mut Table, forget_below: i64, slot: u32, record: &SharedFileRecord, rowid: i64) {
    if record.state == State::Missing && rowid < forget_below {
        table.overlay.insert(slot, Box::new(record.clone()));
    } else {
        table.overlay.remove(&slot);
    }
}

/// Lets the oldest records of vanished files beyond `kept` leave memory; their rows stay.
fn forget_old_missing(table: &mut Table, kept: usize) {
    let missing = table.order.iter().filter(|&&slot| !table.present(slot)).count();
    let mut excess = missing.saturating_sub(kept);
    if excess == 0 {
        return;
    }
    let mut order = std::mem::take(&mut table.order);
    order.retain(|&slot| {
        let forget = excess > 0 && !table.present(slot);
        if forget {
            excess -= 1;
            table.release(slot);
        }
        !forget
    });
    table.order = order;
}

impl SharedFileIndex {
    /// A read or a save changed this record.
    pub(super) fn note(&mut self, record: &SharedFileRecord) {
        if let Some(touched) = &mut self.touched {
            touched.note(record);
        }
    }

    /// A running full pass must go on seeing a slot as it was when it began.
    pub(super) fn keep_for_pass(&mut self, slot: u32, before: &SharedFileRecord) {
        if let Some(touched) = &mut self.touched {
            touched.before.entry(slot).or_insert_with(|| before.clone());
        }
    }

    /// One batch: the receiver first (its own database), then the index file.
    fn persist_batch(&mut self, changes: &[SharedFileChange]) -> Result<Vec<i64>> {
        self.sink.on_changes(changes).map_err(Error::Sink)?;
        let rowids = self.store.write(changes.iter().map(|c| &c.after))?;
        // Advisory: folder names only feed the search.
        let _ = self.store.note_directories(changes.iter().map(|c| &c.after));
        Ok(rowids)
    }

    /// Stores changes; `targets` are the slots of the records they replace. Between batches the lock's holder serves
    /// reads of the records as they were before. A failure keeps those records in memory, whatever was written.
    pub(super) fn persist(&mut self, changes: &[SharedFileChange], targets: &[Option<u32>]) -> Result<Vec<i64>> {
        for (change, target) in changes.iter().zip(targets) {
            if let (Some(before), Some(slot)) = (&change.before, target) {
                self.keep_for_pass(*slot, before);
            }
        }
        let mut old: HashMap<u32, SharedFileRecord> = HashMap::new();
        let mut rowids = Vec::with_capacity(changes.len());
        for (batch, targets) in changes.chunks(PERSIST_BATCH).zip(targets.chunks(PERSIST_BATCH)) {
            pause(&mut self.hook, &self.table, &self.store, Some(&old));
            match self.persist_batch(batch) {
                Ok(written) => rowids.extend(written),
                Err(error) => {
                    if !old.is_empty() {
                        Arc::make_mut(&mut self.table).overlay.extend(old.into_iter().map(|(slot, record)| (slot, Box::new(record))));
                    }
                    return Err(error);
                }
            }
            if rowids.len() < changes.len() {
                for (change, target) in batch.iter().zip(targets) {
                    if let (Some(before), Some(slot)) = (&change.before, target) {
                        old.insert(*slot, before.clone());
                    }
                }
            }
        }
        Ok(rowids)
    }

    /// Stores what a pass found and makes it the records. `full` is a pass over all roots; `touched` is what
    /// happened while it walked beside the lock.
    pub(super) fn commit(&mut self, outcome: Outcome, full: bool, touched: Option<Touched>) -> Result<()> {
        let Outcome { mut changes, mut targets, mut next, mut quiet } = outcome;
        // Then the records stay as they are now, and take only what else the pass found.
        let touched = touched.filter(|touched| !touched.ids.is_empty());
        if let Some(touched) = &touched {
            let kept: Vec<bool> = changes.iter().map(|change| !touched.outdates(change)).collect();
            let mut keep = kept.iter();
            changes.retain(|_| keep.next() == Some(&true));
            let mut keep = kept.iter();
            targets.retain(|_| keep.next() == Some(&true));
            quiet.clear();
        }

        let rowids = if changes.is_empty() { Vec::new() } else { self.persist(&changes, &targets)? };

        let table = Arc::make_mut(&mut self.table);
        let mut slots = Vec::with_capacity(changes.len());
        for ((change, target), &rowid) in changes.iter().zip(&targets).zip(&rowids) {
            let slot = match *target {
                Some(slot) => {
                    table.set(slot, &change.after, rowid);
                    slot
                }
                None => table.push(Parts::from(&change.after), rowid),
            };
            keep_if_purgeable(table, self.load.forget_below, slot, &change.after, rowid);
            slots.push(slot);
        }
        for (slot, after) in quiet {
            self.replace_quietly(slot, after)?;
        }
        let lost = || Error::Invalid("index row not written".into());
        let table = Arc::make_mut(&mut self.table);
        if touched.is_some() {
            // Replaced records keep their place; new ones go to the end, then those that vanished.
            let mut vanishing: HashSet<u32> = HashSet::new();
            let mut added = Vec::new();
            for (change, (target, slot)) in changes.iter().zip(targets.iter().zip(&slots)) {
                match target {
                    None => added.push(*slot),
                    Some(slot) if change.after.state == State::Missing => {
                        vanishing.insert(*slot);
                    }
                    Some(_) => {}
                }
            }
            let mut order = std::mem::take(&mut table.order);
            let gone: Vec<u32> = order.iter().copied().filter(|slot| vanishing.contains(slot)).collect();
            order.retain(|slot| !vanishing.contains(slot));
            order.extend(added);
            order.extend(gone);
            table.order = order;
        } else {
            for slot in &mut next {
                if *slot & NEW != 0 {
                    *slot = slots.get((*slot & !NEW) as usize).copied().ok_or_else(lost)?;
                }
            }
            table.order = next;
        }
        if full {
            forget_old_missing(table, self.max_missing_records);
            self.generation += 1;
        }
        table.compact_names();
        if !full {
            for change in &changes {
                if let Some(before) = &change.before {
                    self.note(before);
                }
                self.note(&change.after);
            }
        }
        Ok(())
    }
}
