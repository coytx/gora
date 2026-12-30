//! `scanner-gaps.ts` and the pure parts of its upstream and receiver: what the scanner missed, grouped by the shape of
//! the source line. The stored value comes in as a parameter and the caller writes it back.
pub mod mask;
pub mod report;
pub mod source;
pub mod store;
pub mod upstream;
