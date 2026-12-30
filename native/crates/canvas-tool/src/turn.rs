//! One writer per working copy at a time (`canvas-turn.ts`). A call that has not ended five minutes after the next one asked is lost:
//! the ones behind it go on. Every writer of the canvas, the agents' tool and the owner's changes alike, stands in this line.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

pub const CANVAS_TURN_MS: u64 = 5 * 60_000;

#[derive(Default)]
struct Done {
    done: Mutex<bool>,
    changed: Condvar,
}

impl Done {
    fn wait(&self, limit: Duration) {
        let done = lock(&self.done);
        let _ = self.changed.wait_timeout_while(done, limit, |d| !*d);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // a flag and a map with single inserts and removes: consistent across a panic
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub struct Turns {
    tails: Mutex<HashMap<PathBuf, Arc<Done>>>,
    limit: Duration,
}

impl Default for Turns {
    fn default() -> Self {
        Turns::new(CANVAS_TURN_MS)
    }
}

/// Marks the turn as over, also when the writer panics.
struct Held<'a> {
    turns: &'a Turns,
    root: &'a Path,
    mine: Arc<Done>,
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        *lock(&self.mine.done) = true;
        self.mine.changed.notify_all();
        let mut tails = lock(&self.turns.tails);
        if tails.get(self.root).is_some_and(|t| Arc::ptr_eq(t, &self.mine)) {
            tails.remove(self.root);
        }
    }
}

impl Turns {
    pub fn new(turn_ms: u64) -> Self {
        Turns { tails: Mutex::default(), limit: Duration::from_millis(turn_ms) }
    }

    /// Runs `work` after the writers asked for before it. Not reentrant: a nested call waits out the limit.
    pub fn exclusive<T>(&self, root: &Path, work: impl FnOnce() -> T) -> T {
        let mine = Arc::new(Done::default());
        let prev = lock(&self.tails).insert(root.to_path_buf(), mine.clone());
        let _held = Held { turns: self, root, mine };
        if let Some(prev) = prev {
            prev.wait(self.limit);
        }
        work()
    }

    /// Waits for the writes already asked for, without taking a turn.
    pub fn writes_done(&self, root: &Path) {
        let tail = lock(&self.tails).get(root).cloned();
        if let Some(tail) = tail {
            tail.wait(self.limit);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn keeps_the_order_also_after_a_call_that_failed() {
        let turns = Arc::new(Turns::default());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (started, wait) = mpsc::channel();
        let (t, s) = (turns.clone(), seen.clone());
        let first = std::thread::spawn(move || {
            t.exclusive(Path::new("/a"), || {
                let _ = started.send(());
                std::thread::sleep(Duration::from_millis(20));
                lock(&s).push("a");
                panic!("x");
            })
        });
        let _ = wait.recv();
        turns.exclusive(Path::new("/a"), || lock(&seen).push("b"));
        assert!(first.join().is_err());
        assert_eq!(*lock(&seen), ["a", "b"]);
    }

    #[test]
    fn a_call_that_never_ends_does_not_hold_the_ones_behind_it() {
        let turns = Arc::new(Turns::new(30));
        let (started, wait) = mpsc::channel();
        let (release, hold) = mpsc::channel::<()>();
        let t = turns.clone();
        let hung = std::thread::spawn(move || {
            t.exclusive(Path::new("/b"), || {
                let _ = started.send(());
                let _ = hold.recv();
            })
        });
        let _ = wait.recv();
        assert_eq!(turns.exclusive(Path::new("/b"), || "ok"), "ok");
        let _ = release.send(());
        assert!(hung.join().is_ok());
    }
}
