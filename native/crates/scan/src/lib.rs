//! Static project scan for «Схема»: the Rust port of `src/main/lib/structure` (walk, units, extractors). Project code is
//! only read and parsed, never run. Output JSON matches the TypeScript.
pub mod ast;
pub mod design;
pub mod extract;
pub mod fs;
pub mod groups;
pub mod js;
pub mod jsre;
pub mod keys;
pub mod mini_yaml;
mod pool;
pub mod repo_layout;
pub mod units;
pub mod walk;

pub use extract::{ExtractOptions, ExtractResult, ProjectExtractOptions, UnitTexts, extract_project, extract_structure};
pub use fs::{ExtractorFs, MemFs, NodeFs};
pub use units::{Detection, NodeDetectFs, detect_units};

/// Runs `f` on a thread with a deep stack: syntax trees of hostile or generated files nest far beyond the default.
pub fn with_deep_stack<T: Send>(f: impl FnOnce() -> T + Send) -> std::io::Result<T> {
    std::thread::scope(|scope| {
        let handle = std::thread::Builder::new().name("gora-scan".into()).stack_size(512 << 20).spawn_scoped(scope, f)?;
        handle.join().map_err(|_| std::io::Error::other("scan thread panicked"))
    })
}
pub mod structure;
