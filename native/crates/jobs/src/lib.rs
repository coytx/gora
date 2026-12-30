//! Heavy file work of the server outside «Схема»: the janitor's scans and deletes, the file manager's writes,
//! trash, versions, archives and searches, fingerprints of check runs, the process table and worktree chores.
//! Every long job takes a [`Control`]: it can be cancelled, reports progress and takes turns at the disk.
pub mod archive;
pub mod control;
pub mod drive;
pub mod error;
pub mod fsx;
pub mod git;
pub mod janitor;
pub mod node_modules;
pub mod procs;
pub mod remove;
pub mod search;
pub mod verify;
pub mod zip;

pub use control::{Control, DiskGate};
pub use error::{Code, Error, Result};
