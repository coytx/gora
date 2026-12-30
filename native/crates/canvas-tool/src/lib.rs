//! The agents' `canvas` tool (`main/lib/design/canvas-tool-run.ts` and the modules around it): one call of an agent, from its raw
//! arguments to the answer, on the canvas files of a working copy. Everything outside the files is asked of a [`Host`].
pub mod args;
pub mod bind;
pub mod critic;
pub mod fonts;
pub mod host;
pub mod media_import;
pub mod pick;
pub mod render;
mod runner;
pub mod turn;
mod work;

pub use host::{ChatInfo, Claim, ClaimResult, Context, Host, Page, Rejected};
pub use render::{ByBrowser, Drawing, Measure, Picture, SheetItem};
pub use runner::{CanvasTool, Options, Role};
