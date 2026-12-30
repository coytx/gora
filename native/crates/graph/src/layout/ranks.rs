//! Ranks of the top-level nodes and how a rank is cut into columns.
use std::collections::HashMap;

use indexmap::IndexSet;

use super::{Broken, GAP_Y, GRID, GROUP_HEADER, GROUP_PAD, Laid, MIN_CAP, snap};
use crate::geom::SpecNode;
use crate::js;

/// Rank of every linked top-level node. Nodes on a common circle share a rank; otherwise a node stands one rank after
/// the last of those that lead to it, and a node nothing leads to right before the first it leads to.
pub(super) fn rank_nodes<'a>(ids: &[&'a str], links: &IndexSet<(&str, &str)>) -> Laid<HashMap<&'a str, i64>> {
    let index: HashMap<&str, usize> = ids.iter().enumerate().map(|(i, id)| (*id, i)).collect();
    let n = ids.len();
    let mut out: Vec<Vec<usize>> = vec![Vec::new(); n];
    for (from, to) in links {
        out[*index.get(from).ok_or(Broken)?].push(*index.get(to).ok_or(Broken)?);
    }
    // Tarjan, iterative
    const NONE: usize = usize::MAX;
    let mut low = vec![0usize; n];
    let mut num = vec![NONE; n];
    let mut comp = vec![NONE; n];
    let mut on_stack = vec![false; n];
    let mut stack: Vec<usize> = Vec::new();
    let mut counter = 0;
    let mut comps = 0;
    for root in 0..n {
        if num[root] != NONE {
            continue;
        }
        // (node, next successor)
        let mut work: Vec<(usize, usize)> = vec![(root, 0)];
        num[root] = counter;
        low[root] = counter;
        counter += 1;
        stack.push(root);
        on_stack[root] = true;
        while let Some(top) = work.last_mut() {
            let v = top.0;
            if let Some(&w) = out[v].get(top.1) {
                top.1 += 1;
                if num[w] == NONE {
                    num[w] = counter;
                    low[w] = counter;
                    counter += 1;
                    stack.push(w);
                    on_stack[w] = true;
                    work.push((w, 0));
                } else if on_stack[w] {
                    low[v] = low[v].min(num[w]);
                }
            } else {
                work.pop();
                if let Some(&(parent, _)) = work.last() {
                    low[parent] = low[parent].min(low[v]);
                }
                if low[v] == num[v] {
                    while let Some(w) = stack.pop() {
                        on_stack[w] = false;
                        comp[w] = comps;
                        if w == v {
                            break;
                        }
                    }
                    comps += 1;
                }
            }
        }
    }
    // components come out sinks first: walk them backwards for the longest path
    let mut preds: Vec<IndexSet<usize>> = vec![IndexSet::new(); comps];
    let mut succs: Vec<IndexSet<usize>> = vec![IndexSet::new(); comps];
    for v in 0..n {
        for &w in &out[v] {
            if comp[v] != comp[w] {
                preds[comp[w]].insert(comp[v]);
                succs[comp[v]].insert(comp[w]);
            }
        }
    }
    let mut rank = vec![0i64; comps];
    for c in (0..comps).rev() {
        for &p in &preds[c] {
            rank[c] = rank[c].max(rank[p] + 1);
        }
    }
    for c in 0..comps {
        if !preds[c].is_empty() {
            continue;
        }
        if let Some(first) = succs[c].iter().map(|&s| rank[s]).min() {
            rank[c] = first - 1;
        }
    }
    Ok(ids.iter().enumerate().map(|(i, id)| (*id, rank[comp[i]])).collect())
}

/// A rough height of a node in a column, the gap under it included.
pub(super) fn rough_height(node: &SpecNode) -> f64 {
    if node.kids().is_empty() {
        return snap(node.h + GAP_Y);
    }
    GROUP_HEADER + node.kids().iter().fold(0.0, |sum, c| sum + rough_height(c)) + GROUP_PAD
}

fn total_height(list: &[&SpecNode]) -> f64 {
    list.iter().fold(0.0, |sum, n| sum + rough_height(n))
}

/// Cuts a list into `count` runs of about the same height, in order.
fn runs<'a>(list: &[&'a SpecNode], count: f64) -> Vec<Vec<&'a SpecNode>> {
    let total = total_height(list);
    let mut out: Vec<Vec<&SpecNode>> = vec![Vec::new()];
    let mut filled = 0.0;
    for &item in list {
        let h = rough_height(item);
        let share = (total * out.len() as f64) / count;
        if out.last().is_some_and(|l| !l.is_empty()) && (out.len() as f64) < count && filled + h / 2.0 > share {
            out.push(Vec::new());
        }
        if let Some(last) = out.last_mut() {
            last.push(item);
        }
        filled += h;
    }
    out
}

pub(super) enum ColumnPlan<'a> {
    Nodes(Vec<&'a SpecNode>),
    Group { group: &'a SpecNode, parts: Vec<Vec<&'a SpecNode>> },
}

/// The columns of the map under a height limit: every rank in as many columns as it needs.
pub(super) fn plan_columns<'a>(ranks: &[Vec<&'a SpecNode>], cap: f64) -> Vec<ColumnPlan<'a>> {
    let mut out = Vec::new();
    for rank in ranks {
        let mut plain: Vec<&SpecNode> = Vec::new();
        let mut wide = Vec::new();
        for &node in rank {
            let kids: Vec<&SpecNode> = node.kids().iter().collect();
            let body = total_height(&kids);
            let room = js::max(cap - GROUP_HEADER - GROUP_PAD, 200.0);
            if kids.len() >= 2 && body > room * 1.15 {
                let parts = runs(&kids, js::min(kids.len() as f64, (body / room).ceil()));
                wide.push(ColumnPlan::Group { group: node, parts });
            } else {
                plain.push(node);
            }
        }
        if !plain.is_empty() {
            let total = total_height(&plain);
            let count = js::min(plain.len() as f64, js::max(1.0, (total / (cap * 1.08)).ceil()));
            out.extend(runs(&plain, count).into_iter().map(ColumnPlan::Nodes));
        }
        out.append(&mut wide);
    }
    out
}

/// The height limits worth trying: every way to cut some rank into equal columns.
pub(super) fn candidate_caps(ranks: &[Vec<&SpecNode>], aspect: f64, budget: usize) -> Vec<f64> {
    let heights: Vec<f64> = ranks.iter().map(|rank| total_height(rank)).collect();
    let mut caps: IndexSet<u64> = IndexSet::new();
    for &h in &heights {
        let mut parts = 2.0;
        while parts <= 12.0 && h / parts >= MIN_CAP {
            caps.insert(js::key((h / parts / GRID).ceil() * GRID));
            parts += 1.0;
        }
    }
    // a first guess at how big each would show, to try the promising ones only
    let guess = |cap: f64| {
        let mut columns = 0.0;
        let mut tallest = 0.0;
        for &h in &heights {
            let parts = if h > cap * 1.08 { (h / (cap * 1.08)).ceil() } else { 1.0 };
            columns += parts;
            tallest = js::max(tallest, h / parts);
        }
        js::min(aspect / (columns * 340.0), 1.0 / (tallest * 1.1))
    };
    let mut sorted: Vec<f64> = caps.into_iter().map(f64::from_bits).collect();
    sorted.sort_by(|a, b| js::by_number(guess(*b), guess(*a)));
    sorted.truncate(budget - 1);
    sorted.sort_by(|a, b| js::by_number(*b, *a));
    sorted.insert(0, f64::INFINITY);
    sorted
}
