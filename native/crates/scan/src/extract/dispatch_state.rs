//! The symbolic state of the dispatcher walk: what is known about the path and the method at a point of the code,
//! and `templateOfRegex`.
use crate::jsre;
use std::collections::BTreeMap;
use std::rc::Rc;

pub const MAX_VARIANTS: usize = 12;
/// Segment indices and lengths beyond this are not a path anyone wrote.
pub const MAX_SEGMENTS: i64 = 1000;

#[derive(Clone, Default, Debug, PartialEq)]
pub struct Part {
    pub lit: Option<String>,
    pub name: Option<String>,
    /// `(rename|move)`: one of these words
    pub alts: Option<Vec<String>>,
}

pub type Template = Vec<Part>;

pub fn lit_part(s: &str) -> Part {
    Part { lit: Some(s.to_owned()), ..Part::default() }
}

/// A template with alternatives written out: one template per way the path can read.
pub fn expand_template(tpl: &[Part]) -> Vec<Template> {
    let mut out: Vec<Template> = vec![Vec::new()];
    for part in tpl {
        match &part.alts {
            None => out.iter_mut().for_each(|t| t.push(part.clone())),
            Some(alts) => {
                out = out.iter().flat_map(|t| alts.iter().map(move |a| t.iter().cloned().chain([lit_part(a)]).collect())).take(MAX_VARIANTS).collect();
            }
        }
    }
    out
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Space {
    Abs,
    Rel,
}

/// `null` is any segment.
#[derive(Clone, Debug)]
pub struct Excl {
    pub space: Space,
    pub parts: Vec<Option<String>>,
    pub open: bool,
    /// A prefix written with a closing slash needs one more segment.
    pub more: bool,
}

#[derive(Clone, Default)]
pub struct State {
    pub space: Option<Space>,
    pub segs: BTreeMap<i64, String>,
    pub names: BTreeMap<i64, String>,
    /// Exact number of segments (a closed path).
    pub len: Option<i64>,
    /// At least this many segments (an open prefix).
    pub min: i64,
    pub methods: Option<Vec<String>>,
    pub dead: bool,
    /// How many constraints were applied (progress marker for leaf detection).
    pub count: u32,
    /// A condition on a value computed from the path was passed: the state is only a prefix.
    pub fuzzy: bool,
    /// Paths the code already answered above: what follows never stands for them.
    pub excl: Rc<Vec<Excl>>,
}

/// What a passed condition says about the state.
#[derive(Clone)]
pub enum Apply {
    Methods(Vec<String>),
    Seg { space: Space, index: i64, value: String },
    Path { space: Space, drop: Rc<Vec<String>>, tpl: Rc<Template>, closed: bool },
    Len { space: Space, len: i64 },
    Min { space: Space, min: i64 },
    Exclude(Excl),
}

impl State {
    pub fn claim_space(&mut self, space: Space) -> bool {
        match self.space {
            None => {
                self.space = Some(space);
                true
            }
            Some(s) => s == space,
        }
    }

    pub fn set_seg(&mut self, index: i64, value: &str) {
        if self.segs.get(&index).is_some_and(|p| p != value) {
            self.dead = true;
            return;
        }
        self.segs.insert(index, value.to_owned());
        self.min = self.min.max(index + 1);
    }

    pub fn apply_template(&mut self, space: Space, drop: &[String], tpl: &[Part], closed: bool) {
        if !self.claim_space(space) {
            return;
        }
        let all: Vec<Part> = drop.iter().map(|d| lit_part(d)).chain(tpl.iter().cloned()).collect();
        for (i, part) in all.iter().enumerate() {
            if let Some(l) = &part.lit {
                self.set_seg(i as i64, l);
            } else if let Some(n) = part.name.as_ref().filter(|n| !n.is_empty()) {
                self.names.entry(i as i64).or_insert_with(|| n.clone());
            }
        }
        let len = all.len() as i64;
        self.min = self.min.max(len);
        if closed {
            match self.len {
                Some(l) if l != len => self.dead = true,
                _ => self.len = Some(len),
            }
        }
        self.count += 1;
    }

    pub fn narrow_methods(&mut self, methods: &[String]) {
        let next: Vec<String> = match &self.methods {
            Some(have) => have.iter().filter(|m| methods.contains(m)).cloned().collect(),
            None => methods.to_vec(),
        };
        if next.is_empty() {
            self.dead = true;
        }
        self.methods = Some(next);
    }

    pub fn apply(&mut self, a: &Apply) {
        match a {
            Apply::Methods(m) => {
                self.narrow_methods(m);
                self.count += 1;
            }
            Apply::Seg { space, index, value } => {
                if self.claim_space(*space) {
                    self.set_seg(*index, value);
                    self.count += 1;
                }
            }
            Apply::Path { space, drop, tpl, closed } => self.apply_template(*space, drop, tpl, *closed),
            Apply::Len { space, len } => {
                if self.claim_space(*space) {
                    match self.len {
                        Some(l) if l != *len => self.dead = true,
                        _ => self.len = Some(*len),
                    }
                    self.min = self.min.max(*len);
                    self.count += 1;
                }
            }
            Apply::Min { space, min } => {
                if self.claim_space(*space) {
                    self.min = self.min.max(*min);
                    self.count += 1;
                }
            }
            Apply::Exclude(e) => {
                if !e.parts.is_empty() && self.claim_space(e.space) && self.excl.len() < 200 {
                    Rc::make_mut(&mut self.excl).push(e.clone());
                }
            }
        }
    }

    /// The state provably stands for a path that was already answered above.
    pub fn is_excluded(&self) -> bool {
        self.len.is_some_and(|l| l < self.min)
            || self.excl.iter().any(|e| {
                let n = e.parts.len() as i64;
                Some(e.space) == self.space
                    && (if e.open { self.min >= n + i64::from(e.more) } else { self.len == Some(n) })
                    && e.parts.iter().enumerate().all(|(i, p)| p.is_none() || self.segs.get(&(i as i64)) == p.as_ref())
            })
    }
}

/// A regular expression written for a whole path (`/^\/requests\/([\w-]+)$/`) as literal segments and parameters;
/// `None` when it is anything more.
pub fn template_of_regex(literal: &str) -> Option<Template> {
    if literal.len() > 4000 {
        return None;
    }
    // `literal.slice(1, lastIndexOf("/"))`
    let chars: Vec<char> = literal.chars().collect();
    let end = chars.iter().rposition(|&c| c == '/').unwrap_or(chars.len().saturating_sub(1));
    let mut src: String = chars.get(1..end).unwrap_or(&[]).iter().collect();
    if let Some(s) = src.strip_prefix('^') {
        src = s.to_owned();
    }
    if let Some(s) = src.strip_suffix("\\/?$") {
        src = format!("{s}$");
    }
    if let Some(s) = src.strip_suffix('$') {
        src = s.to_owned();
    }
    let s: Vec<char> = src.chars().collect();
    let at = |i: usize| s.get(i).copied();
    let starts = |i: usize, t: &str| t.chars().enumerate().all(|(k, c)| at(i + k) == Some(c));
    let text = |a: usize, b: usize| -> String { s.get(a..b.max(a).min(s.len())).unwrap_or(&[]).iter().collect() };
    let mut out = String::new();
    let mut groups: Vec<String> = Vec::new();
    let mut alts_of: std::collections::HashMap<usize, Vec<String>> = std::collections::HashMap::new();
    let mut i = 0;
    let marker = |out: &mut String, n: usize| out.push_str(&format!("\u{1}{n}\u{1}"));
    while i < s.len() {
        let ch = s[i];
        if ch == '\\' {
            let nx = at(i + 1)?;
            if "dwsDWSbB".contains(nx) {
                return None;
            }
            out.push(nx);
            i += 1;
        } else if ch == '(' {
            let mut depth = 1;
            let mut j = i + 1;
            let mut named = String::new();
            let mut name_end = None;
            if starts(j, "?:") {
                j += 2;
            } else if starts(j, "?<") && at(j + 2) != Some('=') && at(j + 2) != Some('!') {
                let close = (j..s.len()).find(|&k| s[k] == '>')?;
                named = text(j + 2, close);
                j = close + 1;
                name_end = Some(close + 1);
            }
            while j < s.len() && depth > 0 {
                match s[j] {
                    '\\' => j += 1,
                    '(' => depth += 1,
                    ')' => depth -= 1,
                    _ => {}
                }
                j += 1;
            }
            if depth != 0 {
                return None;
            }
            let after = at(j);
            if matches!(after, Some('?' | '*')) {
                return None;
            }
            // `(rename|move)`: a fixed set of words is a set of routes, not a parameter
            let inner_start = if starts(i + 1, "?:") {
                i + 3
            } else if !named.is_empty() {
                name_end.unwrap_or(i + 1)
            } else {
                i + 1
            };
            let inner = text(inner_start, j.saturating_sub(1));
            if after != Some('+') && jsre!(r"^[A-Za-z0-9_.-]+(\|[A-Za-z0-9_.-]+)+$").is_match(&inner) {
                alts_of.insert(groups.len(), inner.split('|').map(str::to_owned).collect());
            }
            groups.push(named);
            marker(&mut out, groups.len() - 1);
            i = j - 1;
            if after == Some('+') {
                i = j;
            }
        } else if ch == '[' {
            let close = (i..s.len()).find(|&k| s[k] == ']')?;
            if !matches!(at(close + 1), Some('+' | '*')) {
                return None;
            }
            groups.push(String::new());
            marker(&mut out, groups.len() - 1);
            i = close + 1;
        } else if ch == '.' && matches!(at(i + 1), Some('+' | '*')) {
            groups.push(String::new());
            marker(&mut out, groups.len() - 1);
            i += 1;
        } else if "?*+|{}^$".contains(ch) {
            return None;
        } else {
            out.push(ch);
        }
        i += 1;
    }
    let mut tpl = Vec::new();
    let mut counter = 0;
    for seg in out.split('/').filter(|s| !s.is_empty()) {
        if let Some(only) = jsre!(r"^\x{1}(\d+)\x{1}$").captures(seg) {
            let n: usize = only[1].parse().unwrap_or(usize::MAX);
            if let Some(alts) = alts_of.get(&n) {
                tpl.push(Part { alts: Some(alts.clone()), ..Part::default() });
                continue;
            }
            counter += 1;
            let name = match groups.get(n).filter(|g| !g.is_empty()) {
                Some(g) => g.clone(),
                None if counter == 1 => "id".into(),
                None => format!("id{counter}"),
            };
            tpl.push(Part { name: Some(name), ..Part::default() });
        } else if seg.contains('\u{1}') {
            tpl.push(lit_part(&jsre!(r"\x{1}\d+\x{1}").replace_all(seg, "{param}")));
        } else {
            tpl.push(lit_part(seg));
        }
    }
    (!tpl.is_empty()).then_some(tpl)
}
