//! One arrangement under a height limit: columns, ports and bundles, the order inside the columns, then coordinates.
use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};

use super::ranks::{ColumnPlan, plan_columns};
use super::{Arranged, Broken, CONTAINER_BAND, DRAWN_HEADER, GAP_Y, GRID, GROUP_HEADER, GROUP_PAD, LABEL_PAD, Laid, snap};
use crate::geom::{EdgeRoute, Pt, Rect, SpecEdge, SpecNode};
use crate::js;
use crate::route::tidy as straighten;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Side {
    L,
    R,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Role {
    In,
    Out,
}

/// Something a line can end at: a card, or the header of a container.
pub(super) struct Holder<'a> {
    pub id: &'a str,
    spec: &'a SpecNode,
    pub container: bool,
    level: usize,
    pub col_l: usize,
    pub col_r: usize,
    pub x: f64,
    pub w: f64,
    pub top: f64,
    pub h: f64,
    /// Height of the band the ports stand in: the card, or the drawn header.
    pub band: f64,
    pub l: Vec<usize>,
    pub r: Vec<usize>,
    /// The unit of the column this holder moves with (none for a group that spans columns).
    pub item: Option<Item>,
    parent: Option<usize>,
    pub multi: Option<usize>,
}

impl Holder<'_> {
    pub fn side(&self, side: Side) -> &[usize] {
        match side {
            Side::L => &self.l,
            Side::R => &self.r,
        }
    }
    /// Where its ports may start, measured from its top: under the title row for a container.
    pub fn band_start(&self) -> f64 {
        if self.container { DRAWN_HEADER + 8.0 } else { 4.0 }
    }
}

#[derive(Clone, Copy)]
pub(super) struct PortLabel {
    pub w: f64,
    pub h: f64,
    /// How far from the card the box starts.
    pub off: f64,
}

pub(super) struct Port {
    pub holder: usize,
    pub side: Side,
    role: Role,
    pub routes: Vec<usize>,
    pub y: f64,
    /// All its lines say the same: a label on its stub names every one of them.
    pub text: Option<String>,
    pub size: (f64, f64),
    pub label: Option<PortLabel>,
}

/// A line passing a column between two cards. `inside`: in a group that spans columns and holds an end of the line.
pub(super) struct Dummy {
    pub col: usize,
    pub y: f64,
    pub net: usize,
    pub inside: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Pin {
    Port(usize),
    Dummy(usize),
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Item {
    Node(usize),
    Dummy(usize),
}

pub(super) struct Route<'a> {
    pub edge: &'a SpecEdge,
    /// `lo` leaves on its right side; `hi` is entered on its left (on its right when both share a column).
    pub lo: usize,
    pub hi: usize,
    pub pl: usize,
    pub ph: usize,
    /// The source is `lo`.
    pub forward: bool,
    pub turn: bool,
    pub net: usize,
}

/// The lines of one port of one card: they share a trunk.
pub(super) struct Net {
    pub hub: usize,
    pub routes: Vec<usize>,
    pub dummies: HashMap<usize, usize>,
    pub segs: HashMap<usize, usize>,
}

/// A net inside one channel: pins on the left and on the right, joined by one lane.
pub(super) struct Seg {
    pub net: usize,
    pub l: Vec<Pin>,
    pub r: Vec<Pin>,
    pub lo: f64,
    pub hi: f64,
    pub x: f64,
    pub track: bool,
}

/// Labels per card side, by role and text.
type Sides<'a> = IndexMap<(&'a str, Side), IndexMap<(Role, String), Said>>;

#[derive(Default)]
pub(super) struct Column {
    pub items: Vec<Item>,
    pub multi: Option<usize>,
    pub depth: usize,
    pub card_w: f64,
    pub w: f64,
    pub x: f64,
    offset: f64,
    base: f64,
    height: f64,
}

/// An open group that stands in several columns.
pub(super) struct Multi {
    pub holder: usize,
    cols: Vec<usize>,
}

#[derive(Default)]
pub(super) struct Board<'a> {
    pub holders: Vec<Holder<'a>>,
    /// Id to holder, in the order first seen.
    by_id: IndexMap<&'a str, usize>,
    /// The holders `by_id` names, once all are registered.
    pub live: Vec<usize>,
    pub ports: Vec<Port>,
    pub dummies: Vec<Dummy>,
    pub routes: Vec<Route<'a>>,
    pub nets: Vec<Net>,
    pub segs: Vec<Seg>,
    pub cols: Vec<Column>,
    pub multis: Vec<Multi>,
    pub channels: Vec<Vec<usize>>,
    /// Heights a passing line may not take again.
    pub bans: HashMap<usize, HashSet<u64>>,
}

