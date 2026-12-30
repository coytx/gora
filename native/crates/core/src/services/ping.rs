//! `ping.host {m, p, timeoutMs?, lane?, key?}`: asks the handler `m` of Node with `p` and the body and answers what it gave. The
//! way to try the calls back to Node in a live process and in tests.
use crate::registry::{Plan, Service};
use crate::reply::{Reply, Request, fail};
use crate::sched::Lane;
use serde_json::Value;
use std::time::Duration;

pub struct Ping;

impl Service for Ping {
    fn plan(&self, method: &str, params: &Value) -> Option<Plan> {
        let lane = match params.get("lane").and_then(Value::as_str) {
            Some("quick") => Lane::Quick,
            Some("long") => Lane::Long,
            _ => Lane::Heavy,
        };
        (method == "host").then(|| Plan { lane, key: params.get("key").and_then(Value::as_str).map(str::to_owned) })
    }

    fn call(&self, request: Request) -> anyhow::Result<Reply> {
        let params = &request.params;
        let method = params.get("m").and_then(Value::as_str).ok_or_else(|| fail("BAD_REQUEST", "m is missing"))?;
        let timeout = Duration::from_millis(params.get("timeoutMs").and_then(Value::as_u64).unwrap_or(30_000));
        Ok(request.host.call(method, params.get("p").unwrap_or(&Value::Null), &request.body, timeout)?)
    }
}
