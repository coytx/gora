//! What a service gets and gives back.
use crate::host::Host;
use crate::wire::Out;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// What a job answers: a small JSON value and, when there is one, a body that Node passes on unparsed.
pub struct Reply {
    pub value: Value,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn new(value: Value, body: impl Into<Vec<u8>>) -> Reply {
        Reply { value, body: body.into() }
    }
    /// Nothing but a ready JSON text.
    pub fn json(body: String) -> Reply {
        Reply::new(Value::Null, body)
    }
}

impl From<Value> for Reply {
    fn from(value: Value) -> Self {
        Reply { value, body: Vec::new() }
    }
}

/// An error Node can act on; any other error arrives there as `INTERNAL`.
#[derive(Debug)]
pub struct Coded(pub &'static str, pub String);

impl std::fmt::Display for Coded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.1)
    }
}
impl std::error::Error for Coded {}

pub fn fail(code: &'static str, message: impl Into<String>) -> anyhow::Error {
    Coded(code, message.into()).into()
}

/// The code of a refusal as it goes to Node, where `TOO_LARGE` means a broken pipe and counts against the feature.
pub fn refusal_code(code: &'static str) -> &'static str {
    if code == "TOO_LARGE" { "REFUSED" } else { code }
}

pub fn no_method(method: &str) -> anyhow::Error {
    fail("NO_METHOD", format!("gora-core has no method {method}"))
}

/// Long jobs look at this between steps.
#[derive(Clone, Default)]
pub struct Cancel(Arc<AtomicBool>);

impl Cancel {
    pub fn is_set(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
    pub fn set(&self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// One call. `method` is the part after the service's name.
pub struct Request {
    pub id: u64,
    pub method: String,
    pub params: Value,
    pub body: Vec<u8>,
    pub cancel: Cancel,
    pub events: Out,
    /// What this call may ask Node meanwhile.
    pub host: Host,
}

impl Request {
    /// The event `progress` of this call.
    pub fn progress(&self, mut fields: Value) {
        if let Some(map) = fields.as_object_mut() {
            map.insert("id".into(), json!(self.id));
        }
        self.events.event("progress", &fields);
    }
}

/// The parameters of a call as `T`.
pub fn params<T: DeserializeOwned>(value: &Value) -> anyhow::Result<T> {
    T::deserialize(value).map_err(|e| fail("BAD_REQUEST", e.to_string()))
}
