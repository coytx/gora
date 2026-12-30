//! The canvas core of «Схема»: the board format, its checks and its geometry, byte for byte as the TypeScript writes them.
pub mod js;
pub mod json;
pub mod jsmath;
pub mod schema;
pub mod write;

pub mod model;

pub mod brand_bridge;
mod collate;
pub mod compact;
pub mod design_keys;
pub mod edit;
pub mod format;
pub mod figma;
pub mod format_v1;
#[cfg(feature = "native")]
pub mod fs_write;
#[cfg(feature = "native")]
pub mod fs_store;
pub mod geometry;
pub mod kit;
pub mod links;
pub mod media;
pub mod migrate_v1;
pub mod plan;
pub mod prototype;
pub mod qa;
#[cfg(feature = "native")]
pub mod raster;
pub mod render;
pub mod review;
pub mod scales;
pub mod sections;
pub mod tokens;
pub mod transform;
pub mod translit;
pub mod uikit;
mod v8_error;
pub mod variables;

pub use collate::locale_compare;
pub use model::*;
