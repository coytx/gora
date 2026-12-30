//! «Схема» for the window: one WebAssembly module with two handles that keep their data on this side of the boundary.
//! [`graph::Graph`] holds the drawing of a map and lays it out; [`doc::CanvasDoc`] holds the boards of the design canvas.
//! The bindings are thin: the work is in plain functions that also run (and are tested) natively.

pub mod doc;
pub mod graph;
pub mod measure;
pub mod tree_ops;

use wasm_bindgen::JsError;

/// Bad input from JavaScript, as the exception it gets.
fn js_error(e: impl std::fmt::Display) -> JsError {
    JsError::new(&e.to_string())
}
