//! Gora's shared-file index, its name catalog and the read side of the drive, ported from
//! `server/finder/shared-files.ts`, `server/shared-files-runtime.ts` and `server/file-manager/core.ts`.
//! The SQLite file and its schema are the TypeScript ones, so either implementation can open it.

pub mod catalog;
pub mod drive;
pub mod hash;
pub mod index;
pub mod jsutil;
pub mod png;
pub mod purge;
pub mod record;
pub mod rules;
pub mod service;
pub mod stat;

pub use catalog::{Catalog, NameCatalog, NameCatalogHit, NameQuery};
pub use index::{IndexOptions, SharedFileIndex, SharedRoot};
pub use record::{ChangeKind, Error, Result, SharedCode, SharedFileChange, SharedFileRecord, State};
