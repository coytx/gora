//! One thread owns the connection: appends share a transaction that is committed every few tens of milliseconds, and each is
//! answered only after that commit. Reads run between them on the same connection.
use crate::{Appended, Error, EventStore, NewEvent};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, SyncSender, channel, sync_channel};
use std::sync::{Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub const DEFAULT_COMMIT_INTERVAL: Duration = Duration::from_millis(25);
/// A transaction this large is committed without waiting for the interval.
const COMMIT_ROWS: usize = 5_000;
const COMMIT_BYTES: usize = 16 << 20;

/// A batch as it crosses the thread: `meta` holds `(run id, seq, type, at)`, `lines` the payloads, one per line.
pub(crate) struct Batch {
    pub meta: Vec<(String, i64, String, i64)>,
    pub lines: String,
}

impl Batch {
    fn events(&self) -> Result<Vec<NewEvent<'_>>, Error> {
        let mut lines = self.lines.split('\n');
        let events: Vec<_> = self
            .meta
            .iter()
            .zip(&mut lines)
            .map(|((run_id, seq, kind, at), payload)| NewEvent { run_id, seq: *seq, kind, payload, at: *at })
            .collect();
        if events.len() != self.meta.len() || (lines.next().is_some() && !self.meta.is_empty()) {
            return Err(Error::Request("the body has not one line per row".into()));
        }
        Ok(events)
    }
}

type Task = Box<dyn FnOnce(&mut EventStore) + Send>;

enum Message {
    Append(Batch, SyncSender<Result<Appended, Error>>),
    /// Commit now.
    Flush(SyncSender<Result<(), Error>>),
    Run(Task),
    /// A step that writes on its own: the open transaction is committed first, so that its senders hear how it went.
    Write(Task),
    Stop,
}

pub struct EventsService {
    sender: Sender<Message>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl EventsService {
    pub fn start(store: EventStore, interval: Duration) -> Result<Self, Error> {
        let (sender, receiver) = channel();
        let thread = std::thread::Builder::new()
            .name("events".into())
            .spawn(move || Writer { store, waiting: Vec::new(), rows: 0, bytes: 0 }.run(&receiver, interval))
            .map_err(|e| Error::Db(format!("cannot start the writer thread: {e}")))?;
        Ok(EventsService { sender, thread: Mutex::new(Some(thread)) })
    }

    fn ask<T>(&self, message: impl FnOnce(SyncSender<T>) -> Message) -> Result<T, Error> {
        let (reply, answer) = sync_channel(1);
        self.sender.send(message(reply)).map_err(|_| Error::Closed)?;
        answer.recv().map_err(|_| Error::Closed)
    }

    /// Returns once the batch is committed. Rows already stored are skipped, so a batch may be sent again.
    pub(crate) fn append(&self, batch: Batch) -> Result<Appended, Error> {
        self.ask(|reply| Message::Append(batch, reply))?
    }

    /// Commit everything appended so far.
    pub fn flush(&self) -> Result<(), Error> {
        self.ask(Message::Flush)?
    }

    /// Run a read or a retention step on the writer's thread; it sees every append sent before it.
    pub fn run<T: Send + 'static>(&self, work: impl FnOnce(&mut EventStore) -> Result<T, Error> + Send + 'static) -> Result<T, Error> {
        self.ask(|reply| Message::Run(task(work, reply)))?
    }

    /// [`run`](Self::run) for a step that commits by itself (retention).
    pub fn write<T: Send + 'static>(&self, work: impl FnOnce(&mut EventStore) -> Result<T, Error> + Send + 'static) -> Result<T, Error> {
        self.ask(|reply| Message::Write(task(work, reply)))?
    }

    /// Commit, end the thread and close the file. `gora-core` calls this before it exits.
    pub fn stop(&self) -> Result<(), Error> {
        let flushed = self.flush();
        self.end();
        flushed
    }

    fn end(&self) {
        let _ = self.sender.send(Message::Stop);
        if let Some(thread) = self.thread.lock().unwrap_or_else(PoisonError::into_inner).take() {
            let _ = thread.join();
        }
    }
}

impl Drop for EventsService {
    fn drop(&mut self) {
        self.end();
    }
}

fn task<T: Send + 'static>(
    work: impl FnOnce(&mut EventStore) -> Result<T, Error> + Send + 'static,
    reply: SyncSender<Result<T, Error>>,
) -> Task {
    Box::new(move |store| {
        // The asker may have given up; nothing to do then.
        let _ = reply.send(work(store));
    })
}

struct Writer {
    store: EventStore,
    /// Appends in the open transaction, answered when it commits.
    waiting: Vec<(SyncSender<Result<Appended, Error>>, Appended)>,
    rows: usize,
    bytes: usize,
}

impl Writer {
    fn run(mut self, receiver: &Receiver<Message>, interval: Duration) {
        let mut due: Option<Instant> = None;
        loop {
            let message = match due {
                Some(at) => match receiver.recv_timeout(at.saturating_duration_since(Instant::now())) {
                    Err(RecvTimeoutError::Timeout) => {
                        let _ = self.commit();
                        due = None;
                        continue;
                    }
                    other => other.ok(),
                },
                None => receiver.recv().ok(),
            };
            match message {
                None | Some(Message::Stop) => break,
                Some(Message::Append(batch, reply)) => self.append(&batch, reply),
                Some(Message::Flush(reply)) => {
                    let _ = reply.send(self.commit());
                }
                Some(Message::Run(task)) => task(&mut self.store),
                Some(Message::Write(task)) => {
                    let _ = self.commit();
                    task(&mut self.store);
                }
            }
            let full = self.rows >= COMMIT_ROWS || self.bytes >= COMMIT_BYTES;
            if full || due.is_some_and(|at| Instant::now() >= at) {
                let _ = self.commit();
            }
            due = if self.store.in_transaction() || !self.waiting.is_empty() {
                due.or_else(|| Some(Instant::now() + interval))
            } else {
                None
            };
        }
        let _ = self.commit();
    }

    fn append(&mut self, batch: &Batch, reply: SyncSender<Result<Appended, Error>>) {
        let result = batch.events().and_then(|events| self.store.append(&events));
        match result {
            Ok(appended) => {
                self.rows += batch.meta.len();
                self.bytes += batch.lines.len();
                self.waiting.push((reply, appended));
            }
            Err(error) => {
                // SQLite may have rolled the whole transaction back (disk full): the earlier batches went with it.
                if !self.store.in_transaction() {
                    self.fail_waiting(&error);
                }
                let _ = reply.send(Err(error));
            }
        }
    }

    fn fail_waiting(&mut self, error: &Error) {
        for (reply, _) in self.waiting.drain(..) {
            let _ = reply.send(Err(error.clone()));
        }
        (self.rows, self.bytes) = (0, 0);
    }

    fn commit(&mut self) -> Result<(), Error> {
        match self.store.commit() {
            Ok(()) => {
                for (reply, appended) in self.waiting.drain(..) {
                    let _ = reply.send(Ok(appended));
                }
                (self.rows, self.bytes) = (0, 0);
                Ok(())
            }
            Err(error) => {
                self.fail_waiting(&error);
                Err(error)
            }
        }
    }
}
