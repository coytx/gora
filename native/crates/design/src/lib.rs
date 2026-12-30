//! The design section of Gora outside the canvas tool: the files of `.gora/design`, their checks, approval, the layout
//! pipeline and the agents' `design` tool.
pub mod approval;
pub mod brand_canvas;
pub mod brand_rules;
pub mod checks;
pub mod error;
pub mod history;
pub mod host;
pub mod js;
pub mod keys;
pub mod lifecycle;
pub mod links;
pub mod lock;
pub mod model;
pub mod parse;
pub mod pipeline;
pub mod profile;
pub mod read_cache;
pub mod schema;
pub mod shots;
pub mod snapshot;
pub mod stage3;
pub mod store;
pub mod texts;
pub mod tool_args;
pub mod tool_run;
pub mod zod;
