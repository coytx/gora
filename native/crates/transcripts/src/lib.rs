//! Chat transcripts with one row per message in `transcripts.db`, a SQLite file this process alone owns.
//! It replaces the one `sub_chats.messages` value per chat: an append writes the new message only, and a page reads
//! only its own messages. Answers are ready JSON bytes that Node passes on unparsed.
//!
//! What stays in Node, applied to incoming messages before they get here: redaction of vault values, the cap on tool
//! outputs, moving pasted pictures to the asset store and the voice guard.

pub mod compact;
pub mod facts;
pub mod json;
mod readers;
mod store;

pub use compact::SliceField;
pub use readers::{ChatStats, FileStats, Wakeup};
pub use store::{Appended, Change, Error, Forked, Head, Import, Imported, PageRequest, Piece, Result, SliceRequest, Store, Target, moved_chats, read_old};
