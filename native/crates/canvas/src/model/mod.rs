//! The document model of the screen canvas: the node model of a Figma file (`fills`, `layoutMode`, `interactions` ...), plus Gora's
//! own layer (`gora`: bind, go, role, note). Fields Gora does not know are kept in `ext`.
mod board;
pub mod color;
mod document;
pub(crate) mod enums;
mod node;
mod values;
mod variables_file;

pub use board::*;
pub use color::{is_hex_color, is_token, normalize_color, normalize_color_str};
pub use document::*;
pub use enums::*;
pub use node::{Field, FieldValue, Node, is_container, is_id, parse_field};
pub(crate) use node::field_message;
pub use values::*;
pub use variables_file::*;

pub use crate::js::round4;
