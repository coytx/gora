//! The plan an agent must have before it draws a screen (`plan.ts`): who comes, what they want and fear, the promise, the places of
//! the navigation, and for every screen its blocks with the reason each one is there.
pub mod skill;

use crate::compact::text::{num_text, slice_units, units};
use crate::js;
use crate::json;
use crate::model::Board;
use indexmap::IndexMap;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

pub use crate::kit::texts::PLAN_TEMPLATE;

/// More places than this and nobody reads the menu.
pub const MAX_PLACES: usize = 5;
pub const MAX_BLOCKS: usize = 9;
/// Screens of one plan. More is refused: a plan cut short in silence loses other people's screens.
pub const MAX_PLAN_SCREENS: usize = 400;
/// Rounds of the critic after which the remaining majors are the owner's to see.
pub const CRITIC_ROUNDS: f64 = 3.0;
/// From this width a board is a page on a computer.
const WIDE: f64 = 700.0;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PlanPerson {
    pub who: String,
    pub from: String,
    pub question: String,
    pub fear: String,
    pub back: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PlanBlock {
    pub name: String,
    pub why: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PlanScreen {
    pub screen: String,
    pub name: String,
    pub seconds5: String,
    pub action: String,
    pub blocks: Vec<PlanBlock>,
    pub cut: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlanKind {
    Page,
    Tool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlanSize {
    Phone,
    Web,
}

impl PlanKind {
    fn of(v: &Value) -> Option<Self> {
        match v.as_str()? {
            "page" => Some(Self::Page),
            "tool" => Some(Self::Tool),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Page => "page",
            Self::Tool => "tool",
        }
    }
}

impl PlanSize {
    fn of(v: &Value) -> Option<Self> {
        match v.as_str()? {
            "phone" => Some(Self::Phone),
            "web" => Some(Self::Web),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Phone => "phone",
            Self::Web => "web",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct DesignPlan {
    pub kind: PlanKind,
    pub sizes: Vec<PlanSize>,
    pub promise: String,
    pub people: Vec<PlanPerson>,
    pub places: Vec<String>,
    pub screens: Vec<PlanScreen>,
}

impl DesignPlan {
    pub fn to_value(&self) -> Value {
        json!({
            "kind": self.kind.as_str(),
            "sizes": self.sizes.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
            "promise": self.promise,
            "people": self.people.iter().map(|p| json!({ "who": p.who, "from": p.from, "question": p.question, "fear": p.fear, "back": p.back })).collect::<Vec<_>>(),
            "places": self.places,
            "screens": self.screens.iter().map(|s| json!({
                "screen": s.screen, "name": s.name, "seconds5": s.seconds5, "action": s.action,
                "blocks": s.blocks.iter().map(|b| json!({ "name": b.name, "why": b.why })).collect::<Vec<_>>(),
                "cut": s.cut,
            })).collect::<Vec<_>>(),
        })
    }

    /// `plan.json` as the tool writes it.
    pub fn to_file(&self) -> String {
        json::pretty_file(&self.to_value())
    }
}

/// A string, trimmed and cut to `max` UTF-16 units; anything else is empty.
fn str_of(v: Option<&Value>, max: usize) -> String {
    v.and_then(Value::as_str).map(|s| slice_units(js::trim(s), max)).unwrap_or_default()
}

fn list(v: Option<&Value>) -> &[Value] {
    v.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn obj(v: Option<&Value>) -> Option<&Map<String, Value>> {
    v.and_then(Value::as_object)
}

fn field(o: Option<&Map<String, Value>>, key: &str, max: usize) -> String {
    str_of(o.and_then(|o| o.get(key)), max)
}

/// The name of a screen without its size: «Главная · телефон» and «Главная · компьютер» are one screen.
pub fn screen_base(name: &str) -> String {
    static SPLIT: LazyLock<Option<Regex>> = LazyLock::new(|| {
        let s = js::SPACE_CLASS;
        Regex::new(&format!(r"{s}+[·|/—–-]{s}+|{s}*\(")).ok()
    });
    let at = SPLIT.as_ref().and_then(|r| r.find(name)).map_or(name.len(), |m| m.start());
    js::trim(&name[..at]).to_lowercase()
}

/// The plan of one screen: by its key, else by the name it was given.
pub fn plan_of<'a>(plan: &'a DesignPlan, screen: Option<&str>, name: Option<&str>) -> Option<&'a PlanScreen> {
    let by_key = screen.filter(|s| !s.is_empty()).and_then(|key| plan.screens.iter().find(|s| s.screen == key));
    by_key.or_else(|| {
        let base = screen_base(name.filter(|n| !n.is_empty())?);
        plan.screens.iter().find(|s| [&s.name, &s.screen].iter().any(|n| !n.is_empty() && screen_base(n) == base))
    })
}

fn person(v: &Value) -> PlanPerson {
    let x = v.as_object();
    PlanPerson { who: field(x, "who", 160), from: field(x, "from", 200), question: field(x, "question", 240), fear: field(x, "fear", 240), back: field(x, "back", 240) }
}

/// Reads what the agent gave over what is there (a screen replaces the one with the same key) and says everything that is missing.
pub fn merge_plan(input: &Value, old: Option<&DesignPlan>) -> (DesignPlan, Vec<String>) {
    let o = input.as_object();
    let get = |key: &str| o.and_then(|o| o.get(key));
    let mut problems: Vec<String> = Vec::new();
    let given = get("kind");
    let kind = given.and_then(PlanKind::of).unwrap_or_else(|| old.map_or(PlanKind::Page, |p| p.kind));
    if given.is_some_and(|g| g.as_str() != Some(kind.as_str())) {
        problems.push("kind is page (it has to win somebody) or tool (people work in it)".into());
    }
    let mut sizes: Vec<PlanSize> = Vec::new();
    for s in list(get("sizes")).iter().filter_map(PlanSize::of) {
        if !sizes.contains(&s) {
            sizes.push(s);
        }
    }
    if sizes.is_empty() {
        sizes = old.map_or_else(|| vec![PlanSize::Phone, PlanSize::Web], |p| p.sizes.clone());
    }
    let mut promise = str_of(get("promise"), 160);
    if promise.is_empty() {
        promise = old.map(|p| p.promise.clone()).unwrap_or_default();
    }
    let length = units(&promise);
    if length < 12 {
        problems.push("promise: one line a stranger understands in 5 seconds, in the customer's words".into());
    } else if length > 110 {
        problems.push(format!("promise is {length} characters: 110 is the most, nobody reads a paragraph in 5 seconds"));
    }

    let people: Vec<PlanPerson> = match get("people") {
        None => old.map(|p| p.people.clone()).unwrap_or_default(),
        some => list(some).iter().take(5).map(person).collect(),
    };
    if people.len() < 2 {
        problems.push("people: 2 to 4 kinds of people who really come here".into());
    }
    if people.len() > 4 {
        problems.push("people: more than 4 is nobody in particular".into());
    }
    for (i, p) in people.iter().enumerate() {
        let gone: Vec<&str> = [("who", &p.who), ("from", &p.from), ("question", &p.question), ("fear", &p.fear), ("back", &p.back)].iter().filter(|(_, v)| units(v) < 4).map(|(k, _)| *k).collect();
        if !gone.is_empty() {
            let who = if p.who.is_empty() { "?" } else { &p.who };
            problems.push(format!("people[{i}] {who}: say {}", gone.join(", ")));
        }
    }

    let places: Vec<String> = match get("places") {
        None => old.map(|p| p.places.clone()).unwrap_or_default(),
        some => list(some)
            .iter()
            .map(|x| if x.is_string() { str_of(Some(x), 60) } else { str_of(x.as_object().and_then(|o| o.get("name")), 60) })
            .filter(|s| !s.is_empty())
            .collect(),
    };
    if places.is_empty() {
        problems.push(format!("places: the navigation, at most {MAX_PLACES} places named as the customer would say them"));
    }
    if places.len() > MAX_PLACES {
        problems.push(format!(
            "places: {} is a list nobody reads, {MAX_PLACES} is the most. Group them by what a person comes to do; the rest lives inside a place, behind one «more», or in the search",
            places.len()
        ));
    }

    let mut screens: IndexMap<String, PlanScreen> = old.map(|p| p.screens.iter().map(|s| (s.screen.clone(), s.clone())).collect()).unwrap_or_default();
    for (i, v) in list(get("screens")).iter().take(MAX_PLAN_SCREENS + 1).enumerate() {
        let x = v.as_object();
        let inner = |key: &str| x.and_then(|o| o.get(key));
        let s = PlanScreen {
            screen: field(x, "screen", 120),
            name: field(x, "name", 120),
            seconds5: field(x, "seconds5", 300),
            action: field(x, "action", 160),
            blocks: list(inner("blocks")).iter().take(30).map(|b| PlanBlock { name: field(obj(Some(b)), "name", 120), why: field(obj(Some(b)), "why", 300) }).collect(),
            cut: list(inner("cut")).iter().map(|c| str_of(Some(c), 200)).filter(|c| !c.is_empty()).take(40).collect(),
        };
        let at = format!("screens[{i}] {}", if s.screen.is_empty() { "?" } else { &s.screen });
        if s.screen.is_empty() {
            problems.push(format!("{at}: give screen (its key screen:app/slug or its name)"));
            continue;
        }
        if units(&s.seconds5) < 12 {
            problems.push(format!("{at}: seconds5, what a person understands on the first screen without scrolling"));
        }
        if units(&s.action) < 3 {
            problems.push(format!("{at}: action, the one step this screen is for"));
        }
        if s.blocks.is_empty() {
            problems.push(format!("{at}: blocks, each with its why"));
        }
        let empty: Vec<&str> = s.blocks.iter().filter(|b| b.name.is_empty() || units(&b.why) < 12).map(|b| if b.name.is_empty() { "?" } else { &b.name }).collect();
        if !empty.is_empty() {
            problems.push(format!("{at}: no reason for {}. A block without a reason for the customer is not drawn", empty.join(", ")));
        }
        if s.blocks.len() > MAX_BLOCKS {
            problems.push(format!("{at}: {} blocks, {MAX_BLOCKS} is the most. Keep the ones a person would miss, name the rest in cut", s.blocks.len()));
        }
        screens.insert(s.screen.clone(), s);
    }
    if screens.len() > MAX_PLAN_SCREENS {
        problems.push(format!("screens: {MAX_PLAN_SCREENS} is the most one plan holds, nothing was saved"));
    }
    (DesignPlan { kind, sizes, promise, people, places, screens: screens.into_values().collect() }, problems)
}

/// `None` for anything that is not a plan (a file edited by hand, an older format).
pub fn parse_plan(text: Option<&str>) -> Option<DesignPlan> {
    let value = json::parse(text.filter(|t| !t.is_empty())?)?;
    let (plan, problems) = merge_plan(&value, None);
    problems.is_empty().then_some(plan)
}

fn is_wide(b: &Board) -> bool {
    b.nodes.first().and_then(|n| n.w).unwrap_or(0.0) >= WIDE
}

/// The same screen in its other size: the same key, else the same name before its size.
pub fn pair_of<'a>(board: &Board, boards: impl IntoIterator<Item = &'a Board>) -> Option<&'a Board> {
    let wide = is_wide(board);
    let others: Vec<&Board> = boards
        .into_iter()
        .filter(|b| !std::ptr::eq(*b, board) && b.header.id != board.header.id && b.header.page != "kit" && is_wide(b) != wide)
        .collect();
    let by_key = board.header.screen.as_deref().filter(|s| !s.is_empty()).and_then(|key| others.iter().find(|b| b.header.screen.as_deref() == Some(key)));
    by_key
        .or_else(|| {
            let base = screen_base(&board.header.name);
            others.iter().find(|b| screen_base(&b.header.name) == base)
        })
        .copied()
}

/// What the plan asks of a screen before it is shown to the owner, beyond the layout check and the pictures.
pub fn plan_gate<'a>(board: &Board, boards: impl IntoIterator<Item = &'a Board>, plan: Option<&DesignPlan>, rev: &str) -> Vec<String> {
    let Some(plan) = plan else {
        return vec!["there is no plan of the product yet: canvas plan {plan:{..}} (people, promise, places, blocks with their reason)".into()];
    };
    let mut out = Vec::new();
    let header = &board.header;
    if plan_of(plan, header.screen.as_deref(), Some(&header.name)).is_none() {
        let key = header.screen.as_deref().unwrap_or(&header.name);
        out.push(format!("the plan says nothing about this screen: plan {{plan:{{screens:[{{screen:\"{key}\", seconds5, action, blocks}}]}}}}"));
    }
    if plan.sizes.len() > 1 && pair_of(board, boards).is_none() {
        out.push(if is_wide(board) {
            "it is drawn for a computer only: draw the same screen at 390 (same screen= key, name «.. · телефон»), rethought for a hand, not squeezed".into()
        } else {
            "it is drawn for a phone only: draw the same screen at 1200-1440 (same screen= key)".into()
        });
    }
    let critic = header.qa.as_ref().and_then(|q| q.critic.as_ref());
    match critic {
        None => out.push("no customer has looked at it: critic {board}".into()),
        Some(k) if k.rounds.unwrap_or(0.0) < CRITIC_ROUNDS => {
            if k.rev != rev {
                out.push("it changed after the last critic: critic {board} again".into());
            } else if k.majors > 2.0 {
                out.push(format!("the critic still sees {} major problems: {}", num_text(k.majors), slice_units(&k.summary, 300)));
            }
        }
        Some(_) => {}
    }
    out
}
