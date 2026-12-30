//! `startWatching`: advisory watches on the roots plus periodic full passes, spaced by what the last one took.
use super::{SharedFileIndex, reconcile_shared};
use crate::record::Error;
use notify::{Event, EventKind, RecursiveMode, Watcher};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

pub struct WatchOptions {
    pub interval: Duration,
    pub max_interval: Duration,
    pub idle_factor: u32,
    pub debounce: Duration,
    pub initial_reconcile: bool,
    /// Asked before every pass after the first; true postpones it by `defer`.
    pub should_defer: Box<dyn Fn() -> bool + Send>,
    pub defer: Duration,
    pub on_error: Box<dyn Fn(Error) + Send>,
}

impl Default for WatchOptions {
    fn default() -> Self {
        Self {
            interval: Duration::from_secs(60),
            max_interval: Duration::from_secs(15 * 60),
            idle_factor: 10,
            debounce: Duration::from_secs(2),
            initial_reconcile: true,
            should_defer: Box::new(|| false),
            defer: Duration::from_secs(5 * 60),
            on_error: Box::new(|error| eprintln!("[shared-files] {error}")),
        }
    }
}

/// The timers, apart from the clock so they can be tested.
struct Schedule {
    interval: Duration,
    max_interval: Duration,
    idle_factor: u32,
    debounce: Duration,
    last_duration: Duration,
    last_finished: Option<Instant>,
    periodic: Option<Instant>,
    pending: Option<Instant>,
}

impl Schedule {
    fn new(options: &WatchOptions) -> Self {
        Self {
            interval: options.interval,
            max_interval: options.max_interval.max(options.interval),
            idle_factor: options.idle_factor,
            debounce: options.debounce,
            last_duration: Duration::ZERO,
            last_finished: None,
            periodic: None,
            pending: None,
        }
    }

    fn cooldown(&self) -> Duration {
        self.max_interval.min(self.last_duration.saturating_mul(self.idle_factor))
    }

    fn schedule_periodic(&mut self, now: Instant) {
        self.periodic = Some(now + self.interval.max(self.cooldown()));
    }

    /// When a watcher event at `now` should run a pass: after the debounce, never inside the cooldown.
    fn event_deadline(&self, now: Instant) -> Instant {
        let cooled = self.last_finished.map_or(now, |at| at + self.cooldown().min(self.interval));
        (now + self.debounce).max(cooled)
    }

    fn on_event(&mut self, now: Instant) {
        if self.pending.is_none() {
            self.pending = Some(self.event_deadline(now));
        }
    }

    fn finished(&mut self, started: Instant, now: Instant) {
        self.last_finished = Some(now);
        self.last_duration = now - started;
        self.schedule_periodic(now);
    }

    fn next(&self) -> Option<Instant> {
        [self.periodic, self.pending].into_iter().flatten().min()
    }

    /// Consumes the timers that are due; true when a pass should start.
    fn due(&mut self, now: Instant) -> bool {
        let mut due = false;
        for timer in [&mut self.periodic, &mut self.pending] {
            if timer.is_some_and(|at| at <= now) {
                *timer = None;
                due = true;
            }
        }
        due
    }
}

enum Message {
    Changed(Instant),
    Stop,
}

