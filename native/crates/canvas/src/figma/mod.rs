//! Figma files into canvas documents: the importer, the plugin's export, the re-import merge and the import from start to end.
mod document;
mod fnode;
mod fonts;
mod import;
mod instance;
mod merge;
mod outline;
mod paint;
mod parse;
mod plugin_export;
#[cfg(feature = "native")]
mod run;
mod source;
mod variables;

/// Runs a function that walks a tree of the file by recursion with a stack of its own: a file may nest a thousand levels, more than
/// the default stack of a thread holds. (wasm has one stack; its size is the host's.)
fn deep<T: Send>(f: impl FnOnce() -> Result<T, String> + Send) -> Result<T, String> {
    #[cfg(feature = "native")]
    {
        std::thread::scope(|s| {
            let thread = std::thread::Builder::new().stack_size(32 << 20).spawn_scoped(s, f).map_err(|e| e.to_string())?;
            thread.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic))
        })
    }
    #[cfg(not(feature = "native"))]
    f()
}

pub use document::{ImportedBoard, ImportedDoc};
pub use fonts::{FontUse, collect_font_usage};
pub use import::{ImportIssue, ImportOptions, ImportReport, ImportResult, Instances, device_of, import_figma_file};
pub use merge::{Lost, MergeStats, is_figma_id, merge_import};
pub use outline::{FileOutline, OUTLINE_MAX_FRAMES, OutlineFrame, OutlinePage, outline_of};
pub use parse::{MAX_JSON_DEPTH, parse_json};
pub use plugin_export::{LIBRARY_PAGE_ID, PluginExport, parse_plugin_export, parse_plugin_export_text, render_key_of};
#[cfg(feature = "native")]
pub use run::*;
pub use source::{FigmaFileRef, FigmaSource, FigmaUrl, Unconfigured};
#[cfg(feature = "native")]
pub use source::parse_figma_url;
