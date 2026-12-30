//! The record of a board's checks and the gate on "done": `status=review` needs a layout check without errors and a picture in both
//! themes, both taken at the current content (`qa_rev`), and no blocker from the critic at that content. Pure: the caller passes `now`.
use crate::format::push_node_line;
use crate::model::*;
use crate::tokens::CanvasTheme;
use crate::uikit::component_revs;
use gora_jsval::js_take;

/// A hash of what is drawn (the nodes), not of where the board stands, its status or its record.
pub fn qa_rev(board: &Board) -> String {
    nodes_rev(&board.nodes)
}

/// The hash of the node lines joined with newlines, over UTF-16 code units.
pub fn nodes_rev<'a>(nodes: impl IntoIterator<Item = &'a Node>) -> String {
    let (mut h1, mut h2) = (0xdead_beef_u32, 0x41c6_ce57_u32);
    let mut feed = |c: u32| {
        h1 = (h1 ^ c).wrapping_mul(2_654_435_761);
        h2 = (h2 ^ c).wrapping_mul(1_597_334_677);
    };
    let mut line = String::new();
    for (i, n) in nodes.into_iter().enumerate() {
        if i > 0 {
            feed(10);
        }
        line.clear();
        push_node_line(&mut line, n);
        if line.is_ascii() {
            line.bytes().for_each(|b| feed(u32::from(b)));
        } else {
            line.encode_utf16().for_each(|u| feed(u32::from(u)));
        }
    }
    let h1 = (h1 ^ (h1 >> 16)).wrapping_mul(2_246_822_507) ^ (h2 ^ (h2 >> 13)).wrapping_mul(3_266_489_909);
    let h2 = (h2 ^ (h2 >> 16)).wrapping_mul(2_246_822_507) ^ (h1 ^ (h1 >> 13)).wrapping_mul(3_266_489_909);
    let mut out = format!("{h2:08x}{h1:08x}");
    out.truncate(12);
    out
}

/// The components of the board as they are now, remembered as seen (light, dark) or judged (critic).
fn seen(board: &mut Board, how: Seen) {
    let revs = component_revs(board, |nodes| nodes_rev(nodes.iter().copied()));
    if revs.is_empty() {
        return;
    }
    let qa = board.header.qa.get_or_insert_default();
    qa.touch(QaPart::Comps);
    qa.comps.get_or_insert_default().insert(how, revs);
}

pub struct CheckResult {
    pub errors: f64,
    pub warns: f64,
    pub measured: bool,
}

pub fn record_check(board: &mut Board, r: CheckResult, now: f64) {
    let rev = qa_rev(board);
    let qa = board.header.qa.get_or_insert_default();
    qa.touch(QaPart::Check);
    qa.check = Some(QaCheck { rev, errors: r.errors, warns: r.warns, measured: r.measured, at: now });
}

pub fn record_shot(board: &mut Board, theme: CanvasTheme, scale: f64, now: f64) {
    let rev = qa_rev(board);
    let qa = board.header.qa.get_or_insert_default();
    qa.touch(QaPart::Shots);
    let how = match theme {
        CanvasTheme::Light => Seen::Light,
        CanvasTheme::Dark => Seen::Dark,
    };
    qa.shots.get_or_insert_default().insert(how, QaShot { rev, scale, at: now });
    seen(board, how);
}

pub struct CriticResult<'a> {
    pub blockers: f64,
    pub majors: f64,
    pub summary: &'a str,
}

pub fn record_critic(board: &mut Board, r: CriticResult<'_>, now: f64) {
    let rev = qa_rev(board);
    let qa = board.header.qa.get_or_insert_default();
    qa.touch(QaPart::Critic);
    let rounds = qa.critic.as_ref().and_then(|c| c.rounds).unwrap_or(0.0) + 1.0;
    qa.critic = Some(QaCritic { rev, blockers: r.blockers, majors: r.majors, at: now, summary: js_take(r.summary, 4000).to_string(), rounds: Some(rounds) });
    seen(board, Seen::Critic);
}

#[derive(Clone, Debug, PartialEq)]
pub struct Gate {
    pub ok: bool,
    /// What to do, in the order to do it.
    pub reasons: Vec<String>,
}

fn plural(n: f64) -> &'static str {
    if n > 1.0 { "s" } else { "" }
}

/// Whether a board may go to `review`.
pub fn review_gate(board: &Board) -> Gate {
    let rev = qa_rev(board);
    let qa = board.header.qa.as_ref();
    let mut reasons: Vec<String> = Vec::new();
    match qa.and_then(|q| q.check.as_ref()) {
        None => reasons.push("no layout check is recorded: run check {board} (it needs the headless browser)".into()),
        Some(c) if c.rev != rev => reasons.push("the board changed after the last check: run check {board} again".into()),
        Some(c) if !c.measured => reasons.push("the last check could not lay the board out (no browser): the layout rules did not run, so it does not count".into()),
        Some(c) if c.errors > 0.0 => reasons.push(format!("the last check found {} error{}: fix them (check {{board, fix:\"safe\"}} repairs some) and check again", gora_jsval::number_to_string(c.errors), plural(c.errors))),
        Some(_) => {}
    }
    for theme in [Seen::Light, Seen::Dark] {
        let name = theme.as_str();
        match qa.and_then(|q| q.shots.as_ref()).and_then(|s| s.get(&theme)) {
            None => reasons.push(format!("no picture in the {name} theme: shot {{board}} and look at it")),
            Some(s) if s.rev != rev => reasons.push(format!("the {name} picture is older than the last edit: shot {{board}} again and look at it")),
            Some(_) => {}
        }
    }
    if let Some(k) = qa.and_then(|q| q.critic.as_ref())
        && k.rev == rev
        && k.blockers > 0.0
    {
        reasons.push(format!("the critic found {} blocker{}: {}", gora_jsval::number_to_string(k.blockers), plural(k.blockers), js_take(&k.summary, 300)));
    }
    Gate { ok: reasons.is_empty(), reasons }
}
