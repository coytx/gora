//! `events.*`: the run event log (crate `gora_events`); Node's side is `lib/runs/event-log-remote.ts`.
use crate::registry::{Plan, Service};
use crate::reply::{Reply, Request, fail};
use crate::sched::Lane;
use serde_json::Value;

#[derive(Default)]
pub struct Events(gora_events::Events);

impl Service for Events {
    fn plan(&self, method: &str, _params: &Value) -> Option<Plan> {
        matches!(
            method,
            "open" | "close" | "append" | "flush" | "replay" | "toolEvents" | "newestToolRows" | "liveSteps" | "usage" | "heads" | "remove" | "check"
        )
        .then(|| Lane::Heavy.into())
    }

    fn call(&self, request: Request) -> anyhow::Result<Reply> {
        let answer = self.0.call(&format!("events.{}", request.method), &request.params, request.body).map_err(|e| fail(e.code(), e.to_string()))?;
        Ok(Reply::new(answer.value, answer.body))
    }

    /// Commit what was appended before the process goes.
    fn closing(&self) {
        self.0.shutdown();
    }
}