struct Said {
    holder: usize,
    side: Side,
    role: Role,
    text: Option<String>,
    /// (route, is the source)
    ends: Vec<(usize, bool)>,
}

fn mean(list: impl Iterator<Item = f64>) -> Option<f64> {
    let (mut sum, mut n) = (0.0, 0usize);
    for v in list {
        sum += v;
        n += 1;
    }
    (n > 0).then(|| sum / n as f64)
}

impl<'a> Board<'a> {
    fn new_column(&mut self) -> usize {
        let index = self.cols.len();
        self.cols.push(Column::default());
        index
    }

    fn register(&mut self, node: &'a SpecNode, level: usize, col: usize, item: Option<Item>, parent: Option<usize>) -> usize {
        let container = !node.kids().is_empty();
        let index = self.holders.len();
        let item = item.unwrap_or(Item::Node(index));
        self.holders.push(Holder {
            id: &node.id,
            spec: node,
            container,
            level,
            col_l: col,
            col_r: col,
            x: 0.0,
            w: node.w,
            top: 0.0,
            h: node.h,
            band: if container { CONTAINER_BAND } else { node.h },
            l: Vec::new(),
            r: Vec::new(),
            item: Some(item),
            parent,
            multi: None,
        });
        self.by_id.insert(&node.id, index);
        if container {
            for child in node.kids() {
                self.register(child, level + 1, col, Some(item), Some(index));
            }
        } else {
            let col = &mut self.cols[col];
            col.depth = col.depth.max(level);
            col.card_w = js::max(col.card_w, node.w);
        }
        index
    }

    /// Stacks a node and what is in it from `y` down; returns its bottom. Tops are local to the column.
    fn place(&mut self, node: &'a SpecNode, y: f64) -> Laid<f64> {
        let index = *self.by_id.get(node.id.as_str()).ok_or(Broken)?;
        let top = snap(y);
        self.holders[index].top = top;
        if !self.holders[index].container {
            return Ok(top + node.h);
        }
        let mut cursor = top + GROUP_HEADER;
        for child in node.children.as_ref().ok_or(Broken)? {
            cursor = self.place(child, cursor)? + GAP_Y;
        }
        let h = cursor - GAP_Y + GROUP_PAD - top;
        self.holders[index].h = h;
        Ok(top + h)
    }

