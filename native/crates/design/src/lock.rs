//! `withDesignLock`: one writer per working copy at a time, in the order of arrival; a step that takes the lock again inside
//! a held one (on the same thread) goes on.
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::{Condvar, LazyLock, Mutex, PoisonError};

#[derive(Default)]
struct Queue {
    next: u64,
    serving: u64,
}

static LOCKS: LazyLock<(Mutex<HashMap<String, Queue>>, Condvar)> = LazyLock::new(Default::default);

thread_local! {
    static HELD: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

struct Turn<'a>(&'a str);

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        HELD.with_borrow_mut(|h| {
            if let Some(i) = h.iter().rposition(|r| r == self.0) {
                h.remove(i);
            }
        });
        let (map, wake) = &*LOCKS;
        let mut map = map.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(q) = map.get_mut(self.0) {
            q.serving += 1;
            if q.serving == q.next {
                map.remove(self.0);
            }
        }
        drop(map);
        wake.notify_all();
    }
}

pub fn with_design_lock<T>(root: &str, f: impl FnOnce() -> T) -> T {
    if HELD.with_borrow(|h| h.iter().any(|r| r == root)) {
        return f();
    }
    let (map, wake) = &*LOCKS;
    let mut guard = map.lock().unwrap_or_else(PoisonError::into_inner);
    let q = guard.entry(root.to_owned()).or_default();
    let ticket = q.next;
    q.next += 1;
    while guard.get(root).is_some_and(|q| q.serving != ticket) {
        guard = wake.wait(guard).unwrap_or_else(PoisonError::into_inner);
    }
    drop(guard);
    HELD.with_borrow_mut(|h| h.push(root.to_owned()));
    let _turn = Turn(root);
    f()
}
