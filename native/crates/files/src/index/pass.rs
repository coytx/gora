//! Full passes that walk beside the lock, so that a read or a save does not wait for a walk of the whole tree.
//! Only the start (a shared copy of the records) and the commit hold it.
use super::apply::Touched;
use super::reconcile::{Outcome, compare, walk};
use super::scan::Surroundings;
use super::table::Table;
use super::{Config, Limit, Listeners, ReadVersion, SharedFileIndex};
use crate::record::{Error, Result, SharedFileRecord};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError};

type Ticket = Arc<OnceLock<std::result::Result<(), Error>>>;

#[derive(Default)]
struct Queue {
    running: bool,
    /// The pass that has not started yet; callers that arrive before it starts share it.
    queued: Option<Ticket>,
}

/// Full passes run one after another.
#[derive(Default)]
pub(super) struct Passes {
    queue: Mutex<Queue>,
    done: Condvar,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Frees the queue however the pass ends.
struct Running<'a>(&'a Passes, &'a Ticket);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        let mut queue = lock(&self.0.queue);
        let _ = self.1.set(Err(Error::Invalid("The reconciliation pass crashed".into())));
        queue.running = false;
        self.0.done.notify_all();
    }
}

impl Passes {
    /// Runs `pass` for every caller that asked before it started, and gives each its result.
    fn share(&self, pass: impl FnOnce() -> Result<()>) -> Result<()> {
        let mut queue = lock(&self.queue);
        let ticket = queue.queued.get_or_insert_default().clone();
        loop {
            if let Some(result) = ticket.get() {
                return result.as_ref().copied().map_err(Error::duplicate);
            }
            if !queue.running && queue.queued.as_ref().is_some_and(|queued| Arc::ptr_eq(queued, &ticket)) {
                break;
            }
            queue = self.done.wait(queue).unwrap_or_else(PoisonError::into_inner);
        }
        queue.queued = None;
        queue.running = true;
        drop(queue);
        let running = Running(self, &ticket);
        let result = pass();
        let _ = ticket.set(result.as_ref().copied().map_err(Error::duplicate));
        drop(running);
        result
    }
}

/// What the walk tells while no lock is held.
struct Beside<'a> {
    index: &'a Mutex<SharedFileIndex>,
    listeners: Arc<Listeners>,
    directories: Vec<(String, String)>,
}

impl Beside<'_> {
    fn flush(&mut self) {
        if self.directories.is_empty() {
            return;
        }
        let mut index = lock(self.index);
        for (root_id, path) in self.directories.drain(..) {
            index.store.note_directory(&root_id, &path);
        }
        index.store.flush_directories();
    }
}

impl Surroundings for Beside<'_> {
    fn directory(&mut self, root_id: &str, relative_path: &str) {
        self.listeners.directory(root_id, relative_path);
        self.directories.push((root_id.to_owned(), relative_path.to_owned()));
        if self.directories.len() >= 2000 {
            self.flush();
        }
    }
    fn unreadable(&mut self, path: &str, code: &str) {
        self.listeners.unreadable(path, code);
    }
    fn limit(&mut self, limit: &Limit) {
        self.listeners.limit(limit);
    }
    fn pause(&mut self, _table: &Table) {}
}

/// Walks and matches against the copy taken at the start. The copy is dropped here, so the commit changes the live
/// table in place.
fn look(index: &Mutex<SharedFileIndex>, config: &Config, listeners: Arc<Listeners>, mut table: Arc<Table>) -> Result<Outcome> {
    let mut beside = Beside { index, listeners, directories: Vec::new() };
    let found = walk(config, &mut table, &mut beside, None);
    // Folders seen before a failure are kept, as the TypeScript batches were.
    beside.flush();
    let mut full = |slot: u32| -> Result<SharedFileRecord> {
        if let Some(record) = table.overlay.get(&slot) {
            return Ok((**record).clone());
        }
        let live = lock(index);
        if let Some(record) = live.touched.as_ref().and_then(|touched| touched.before.get(&slot)) {
            return Ok(record.clone());
        }
        live.store.row(table.rowid(slot))?.ok_or_else(|| Error::Invalid("Shared file index row disappeared".into()))
    };
    compare(&table, found?, &mut full, &mut |_| std::thread::yield_now())
}

fn walk_beside(index: &Mutex<SharedFileIndex>) -> Result<()> {
    loop {
        let (config, listeners, table, generation) = {
            let mut live = lock(index);
            live.touched = Some(Touched::default());
            (live.config.clone(), live.listeners.clone(), live.table.clone(), live.generation)
        };
        let outcome = look(index, &config, listeners, table);
        let mut live = lock(index);
        let touched = live.touched.take();
        let outcome = outcome?;
        // Another full pass was committed meanwhile (one that held the lock): it may have reused slots.
        if live.generation == generation {
            return live.commit(outcome, true, touched);
        }
    }
}

/// A full pass that starts after this call. Reads and saves go on while it walks; callers that arrive before it
/// starts share it. Never call it while holding the lock.
pub fn reconcile_shared(index: &Mutex<SharedFileIndex>) -> Result<()> {
    let passes = lock(index).passes.clone();
    passes.share(|| walk_beside(index))
}

/// `read_version` that waits outside the lock when the file needs a full pass (it was renamed or replaced from
/// outside), so that reads and saves of other files do not queue behind it.
pub fn read_version_shared(index: &Mutex<SharedFileIndex>, id: &str) -> Result<ReadVersion> {
    {
        let mut live = lock(index);
        if live.refresh_one(id)? {
            return live.read_current(id);
        }
    }
    reconcile_shared(index)?;
    lock(index).read_current(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn callers_waiting_for_the_next_pass_share_it_and_its_error() {
        let passes = Arc::new(Passes::default());
        let (entered, running) = mpsc::channel();
        let (release, held) = mpsc::channel::<()>();
        let first = {
            let passes = passes.clone();
            std::thread::spawn(move || {
                passes.share(move || {
                    entered.send(()).unwrap();
                    held.recv().unwrap();
                    Ok(())
                })
            })
        };
        running.recv().unwrap();
        let count = Arc::new(Mutex::new(0));
        let waiting: Vec<_> = (0..3)
            .map(|_| {
                let (passes, count) = (passes.clone(), count.clone());
                std::thread::spawn(move || {
                    passes.share(|| {
                        *count.lock().unwrap() += 1;
                        Err(Error::Sink("busy".into()))
                    })
                })
            })
            .collect();
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(*count.lock().unwrap(), 0);
        release.send(()).unwrap();
        first.join().unwrap().unwrap();
        for caller in waiting {
            assert!(matches!(caller.join().unwrap(), Err(Error::Sink(message)) if message == "busy"));
        }
        assert_eq!(*count.lock().unwrap(), 1);
        // The queue is free again, also after a panic.
        let crashed = passes.clone();
        assert!(std::thread::spawn(move || crashed.share(|| panic!("boom"))).join().is_err());
        passes.share(|| Ok(())).unwrap();
    }
}
