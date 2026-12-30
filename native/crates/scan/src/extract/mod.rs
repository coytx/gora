pub mod clients;
pub mod dispatch_state;
pub mod dispatcher;
pub mod drizzle;
pub mod fastapi;
pub mod flask;
pub mod flow;
pub mod flow_calls;
pub mod flow_db;
pub mod flow_exits;
pub mod flow_external;
pub mod flow_queue;
pub mod hono;
pub mod index;
pub mod jsonc;
pub mod links;
pub mod logic_graph;
pub mod node_http;
pub mod ordered;
pub mod prisma;
pub mod project;
pub mod py_parse;
pub mod py_registry;
pub mod python;
pub mod resolve;
pub mod sql_tables;
pub mod sqlalchemy;
pub mod types;
pub mod zod;

pub use index::{ExtractOptions, ExtractResult};
pub use project::{ProjectExtractOptions, UnitTexts};

/// One extraction of `opts.root`, on a thread of its own with the stack the syntax trees need.
pub fn extract_structure(opts: &ExtractOptions) -> std::io::Result<ExtractResult> {
    crate::with_deep_stack(|| index::run(opts))
}

/// What a refresh runs: detect the units, then either the plain extraction or one per unit.
pub fn extract_project(opts: ProjectExtractOptions) -> std::io::Result<Result<ExtractResult, String>> {
    crate::with_deep_stack(move || project::run_project(opts))
}
