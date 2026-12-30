//! The services by the first part of a method name (`canvas.doc` goes to `canvas`). A new one is a type that implements
//! [`Service`] and a line in [`Registry::new`].
use crate::host::HostError;
use crate::reply::{Coded, Reply, Request, no_method};
use crate::sched::{Lane, Pool, Task};
use crate::services;
use crate::wire::{Out, log};
use gora_proto::Outgoing;
use serde_json::Value;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

/// Where a call runs, and what it has to wait for.
pub struct Plan {
    pub lane: Lane,
    pub key: Option<String>,
}

impl From<Lane> for Plan {
    fn from(lane: Lane) -> Plan {
        Plan { lane, key: None }
    }
}

pub trait Service: Send + Sync {
    /// Called on the reading thread; `None` when this service has no such method.
    fn plan(&self, method: &str, params: &Value) -> Option<Plan>;
    fn call(&self, request: Request) -> anyhow::Result<Reply>;
    /// The server is gone.
    fn closing(&self) {}
}

pub struct Registry {
    services: Vec<(&'static str, Arc<dyn Service>)>,
}

impl Registry {
    pub fn new(out: &Out) -> Registry {
        Registry {
            services: vec![
                ("canvas", Arc::new(services::canvas::Canvas) as Arc<dyn Service>),
                ("scan", Arc::new(services::scan::Scan)),
                ("graph", Arc::new(services::graph::Graph)),
                ("files", Arc::new(services::files::Files::new(out.clone()))),
                ("raster", Arc::new(services::raster::Raster)),
                ("paint", Arc::new(services::paint::Paint)),
                ("ping", Arc::new(services::ping::Ping)),
                ("canvas_tool", Arc::new(services::canvas_tool::CanvasTool)),
                ("design", Arc::new(services::design::Design)),
                ("jobs", Arc::new(services::jobs::Jobs)),
                ("events", Arc::new(services::events::Events::default())),
                ("transcripts", Arc::new(services::transcripts::Transcripts::default())),
            ],
        }
    }

    fn find<'a>(&self, method: &'a str) -> Option<(&Arc<dyn Service>, &'a str)> {
        let (prefix, rest) = method.split_once('.')?;
        self.services.iter().find(|(name, _)| *name == prefix).map(|(_, service)| (service, rest))
    }

    fn plan(&self, method: &str, params: &Value) -> Plan {
        // `ping` and unknown methods are answered at once
        self.find(method).and_then(|(service, rest)| service.plan(rest, params)).unwrap_or_else(|| Lane::Quick.into())
    }

    /// Queues the call. `held` are the keys of the requests that wait for Node while Node makes this call: queued behind one
    /// of them it would wait for those that wait for it. `make` gets the lane and the keys held while the call runs.
    pub fn dispatch(&self, pool: &Pool, method: &str, params: Value, mut held: Vec<String>, make: impl FnOnce(Value, Lane, Vec<String>) -> Task) {
        let plan = self.plan(method, &params);
        let queued = plan.key.filter(|key| !held.contains(key));
        held.extend(queued.clone());
        pool.submit(plan.lane, queued, make(params, plan.lane, held));
    }

    fn call(&self, method: &str, mut request: Request) -> anyhow::Result<Reply> {
        if method == "ping" {
            return Ok(Reply { value: request.params, body: request.body });
        }
        let Some((service, rest)) = self.find(method) else { return Err(no_method(method)) };
        if service.plan(rest, &request.params).is_none() {
            return Err(no_method(method));
        }
        request.method = rest.to_owned();
        service.call(request)
    }

    /// Runs one call and answers it. A cancelled one is answered too, once nothing of it runs any more: until then Node
    /// cannot tell that its files are no longer being written.
    pub fn run(&self, request: Request, out: &Out) {
        let (id, method, cancel) = (request.id, request.method.clone(), request.cancel.clone());
        let cancelled = || out.send(&Outgoing::Err { id, code: "CANCELLED", message: "the call was cancelled" }, &[]);
        if cancel.is_set() {
            return cancelled();
        }
        let result = catch_unwind(AssertUnwindSafe(|| self.call(&method, request)));
        if cancel.is_set() {
            return cancelled();
        }
        let failed = |code: &str, message: &str| out.send(&Outgoing::Err { id, code, message }, &[]);
        match result {
            Ok(Ok(reply)) => {
                if let Err(e) = out.try_send(&Outgoing::Ok { id, r: &reply.value }, &reply.body)
                    && e.kind() == std::io::ErrorKind::InvalidData
                {
                    failed("TOO_LARGE", "the answer is over the size limit of a frame");
                }
            }
            Ok(Err(error)) => {
                // a refusal of Node passes on with its own code and text
                let code = error.downcast_ref::<Coded>().map(|c| c.0).or_else(|| error.downcast_ref::<HostError>().map(|e| e.code.as_str()));
                let code = code.unwrap_or("INTERNAL");
                if code == "INTERNAL" {
                    log(&format!("{method} failed: {error:#}"));
                }
                failed(code, &format!("{error:#}"));
            }
            Err(_) => failed("PANIC", &format!("{method} crashed; see the log of gora-core")),
        }
    }

    pub fn closing(&self) {
        for (_, service) in &self.services {
            service.closing();
        }
    }
}
