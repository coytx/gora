//! Sections of the canvas: a named frame around boards that belong together. A section is a word in the header of its boards; its
//! frame is the box of its boards. All numbers are canvas units.
use crate::geometry::Rect;
use crate::js::{self, by_number};
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::LazyLock;

#[derive(Clone, Debug, PartialEq, Default)]
pub struct SectionBoard {
    pub id: String,
    pub name: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    /// 0 or less: not known (its content decides and nobody drew it yet).
    pub h: f64,
    pub section: Option<String>,
    pub screen: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Placement {
    pub id: String,
    pub x: f64,
    pub y: f64,
    /// `None` leaves the section as it is.
    pub section: Option<String>,
}

pub const SECTION_PAD: f64 = 96.0;
/// Room over the boards of a section for their names.
pub const SECTION_TOP: f64 = 176.0;
pub const SECTION_BOARD_GAP: f64 = 96.0;
pub const SECTION_GAP: f64 = 280.0;
/// What a board whose height nobody knows is taken for.
const HEIGHT_GUESS: f64 = 3600.0;
/// A row of sections an agent adds to goes on in a new row after this width.
const ROW_WIDTH: f64 = 16_000.0;
const PAGE_ASPECT: f64 = 1.6;

fn re(pattern: &str) -> Regex {
    Regex::new(&pattern.replace(r"\s", js::SPACE_CLASS)).expect("a constant pattern")
}

static SUFFIX: LazyLock<Regex> = LazyLock::new(|| re(r"\s*\([^()]*\)\s*$"));
static SEPARATOR: LazyLock<Regex> = LazyLock::new(|| re(r"\s+[·|/—–-]\s+"));
// words of screen names, not interface text
static DEVICE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^(?:компьютер|десктоп|ноутбук|пк|телефон|мобильн[а-яё]*|мобайл|планшет|desktop|computer|laptop|pc|web|phone|mobile|tablet)(?:\s[^\n\r\u{2028}\u{2029}]*)?$"));

/// The name of a screen without its size and version: «Каталог · фильтры · телефон (v2)» is «Каталог · фильтры».
pub fn section_name_of(name: &str) -> String {
    let stripped = SUFFIX.replace(name, "");
    let mut parts: Vec<&str> = SEPARATOR.split(&stripped).map(js::trim).filter(|p| !p.is_empty()).collect();
    while parts.len() > 1 && parts.last().is_some_and(|p| DEVICE.is_match(p)) {
        parts.pop();
    }
    let joined = parts.join(" · ");
    let out = if joined.is_empty() { js::trim(name) } else { &joined };
    gora_jsval::js_take(out, 120).to_string()
}

fn height_of(b: &SectionBoard) -> f64 {
    if b.h > 0.0 { b.h } else { HEIGHT_GUESS }
}

fn section_of(b: &SectionBoard) -> Option<&str> {
    b.section.as_deref().filter(|s| !s.is_empty())
}

fn by_place(ax: f64, ay: f64, bx: f64, by: f64) -> Ordering {
    by_number(ay, by).then_with(|| by_number(ax, bx))
}

/// The section every board would stand in: its own, else the one its screen already has, else a new one by the screen's name.
pub fn sections_for(boards: &[SectionBoard]) -> IndexMap<String, String> {
    let mut of_screen: HashMap<&str, &str> = HashMap::new();
    let mut taken: HashMap<String, String> = HashMap::new();
    for b in boards {
        if let Some(section) = section_of(b) {
            taken.insert(section.to_string(), format!("s:{section}"));
            if let Some(screen) = b.screen.as_deref().filter(|s| !s.is_empty()) {
                of_screen.entry(screen).or_insert(section);
            }
        }
    }
    let mut by_key: HashMap<String, String> = HashMap::new();
    let mut out = IndexMap::new();
    // the widest board of a screen names it
    let mut widest: Vec<&SectionBoard> = boards.iter().collect();
    js::sort_by(&mut widest, |p, q| by_number(q.w, p.w));
    for b in widest {
        let screen = b.screen.as_deref().filter(|s| !s.is_empty());
        let known = b.section.as_deref().or_else(|| screen.and_then(|s| of_screen.get(s).copied()));
        if let Some(known) = known.filter(|k| !k.is_empty()) {
            out.insert(b.id.clone(), known.to_string());
            continue;
        }
        let word = section_name_of(&b.name);
        let key = screen.map_or_else(|| format!("n:{}", word.to_lowercase()), |s| format!("k:{s}"));
        let name = by_key.get(&key).cloned().unwrap_or_else(|| {
            // another screen of the same name is another section
            let mut name = word.clone();
            let mut i = 2;
            while taken.get(&name).is_some_and(|k| *k != key) {
                name = format!("{word} {i}");
                i += 1;
            }
            taken.insert(name.clone(), key.clone());
            by_key.insert(key, name.clone());
            name
        });
        out.insert(b.id.clone(), name);
    }
    out
}

fn box_of<'a>(boards: impl Iterator<Item = &'a SectionBoard> + Clone) -> Rect {
    let x = js::min_of(boards.clone().map(|b| b.x));
    let y = js::min_of(boards.clone().map(|b| b.y));
    let r = js::max_of(boards.clone().map(|b| b.x + b.w));
    let d = js::max_of(boards.map(|b| b.y + height_of(b)));
    Rect { x: x - SECTION_PAD, y: y - SECTION_TOP, w: r - x + SECTION_PAD * 2.0, h: d - y + SECTION_TOP + SECTION_PAD }
}