    fn columns_of(&mut self, ranks: &[Vec<&'a SpecNode>], cap: f64) {
        for plan in plan_columns(ranks, cap) {
            match plan {
                ColumnPlan::Nodes(nodes) => {
                    let col = self.new_column();
                    for node in nodes {
                        let holder = self.register(node, 0, col, None, None);
                        self.cols[col].items.push(Item::Node(holder));
                    }
                }
                ColumnPlan::Group { group, parts } => {
                    // a group over several columns: its members stand at the top of each, in their order
                    let first = self.cols.len();
                    let part_cols: Vec<usize> = parts.iter().map(|_| self.new_column()).collect();
                    let holder = self.holders.len();
                    let multi = self.multis.len();
                    self.holders.push(Holder {
                        id: &group.id,
                        spec: group,
                        container: true,
                        level: 0,
                        col_l: first,
                        col_r: (first + part_cols.len()).saturating_sub(1),
                        x: 0.0,
                        w: 0.0,
                        top: 0.0,
                        h: 0.0,
                        band: CONTAINER_BAND,
                        l: Vec::new(),
                        r: Vec::new(),
                        item: None,
                        parent: None,
                        multi: Some(multi),
                    });
                    self.by_id.insert(&group.id, holder);
                    for (part, &col) in parts.iter().zip(&part_cols) {
                        self.cols[col].multi = Some(multi);
                        self.cols[col].depth = 1;
                        for &member in part {
                            let index = self.register(member, 1, col, None, Some(holder));
                            self.cols[col].items.push(Item::Node(index));
                        }
                    }
                    self.multis.push(Multi { holder, cols: part_cols });
                }
            }
        }
        self.live = self.by_id.values().copied().collect();
    }

    // ---- lines: which side of which card, which port, which bundle ----
    fn routes_and_ports(&mut self, edges: &[&'a SpecEdge]) {
        let mut sides: Sides = IndexMap::new();
        for &edge in edges {
            let (Some(&a), Some(&b)) = (self.by_id.get(edge.from.as_str()), self.by_id.get(edge.to.as_str())) else { continue };
            if a == b {
                continue;
            }
            let (ha, hb) = (&self.holders[a], &self.holders[b]);
            let (lo, hi, forward, turn) = if ha.col_r < hb.col_l {
                (a, b, true, false)
            } else if hb.col_r < ha.col_l {
                (b, a, false, false)
            } else if ha.col_r == hb.col_r {
                (a, b, true, true)
            } else {
                continue;
            };
            let route = self.routes.len();
            self.routes.push(Route { edge, lo, hi, pl: 0, ph: 0, forward, turn, net: 0 });
            let text = edge.label.as_ref().map(|l| l.text.clone().unwrap_or_else(|| format!("\u{1}{}", edge.id)));
            for (holder, side, source) in [(lo, Side::R, forward), (hi, if turn { Side::R } else { Side::L }, !forward)] {
                let role = if source { Role::Out } else { Role::In };
                sides
                    .entry((self.holders[holder].id, side))
                    .or_default()
                    .entry((role, text.clone().unwrap_or_default()))
                    .or_insert_with(|| Said { holder, side, role, text: text.clone(), ends: Vec::new() })
                    .ends
                    .push((route, source));
            }
        }
        for (_, groups) in sides {
            let mut list: Vec<Said> = groups.into_values().collect();
            let Some(first) = list.first() else { continue };
            let (holder, side) = (first.holder, first.side);
            let h = &self.holders[holder];
            let max_ports = js::max(1.0, ((h.band - h.band_start() - 4.0) / GRID).floor() + 1.0);
            if list.len() as f64 > max_ports {
                // too many things said on one side: one port for what comes in, one for what goes out
                let mut by_role: IndexMap<Role, Said> = IndexMap::new();
                for g in list {
                    match by_role.get_mut(&g.role) {
                        None => {
                            by_role.insert(g.role, g);
                        }
                        Some(merged) => {
                            merged.ends.extend(g.ends);
                            if merged.text != g.text {
                                merged.text = None;
                            }
                        }
                    }
                }
                list = by_role.into_values().collect();
            }
            for g in list {
                let labelled = g.ends.iter().all(|&(r, _)| self.routes[r].edge.label.is_some());
                let text = if labelled { g.text } else { None };
                let size = if text.is_some() {
                    let labels = || g.ends.iter().filter_map(|&(r, _)| self.routes[r].edge.label.as_ref());
                    (js::max_of(labels().map(|l| l.w)), js::max_of(labels().map(|l| l.h)))
                } else {
                    (0.0, 0.0)
                };
                let port = self.ports.len();
                self.ports.push(Port {
                    holder,
                    side,
                    role: g.role,
                    routes: g.ends.iter().map(|&(r, _)| r).collect(),
                    y: 0.0,
                    text,
                    size,
                    label: None,
                });
                match side {
                    Side::L => self.holders[holder].l.push(port),
                    Side::R => self.holders[holder].r.push(port),
                }
                for (r, source) in g.ends {
                    let route = &mut self.routes[r];
                    if source == route.forward {
                        route.pl = port;
                    } else {
                        route.ph = port;
                    }
                }
            }
        }
    }

    /// The bundle of a line is the port with more lines of its two; a tie goes to the target.
    fn bundles(&mut self) {
        let mut of_port: HashMap<usize, usize> = HashMap::new();
        // lines per (holder, side, role)
        let mut busy: HashMap<(usize, Side, Role), usize> = HashMap::new();
        for port in &self.ports {
            *busy.entry((port.holder, port.side, port.role)).or_default() += port.routes.len();
        }
        let count = |ports: &[Port], p: usize, role: Role| busy.get(&(ports[p].holder, ports[p].side, role)).copied().unwrap_or(0);
        for r in 0..self.routes.len() {
            let route = &self.routes[r];
            let (source, target) = if route.forward { (route.pl, route.ph) } else { (route.ph, route.pl) };
            let hub = if count(&self.ports, target, Role::In) >= count(&self.ports, source, Role::Out) { target } else { source };
            let net = *of_port.entry(hub).or_insert_with(|| {
                self.nets.push(Net { hub, routes: Vec::new(), dummies: HashMap::new(), segs: HashMap::new() });
                self.nets.len() - 1
            });
            self.nets[net].routes.push(r);
            self.routes[r].net = net;
        }
    }

    fn leaf(&self, r: usize, hub: usize) -> usize {
        let route = &self.routes[r];
        if route.pl == hub { route.ph } else { route.pl }
    }

    fn within(&self, mut holder: usize, group: usize) -> bool {
        loop {
            if holder == group {
                return true;
            }
            match self.holders[holder].parent {
                Some(p) => holder = p,
                None => return false,
            }
        }
    }

    /// The passing line of a net in a column, made on first use.
    fn dummy(&mut self, net: usize, col: usize) -> Laid<usize> {
        if let Some(&d) = self.nets[net].dummies.get(&col) {
            return Ok(d);
        }
        // between the members of a group over columns only when every line that passes here has an end in that group
        let group = self.cols.get(col).ok_or(Broken)?.multi.map(|m| self.multis[m].holder);
        let inside = match group {
            None => false,
            Some(group) => {
                let hub = self.nets[net].hub;
                let hub_right = self.ports[hub].side == Side::R;
                self.nets[net].routes.iter().all(|&r| {
                    let leaf = &self.ports[self.leaf(r, hub)];
                    let holder = &self.holders[leaf.holder];
                    let passing = if hub_right { leaf.side == Side::L && holder.col_l > col } else { holder.col_r < col };
                    !passing || self.within(self.routes[r].lo, group) || self.within(self.routes[r].hi, group)
                })
            }
        };
        let d = self.dummies.len();
        self.dummies.push(Dummy { col, y: 0.0, net, inside });
        self.nets[net].dummies.insert(col, d);
        self.cols[col].items.push(Item::Dummy(d));
        Ok(d)
    }

    fn add_seg(&mut self, net: usize, channel: usize, l: Vec<Pin>, r: Vec<Pin>) -> Laid<()> {
        let uniq = |list: Vec<Pin>| -> Vec<Pin> { list.into_iter().collect::<IndexSet<_>>().into_iter().collect() };
        let seg = self.segs.len();
        self.segs.push(Seg { net, l: uniq(l), r: uniq(r), lo: 0.0, hi: 0.0, x: 0.0, track: false });
        self.nets[net].segs.insert(channel, seg);
        self.channels.get_mut(channel).ok_or(Broken)?.push(seg);
        Ok(())
    }

    fn channels_of(&mut self) -> Laid<()> {
        self.channels = vec![Vec::new(); self.cols.len()];
        for net in 0..self.nets.len() {
            let hub = self.nets[net].hub;
            let hub_holder = self.ports[hub].holder;
            let leaves: Vec<usize> = self.nets[net].routes.iter().map(|&r| self.leaf(r, hub)).collect();
            if self.ports[hub].side == Side::R {
                let from = self.holders[hub_holder].col_r;
                let of_side = |side: Side| -> Vec<usize> { leaves.iter().copied().filter(|&p| self.ports[p].side == side).collect() };
                let turns = of_side(Side::R);
                let ahead = of_side(Side::L);
                let col_l = |p: usize| self.holders[self.ports[p].holder].col_l;
                let far = ahead.iter().map(|&p| col_l(p)).fold(from, usize::max);
                let ahead: Vec<(usize, usize)> = ahead.iter().map(|&p| (p, col_l(p))).collect();
                for j in from..=from.max(far.saturating_sub(1)) {
                    let left = if j == from {
                        std::iter::once(hub).chain(turns.iter().copied()).map(Pin::Port).collect()
                    } else {
                        vec![Pin::Dummy(self.dummy(net, j)?)]
                    };
                    let mut right: Vec<Pin> = ahead.iter().filter(|a| a.1 == j + 1).map(|a| Pin::Port(a.0)).collect();
                    if far > j + 1 {
                        right.push(Pin::Dummy(self.dummy(net, j + 1)?));
                    }
                    self.add_seg(net, j, left, right)?;
                }
            } else {
                let to = self.holders[hub_holder].col_l;
                let leaves: Vec<(usize, usize)> = leaves.iter().map(|&p| (p, self.holders[self.ports[p].holder].col_r)).collect();
                let Some(near) = leaves.iter().map(|l| l.1).min() else { continue };
                for j in near..to {
                    let mut left: Vec<Pin> = leaves.iter().filter(|l| l.1 == j).map(|l| Pin::Port(l.0)).collect();
                    if j > near {
                        left.push(Pin::Dummy(self.dummy(net, j)?));
                    }
                    let right = if j + 1 == to { vec![Pin::Port(hub)] } else { vec![Pin::Dummy(self.dummy(net, j + 1)?)] };
                    self.add_seg(net, j, left, right)?;
                }
            }
        }
        Ok(())
    }

    // ---- rows: order inside the columns, then how high every column stands ----
    pub(super) fn stack(&mut self, col: usize, settled: bool) -> Laid<()> {
        let Some(multi) = self.cols[col].multi else {
            let start = self.cols[col].base - GAP_Y;
            self.stack_part(col, settled, start, None)?;
            return Ok(());
        };
        // a group over columns: first its members and the lines between them, then, under its bottom, the passing lines
        let holder = self.multis[multi].holder;
        let base = self.cols[col].base;
        self.holders[holder].top = base;
        let parts = self.multis[multi].cols.clone();
        let mut ends = Vec::with_capacity(parts.len());
        for &part in &parts {
            let start = self.cols[part].base + GROUP_HEADER - GAP_Y;
            ends.push(self.stack_part(part, settled, start, Some(true))?);
        }
        let bottom = js::max_of(ends) + GROUP_PAD;
        self.holders[holder].h = bottom - base;
        for &part in &parts {
            self.stack_part(part, settled, bottom, Some(false))?;
        }
        Ok(())
    }

    /// Stacks the units of one column from `start`; of a group over columns only the inside or only the outside ones.
    fn stack_part(&mut self, col: usize, settled: bool, start: f64, inside: Option<bool>) -> Laid<f64> {
        let mut bottom = start;
        let mut line = f64::NEG_INFINITY;
        // height (of the column to the left, seen from here) to (height, net)
        let mut before: IndexMap<u64, (f64, usize)> = IndexMap::new();
        if settled && col > 0 {
            let left = &self.cols[col - 1];
            let shift = self.cols[col].offset;
            for item in &left.items {
                if let Item::Dummy(d) = *item {
                    let y = self.dummies[d].y + left.offset - shift;
                    before.insert(js::key(y), (y, self.dummies[d].net));
                }
            }
        }
        let count = self.cols[col].items.len();
        for i in 0..count {
            let item = self.cols[col].items[i];
            let is_inside = match item {
                Item::Dummy(d) => self.dummies[d].inside,
                Item::Node(_) => true,
            };
            if inside.is_some_and(|wanted| wanted != is_inside) {
                continue;
            }
            match item {
                Item::Dummy(d) => {
                    let mut y = snap(js::max(bottom + GRID, line + GRID));
                    if settled {
                        let net = self.dummies[d].net;
                        if let Some(&(own, _)) = before.values().find(|v| v.1 == net)
                            && own >= y
                            && own - y <= GRID * 3.0
                        {
                            y = own;
                        }
                        let bans = self.bans.get(&d);
                        while before.get(&js::key(y)).is_some_and(|v| v.1 != net) || bans.is_some_and(|b| b.contains(&js::key(y))) {
                            // (a height so large that a step no longer moves it would loop for ever)
                            if y + GRID == y {
                                break;
                            }
                            y += GRID;
                        }
                    }
                    self.dummies[d].y = y;
                    line = y;
                }
                Item::Node(h) => {
                    let spec = self.holders[h].spec;
                    bottom = self.place(spec, js::max(bottom + GAP_Y, line + GRID))?;
                }
            }
        }
        if inside != Some(true) {
            self.cols[col].height = js::max(js::max(bottom, line), 0.0);
        }
        Ok(js::max(bottom, line))
    }

    pub(super) fn pin_y(&self, pin: Pin) -> f64 {
        match pin {
            Pin::Dummy(d) => {
                let d = &self.dummies[d];
                d.y + self.cols[d.col].offset
            }
            Pin::Port(p) => {
                let h = &self.holders[self.ports[p].holder];
                h.top + self.cols[h.col_l].offset + (h.band_start() + h.band - 4.0) / 2.0
            }
        }
    }

    fn item_top(&self, item: Item) -> f64 {
        match item {
            Item::Dummy(d) => self.pin_y(Pin::Dummy(d)),
            Item::Node(h) => self.holders[h].top + self.cols[self.holders[h].col_l].offset,
        }
    }

    fn item_height(&self, item: Item) -> f64 {
        match item {
            Item::Dummy(_) => 0.0,
            Item::Node(h) => self.holders[h].h,
        }
    }

    /// Sorts a column by where its neighbours on one side stand.
    fn settle(&mut self, col: usize, left: bool) -> Laid<()> {
        if left && col == 0 {
            return Ok(());
        }
        let Some(segs) = self.channels.get(if left { col - 1 } else { col }) else { return Ok(()) };
        // (the members of a group over columns keep their order; its passing lines are placed afterwards)
        if self.cols[col].items.len() < 2 || self.cols[col].multi.is_some() {
            return Ok(());
        }
        let mut want: HashMap<Item, (f64, f64)> = HashMap::new();
        for &seg in segs {
            let seg = &self.segs[seg];
            let (mine, other) = if left { (&seg.r, &seg.l) } else { (&seg.l, &seg.r) };
            let Some(at) = mean(other.iter().map(|&p| self.pin_y(p))) else { continue };
            for &pin in mine {
                let item = match pin {
                    Pin::Dummy(d) => Item::Dummy(d),
                    Pin::Port(p) => {
                        let h = &self.holders[self.ports[p].holder];
                        match h.item {
                            Some(item) if h.col_l == col => item,
                            _ => continue,
                        }
                    }
                };
                let pulled = at - (self.pin_y(pin) - self.item_top(item));
                let w = want.entry(item).or_insert((0.0, 0.0));
                w.0 += pulled;
                w.1 += 1.0;
            }
        }
        let mut order: Vec<(f64, usize, Item)> = self.cols[col]
            .items
            .iter()
            .enumerate()
            .map(|(i, &item)| {
                let at = want.get(&item).map_or_else(|| self.item_top(item), |w| w.0 / w.1);
                (at + self.item_height(item) / 2.0, i, item)
            })
            .collect();
        order.sort_by(|a, b| js::by_number(a.0, b.0).then(a.1.cmp(&b.1)));
        self.cols[col].items = order.into_iter().map(|o| o.2).collect();
        self.stack(col, false)
    }

    fn sweeps(&mut self, count: usize) -> Laid<()> {
        let n = self.cols.len();
        for sweep in 0..count {
            if sweep % 2 == 0 {
                for c in 1..n {
                    self.settle(c, true)?;
                }
            } else {
                for c in (0..n.saturating_sub(1)).rev() {
                    self.settle(c, false)?;
                }
            }
        }
        Ok(())
    }

    fn height_of(&self, block: &[usize]) -> f64 {
        js::max_of(block.iter().map(|&c| self.cols[c].height))
    }

    /// Blocks (a column, or the columns of one group) stand beside what they are linked to, inside the tallest height.
    fn raise(&mut self, blocks: &[Vec<usize>], tallest: f64, last: bool, placed: &mut HashSet<usize>) {
        let mut order: Vec<&Vec<usize>> = blocks.iter().collect();
        order.sort_by(|a, b| {
            js::by_number(self.height_of(b), self.height_of(a)).then(a.first().cmp(&b.first()))
        });
        for block in order {
            let inside: HashSet<usize> = block.iter().copied().collect();
            let mut pulls: Vec<f64> = Vec::new();
            for &col in block {
                for (j, own) in [(col.checked_sub(1), false), (Some(col), true)] {
                    let Some(j) = j else { continue };
                    for &seg in self.channels.get(j).map_or(&[][..], Vec::as_slice) {
                        let seg = &self.segs[seg];
                        let (mine, other) = if own { (&seg.l, &seg.r) } else { (&seg.r, &seg.l) };
                        let col_of = |p: Pin, right: bool| match p {
                            Pin::Dummy(d) => self.dummies[d].col,
                            Pin::Port(p) => {
                                let h = &self.holders[self.ports[p].holder];
                                if right { h.col_r } else { h.col_l }
                            }
                        };
                        let mine = mine.iter().copied().filter(|&p| inside.contains(&col_of(p, own)));
                        let other = other.iter().copied().filter(|&p| {
                            let c = col_of(p, false);
                            !inside.contains(&c) && (last || placed.contains(&c))
                        });
                        let mine = mean(mine.map(|p| self.pin_y(p)));
                        let other = mean(other.map(|p| self.pin_y(p)));
                        if let (Some(mine), Some(other)) = (mine, other) {
                            pulls.push(other - mine);
                        }
                    }
                }
            }
            let room = tallest - self.height_of(block);
            let Some(&first) = block.first() else { continue };
            let now = self.cols[first].offset;
            let wanted = mean(pulls.iter().copied()).map_or(room / 2.0, |m| now + m);
            let offset = (js::min(room, js::max(0.0, wanted)) / GRID).floor() * GRID;
            for &col in block {
                self.cols[col].offset = offset;
                placed.insert(col);
            }
        }
    }

    /// A passing line takes the gap between two cards that is nearest to where it comes from and goes to.
    fn place_passing(&mut self) -> Laid<()> {
        for col in 0..self.cols.len() {
            let lines: Vec<usize> = self.cols[col]
                .items
                .iter()
                .filter_map(|&item| match item {
                    Item::Dummy(d) => Some(d),
                    Item::Node(_) => None,
                })
                .collect();
            if lines.is_empty() {
                continue;
            }
            let mut ideal: HashMap<usize, f64> = HashMap::new();
            for (j, own) in [(col.checked_sub(1), false), (Some(col), true)] {
                let Some(j) = j else { continue };
                for &seg in self.channels.get(j).map_or(&[][..], Vec::as_slice) {
                    let seg = &self.segs[seg];
                    let (mine, other) = if own { (&seg.l, &seg.r) } else { (&seg.r, &seg.l) };
                    let mine = mine.iter().find_map(|&p| match p {
                        Pin::Dummy(d) if self.dummies[d].col == col => Some(d),
                        _ => None,
                    });
                    if let (Some(mine), Some(at)) = (mine, mean(other.iter().map(|&p| self.pin_y(p)))) {
                        *ideal.entry(mine).or_insert(0.0) += at / 2.0;
                    }
                }
            }
            let ideal_of = |d: usize| ideal.get(&d).copied().unwrap_or(f64::NAN);
            let cards: Vec<usize> = self.cols[col]
                .items
                .iter()
                .filter_map(|&item| match item {
                    Item::Node(h) => Some(h),
                    Item::Dummy(_) => None,
                })
                .collect();
            let mut sorted = lines;
            js::merge_sort(&mut sorted, &|a, b| js::by_number(ideal_of(a) - ideal_of(b), 0.0));
            let multi = self.cols[col].multi.is_some();
            let waiting: Vec<usize> = sorted.iter().copied().filter(|&d| !multi || self.dummies[d].inside).collect();
            let mut merged: Vec<Item> = Vec::new();
            let mut next = 0;
            for card in cards {
                let centre = self.item_top(Item::Node(card)) + self.item_height(Item::Node(card)) / 2.0;
                while next < waiting.len() && ideal_of(waiting[next]) < centre {
                    merged.push(Item::Dummy(waiting[next]));
                    next += 1;
                }
                merged.push(Item::Node(card));
            }
            merged.extend(waiting[next..].iter().map(|&d| Item::Dummy(d)));
            if multi {
                merged.extend(sorted.iter().copied().filter(|&d| !self.dummies[d].inside).map(Item::Dummy));
            }
            self.cols[col].items = merged;
            self.stack(col, false)?;
        }
        Ok(())
    }

    fn stack_all(&mut self, settled: bool) -> Laid<()> {
        for col in 0..self.cols.len() {
            self.stack(col, settled)?;
        }
        Ok(())
    }
}

pub(super) fn arrange<'a>(edges: &[&'a SpecEdge], ranks: &[Vec<&'a SpecNode>], cap: f64) -> Laid<Arranged> {
    let mut b = Board::default();
    b.columns_of(ranks, cap);
    if b.cols.is_empty() {
        return Ok(Arranged::default());
    }
    b.routes_and_ports(edges);
    b.bundles();
    b.channels_of()?;

    // a passing line starts next to the card it comes from
    b.stack_all(false)?;
    b.sweeps(6)?;
    let mut blocks: Vec<Vec<usize>> = Vec::new();
    let mut seen = HashSet::new();
    for col in 0..b.cols.len() {
        let block = match b.cols[col].multi {
            Some(m) => b.multis[m].cols.clone(),
            None => vec![col],
        };
        if block.first().is_some_and(|&first| seen.insert(first)) {
            blocks.push(block);
        }
    }
    let all: HashSet<usize> = (0..b.cols.len()).collect();
    // measured once: a column the later sweeps make taller is then pushed up
    let tallest = js::max_of(blocks.iter().map(|block| b.height_of(block)));
    b.raise(&blocks, tallest, false, &mut HashSet::new());
    b.raise(&blocks, tallest, true, &mut all.clone());
    b.sweeps(2)?;
    b.raise(&blocks, tallest, true, &mut all.clone());
    for _ in 0..2 {
        b.place_passing()?;
    }
    // from here on everything is absolute: the offsets become the base the columns are stacked from
    for &h in &b.live {
        b.holders[h].top += b.cols[b.holders[h].col_l].offset;
    }
    for col in &mut b.cols {
        for item in &col.items {
            if let Item::Dummy(d) = *item {
                b.dummies[d].y += col.offset;
            }
        }
        col.base = col.offset;
        col.offset = 0.0;
    }
    b.stack_all(true)?;

    // ports and channels; a passing line that would run into another line's stub moves, and it is done again
    let mut lines = b.settle_lines();
    for _ in 0..4 {
        if lines.unresolved.is_empty() {
            break;
        }
        for &d in &lines.unresolved {
            let y = js::key(b.dummies[d].y);
            b.bans.entry(d).or_default().insert(y);
        }
        b.stack_all(true)?;
        lines = b.settle_lines();
    }
    finish(b, &lines.widths, &lines.labelled)
}

/// The x of everything, the points of every line and the label boxes.
fn finish(mut b: Board, widths: &[f64], labelled: &HashMap<usize, usize>) -> Laid<Arranged> {
    let mut x = 0.0;
    for (col, width) in b.cols.iter_mut().zip(widths) {
        col.w = col.card_w + GROUP_PAD * 2.0 * col.depth as f64;
        col.x = x;
        x += col.w + width;
    }
    for &index in &b.live {
        let h = &mut b.holders[index];
        let col = &b.cols[h.col_l];
        if h.multi.is_some() {
            let last = &b.cols[h.col_r];
            h.x = col.x;
            h.w = last.x + last.w - col.x;
        } else if h.container {
            h.x = col.x + GROUP_PAD * h.level as f64;
            h.w = col.w - GROUP_PAD * 2.0 * h.level as f64;
        } else {
            h.x = col.x + GROUP_PAD * col.depth as f64;
            h.w = h.spec.w;
        }
    }
    let mut out: IndexMap<String, EdgeRoute> = IndexMap::new();
    let mut rect_of: IndexMap<usize, Rect> = IndexMap::new();
    for (r, route) in b.routes.iter().enumerate() {
        let (lo, hi) = (&b.holders[route.lo], &b.holders[route.hi]);
        let (pl, ph) = (b.ports[route.pl].y, b.ports[route.ph].y);
        let net = &b.nets[route.net];
        let lane = |j: usize| -> Laid<f64> {
            let col = b.cols.get(j).ok_or(Broken)?;
            let seg = net.segs.get(&j).ok_or(Broken)?;
            Ok(col.x + col.w + b.segs[*seg].x)
        };
        let dummy_y = |j: usize| -> Laid<f64> { Ok(b.dummies[*net.dummies.get(&j).ok_or(Broken)?].y) };
        let mut points = vec![Pt { x: lo.x + lo.w, y: pl }];
        if route.turn {
            let x = lane(lo.col_r)?;
            points.extend([Pt { x, y: pl }, Pt { x, y: ph }, Pt { x: hi.x + hi.w, y: ph }]);
        } else {
            for j in lo.col_r..hi.col_l {
                let from = if j == lo.col_r { pl } else { dummy_y(j)? };
                let to = if j + 1 == hi.col_l { ph } else { dummy_y(j + 1)? };
                if (from - to).abs() < 0.5 {
                    continue;
                }
                let x = lane(j)?;
                points.extend([Pt { x, y: from }, Pt { x, y: to }]);
            }
            points.push(Pt { x: hi.x, y: ph });
        }
        if !route.forward {
            points.reverse();
        }
        let label = labelled.get(&r).and_then(|&port| {
            if let Some(rect) = rect_of.get(&port) {
                return Some(*rect);
            }
            let p = &b.ports[port];
            let size = p.label?;
            let holder = &b.holders[p.holder];
            let col = &b.cols[if p.side == Side::R { holder.col_r } else { holder.col_l }];
            let left = if p.side == Side::R {
                col.x + col.w + LABEL_PAD + size.off
            } else {
                col.x - LABEL_PAD - size.off - size.w
            };
            let rect = Rect { x: js::round(left), y: js::round(p.y - size.h / 2.0), w: size.w, h: size.h };
            rect_of.insert(port, rect);
            Some(rect)
        });
        out.insert(route.edge.id.clone(), EdgeRoute { points: straighten(points), label });
    }
    let count = b.cols.len();
    let last = b.cols.last().ok_or(Broken)?;
    let lanes = b.channels.get(count - 1).map_or(&[][..], Vec::as_slice);
    let reach = last.x + last.w + lanes.iter().fold(0.0, |w, &s| js::max(w, if b.segs[s].track { b.segs[s].x } else { 0.0 }));
    let mut rects: IndexMap<String, Rect> = IndexMap::new();
    for &index in &b.live {
        let h = &b.holders[index];
        rects.insert(h.id.to_owned(), Rect { x: h.x, y: h.top, w: h.w, h: h.h });
    }
    let mut w = reach;
    let mut h = 0.0;
    for r in rects.values().chain(rect_of.values()) {
        w = js::max(w, r.x + r.w);
        h = js::max(h, r.y + r.h);
    }
    for e in out.values() {
        for p in &e.points {
            h = js::max(h, p.y);
        }
    }
    Ok(Arranged { rects, edges: out, w, h })
}
