//! One module per service. Ready JSON goes into the body of a reply; the value holds only what Node has to look at.
pub mod canvas;
pub mod canvas_tool;
pub mod canvas_figma;
pub mod canvas_view;
pub mod design;
pub mod design_lock;
pub mod events;
pub mod files;
pub mod graph;
pub mod jobs;
pub mod paint;
pub mod ping;
pub mod raster;
pub mod scan;
pub mod transcripts;