/// The frames of the sections by name, in reading order (rows top to bottom, each left to right).
pub fn section_frames(boards: &[SectionBoard]) -> IndexMap<String, Rect> {
    let mut groups: IndexMap<&str, Vec<&SectionBoard>> = IndexMap::new();
    for b in boards {
        if let Some(section) = section_of(b) {
            groups.entry(section).or_default().push(b);
        }
    }
    let mut frames: Vec<(String, Rect)> = groups.into_iter().map(|(name, l)| (name.to_string(), box_of(l.iter().copied()))).collect();
    js::sort_by(&mut frames, |a, b| by_place(a.1.x, a.1.y, b.1.x, b.1.y));
    frames.into_iter().collect()
}

/// Every board of a page in its section: the sizes of one screen side by side, the wide one first; the sections on shelves in the
/// order they stood in. Only what changes comes back.
pub fn arrange_sections(boards: &[SectionBoard]) -> Vec<Placement> {
    if boards.is_empty() {
        return Vec::new();
    }
    let names = sections_for(boards);
    let mut groups: IndexMap<&str, Vec<&SectionBoard>> = IndexMap::new();
    let mut ordered: Vec<&SectionBoard> = boards.iter().collect();
    js::sort_by(&mut ordered, |a, b| by_place(a.x, a.y, b.x, b.y));
    for b in ordered {
        if let Some(n) = names.get(&b.id) {
            groups.entry(n).or_default().push(b);
        }
    }
    struct Cell<'a> {
        name: &'a str,
        row: Vec<&'a SectionBoard>,
        w: f64,
        h: f64,
    }
    let cells: Vec<Cell<'_>> = groups
        .into_iter()
        .map(|(name, mut row)| {
            js::sort_by(&mut row, |a, b| by_number(b.w, a.w).then_with(|| by_number(a.x, b.x)));
            let w = row.iter().fold(0.0, |s, b| s + b.w) + SECTION_BOARD_GAP * (row.len() - 1) as f64 + SECTION_PAD * 2.0;
            let h = js::max_of(row.iter().map(|b| height_of(b))) + SECTION_TOP + SECTION_PAD;
            Cell { name, row, w, h }
        })
        .collect();
    let area = cells.iter().fold(0.0, |s, c| s + (c.w + SECTION_GAP) * (c.h + SECTION_GAP));
    let width = js::max_of([(area * PAGE_ASPECT).sqrt()].into_iter().chain(cells.iter().map(|c| c.w)));
    let mut out = Vec::new();
    let (mut x, mut y, mut shelf) = (0.0, 0.0, 0.0);
    for c in &cells {
        if x > 0.0 && x + c.w > width {
            x = 0.0;
            y += shelf + SECTION_GAP;
            shelf = 0.0;
        }
        let mut bx = x + SECTION_PAD;
        for b in &c.row {
            let (ax, ay) = (js::round(bx), js::round(y + SECTION_TOP));
            if b.x != ax || b.y != ay || b.section.as_deref() != Some(c.name) {
                out.push(Placement { id: b.id.clone(), x: ax, y: ay, section: Some(c.name.to_string()) });
            }
            bx += b.w + SECTION_BOARD_GAP;
        }
        x += c.w + SECTION_GAP;
        shelf = js::max(shelf, c.h);
    }
    out
}