/// Stops the watches and timers when dropped.
pub struct WatchHandle {
    sender: mpsc::Sender<Message>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl WatchHandle {
    /// Stops and waits for a running pass to end.
    pub fn stop(mut self) {
        let _ = self.sender.send(Message::Stop);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for WatchHandle {
    fn drop(&mut self) {
        let _ = self.sender.send(Message::Stop);
    }
}

/// libuv's inotify mask has no opens, reads or closes: our own listing must not ask for another pass.
fn counts(event: &Event) -> bool {
    matches!(event.kind, EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(_) | EventKind::Any | EventKind::Other)
}

pub fn start_watching(index: Arc<Mutex<SharedFileIndex>>, options: WatchOptions) -> std::io::Result<WatchHandle> {
    let (sender, receiver) = mpsc::channel::<Message>();
    let (roots, ignored) = {
        let index = index.lock().unwrap_or_else(PoisonError::into_inner);
        (index.config.roots.iter().map(|root| root.path.clone()).collect::<Vec<_>>(), index.config.ignored_names.clone())
    };
    let mut watchers = Vec::new();
    for root in &roots {
        let events = sender.clone();
        let ignored = ignored.clone();
        let base = std::path::PathBuf::from(root);
        let watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
            let Ok(event) = result else { return };
            if !counts(&event) {
                return;
            }
            let skipped = !event.paths.is_empty()
                && event.paths.iter().all(|path| {
                    path.strip_prefix(&base).unwrap_or(path).components().any(|c| c.as_os_str().to_str().is_some_and(|c| ignored.contains(c)))
                });
            if !skipped {
                let _ = events.send(Message::Changed(Instant::now()));
            }
        })
        .and_then(|mut watcher| watcher.watch(std::path::Path::new(root), RecursiveMode::NonRecursive).map(|()| watcher));
        match watcher {
            Ok(watcher) => watchers.push(watcher),
            Err(error) => (options.on_error)(Error::Invalid(error.to_string())),
        }
    }
    let thread = std::thread::Builder::new().name("index-watch".into()).spawn(move || {
        let _watchers = watchers;
        let mut schedule = Schedule::new(&options);
        let mut pass_now = options.initial_reconcile;
        if !options.initial_reconcile {
            schedule.schedule_periodic(Instant::now());
        }
        loop {
            if pass_now {
                // Under memory pressure a pass waits, but never the first one.
                if schedule.last_finished.is_some() && (options.should_defer)() {
                    schedule.periodic = Some(Instant::now() + options.defer);
                } else {
                    let started = Instant::now();
                    let result = reconcile_shared(&index);
                    if let Err(error) = result {
                        (options.on_error)(error);
                    }
                    let finished = Instant::now();
                    // A timer that fired while the pass ran found it busy and was lost, as in Node.
                    let mut stop = false;
                    for message in receiver.try_iter() {
                        match message {
                            Message::Changed(at) if schedule.pending.is_none() => {
                                let deadline = schedule.event_deadline(at);
                                if deadline > finished {
                                    schedule.pending = Some(deadline);
                                }
                            }
                            Message::Changed(_) => {}
                            Message::Stop => stop = true,
                        }
                    }
                    if schedule.pending.is_some_and(|at| at <= finished) {
                        schedule.pending = None;
                    }
                    if stop {
                        break;
                    }
                    schedule.finished(started, finished);
                }
            }
            let wait = schedule.next().map_or(Duration::from_secs(3600), |at| at.saturating_duration_since(Instant::now()));
            match receiver.recv_timeout(wait) {
                Ok(Message::Changed(at)) => schedule.on_event(at),
                Ok(Message::Stop) | Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) => {}
            }
            pass_now = schedule.due(Instant::now());
        }
    })?;
    Ok(WatchHandle { sender, thread: Some(thread) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slow_pass_spaces_the_next_and_bursts_become_one() {
        let options = WatchOptions { interval: Duration::from_millis(1000), debounce: Duration::from_millis(100), ..WatchOptions::default() };
        let mut schedule = Schedule::new(&options);
        let start = Instant::now();
        schedule.finished(start, start + Duration::from_millis(500));
        // Ten times the last pass, not the interval.
        assert_eq!(schedule.periodic, Some(start + Duration::from_millis(5500)));
        schedule.on_event(start + Duration::from_millis(600));
        schedule.on_event(start + Duration::from_millis(650));
        // Not sooner than min(cooldown, interval) after the pass.
        assert_eq!(schedule.pending, Some(start + Duration::from_millis(1500)));
        assert!(!schedule.due(start + Duration::from_millis(1499)));
        assert!(schedule.due(start + Duration::from_millis(1500)));
        assert_eq!(schedule.pending, None);
    }
}
