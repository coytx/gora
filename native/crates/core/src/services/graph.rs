//! `graph.<op>`: the layouts of `gora_graph`. The body is the arguments as one JSON object, the reply body the result.
//! The other builders stay in Node: passing their input over costs more than the work.
use crate::registry::{Plan, Service};
use crate::reply::{Reply, Request, fail};
use crate::sched::Lane;
use serde_json::Value;

const LAYOUTS: [&str; 6] = ["layout_structure", "layout_grid", "route_around", "flow_layout", "sequence_layout", "check_layout"];

pub struct Graph;

impl Service for Graph {
    fn plan(&self, method: &str, _params: &Value) -> Option<Plan> {
        LAYOUTS.contains(&method).then(|| Lane::Heavy.into())
    }

    fn call(&self, request: Request) -> anyhow::Result<Reply> {
        let input = std::str::from_utf8(&request.body).map_err(|_| fail("BAD_REQUEST", "the input is not UTF-8"))?;
        gora_graph::api::call(&request.method, input).map(Reply::json).map_err(|e| fail("GRAPH", e.to_string()))
    }
}
