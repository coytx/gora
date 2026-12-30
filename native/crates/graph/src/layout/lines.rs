//! Ports and channels: where every line leaves its card and which lane it takes between two columns.
use std::collections::HashMap;

use indexmap::{IndexMap, IndexSet};

use super::arrange::{Board, Item, Pin, PortLabel, Side};
use super::{CLEAR, DRAWN_HEADER, GAP_X, LABEL_PAD, LANE, MIN_CHANNEL};
use crate::js;

pub(super) struct Lines {
    pub widths: Vec<f64>,
    /// Route to the port whose label names it.
    pub labelled: HashMap<usize, usize>,
    pub unresolved: Vec<usize>,
}

struct Band {
    lo: f64,
    hi: f64,
    w: f64,
}

type Use = IndexMap<Pin, IndexSet<usize>>;

impl Board<'_> {
    /// Ports of one side are apart, a label covers no other port, and two labels do not touch.
    fn side_ok(&self, holder: usize, side: Side) -> bool {
        let h = &self.holders[holder];
        let ports = h.side(side);
        for (i, &p) in ports.iter().enumerate() {
            let p = &self.ports[p];
            if p.y < h.top + h.band_start() - 0.01 || p.y > h.top + h.band - 4.0 + 0.01 {
                return false;
            }
            if p.label.is_some_and(|l| p.y - l.h / 2.0 < h.top - 7.0 || p.y + l.h / 2.0 > h.top + h.band + 7.0) {
                return false;
            }
            for &q in &ports[i + 1..] {
                let q = &self.ports[q];
                let gap = (p.y - q.y).abs();
                if gap < 6.0 - 0.01 {
                    return false;
                }
                if p.label.is_some_and(|l| gap < l.h / 2.0 + 2.0) || q.label.is_some_and(|l| gap < l.h / 2.0 + 2.0) {
                    return false;
                }
                if let (Some(a), Some(b)) = (p.label, q.label)
                    && gap < (a.h + b.h) / 2.0 + 1.0
                    && a.off < b.off + b.w + LABEL_PAD
                    && b.off < a.off + a.w + LABEL_PAD
                {
                    return false;
                }
            }
        }
        true
    }

    fn pin_at(&self, pin: Pin) -> f64 {
        match pin {
            Pin::Port(p) => self.ports[p].y,
            Pin::Dummy(d) => self.dummies[d].y,
        }
    }

    fn set_pin(&mut self, pin: Pin, y: f64) {
        match pin {
            Pin::Port(p) => self.ports[p].y = y,
            Pin::Dummy(d) => self.dummies[d].y = y,
        }
    }

    /// How far a passing line may move between the cards and the other passing lines around it.
    fn room_of(&self, d: usize) -> (f64, f64) {
        let dummy = &self.dummies[d];
        let col = &self.cols[dummy.col];
        let i = col.items.iter().position(|&item| item == Item::Dummy(d));
        let before = i.and_then(|i| i.checked_sub(1)).and_then(|i| col.items.get(i));
        let after = col.items.get(i.map_or(0, |i| i + 1));
        let mut min = match before {
            Some(&Item::Dummy(b)) => self.dummies[b].y + LANE,
            Some(&Item::Node(h)) => self.holders[h].top + self.holders[h].h + 8.0,
            None => f64::NEG_INFINITY,
        };
        let mut max = match after {
            Some(&Item::Dummy(a)) => self.dummies[a].y - LANE,
            Some(&Item::Node(h)) => self.holders[h].top - 8.0,
            None => f64::INFINITY,
        };
        if let Some(multi) = col.multi {
            let group = &self.holders[self.multis[multi].holder];
            let edge = group.top + group.h;
            if dummy.inside {
                min = js::max(min, group.top + DRAWN_HEADER + 8.0);
                max = js::min(max, edge - 8.0);
            } else {
                min = js::max(min, edge + 8.0);
            }
        }
        (min, max)
    }

    fn place_ports(&mut self, far: &HashMap<usize, Vec<Pin>>) {
        for index in 0..self.live.len() {
            let holder = self.live[index];
            for side in [Side::L, Side::R] {
                let h = &self.holders[holder];
                if h.side(side).is_empty() {
                    continue;
                }
                let (start, band) = (h.band_start(), h.band);
                let middle = h.top + (start + band - 4.0) / 2.0;
                let mut aim: Vec<(f64, usize, usize)> = h
                    .side(side)
                    .iter()
                    .enumerate()
                    .map(|(i, &p)| {
                        let y = match far.get(&p) {
                            Some(list) if !list.is_empty() => {
                                list.iter().fold(0.0, |s, &pin| s + self.pin_y(pin)) / list.len() as f64
                            }
                            _ => middle,
                        };
                        (y, i, p)
                    })
                    .collect();
                aim.sort_by(|a, b| js::by_number(a.0, b.0).then(a.1.cmp(&b.1)));
                let n = aim.len();
                let pitch = if n > 1 { js::min(22.0, (band - 4.0 - start) / (n - 1) as f64) } else { 0.0 };
                for (i, a) in aim.iter().enumerate() {
                    self.ports[a.2].y = js::round(middle + (i as f64 - (n - 1) as f64 / 2.0) * pitch);
                }
                let order: Vec<usize> = aim.into_iter().map(|a| a.2).collect();
                match side {
                    Side::L => self.holders[holder].l = order,
                    Side::R => self.holders[holder].r = order,
                }
            }
        }
        // a port a few px off the line it continues moves onto it: no kink in a line that can be straight
        for index in 0..self.live.len() {
            let holder = self.live[index];
            for side in [Side::L, Side::R] {
                for k in 0..self.holders[holder].side(side).len() {
                    let port = self.holders[holder].side(side)[k];
                    let was = self.ports[port].y;
                    let near = far
                        .get(&port)
                        .into_iter()
                        .flatten()
                        .map(|&p| self.pin_at(p))
                        .filter(|y| (y - was).abs() > 0.01 && (y - was).abs() <= 5.0)
                        .min_by(|a, b| js::by_number((a - was).abs(), (b - was).abs()));
                    let Some(near) = near else { continue };
                    self.ports[port].y = near;
                    if !self.side_ok(holder, side) {
                        self.ports[port].y = was;
                    }
                }
            }
        }
    }

    /// One label per port whose lines all say the same; the ports with the most lines first.
    fn place_labels(&mut self) -> HashMap<usize, usize> {
        let mut labelled: HashMap<usize, usize> = HashMap::new();
        let mut wanting: Vec<usize> = self
            .live
            .iter()
            .flat_map(|&h| self.holders[h].l.iter().chain(&self.holders[h].r))
            .copied()
            .filter(|&p| self.ports[p].text.is_some())
            .collect();
        let is_hub = |p: usize| self.ports[p].routes.first().is_some_and(|&r| self.nets[self.routes[r].net].hub == p);
        wanting.sort_by(|&a, &b| {
            self.ports[b].routes.len().cmp(&self.ports[a].routes.len()).then(is_hub(b).cmp(&is_hub(a)))
        });
        for port in wanting {
            if self.ports[port].routes.iter().all(|r| labelled.contains_key(r)) {
                continue;
            }
            let (holder, side, (w, h)) = (self.ports[port].holder, self.ports[port].side, self.ports[port].size);
            self.ports[port].label = Some(PortLabel { w, h, off: 0.0 });
            if !self.side_ok(holder, side) {
                // beside the labels of the ports next to it, when it is only those it would touch
                let y = self.ports[port].y;
                let off = self.holders[holder]
                    .side(side)
                    .iter()
                    .filter(|&&q| q != port)
                    .filter_map(|&q| {
                        let q = &self.ports[q];
                        let l = q.label?;
                        ((q.y - y).abs() < (l.h + h) / 2.0 + 1.0).then_some(l.off + l.w + LABEL_PAD)
                    })
                    .fold(0.0, js::max);
                self.ports[port].label = Some(PortLabel { w, h, off });
                if !self.side_ok(holder, side) {
                    self.ports[port].label = None;
                    continue;
                }
            }
            for &r in &self.ports[port].routes {
                labelled.entry(r).or_insert(port);
            }
        }
        labelled
    }

    /// The labelled ports on one side of the holders that face a channel from inside a column, for every column.
    fn labelled_ports(&self, side: Side) -> Vec<Vec<usize>> {
        let mut out: Vec<Vec<usize>> = vec![Vec::new(); self.cols.len()];
        for &h in &self.live {
            let holder = &self.holders[h];
            let col = if side == Side::L { holder.col_l } else { holder.col_r };
            if let Some(list) = out.get_mut(col) {
                list.extend(holder.side(side).iter().copied().filter(|&p| self.ports[p].label.is_some()));
            }
        }
        out
    }

    fn label_bands(&self, ports: &[usize]) -> Vec<Band> {
        ports
            .iter()
            .filter_map(|&p| {
                let p = &self.ports[p];
                let l = p.label?;
                Some(Band { lo: p.y - l.h / 2.0 - 2.0, hi: p.y + l.h / 2.0 + 2.0, w: l.off + l.w + LABEL_PAD * 2.0 })
            })
            .collect()
    }

    pub(super) fn settle_lines(&mut self) -> Lines {
        let mut unresolved: Vec<usize> = Vec::new();
        for &h in &self.live {
            for &p in self.holders[h].l.iter().chain(&self.holders[h].r) {
                self.ports[p].label = None;
            }
        }
        let mut far: HashMap<usize, Vec<Pin>> = HashMap::new();
        for &seg in self.channels.iter().flatten() {
            let seg = &self.segs[seg];
            let mut note = |mine: &[Pin], other: &[Pin]| {
                for &p in mine {
                    if let Pin::Port(port) = p
                        && !other.is_empty()
                    {
                        far.entry(port).or_default().extend(other.iter().copied().filter(|&o| o != p));
                    }
                }
            };
            note(&seg.l, if seg.r.is_empty() { &seg.l } else { &seg.r });
            note(&seg.r, &seg.l);
        }
        self.place_ports(&far);
        let labelled = self.place_labels();

        // channels: a lane for every bundle, as wide as its lanes and labels need
        let left_ports = self.labelled_ports(Side::R);
        let right_ports = self.labelled_ports(Side::L);
        let mut widths = Vec::with_capacity(self.cols.len());
        for j in 0..self.cols.len() {
            let segs = self.channels[j].clone();
            let has_next = j + 1 < self.cols.len();
            if segs.is_empty() {
                widths.push(if has_next { GAP_X } else { 0.0 });
                continue;
            }
            self.untangle(&segs, &mut unresolved);
            let order = self.lane_order(&segs);
            // (read now: untangling has moved ports and their labels)
            let lefts = self.label_bands(&left_ports[j]);
            let rights = self.label_bands(right_ports.get(j + 1).map_or(&[], Vec::as_slice));
            let mut width = 0.0;
            for i in 0..order.len() {
                let (lo, hi) = (self.segs[order[i]].lo, self.segs[order[i]].hi);
                let mut x = CLEAR;
                for &other in &order[..i] {
                    let other = &self.segs[other];
                    if other.lo < hi + LANE && lo < other.hi + LANE {
                        x = js::max(x, other.x + LANE);
                    }
                }
                for band in &lefts {
                    if band.lo < hi && lo < band.hi {
                        x = js::max(x, band.w + LANE);
                    }
                }
                self.segs[order[i]].x = x;
                width = js::max(width, x + CLEAR);
                for band in &rights {
                    if band.lo < hi && lo < band.hi {
                        width = js::max(width, x + LANE + band.w);
                    }
                }
            }
            for band in &lefts {
                width = js::max(width, band.w + CLEAR);
                for other in &rights {
                    if band.lo < other.hi && other.lo < band.hi {
                        width = js::max(width, band.w + other.w + LANE);
                    }
                }
            }
            for band in &rights {
                width = js::max(width, band.w + CLEAR);
            }
            widths.push(if has_next { js::max(MIN_CHANNEL, width) } else { width });
        }
        Lines { widths, labelled, unresolved }
    }

    /// Moves pins so that stubs of different bundles at one height do not run into each other.
    fn untangle(&mut self, segs: &[usize], unresolved: &mut Vec<usize>) {
        let mut left: Use = IndexMap::new();
        let mut right: Use = IndexMap::new();
        let mut seg_of: HashMap<usize, usize> = HashMap::new();
        for &seg in segs {
            let s = &self.segs[seg];
            for &p in &s.l {
                left.entry(p).or_default().insert(s.net);
            }
            for &p in &s.r {
                right.entry(p).or_default().insert(s.net);
            }
            seg_of.insert(s.net, seg);
        }
        let lefts: Vec<Pin> = left.keys().copied().collect();
        let rights: Vec<Pin> = right.keys().copied().collect();
        for &r in &rights {
            for &l in &lefts {
                if self.clash(l, r, &left, &right, &seg_of)
                    && !self.nudge(r, false, &left, &right, &seg_of)
                    && !self.nudge(l, true, &left, &right, &seg_of)
                {
                    match (r, l) {
                        (Pin::Dummy(d), _) | (_, Pin::Dummy(d)) => unresolved.push(d),
                        _ => {}
                    }
                }
            }
        }
    }

    /// A pin on the left and one on the right at the same height, of bundles that are not one line.
    fn clash(&self, l: Pin, r: Pin, left: &Use, right: &Use, seg_of: &HashMap<usize, usize>) -> bool {
        if (self.pin_at(l) - self.pin_at(r)).abs() >= 5.0 {
            return false;
        }
        let straight = |net: usize| {
            seg_of.get(&net).is_some_and(|&s| self.segs[s].l.len() == 1 && self.segs[s].r.len() == 1)
        };
        let (Some(of_l), Some(of_r)) = (left.get(&l), right.get(&r)) else { return false };
        for &a in of_l {
            for &b in of_r {
                if a == b {
                    continue;
                }
                // one line straight from l to r shares its ends with the others there: nothing to run into
                if (straight(a) && of_r.contains(&a)) || (straight(b) && of_l.contains(&b)) {
                    continue;
                }
                return true;
            }
        }
        false
    }

    fn clashes(&self, pin: Pin, is_left: bool, left: &Use, right: &Use, seg_of: &HashMap<usize, usize>) -> bool {
        if is_left {
            right.keys().any(|&other| self.clash(pin, other, left, right, seg_of))
        } else {
            left.keys().any(|&other| self.clash(other, pin, left, right, seg_of))
        }
    }

    fn nudge(&mut self, pin: Pin, is_left: bool, left: &Use, right: &Use, seg_of: &HashMap<usize, usize>) -> bool {
        let was = self.pin_at(pin);
        match pin {
            Pin::Dummy(d) => {
                // a passing line of the next column may move inside its gap; one of this column is already drawn
                if is_left {
                    return false;
                }
                let (min, max) = self.room_of(d);
                for step in [-6.0, 6.0, -4.0, 4.0, -8.0, 8.0] {
                    let y = was + step;
                    self.set_pin(pin, y);
                    if y >= min && y <= max && !self.clashes(pin, is_left, left, right, seg_of) {
                        return true;
                    }
                }
            }
            Pin::Port(p) => {
                let (holder, side) = (self.ports[p].holder, self.ports[p].side);
                for step in [6.0, -6.0, 4.0, -4.0, 9.0, -9.0, 3.0, -3.0] {
                    self.set_pin(pin, was + step);
                    if self.side_ok(holder, side) && !self.clashes(pin, is_left, left, right, seg_of) {
                        return true;
                    }
                }
            }
        }
        self.set_pin(pin, was);
        false
    }

    /// What it costs to run a's lane left of b's: crossings, and stubs that would run into each other.
    fn cost(&self, a: usize, b: usize) -> f64 {
        let (a, b) = (&self.segs[a], &self.segs[b]);
        if a.hi < b.lo - LANE || b.hi < a.lo - LANE {
            return 0.0;
        }
        let mut n = 0.0;
        for &p in &b.l {
            let y = self.pin_at(p);
            if y > a.lo && y < a.hi && !a.l.contains(&p) {
                n += 1.0;
            }
        }
        for &p in &a.r {
            let y = self.pin_at(p);
            if y > b.lo && y < b.hi && !b.r.contains(&p) {
                n += 1.0;
            }
        }
        for &l in &b.l {
            for &r in &a.r {
                if (self.pin_at(l) - self.pin_at(r)).abs() < 5.0 {
                    n += 1000.0;
                }
            }
        }
        n
    }

    /// The lanes of a channel that run up or down, from left to right.
    fn lane_order(&mut self, segs: &[usize]) -> Vec<usize> {
        let mut tracks: Vec<usize> = Vec::new();
        for &seg in segs {
            let s = &self.segs[seg];
            let lo = js::min_of(s.l.iter().chain(&s.r).map(|&p| self.pin_at(p)));
            let hi = js::max_of(s.l.iter().chain(&s.r).map(|&p| self.pin_at(p)));
            let s = &mut self.segs[seg];
            s.lo = lo;
            s.hi = hi;
            s.track = hi - lo > 0.5;
            if s.track {
                tracks.push(seg);
            }
        }
        tracks.sort_by(|&a, &b| {
            let (a, b) = (&self.segs[a], &self.segs[b]);
            js::by_number(a.lo, b.lo).then(js::by_number(a.hi, b.hi))
        });
        let mut order: Vec<usize> = Vec::with_capacity(tracks.len());
        for seg in tracks {
            // the place among the lanes already there that costs the least
            let mut total = order.iter().fold(0.0, |sum, &other| sum + self.cost(seg, other));
            let mut best = total;
            let mut at = 0;
            for (i, &other) in order.iter().enumerate() {
                total += self.cost(other, seg) - self.cost(seg, other);
                if total < best {
                    best = total;
                    at = i + 1;
                }
            }
            order.insert(at, seg);
        }
        order
    }
}