/// The section a board dropped at its place belongs to: the frame its middle is in; its own while it still touches it; else none.
pub fn section_at(boards: &[SectionBoard], moved: &SectionBoard) -> Option<String> {
    let others: Vec<SectionBoard> = boards.iter().filter(|b| b.id != moved.id).cloned().collect();
    let frames = section_frames(&others);
    // a tall board is taken by where its top stands: that is what the hand holds
    let cx = moved.x + moved.w / 2.0;
    let cy = moved.y + js::min(height_of(moved) / 2.0, 600.0);
    for (name, f) in &frames {
        if cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h {
            return Some(name.clone());
        }
    }
    let section = section_of(moved)?;
    if !frames.contains_key(section) {
        return Some(section.to_string());
    }
    // its own frame as it was when the board was picked up
    let own = *section_frames(boards).get(section)?;
    let near = moved.x < own.x + own.w && moved.x + moved.w > own.x && moved.y < own.y + own.h && moved.y + height_of(moved) > own.y;
    near.then(|| section.to_string())
}

/// Moves everything of the row to the right of the frame so that it has room again.
fn make_room(boards: &[SectionBoard], own: &str, frame: Rect) -> Vec<Placement> {
    let frames = section_frames(boards);
    let row: Vec<(&String, &Rect)> = frames.iter().filter(|(name, f)| name.as_str() != own && (f.y - frame.y).abs() < 1.0 && f.x > frame.x).collect();
    if row.is_empty() {
        return Vec::new();
    }
    let push = frame.x + frame.w + SECTION_GAP - js::min_of(row.iter().map(|(_, f)| f.x));
    if push <= 0.0 {
        return Vec::new();
    }
    let names: IndexSet<&str> = row.iter().map(|(n, _)| n.as_str()).collect();
    boards.iter().filter(|b| section_of(b).is_some_and(|s| names.contains(s))).map(|b| Placement { id: b.id.clone(), x: b.x + push, y: b.y, section: None }).collect()
}

/// A board put into a section by its name: beside the ones there (the neighbours make room), or where it stands when it is the first.
pub fn place_in_section(boards: &[SectionBoard], id: &str, section: &str) -> Vec<Placement> {
    let Some(b) = boards.iter().find(|x| x.id == id) else { return Vec::new() };
    let members: Vec<&SectionBoard> = boards.iter().filter(|x| x.section.as_deref() == Some(section) && x.id != id).collect();
    if members.is_empty() {
        return vec![Placement { id: id.to_string(), x: b.x, y: b.y, section: Some(section.to_string()) }];
    }
    let x = js::round(js::max_of(members.iter().map(|m| m.x + m.w)) + SECTION_BOARD_GAP);
    let y = js::min_of(members.iter().map(|m| m.y));
    let others: Vec<SectionBoard> = boards.iter().filter(|x| x.id != id).cloned().collect();
    let placed = SectionBoard { x, y, ..b.clone() };
    let frame = box_of(members.iter().copied().chain(std::iter::once(&placed)));
    let mut out = vec![Placement { id: id.to_string(), x, y, section: Some(section.to_string()) }];
    out.extend(make_room(&others, section, frame));
    out
}

