//! The independent critic: the rubric a reviewer with eyes gets, the prompt, and the reading of its answer.
use gora_canvas::plan::skill::{CANVAS_CRAFT_RULES, CANVAS_PAGE_RULES};
use gora_canvas::plan::{DesignPlan, MAX_BLOCKS, MAX_PLACES, plan_of};
use gora_canvas::uikit::is_ui_kit_board;
use gora_canvas::{Board, js};
use gora_jsval::js_take;
use serde_json::Value;
use std::sync::Arc;

/// From this width a page is judged as a page of a website.
const PAGE_FROM: f64 = 900.0;

fn listed(rules: &[&str]) -> String {
    rules.iter().map(|r| format!("- {r}")).collect::<Vec<_>>().join("\n")
}

fn rubric() -> String {
    [
        r#"You are an independent design reviewer of phone and web screens drawn on a canvas by another agent. You did not draw them and you owe the author nothing."#.to_string(),
        r#"You get contact sheets or pictures of the boards in the light theme and then in the dark theme, the brief, and the output of the automatic layout check."#.to_string(),
        r#"Look at the pictures, not at the text. Judge only what you see. Check, in this order:"#.to_string(),
        r#"1. Flow: one main action per screen, nothing that contradicts itself (a chat that waits and works at once), no dead ends."#.to_string(),
        r#"2. Hierarchy: what is first, second, third by weight and size; is there one accent."#.to_string(),
        r#"3. Grid and alignment: a straight left edge, equal margins (16), content not stuck to the screen edge, the bottom bar at the bottom, a floating button in the corner and not in the flow."#.to_string(),
        r#"4. Consistency across boards: the same element looks the same everywhere (bars, buttons, list rows, counters, icons with one meaning)."#.to_string(),
        r#"5. Type: few sizes, readable (12 px and below is a defect), headings differ from body."#.to_string(),
        r#"6. States and emptiness: no half-empty screens, long text clipped, tap targets under 44 px, unclear icons."#.to_string(),
        r#"7. Both themes: contrast, nothing lost in dark."#.to_string(),
        format!("{}\n{}", r#"The author works by these rules (the skill canvas-design); a break of one is at least major, and inventing nothing counts too:"#, listed(&CANVAS_CRAFT_RULES)),
        r#"Severity: blocker = the screen looks broken or cannot be used (overlap, clipped, in the wrong place, unreadable); major = visibly wrong or inconsistent; minor = polish."#.to_string(),
        r#"Answer with ONLY a JSON object: {"summary":"one or two sentences","findings":[{"board":"<board id or null>","severity":"blocker|major|minor","what":"what is wrong, with the node id if you know it","fix":"the change to make"}]}. At most 30 findings, the worst first. No prose outside the JSON."#.to_string(),
    ]
    .join("\n")
}

/// For a page as wide as a desktop: neat is not enough, it has to be worth looking at.
fn page_rubric() -> String {
    [
        r#"Depth of content, on every board: a block that is only an outline of the thing is major. A field to post with that takes nothing but text, a list of equal rows of one kind, an item with no actions, a chart with no axes: name what real data and actions are missing and where they go."#.to_string(),
        r#"Some boards are pages of a website. First say to yourself which kind each one is. A working tool (tables, settings, a dashboard) is judged by the list above only."#.to_string(),
        r#"A page that sells or tells (a landing, the front page of a media or a shop, a product, a game, an event) is judged as an art director would, and this comes FIRST; for such a page a picture that bleeds, type that is cropped and planes that overlap are means, not mistakes:"#.to_string(),
        r#"A. Is there one image the page is remembered by? Flat or one-colour boxes where pictures belong, a page with no picture at all: blocker."#.to_string(),
        r#"B. Depth and light: planes in front of each other, one light, pictures in one palette; or everything on one flat plane (major)."#.to_string(),
        r#"C. Contrast of scale: something really large next to something small and exact; or every heading of nearly the same size (major)."#.to_string(),
        r#"Names set in plain text or a letter in a square where a drawn logo or emblem belongs (projects, games, coins, teams): major; say what the mark should show."#.to_string(),
        r#"D. Rhythm: neighbouring sections differ; or one row of equal cards after another (major)."#.to_string(),
        r#"E. Belonging: with the logo covered it could be any site made by a template (major). Say what of this product's own world is missing."#.to_string(),
        r#"In `fix` give the concrete change: what the picture shows, how big, what goes behind and in front."#.to_string(),
        format!("{}\n{}", r#"The author's rules for such pages:"#, listed(&CANVAS_PAGE_RULES)),
    ]
    .join("\n")
}

/// Before the art director the customer speaks.
fn customer_rubric() -> String {
    [
        r#"FIRST be the customers. For each person of the plan look at the first screen for 5 seconds, as someone who came by chance and owes nothing. Say to yourself in their words: what is this, what is in it for me, what do I press, why would I stay, why would I come back tomorrow. What you cannot answer from the picture alone is a finding; do not fill it in from the plan."#.to_string(),
        r#"- What it is or what it gives is not clear in 5 seconds: blocker. No single next step, or several that shout equally: blocker."#.to_string(),
        format!(r#"- Too much at once: a navigation of more than {MAX_PLACES}-7 places, several rows of tabs and filters over a list, more than {MAX_BLOCKS} blocks of equal weight: blocker. Name what to cut and where it goes. Fewer things done large beat many small ones."#),
        r#"- Thin and dull: small equal cards, no lead, no picture that makes one want to look, numbers and words that could be on any site: major, a blocker on a page that sells."#.to_string(),
        r#"- No reason to trust, no answer to the fear named in the plan, nothing that brings the person back: major."#.to_string(),
        r#"- A small screen is not the large one squeezed. On the phone picture: is the one thing on the first screen, is the main action under the thumb, is the navigation 3-5 places, what of the large one was dropped or folded? A phone board that is the same column of everything: blocker."#.to_string(),
        r#"Would you show this to the owner as finished work of a good studio? If not, there is at least one major that says why, with the change that would make it so."#.to_string(),
    ]
    .join("\n")
}

/// An element in the UI kit, before any screen has it.
fn kit_rubric() -> String {
    [
        r#"The boards are the UI KIT of the project: elements (components) that will stand on every screen, not screens. Judge each element and the set; the parts about flow, first screen, pages and navigation do not apply."#.to_string(),
        r#"- Beautiful by itself: proportion, one clear first thing, air, real content in it. A plain box with a label is a major: say what would give it character from this product's own world."#.to_string(),
        r#"- The brand: its colours by role, its type, its shapes, its mood (given below). An element that would fit any site: major."#.to_string(),
        r#"- One family: the same radius, border, shadow, height of controls, type sizes, icon weight and inner spacing in all of them. Name the two elements that disagree and which one is right. The same thing made twice: major."#.to_string(),
        r#"- Alive: the states a person meets (hover or pressed, chosen, disabled, loading, long text, no picture). Missing for a control: major."#.to_string(),
        r#"- On a phone: does it hold at 358 px wide, is what one presses 44 px high there."#.to_string(),
    ]
    .join("\n")
}

/// The kit's rubric for the UI kit; for screens the customer first, and the page part when one of them is as wide as a page.
pub fn critic_rubric(boards: &[Arc<Board>]) -> String {
    if !boards.is_empty() && boards.iter().all(|b| is_ui_kit_board(b)) {
        return format!("{}\n\n{}", rubric(), kit_rubric());
    }
    let mut parts = vec![rubric(), customer_rubric()];
    if boards.iter().any(|b| b.nodes.first().and_then(|n| n.w).unwrap_or(0.0) >= PAGE_FROM) {
        parts.push(page_rubric());
    }
    parts.join("\n\n")
}

/// The plan in the critic's hands: who looks, what they were promised, what this screen owes them.
fn plan_text(plan: &DesignPlan, boards: &[Arc<Board>]) -> String {
    let mut screens: Vec<&gora_canvas::plan::PlanScreen> = Vec::new();
    for b in boards {
        if let Some(s) = plan_of(plan, b.header.screen.as_deref(), Some(&b.header.name))
            && !screens.iter().any(|x| std::ptr::eq(*x, s))
        {
            screens.push(s);
        }
    }
    let what = if plan.kind.as_str() == "tool" { "a tool people work in: judge clarity and speed, not posters" } else { "a page that has to win somebody" };
    let mut lines = vec![format!("The plan of the author ({what}). Promise: {}. Places of the navigation: {}.", plan.promise, plan.places.join(", "))];
    lines.extend(plan.people.iter().map(|p| format!("Person: {}; comes from {}; asks: {}; fears: {}; returns for: {}.", p.who, p.from, p.question, p.fear, p.back)));
    lines.extend(screens.iter().map(|s| {
        let name = if s.name.is_empty() { &s.screen } else { &s.name };
        let blocks = s.blocks.iter().map(|b| format!("{} ({})", b.name, b.why)).collect::<Vec<_>>().join("; ");
        let cut = if s.cut.is_empty() { String::new() } else { format!("; left out: {}", s.cut.join("; ")) };
        format!("Screen {name}: in 5 seconds: {}; the one step: {}; blocks: {blocks}{cut}.", s.seconds5, s.action)
    }));
    js_take(&lines.join("\n"), 6000).to_string()
}

pub struct PromptInput<'a> {
    pub boards: &'a [Arc<Board>],
    pub plan: Option<&'a DesignPlan>,
    pub brand: &'a str,
    pub pictures: &'a [String],
    pub brief: &'a str,
    pub lint: &'a [String],
}

pub fn critic_prompt(input: &PromptInput<'_>) -> String {
    let boards = input.boards.iter().map(|b| format!("{} (#{})", b.header.name, b.header.id)).collect::<Vec<_>>().join(", ");
    let mut parts = vec![format!("Boards in the pictures (in this order, left to right, top to bottom): {boards}.")];
    if let Some(plan) = input.plan {
        parts.push(plan_text(plan, input.boards));
    }
    if !input.brand.is_empty() {
        parts.push(format!("The brand: {}", js_take(input.brand, 8000)));
    }
    if !input.brief.is_empty() {
        parts.push(format!("Brief: {}", js_take(input.brief, 3000)));
    } else if input.plan.is_none() {
        parts.push("No brief was given: judge the screens as an app a person uses with one hand on a phone.".into());
    }
    parts.push(if input.lint.is_empty() {
        "The automatic check reports nothing.".into()
    } else {
        format!("The automatic check already reports (do not repeat these unless the picture shows more):\n{}", input.lint[..input.lint.len().min(40)].join("\n"))
    });
    parts.push(if input.pictures.is_empty() {
        "The first picture is the light theme, the second the dark theme.".into()
    } else {
        format!("The pictures, in order: {}.", input.pictures.iter().enumerate().map(|(i, p)| format!("{}. {p}", i + 1)).collect::<Vec<_>>().join("; "))
    });
    parts.retain(|p| !p.is_empty());
    parts.join("\n\n")
}

#[derive(Clone, Debug, PartialEq)]
pub struct Finding {
    pub board: Option<String>,
    pub severity: &'static str,
    pub what: String,
    pub fix: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Parsed {
    pub summary: String,
    pub findings: Vec<Finding>,
    /// The whole answer, when it was not the expected JSON.
    pub raw: Option<String>,
}

/// JSON anywhere in the text; a finding with an unknown severity is a major, an unknown board a general finding.
pub fn parse_critic(text: &str, board_ids: &[&str]) -> Parsed {
    if let (Some(start), Some(end)) = (text.find('{'), text.rfind('}'))
        && end > start
        && let Some(j) = gora_canvas::json::parse(&text[start..=end])
    {
        let list = j.get("findings").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        let mut findings: Vec<Finding> = list
            .iter()
            .filter(|f| f.is_object())
            .map(|f| {
                let text_of = |k: &str| f.get(k).filter(|v| !v.is_null()).map(js::string).unwrap_or_default();
                let severity = match text_of("severity").to_lowercase().as_str() {
                    "blocker" => "blocker",
                    "minor" => "minor",
                    _ => "major",
                };
                let board = f.get("board").and_then(Value::as_str).map(|b| b.strip_prefix('#').unwrap_or(b)).filter(|b| board_ids.contains(b)).map(str::to_string);
                Finding { board, severity, what: js_take(&text_of("what"), 400).to_string(), fix: js_take(&text_of("fix"), 400).to_string() }
            })
            .filter(|f| !f.what.is_empty())
            .collect();
        findings.truncate(40);
        let summary = j.get("summary").and_then(Value::as_str).map(|s| js_take(s, 600).to_string()).unwrap_or_default();
        return Parsed { summary, findings, raw: None };
    }
    Parsed { summary: js_take(text, 300).to_string(), findings: Vec::new(), raw: Some(text.to_string()) }
}
