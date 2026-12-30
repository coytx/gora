//! The one lock of a working copy's `.gora/design` in this process: every service that writes there takes it, as Node's writers
//! take `withDesignLock`. Reentrant on a thread; the crates' own read-modify-write steps (brand sync, screen files, the
//! design tool) stand in the same line, so wrap a whole step, not each file of it.
//! Order when both are needed: the canvas turn first (`canvas-turn.ts`, `gora_canvas_tool::CanvasTool::turns`), this lock inside.
pub use gora_design::lock::with_design_lock;
