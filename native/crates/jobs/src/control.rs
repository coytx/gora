//! Cancellation, progress and turns at the disk. The server's disk spins: a delete or a walk holds one of a few
//! places and hands it over every [`SLICE`] operations when another job waits, so none of them starves the rest.
use crate::error::{Error, Result};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::Duration;

/// Operations a job does before it lets a waiting one in.
pub const SLICE: u64 = 200;

#[derive(Debug, Default)]
struct Queue {
    free: usize,
    waiting: VecDeque<u64>,
    next: u64,
}

/// A first-come-first-served counting semaphore over the disk.
#[derive(Debug)]
pub struct DiskGate {
    queue: Mutex<Queue>,
    turn: Condvar,
}

impl DiskGate {
    pub fn new(places: usize) -> Arc<Self> {
        Arc::new(Self { queue: Mutex::new(Queue { free: places.max(1), ..Queue::default() }), turn: Condvar::new() })
    }

    fn take(&self, cancelled: &AtomicBool) -> Result<()> {
        let mut queue = self.queue.lock().unwrap_or_else(PoisonError::into_inner);
        let ticket = queue.next;
        queue.next += 1;
        queue.waiting.push_back(ticket);
        loop {
            if cancelled.load(Ordering::Relaxed) {
                queue.waiting.retain(|other| *other != ticket);
                self.turn.notify_all();
                return Err(Error::Cancelled);
            }
            if queue.free > 0 && queue.waiting.front() == Some(&ticket) {
                queue.waiting.pop_front();
                queue.free -= 1;
                self.turn.notify_all();
                return Ok(());
            }
            // A timeout, so that a cancel is noticed without a wake-up.
            queue = self.turn.wait_timeout(queue, Duration::from_millis(50)).unwrap_or_else(PoisonError::into_inner).0;
        }
    }

    fn give(&self) {
        self.queue.lock().unwrap_or_else(PoisonError::into_inner).free += 1;
        self.turn.notify_all();
    }

    pub fn contended(&self) -> bool {
        !self.queue.lock().unwrap_or_else(PoisonError::into_inner).waiting.is_empty()
    }
}

#[derive(Debug, Default)]
struct State {
    cancelled: AtomicBool,
    items: AtomicU64,
    bytes: AtomicU64,
}

/// Shared between the job and whoever watches it.
#[derive(Debug, Clone, Default)]
pub struct Control {
    state: Arc<State>,
    gate: Option<Arc<DiskGate>>,
}

impl Control {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn gated(gate: Arc<DiskGate>) -> Self {
        Self { state: Arc::default(), gate: Some(gate) }
    }

    pub fn cancel(&self) {
        self.state.cancelled.store(true, Ordering::Relaxed);
    }

    pub fn is_cancelled(&self) -> bool {
        self.state.cancelled.load(Ordering::Relaxed)
    }

    pub fn check(&self) -> Result<()> {
        if self.is_cancelled() { Err(Error::Cancelled) } else { Ok(()) }
    }

    /// Entries handled so far.
    pub fn items(&self) -> u64 {
        self.state.items.load(Ordering::Relaxed)
    }

    /// Bytes handled so far.
    pub fn bytes(&self) -> u64 {
        self.state.bytes.load(Ordering::Relaxed)
    }

    pub fn add_bytes(&self, bytes: u64) {
        self.state.bytes.fetch_add(bytes, Ordering::Relaxed);
    }

    /// A place at the disk for one job; held until dropped.
    pub fn turn(&self) -> Result<Turn<'_>> {
        self.check()?;
        if let Some(gate) = &self.gate {
            gate.take(&self.state.cancelled)?;
        }
        Ok(Turn { control: self, since: 0, held: true })
    }
}

#[derive(Debug)]
pub struct Turn<'a> {
    control: &'a Control,
    since: u64,
    held: bool,
}

impl Turn<'_> {
    pub fn control(&self) -> &Control {
        self.control
    }

    /// One entry done: fails once cancelled, and lets a waiting job in now and then.
    pub fn step(&mut self) -> Result<()> {
        self.control.state.items.fetch_add(1, Ordering::Relaxed);
        self.work(1)
    }

    /// `cost` operations of work that is not an entry (a chunk of a file).
    pub fn work(&mut self, cost: u64) -> Result<()> {
        self.control.check()?;
        self.since += cost;
        if self.since >= SLICE {
            self.since = 0;
            if let Some(gate) = self.control.gate.as_ref().filter(|gate| gate.contended()) {
                self.held = false;
                gate.give();
                gate.take(&self.control.state.cancelled)?;
                self.held = true;
            }
        }
        Ok(())
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        if self.held
            && let Some(gate) = &self.control.gate
        {
            gate.give();
        }
    }
}
