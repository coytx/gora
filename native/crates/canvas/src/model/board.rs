//! Boards: the header, the record of checks, and the parent/children view of the flat node list.
use super::enums::BoardStatus;
use super::node::Node;
use crate::write::{Obj, WriteJson};
use indexmap::IndexMap;
use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq, Default)]
pub struct BoardHeader {
    pub id: String,
    pub name: String,
    /// The page the board belongs to (`index.json`).
    pub page: String,
    /// Position of the board on the page, in canvas units.
    pub x: f64,
    pub y: f64,
    /// `screen:<app>/<slug>` once the owner links the board to a screen.
    pub screen: Option<String>,
    /// Device key: `m390`, `web1200`.
    pub dev: Option<String>,
    pub section: Option<String>,
    pub status: Option<BoardStatus>,
    pub qa: Option<BoardQa>,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct Board {
    pub header: BoardHeader,
    pub nodes: Vec<Node>,
}

impl Board {
    pub fn node(&self, id: &str) -> Option<&Node> {
        self.nodes.iter().find(|n| n.id == id)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct QaCheck {
    /// The content rev the record was taken at.
    pub rev: String,
    pub errors: f64,
    pub warns: f64,
    pub measured: bool,
    pub at: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct QaShot {
    pub rev: String,
    pub scale: f64,
    pub at: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct QaCritic {
    pub rev: String,
    pub blockers: f64,
    pub majors: f64,
    pub at: f64,
    pub summary: String,
    pub rounds: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Seen {
    Light,
    Dark,
    /// Judged by the critic.
    Critic,
}

impl Seen {
    pub const fn as_str(self) -> &'static str {
        match self {
            Seen::Light => "light",
            Seen::Dark => "dark",
            Seen::Critic => "critic",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum QaPart {
    Check,
    Shots,
    Critic,
    Comps,
}

/// What a board has been through. The header keeps the order its keys were added in, so the record remembers it.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct BoardQa {
    pub check: Option<QaCheck>,
    /// Keys are `Seen::Light` and `Seen::Dark`.
    pub shots: Option<IndexMap<Seen, QaShot>>,
    pub critic: Option<QaCritic>,
    /// On a board of the UI kit: what each component looked like when it was last seen and judged.
    pub comps: Option<IndexMap<Seen, IndexMap<String, String>>>,
    pub(crate) order: Vec<QaPart>,
}

impl BoardQa {
    /// Called before `part` is assigned: the parts already there keep their places, a new one goes last.
    pub(crate) fn touch(&mut self, part: QaPart) {
        self.order = self.parts().collect();
        if !self.order.contains(&part) {
            self.order.push(part);
        }
    }

    fn has(&self, part: QaPart) -> bool {
        match part {
            QaPart::Check => self.check.is_some(),
            QaPart::Shots => self.shots.is_some(),
            QaPart::Critic => self.critic.is_some(),
            QaPart::Comps => self.comps.is_some(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.check.is_none() && self.shots.is_none() && self.critic.is_none() && self.comps.is_none()
    }

    fn parts(&self) -> impl Iterator<Item = QaPart> + '_ {
        let rest = [QaPart::Check, QaPart::Shots, QaPart::Critic, QaPart::Comps].into_iter().filter(|p| !self.order.contains(p));
        self.order.iter().copied().chain(rest).filter(|p| self.has(*p))
    }
}

impl WriteJson for QaCheck {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("rev", &self.rev);
        self.errors.write(o.key("errors"));
        self.warns.write(o.key("warns"));
        o.field("measured", &self.measured);
        self.at.write(o.key("at"));
        o.end();
    }
}

impl WriteJson for QaShot {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("rev", &self.rev);
        self.scale.write(o.key("scale"));
        self.at.write(o.key("at"));
        o.end();
    }
}

impl WriteJson for QaCritic {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        o.field("rev", &self.rev);
        self.blockers.write(o.key("blockers"));
        self.majors.write(o.key("majors"));
        self.at.write(o.key("at"));
        o.field("summary", &self.summary);
        if let Some(rounds) = self.rounds {
            rounds.write(o.key("rounds"));
        }
        o.end();
    }
}

impl WriteJson for BoardQa {
    fn write(&self, out: &mut String) {
        let mut o = Obj::new(out);
        for part in self.parts() {
            match part {
                QaPart::Check => {
                    o.opt("check", &self.check);
                }
                QaPart::Shots => {
                    let mut shots = Obj::new(o.key("shots"));
                    for (theme, shot) in self.shots.iter().flatten() {
                        shots.field(theme.as_str(), shot);
                    }
                    shots.end();
                }
                QaPart::Critic => {
                    o.opt("critic", &self.critic);
                }
                QaPart::Comps => {
                    let mut comps = Obj::new(o.key("comps"));
                    for (how, revs) in self.comps.iter().flatten() {
                        comps.field(how.as_str(), revs);
                    }
                    comps.end();
                }
            }
        }
        o.end();
    }
}

/// The parent/children view of a board's flat node list (line order is z-order, bottom first).
pub struct BoardTree<'a> {
    pub root: Option<&'a Node>,
    pub by_id: HashMap<&'a str, &'a Node>,
    pub children: HashMap<&'a str, Vec<&'a Node>>,
}

pub fn tree_of(board: &Board) -> BoardTree<'_> {
    let by_id: HashMap<&str, &Node> = board.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let mut children: HashMap<&str, Vec<&Node>> = HashMap::new();
    for n in &board.nodes {
        if let Some(p) = n.p.as_deref()
            && p != n.id
            && by_id.contains_key(p)
        {
            children.entry(p).or_default().push(n);
        }
    }
    BoardTree { root: board.nodes.first(), by_id, children }
}
