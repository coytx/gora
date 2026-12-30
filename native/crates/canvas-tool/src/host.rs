//! What the tool needs from the process around it. Every call blocks; the implementation forwards it to Node.
use crate::render::{ByBrowser, Drawing, Measure, Picture, SheetItem};
use gora_canvas::figma::FontUse;
use gora_canvas::tokens::CanvasTheme;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// `ChatRootInfo`: where the chat works.
#[derive(Clone, Debug)]
pub struct ChatInfo {
    pub root: PathBuf,
    pub project_id: String,
    pub project_path: Option<PathBuf>,
}

/// `ProjectToolContextLike`.
#[derive(Clone, Debug, Default)]
pub struct Context {
    pub chat_id: String,
    pub run_id: Option<String>,
    pub sub_chat_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Claim {
    pub key: String,
    pub by: String,
    pub expires_at: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Rejected {
    pub key: String,
    pub until: f64,
}

#[derive(Clone, Debug, Default)]
pub struct ClaimResult {
    /// The keys claimed, in the order asked.
    pub claimed: Vec<String>,
    pub rejected: Vec<Rejected>,
}

/// One page of the headless browser, open while a closure of [`Host::picture`] runs.
pub trait Page {
    /// Runs a script and returns its value.
    fn evaluate(&mut self, script: &str) -> Result<Value, String>;
    fn resize(&mut self, height: u32) -> Result<(), String>;
    /// The PNG of the viewport.
    fn screenshot(&mut self) -> Result<Vec<u8>, String>;
}

pub type PageWork<'a> = dyn FnMut(&mut dyn Page) -> Result<(), String> + 'a;

pub trait Host: Send + Sync {
    /// The project of a chat (`resolveChatInfo`).
    fn chat_info(&self, chat_id: &str) -> Option<ChatInfo>;
    /// Whether the structure map is on for the project.
    fn enabled(&self, project_id: &str) -> bool;
    /// The run a call belongs to, taken when the call arrives.
    fn run_of(&self, context: &Context) -> Option<String> {
        context.run_id.clone()
    }
    /// Whether the owner stopped that run.
    fn run_cancelled(&self, run_id: &str) -> bool;
    /// Milliseconds since the epoch.
    fn now(&self) -> f64;

    /// An error when the claims cannot be read: that is not "nobody holds it".
    fn claim_on(&self, project_id: &str, key: &str, now: f64) -> Result<Option<Claim>, String>;
    fn claim_screens(&self, project_id: &str, by: &str, keys: &[String], now: f64) -> ClaimResult;
    /// `keys: None` releases all claims of `by`. Returns the keys released.
    fn release_screens(&self, project_id: &str, by: &str, keys: Option<&[String]>, now: f64) -> Vec<String>;

    /// A file named by path among the files of this chat.
    fn locate_file(&self, chat_id: &str, path: &str) -> Result<PathBuf, String>;
    /// `ffmpeg` to a WebP of at most `max_side` pixels a side.
    fn to_webp(&self, input: &Path, output: &Path, max_side: u32) -> Result<(), String>;

    fn browser_available(&self) -> bool;
    /// How many pictures the browser takes side by side.
    fn browser_parallel(&self) -> usize;
    /// Loads ready HTML in a viewport and runs `work` on the page. No network.
    fn picture(&self, html: &str, width: u32, height: u32, scale: f64, work: &mut PageWork<'_>) -> Result<(), String>;

    /// Whether boards may be drawn without the browser now (pictures of the two are kept apart).
    fn paints(&self) -> bool {
        false
    }
    /// The picture and figures of a board; `browser` draws it with [`Host::picture`].
    fn draw(&self, _board: &Drawing<'_, '_>, browser: &mut ByBrowser<'_, Measure>) -> Result<Measure, String> {
        browser()
    }
    /// The contact sheet of boards already drawn.
    fn sheet(&self, _items: &[SheetItem], _theme: CanvasTheme, browser: &mut ByBrowser<'_, Picture>) -> Result<Picture, String> {
        browser()
    }

    /// The reviewer with eyes. `images` are base64 PNGs.
    fn critic(&self, system: &str, user: &str, images: &[String]) -> Result<String, String>;

    /// Downloads the families from Google Fonts into the project (`downloadGoogleFonts`). Failures are not the call's.
    fn download_fonts(&self, root: &Path, uses: &[FontUse]);

    /// Where pictures of `shot` go; `None`: `<root>/.gora/design/canvas-shots`.
    fn shots_dir(&self, _root: &Path) -> Option<PathBuf> {
        None
    }
}
