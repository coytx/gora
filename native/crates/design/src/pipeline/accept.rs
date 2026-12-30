//! `pipeline/accept.ts`: the owner's acceptance of a built screen. Agents have no way in.
use super::status::{PipelineInput, ScreenView, screen_views};
use crate::checks::run_model_checks;
use crate::error::Result;
use crate::host::Host;
use crate::keys::{design_file_path, sha256_hex};
use crate::model::text;
use crate::profile::{AcceptInput, Acceptance, Note, accept_screen, note_screen, unaccept_screen};
use crate::shots::live_shots;
use crate::store::LoadedDesign;

#[derive(Debug)]
pub struct Refusal {
    /// "no-screen", "not-built", "no-shots" or "shots-changed".
    pub code: &'static str,
    pub message: String,
}

fn refused<T>(code: &'static str, message: impl Into<String>) -> Result<std::result::Result<T, Refusal>> {
    Ok(Err(Refusal { code, message: message.into() }))
}

pub struct Screen<'a> {
    pub project_id: &'a str,
    pub loaded: &'a LoadedDesign,
    pub screen: &'a str,
}

fn view_of(host: &dyn Host, at: &Screen) -> Option<ScreenView> {
    let reports = run_model_checks(&at.loaded.model(), None);
    let input = PipelineInput { loaded: at.loaded, project_id: at.project_id, now: host.now(), reports: &reports };
    screen_views(host, &input).into_iter().find(|v| v.key == at.screen)
}

fn exists(at: &Screen) -> bool {
    at.loaded.screens.iter().any(|s| text(s, "key") == at.screen)
}

const NO_SCREEN: &str = "No such screen in the design.";

fn note_id(host: &dyn Host) -> impl Fn() -> String + '_ {
    move || format!("note-{}", host.random_hex(5))
}

pub struct Accept<'a> {
    pub comment: Option<&'a str>,
    /// Accept with no picture at all.
    pub without_shots: bool,
    /// The pictures the owner was shown.
    pub seen_shot_ids: Option<&'a [String]>,
}

/// Accept a screen that is built (or already accepted: it is accepted again as it is now).
pub fn accept_screen_now(host: &dyn Host, at: &Screen, accept: &Accept) -> Result<std::result::Result<(Acceptance, ScreenView), Refusal>> {
    if !exists(at) {
        return refused("no-screen", NO_SCREEN);
    }
    let before = view_of(host, at);
    let status = before.as_ref().map_or("unknown", |v| v.status);
    if status != "built" && status != "accepted" {
        return refused(
            "not-built",
            format!("The screen is {status}: only a built screen can be accepted (the code is found and the checks are clean)."),
        );
    }
    let shots: Vec<String> = live_shots(host, at.project_id).into_iter().filter(|s| s.screen == at.screen).map(|s| s.id).collect();
    if shots.is_empty() && !accept.without_shots {
        return refused("no-shots", "The screen has no pictures: attach them, or accept it without pictures explicitly.");
    }
    if let Some(seen) = accept.seen_shot_ids {
        let mut seen = seen.to_vec();
        let mut now = shots.clone();
        seen.sort_unstable();
        now.sort_unstable();
        if seen.join(",") != now.join(",") {
            return refused("shots-changed", "The pictures changed while you were looking: look at the new ones, then accept.");
        }
    }
    let content = design_file_path(at.screen).and_then(|p| at.loaded.file(&p).map(str::to_owned)).unwrap_or_default();
    let input = AcceptInput {
        screen: at.screen,
        hash: &sha256_hex(&content),
        shot_ids: &shots,
        comment: accept.comment,
        without_shots: shots.is_empty(),
    };
    let acceptance = accept_screen(host.kv(), at.project_id, &input, host.now(), &note_id(host))?;
    match view_of(host, at) {
        Some(view) => Ok(Ok((acceptance, view))),
        None => refused("no-screen", NO_SCREEN),
    }
}

/// Take the acceptance back; the comment says what to fix and stays on the card. Returns whether it was accepted.
pub fn unaccept_screen_now(host: &dyn Host, at: &Screen, comment: Option<&str>) -> Result<std::result::Result<(bool, ScreenView), Refusal>> {
    if !exists(at) {
        return refused("no-screen", NO_SCREEN);
    }
    let was = unaccept_screen(host.kv(), at.project_id, at.screen, comment, host.now(), &note_id(host))?;
    match view_of(host, at) {
        Some(view) => Ok(Ok((was, view))),
        None => refused("no-screen", NO_SCREEN),
    }
}

/// A comment on the card that changes no acceptance.
pub fn comment_screen_now(host: &dyn Host, at: &Screen, comment: &str) -> Result<std::result::Result<Note, Refusal>> {
    if !exists(at) {
        return refused("no-screen", NO_SCREEN);
    }
    Ok(Ok(note_screen(host.kv(), at.project_id, at.screen, comment, host.now(), "comment", &note_id(host))?))
}
