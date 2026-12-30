//! The port of `src/main/lib/design/scan/**`: the project code scan of the «Схема» tool, drift between design and code,
//! adoption of what was found into draft design files, and the stage 3 checks over code.
pub mod answers;
pub mod bindings;
pub mod code_checks;
pub mod colors;
pub mod components;
pub mod context;
pub mod css;
pub mod detect;
pub mod drift;
pub mod extract;
pub mod facts;
mod fdlibm;
pub mod files;
pub mod graph;
pub mod js;
pub mod keys;
pub mod lint;
pub mod matching;
pub mod model;
pub mod raw;
pub mod report;
pub mod routes_next;
pub mod routes_rr;
pub mod scan;
pub mod serialize;
pub mod service;
pub mod states;
pub mod syntax;
pub mod tokens;
pub mod types;

/// Lowercase hex.
pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut out, b| {
        use std::fmt::Write;
        let _ = write!(out, "{b:02x}");
        out
    })
}
