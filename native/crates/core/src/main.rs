//! `gora-core`: the process that does Gora's file work and heavy computing, so that the Node server never waits for it.
//! It lives exactly as long as its stdin: when the server goes away, so does it.
mod frames;
mod host;
mod registry;
mod reply;
mod sched;
mod services;
mod wire;

use anyhow::Result;
use gora_proto::{Incoming, Outgoing, VERSION};
use std::collections::HashMap;
use std::io::BufReader;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

/// How long writes that are running may take after the server is gone.
const WRITE_GRACE: Duration = Duration::from_secs(2);

/// For every thread that asks for no size of its own (rayon's too): JSON trees as deep as `gora_canvas::json::MAX_JSON_DEPTH`
/// are read, copied and written by recursion.
const THREAD_STACK: &str = "16777216";

fn main() -> Result<()> {
    // SAFETY: no other thread is running yet
    unsafe { std::env::set_var("RUST_MIN_STACK", THREAD_STACK) };
    std::panic::set_hook(Box::new(|info| wire::log(&format!("panic: {info}"))));
    let out = wire::Out::new(Box::new(std::io::BufWriter::new(std::io::stdout())));
    let pool = sched::Pool::start()?;
    let registry = Arc::new(registry::Registry::new(&out));
    let calls = host::Calls::new(out.clone());
    host::mark_reader();
    let live: Arc<Mutex<HashMap<u64, reply::Cancel>>> = Arc::default();
    out.send(&Outgoing::Hello { version: VERSION, build: env!("CARGO_PKG_VERSION") }, &[]);
    let mut input = BufReader::new(std::io::stdin());
    while let Some((frame, body)) = frames::read(&mut input)? {
        match frame {
            frames::Frame::Good(Incoming::Call { id, m, p, u }) => {
                let cancel = reply::Cancel::default();
                live.lock().unwrap_or_else(PoisonError::into_inner).insert(id, cancel.clone());
                let (registry_of_job, out, live, calls, pool_of_job) = (registry.clone(), out.clone(), live.clone(), calls.clone(), pool.clone());
                let method = m.clone();
                let held = u.map(|u| calls.keys_of(u)).unwrap_or_default();
                registry.dispatch(&pool, &m, p, held, move |params, lane, keys| {
                    Box::new(move || {
                        let host = calls.of_request(id, keys, cancel.clone(), pool_of_job.blocker(lane));
                        let request = reply::Request { id, method, params, body, cancel, events: out.clone(), host };
                        registry_of_job.run(request, &out);
                        live.lock().unwrap_or_else(PoisonError::into_inner).remove(&id);
                    })
                });
            }
            frames::Frame::Good(Incoming::Cancel { id }) => {
                if let Some(cancel) = live.lock().unwrap_or_else(PoisonError::into_inner).get(&id) {
                    cancel.set();
                    calls.cancelled(id);
                }
            }
            frames::Frame::Good(Incoming::HostOk { id, r }) => calls.answered(id, Ok(reply::Reply::new(r, body))),
            frames::Frame::Good(Incoming::HostErr { id, code, message }) => calls.answered(id, Err(host::HostError { code, message })),
            frames::Frame::Bad { id: Some(id), host: true, message } => calls.answered(id, Err(host::HostError { code: "BAD_ANSWER".into(), message })),
            frames::Frame::Bad { id: Some(id), host: false, message } => out.send(&Outgoing::Err { id, code: "BAD_REQUEST", message: &message }, &[]),
            frames::Frame::Bad { id: None, message, .. } => wire::log(&format!("a frame that cannot be read: {message}")),
        }
    }
    // The jobs still running have nobody to answer to; writes are let finish.
    for cancel in live.lock().unwrap_or_else(PoisonError::into_inner).values() {
        cancel.set();
    }
    calls.closing();
    registry.closing();
    pool.wait_keyed(WRITE_GRACE);
    std::process::exit(0)
}
