//! The worker threads. Each lane has its own threads, so a short call never stands behind a long one; calls with the same key
//! run one at a time in the order they came. A request that waits for Node (`crate::host`) does not count: its lane gets a
//! spare thread for that time, or what Node calls back for it could wait for it forever.
use std::collections::{HashMap, VecDeque};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lane {
    /// On the reading thread: an answer another job waits for. Must never block.
    Inline,
    /// A few stats or a small file.
    Quick,
    /// Reads of the file index: they may wait for a running pass to lend them the records.
    Index,
    /// Bounded work of the processor or the disk.
    Heavy,
    /// Walks, scans and full passes.
    Long,
}

pub type Task = Box<dyn FnOnce() + Send>;

/// Spare threads of a lane at most; far more than Node has requests that wait for it at once.
const MAX_SPARE: usize = 256;

#[derive(Default)]
struct Lines {
    tasks: VecDeque<Task>,
    threads: usize,
    /// Requests of this lane that wait for Node (may be below zero for a moment when two threads of one request cross).
    blocked: isize,
}

struct Queue {
    name: &'static str,
    size: usize,
    lines: Mutex<Lines>,
    ready: Condvar,
}

impl Queue {
    fn lines(&self) -> MutexGuard<'_, Lines> {
        self.lines.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn push(&self, task: Task) {
        self.lines().tasks.push_back(task);
        self.ready.notify_one();
    }

    fn spawn(self: &Arc<Queue>, n: usize) -> std::io::Result<()> {
        let queue = self.clone();
        std::thread::Builder::new().name(format!("{}-{n}", self.name)).stack_size(16 << 20).spawn(move || queue.work())?;
        Ok(())
    }

    /// Whether more threads work than the lane has: a waiting request came back and its spare may go.
    fn over(&self, lines: &Lines) -> bool {
        lines.threads > self.size && lines.threads as isize - lines.blocked > self.size as isize
    }

    fn block(self: &Arc<Queue>) {
        let mut lines = self.lines();
        lines.blocked += 1;
        if (lines.threads as isize - lines.blocked) < self.size as isize && lines.threads < self.size + MAX_SPARE {
            lines.threads += 1;
            let n = lines.threads - 1;
            if self.spawn(n).is_err() {
                lines.threads -= 1;
            }
        }
    }

    fn unblock(&self) {
        self.lines().blocked -= 1;
        self.ready.notify_all();
    }

    fn work(&self) {
        loop {
            let task = {
                let mut lines = self.lines();
                loop {
                    if self.over(&lines) {
                        lines.threads -= 1;
                        // the wake that may have been meant for a task goes to another thread
                        if !lines.tasks.is_empty() {
                            self.ready.notify_one();
                        }
                        return;
                    }
                    if let Some(task) = lines.tasks.pop_front() {
                        break task;
                    }
                    lines = self.ready.wait(lines).unwrap_or_else(PoisonError::into_inner);
                }
            };
            // a job catches its own panics; this only keeps the thread alive whatever happens
            let _ = catch_unwind(AssertUnwindSafe(task));
        }
    }
}

/// The lane of one request, told while that request waits for Node.
#[derive(Clone)]
pub struct Blocker {
    queue: Option<Arc<Queue>>,
    waits: Arc<AtomicUsize>,
}

pub struct Spare<'a>(&'a Blocker);

impl Blocker {
    /// Until the guard is dropped. Several threads of one request count as one.
    pub fn wait(&self) -> Spare<'_> {
        if self.waits.fetch_add(1, Ordering::SeqCst) == 0
            && let Some(queue) = &self.queue
        {
            queue.block();
        }
        Spare(self)
    }
}

impl Drop for Spare<'_> {
    fn drop(&mut self) {
        if self.0.waits.fetch_sub(1, Ordering::SeqCst) == 1
            && let Some(queue) = &self.0.queue
        {
            queue.unblock();
        }
    }
}

/// The calls waiting behind the running one of their key.
#[derive(Default)]
struct Keys {
    waiting: Mutex<HashMap<String, VecDeque<(Lane, Task)>>>,
    idle: Condvar,
}

#[derive(Clone)]
pub struct Pool {
    lanes: [Arc<Queue>; 4],
    keys: Arc<Keys>,
}

