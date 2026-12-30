//! The log of run events (`run_events`) in its own SQLite file, owned by this process alone.
//!
//! - [`EventStore`] is the database: idempotent batch append inside an open transaction, the queries the server's panels and
//!   recovery need (the same SQL the TypeScript runs on `agents.db`), bounded retention.
//! - [`EventsService`] gives the store one thread of its own and group commit: an append is answered after the commit that
//!   holds it, at most [`DEFAULT_COMMIT_INTERVAL`] later (or at once after `flush`).
//! - [`Events`] is the method table `gora-core` wires to (`events.*`).
//!
//! Durability: WAL with `synchronous=NORMAL`. A committed batch survives a crash of this process; the last commits may be
//! lost on a power cut. Whatever was not yet committed was not answered, so the sender repeats it: the append ignores rows
//! that are already there.

mod error;
mod query;
mod retention;
mod service;
mod store;
mod usage;
mod wire;

pub use error::Error;
pub use query::{LiveSteps, LiveStepsRequest, ReplayPage, Row, ToolEvents};
pub use retention::{HeadCursor, Removed, RunHead};
pub use service::{DEFAULT_COMMIT_INTERVAL, EventsService};
pub use store::{Appended, EventStore, NewEvent, Opened};
pub use usage::Usage;
pub use wire::{Answer, Events};
