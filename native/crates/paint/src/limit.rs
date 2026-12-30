//! The time one call may take: looked at between the steps of layout and painting.
use std::time::{Duration, Instant};

/// `canvas-browser.ts` gives a picture this long.
pub const DEFAULT: Duration = Duration::from_secs(30);

/// When the current call has to be done.
#[derive(Clone, Copy, Debug, Default)]
pub struct Deadline(Option<Instant>);

impl Deadline {
    pub fn after(limit: Duration) -> Deadline {
        Deadline(Instant::now().checked_add(limit))
    }

    pub fn over(self) -> bool {
        self.0.is_some_and(|at| Instant::now() >= at)
    }
}
