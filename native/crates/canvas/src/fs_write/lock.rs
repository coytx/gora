//! One writer per working copy at a time, in the order they asked.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};

#[derive(Default)]
struct Queue {
    /// `(next ticket to give, ticket being served)`
    state: Mutex<(u64, u64)>,
    turn: Condvar,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // two counters and a map with single inserts and removes: consistent across a panic
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Default)]
pub(super) struct RootLocks(Mutex<HashMap<PathBuf, Arc<Queue>>>);

/// The turn of one writer; the next one starts when this is dropped. Not reentrant.
pub struct RootLock<'a> {
    locks: &'a RootLocks,
    root: PathBuf,
    queue: Arc<Queue>,
}

impl RootLocks {
    pub fn acquire(&self, root: &Path) -> RootLock<'_> {
        let queue = lock(&self.0).entry(root.to_path_buf()).or_default().clone();
        let mut state = lock(&queue.state);
        let ticket = state.0;
        state.0 += 1;
        while state.1 != ticket {
            state = queue.turn.wait(state).unwrap_or_else(PoisonError::into_inner);
        }
        drop(state);
        RootLock { locks: self, root: root.to_path_buf(), queue }
    }
}

impl Drop for RootLock<'_> {
    fn drop(&mut self) {
        let mut map = lock(&self.locks.0);
        lock(&self.queue.state).1 += 1;
        self.queue.turn.notify_all();
        // the map and this guard are the only holders: nobody waits
        if Arc::strong_count(&self.queue) == 2 {
            map.remove(&self.root);
        }
    }
}
