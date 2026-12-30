//! Fonts, pictures and screenshots of the canvas: the file and pixel work of «Схема» around `gora-canvas`.
//!
//! What needs the network, a browser, the asset store or the database is behind a trait; the process that links this crate
//! provides it. One [`gora_canvas::fs_write::CanvasWriter`] per process carries every write.
pub mod canvas_fonts;
pub mod canvas_png;
pub mod chat_images;
pub mod fidelity;
pub mod ffmpeg;
pub mod google_fonts;
mod host;
pub mod media_import;
mod node;
pub mod shots;

pub use host::MediaImportHost;
