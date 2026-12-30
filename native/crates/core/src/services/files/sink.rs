//! The changes of a pass on their way to Node's database, one batch at a time, each waited for.
use crate::wire::Out;
use gora_files::SharedFileChange;
use gora_files::index::ChangeSink;
use gora_files::service::metadata_updates;
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

/// `PERSIST_BATCH`: what one transaction of Node takes.
const BATCH: usize = 1000;
const ACK_WAIT: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
pub struct Ack {
    seq: u64,
    ok: bool,
    error: Option<String>,
}

#[derive(Default)]
struct State {
    next: u64,
    closed: bool,
    waiting: HashMap<u64, SyncSender<Result<(), String>>>,
}

#[derive(Default)]
pub struct Acks(Mutex<State>);

impl Acks {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn open(&self) {
        self.state().closed = false;
    }

    /// Every wait ends with an error, and no new one starts.
    pub fn close(&self) {
        let mut state = self.state();
        state.closed = true;
        state.waiting.clear();
    }

    /// False when nothing waits for this number (too late, or never asked).
    pub fn answer(&self, ack: Ack) -> bool {
        let Some(sender) = self.state().waiting.remove(&ack.seq) else { return false };
        let result = if ack.ok { Ok(()) } else { Err(ack.error.unwrap_or_else(|| "Node could not store the changes".into())) };
        sender.send(result).is_ok()
    }
}

pub struct NodeSink {
    pub out: Out,
    pub acks: std::sync::Arc<Acks>,
    pub files_root: String,
}

impl ChangeSink for NodeSink {
    fn on_changes(&mut self, changes: &[SharedFileChange]) -> Result<(), String> {
        let updates = metadata_updates(changes, &self.files_root);
        for batch in updates.chunks(BATCH) {
            let (sender, answer) = mpsc::sync_channel(1);
            let seq = {
                let mut state = self.acks.state();
                if state.closed {
                    return Err("the file index is stopping".into());
                }
                state.next += 1;
                let seq = state.next;
                state.waiting.insert(seq, sender);
                seq
            };
            self.out.event("files.metadata", &json!({ "seq": seq, "updates": batch }));
            let result = answer.recv_timeout(ACK_WAIT);
            self.acks.state().waiting.remove(&seq);
            match result {
                Ok(result) => result?,
                Err(_) => return Err("Node did not acknowledge the changes".into()),
            }
        }
        Ok(())
    }
}
