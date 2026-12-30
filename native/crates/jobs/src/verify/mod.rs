//! The verification ledger's file work (`main/lib/verify`): command normalization, globs, the working-tree
//! snapshot and fingerprint of a check run, and which test files a diff touches.
pub mod command;
pub mod fingerprint;
pub mod glob;
pub mod select;