impl Pool {
    pub fn start() -> std::io::Result<Pool> {
        let cores = std::thread::available_parallelism().map_or(4, usize::from).clamp(2, 8);
        let lane = |(name, size): (&'static str, usize)| {
            Arc::new(Queue { name, size, lines: Mutex::new(Lines { threads: size, ..Lines::default() }), ready: Condvar::new() })
        };
        let pool = Pool { lanes: [("quick", 2), ("index", 4), ("heavy", cores), ("long", 3)].map(lane), keys: Arc::default() };
        for queue in &pool.lanes {
            for n in 0..queue.size {
                queue.spawn(n)?;
            }
        }
        Ok(pool)
    }

    pub fn blocker(&self, lane: Lane) -> Blocker {
        Blocker { queue: self.queue(lane).cloned(), waits: Arc::default() }
    }

    fn queue(&self, lane: Lane) -> Option<&Arc<Queue>> {
        match lane {
            Lane::Inline => None,
            Lane::Quick => Some(&self.lanes[0]),
            Lane::Index => Some(&self.lanes[1]),
            Lane::Heavy => Some(&self.lanes[2]),
            Lane::Long => Some(&self.lanes[3]),
        }
    }

    pub fn submit(&self, lane: Lane, key: Option<String>, task: Task) {
        let Some(queue) = self.queue(lane) else { return task() };
        let Some(key) = key else { return queue.push(task) };
        let mut waiting = self.keys.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        match waiting.get_mut(&key) {
            Some(behind) => behind.push_back((lane, task)),
            None => {
                waiting.insert(key.clone(), VecDeque::new());
                queue.push(self.keyed(key, task));
            }
        }
    }

    /// The task followed by handing its key to the next one.
    fn keyed(&self, key: String, task: Task) -> Task {
        let pool = self.clone();
        Box::new(move || {
            let _ = catch_unwind(AssertUnwindSafe(task));
            let mut waiting = pool.keys.waiting.lock().unwrap_or_else(PoisonError::into_inner);
            match waiting.get_mut(&key).and_then(VecDeque::pop_front) {
                Some((lane, next)) => {
                    if let Some(queue) = pool.queue(lane) {
                        queue.push(pool.keyed(key.clone(), next));
                    }
                }
                None => {
                    waiting.remove(&key);
                    pool.keys.idle.notify_all();
                }
            }
        })
    }

    /// Waits for the keyed calls (the writes), at most `limit`.
    pub fn wait_keyed(&self, limit: Duration) {
        let end = Instant::now() + limit;
        let mut waiting = self.keys.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        while !waiting.is_empty() {
            let Some(left) = end.checked_duration_since(Instant::now()) else { return };
            waiting = self.keys.idle.wait_timeout(waiting, left).unwrap_or_else(PoisonError::into_inner).0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn a_key_keeps_order_and_a_busy_lane_does_not_hold_another() {
        let pool = Pool::start().unwrap();
        let (tx, rx) = mpsc::channel();
        let (release, held) = mpsc::channel::<()>();
        let first = tx.clone();
        pool.submit(Lane::Long, Some("k".into()), Box::new(move || {
            held.recv().unwrap();
            first.send(1).unwrap();
        }));
        let second = tx.clone();
        pool.submit(Lane::Heavy, Some("k".into()), Box::new(move || second.send(2).unwrap()));
        let quick = tx.clone();
        pool.submit(Lane::Quick, None, Box::new(move || quick.send(0).unwrap()));
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok(0));
        assert!(rx.recv_timeout(Duration::from_millis(50)).is_err());
        release.send(()).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok(1));
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok(2));
        pool.wait_keyed(Duration::from_secs(5));
    }

    #[test]
    fn a_waiting_request_frees_its_thread() {
        let pool = Pool::start().unwrap();
        let (tx, rx) = mpsc::channel();
        // more than the lane has threads, each waiting for something only a later task of the same lane can do
        let waiting = pool.queue(Lane::Long).unwrap().size + 2;
        let mut releases = Vec::new();
        for _ in 0..waiting {
            let (release, held) = mpsc::channel::<()>();
            releases.push(release);
            let blocker = pool.blocker(Lane::Long);
            let done = tx.clone();
            pool.submit(Lane::Long, None, Box::new(move || {
                let _spare = blocker.wait();
                held.recv().unwrap();
                done.send(1).unwrap();
            }));
        }
        pool.submit(Lane::Long, None, Box::new(move || releases.iter().for_each(|r| r.send(()).unwrap())));
        for _ in 0..waiting {
            assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok(1));
        }
        // the spares leave again
        let queue = pool.queue(Lane::Long).unwrap().clone();
        for _ in 0..500 {
            if queue.lines().threads == queue.size {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(queue.lines().threads, queue.size);
    }
}
