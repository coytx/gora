//! Port of the pure computing of the «Схема» canvas (`src/renderer/features/structure`): layouts, routing and the
//! model builders. No I/O and no clock, so the same crate serves the sidecar and WASM.
//!
//! Output matches the TypeScript byte for byte once written with [`gora_jsval::stringify`]; [`api`] does that.

pub mod api;
pub mod canvas;
pub mod check;
pub mod fdlibm;
pub mod flow;
pub mod geom;
pub mod graph;
pub mod grid;
pub mod layout;
pub mod model;
pub mod route;
pub mod sequence;

mod js;

pub use js::Collation;

/// What a call can refuse.
#[derive(Debug)]
pub enum Error {
    /// The input is not the JSON the call expects.
    Json(serde_json::Error),
    /// The input is well formed but cannot be drawn (the TypeScript would have thrown).
    Invalid(&'static str),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Json(e) => write!(f, "bad input: {e}"),
            Error::Invalid(why) => f.write_str(why),
        }
    }
}

impl std::error::Error for Error {}

impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error::Json(e)
    }
}
