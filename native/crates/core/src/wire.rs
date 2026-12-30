//! The way out: one writer shared by every thread, events, and the log (stderr, one line each).
use gora_proto::{Outgoing, write_frame};
use serde_json::Value;
use std::io::Write;
use std::sync::{Arc, Mutex, PoisonError};

#[derive(Clone)]
pub struct Out(Arc<Mutex<Box<dyn Write + Send>>>);

impl Out {
    pub fn new(writer: Box<dyn Write + Send>) -> Out {
        Out(Arc::new(Mutex::new(writer)))
    }

    /// Writes one frame. A frame over the size limit is refused before anything of it is written.
    pub fn try_send(&self, head: &Outgoing<'_>, body: &[u8]) -> std::io::Result<()> {
        write_frame(&mut *self.0.lock().unwrap_or_else(PoisonError::into_inner), head, body)
    }

    pub fn send(&self, head: &Outgoing<'_>, body: &[u8]) {
        // A closed pipe means the server is gone; the reading loop sees the same and ends the process.
        let _ = self.try_send(head, body);
    }

    /// Something Node did not ask for. With an `id` in `p` it belongs to that call.
    pub fn event(&self, name: &str, p: &Value) {
        self.send(&Outgoing::Event { name, p }, &[]);
    }
}

pub fn log(message: &str) {
    let line = message.replace(['\r', '\n'], " ");
    // stderr may be closed; logging must never take the process down
    let _ = writeln!(std::io::stderr(), "{line}");
}
