//! Calls the other way: a service asks Node while its own request runs. The service's thread waits, the reading thread
//! hands the answer over. While a request waits, its lane gets a spare thread, so that what Node calls back for it can run.
use crate::reply::{Cancel, Reply};
use crate::sched::Blocker;
use crate::wire::Out;
use gora_proto::Outgoing;
use serde_json::Value;
use std::cell::Cell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{RecvTimeoutError, SyncSender, sync_channel};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// `code` for the program: what the handler threw (`HOST` when it gave none), or `NO_HANDLER`, `TIMEOUT`, `CANCELLED`,
/// `GONE`, `TOO_LARGE`, `BAD_ANSWER`. `message` is Node's own text, so a service can pass it on unchanged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostError {
    pub code: String,
    pub message: String,
}

impl HostError {
    fn new(code: &str, message: impl Into<String>) -> HostError {
        HostError { code: code.into(), message: message.into() }
    }
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for HostError {}

thread_local! {
    static READER: Cell<bool> = const { Cell::new(false) };
}

/// The thread that reads the pipe: a host call on it would wait for itself.
pub fn mark_reader() {
    READER.with(|r| r.set(true));
}

struct Waiting {
    request: u64,
    /// The keys the waiting request and those waiting for it hold: what Node calls back under this host call must not
    /// queue behind them.
    keys: Vec<String>,
    answer: SyncSender<Result<Reply, HostError>>,
}

#[derive(Default)]
struct State {
    waiting: HashMap<u64, Waiting>,
    closed: bool,
}

struct Shared {
    out: Out,
    next: AtomicU64,
    state: Mutex<State>,
}

/// The host calls of the whole process.
#[derive(Clone)]
pub struct Calls(Arc<Shared>);

impl Calls {
    pub fn new(out: Out) -> Calls {
        Calls(Arc::new(Shared { out, next: AtomicU64::new(1), state: Mutex::default() }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// What request `request` asks Node with.
    pub fn of_request(&self, request: u64, keys: Vec<String>, cancel: Cancel, blocker: Blocker) -> Host {
        Host { calls: self.clone(), request, keys, cancel, blocker }
    }

    /// From the reading thread.
    pub fn answered(&self, id: u64, answer: Result<Reply, HostError>) {
        if let Some(waiting) = self.state().waiting.remove(&id) {
            let _ = waiting.answer.send(answer);
        }
    }

    pub fn keys_of(&self, id: u64) -> Vec<String> {
        self.state().waiting.get(&id).map(|w| w.keys.clone()).unwrap_or_default()
    }

    /// Node no longer wants the answer of `request`: what it waits for from Node ends now.
    pub fn cancelled(&self, request: u64) {
        let ended: Vec<(u64, Waiting)> = {
            let mut state = self.state();
            let ids: Vec<u64> = state.waiting.iter().filter(|(_, w)| w.request == request).map(|(id, _)| *id).collect();
            ids.into_iter().filter_map(|id| state.waiting.remove(&id).map(|w| (id, w))).collect()
        };
        for (id, waiting) in ended {
            self.0.out.send(&Outgoing::HostCancel { id }, &[]);
            let _ = waiting.answer.send(Err(HostError::new("CANCELLED", "the call was cancelled")));
        }
    }

    /// The server is gone: nobody will answer.
    pub fn closing(&self) {
        let mut state = self.state();
        state.closed = true;
        state.waiting.clear();
    }
}

/// A request's line to Node. Cheap to clone; may be used from several threads at once.
#[derive(Clone)]
pub struct Host {
    calls: Calls,
    request: u64,
    keys: Vec<String>,
    cancel: Cancel,
    blocker: Blocker,
}

impl Host {
    /// Asks the handler `method` of Node and waits, at most `timeout`. Do not hold a lock that a call from that handler
    /// could need.
    pub fn call(&self, method: &str, params: &Value, body: &[u8], timeout: Duration) -> Result<Reply, HostError> {
        if READER.with(Cell::get) {
            return Err(HostError::new("GONE", format!("{method}: a host call on the reading thread is never answered")));
        }
        let gone = || HostError::new("GONE", "the server is gone");
        let id = self.calls.0.next.fetch_add(1, Ordering::Relaxed);
        let (answer, answered) = sync_channel(1);
        {
            // looked at under the lock, so that a cancel or the end cannot slip between the look and the entry
            let mut state = self.calls.state();
            if state.closed {
                return Err(gone());
            }
            if self.cancel.is_set() {
                return Err(HostError::new("CANCELLED", "the call was cancelled"));
            }
            state.waiting.insert(id, Waiting { request: self.request, keys: self.keys.clone(), answer });
        }
        let head = Outgoing::Host { id, m: method, p: params, of: Some(self.request) };
        if let Err(e) = self.calls.0.out.try_send(&head, body) {
            self.calls.state().waiting.remove(&id);
            return Err(match e.kind() {
                std::io::ErrorKind::InvalidData => HostError::new("TOO_LARGE", format!("{method}: the call is over the size limit of a frame")),
                _ => gone(),
            });
        }
        let _spare = self.blocker.wait();
        match answered.recv_timeout(timeout) {
            Ok(answer) => answer,
            Err(RecvTimeoutError::Disconnected) => Err(gone()),
            Err(RecvTimeoutError::Timeout) => {
                if self.calls.state().waiting.remove(&id).is_some() {
                    self.calls.0.out.send(&Outgoing::HostCancel { id }, &[]);
                    Err(HostError::new("TIMEOUT", format!("{method} took over {} ms", timeout.as_millis())))
                } else {
                    // answered between the end of the wait and the look
                    answered.try_recv().unwrap_or_else(|_| Err(gone()))
                }
            }
        }
    }

    /// [`Host::call`] for an answer that is a JSON value.
    #[allow(dead_code)] // for the services
    pub fn ask<T: serde::de::DeserializeOwned>(&self, method: &str, params: &Value, timeout: Duration) -> Result<T, HostError> {
        let reply = self.call(method, params, &[], timeout)?;
        T::deserialize(&reply.value).map_err(|e| HostError::new("BAD_ANSWER", format!("{method}: {e}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sched::{Lane, Pool};

    #[test]
    fn answers_cancel_timeout_and_the_end() {
        let calls = Calls::new(Out::new(Box::new(std::io::sink())));
        let pool = Pool::start().unwrap();
        let (cancel, wait) = (Cancel::default(), Duration::from_secs(5));
        let host = calls.of_request(7, vec!["k".into()], cancel.clone(), pool.blocker(Lane::Heavy));
        let ask = || {
            let host = host.clone();
            std::thread::spawn(move || host.call("m", &Value::Null, &[], wait).map(|r| r.value))
        };
        let pending = |n: usize| {
            while calls.state().waiting.len() != n {
                std::thread::yield_now();
            }
        };
        let first = ask();
        pending(1);
        assert_eq!(calls.keys_of(1), ["k"]);
        calls.answered(1, Ok(Value::from(3).into()));
        assert_eq!(first.join().unwrap(), Ok(Value::from(3)));
        assert_eq!(host.call("m", &Value::Null, &[], Duration::from_millis(5)).err().unwrap().code, "TIMEOUT");
        let second = ask();
        pending(1);
        cancel.set();
        calls.cancelled(7);
        assert_eq!(second.join().unwrap().unwrap_err().code, "CANCELLED");
        let host = calls.of_request(8, Vec::new(), Cancel::default(), pool.blocker(Lane::Inline));
        let third = std::thread::spawn(move || host.call("m", &Value::Null, &[], wait).map(|r| r.value));
        pending(1);
        calls.closing();
        assert_eq!(third.join().unwrap().unwrap_err().code, "GONE");
    }
}