/// The boards of one section side by side again, the wide one first, from where its frame stands; the row makes room.
pub fn tidy_section(boards: &[SectionBoard], section: &str) -> Vec<Placement> {
    let members: Vec<&SectionBoard> = boards.iter().filter(|b| b.section.as_deref() == Some(section)).collect();
    if members.is_empty() {
        return Vec::new();
    }
    let frame = box_of(members.iter().copied());
    let mut x = frame.x + SECTION_PAD;
    let y = js::round(frame.y + SECTION_TOP);
    let mut ordered = members.clone();
    js::sort_by(&mut ordered, |a, b| by_number(b.w, a.w).then_with(|| by_number(a.x, b.x)));
    let placed: Vec<SectionBoard> = ordered
        .into_iter()
        .map(|b| {
            let at = SectionBoard { x: js::round(x), y, ..b.clone() };
            x += b.w + SECTION_BOARD_GAP;
            at
        })
        .collect();
    let mut out: Vec<Placement> = placed
        .iter()
        .filter(|b| members.iter().find(|m| m.id == b.id).is_some_and(|was| was.x != b.x || was.y != b.y))
        .map(|b| Placement { id: b.id.clone(), x: b.x, y: b.y, section: None })
        .collect();
    out.extend(make_room(boards, section, box_of(placed.iter())));
    out
}

#[derive(Clone, Debug, PartialEq)]
pub struct NewBoardPlace {
    pub x: f64,
    pub y: f64,
    pub section: Option<String>,
    pub moves: Vec<Placement>,
}

/// Where a board drawn by an agent stands. On a page kept in sections it joins the section of its screen or opens a new one at the
/// end; the first board of a page starts it that way. A page without sections goes on as one row.
pub fn place_new_board(page: &[SectionBoard], board: &SectionBoard) -> NewBoardPlace {
    if !page.is_empty() && !page.iter().any(|b| section_of(b).is_some()) {
        let x = js::max_of([0.0].into_iter().chain(page.iter().map(|b| b.x + b.w + 80.0)));
        return NewBoardPlace { x, y: 0.0, section: None, moves: Vec::new() };
    }
    let section = board.section.clone().or_else(|| {
        let mut all = page.to_vec();
        all.push(board.clone());
        sections_for(&all).get(&board.id).cloned()
    });
    let at = |x, y, moves| NewBoardPlace { x, y, section: section.clone(), moves };
    if let Some(name) = section.as_deref()
        && page.iter().any(|b| b.section.as_deref() == Some(name))
    {
        let mut all = page.to_vec();
        all.push(SectionBoard { section: None, ..board.clone() });
        let mut placed = place_in_section(&all, &board.id, name).into_iter();
        if let Some(own) = placed.next() {
            return at(own.x, own.y, placed.collect());
        }
    }
    let frames: Vec<Rect> = section_frames(page).into_values().collect();
    if frames.is_empty() {
        return at(SECTION_PAD, SECTION_TOP, Vec::new());
    }
    let left = js::min_of(frames.iter().map(|f| f.x));
    let last = js::max_of(frames.iter().map(|f| f.y));
    let right = js::max_of(frames.iter().filter(|f| f.y == last).map(|f| f.x + f.w));
    if right + SECTION_GAP + board.w + SECTION_PAD * 2.0 - left <= ROW_WIDTH {
        return at(right + SECTION_GAP + SECTION_PAD, last + SECTION_TOP, Vec::new());
    }
    at(left + SECTION_PAD, js::max_of(frames.iter().map(|f| f.y + f.h)) + SECTION_GAP + SECTION_TOP, Vec::new())
}
