//! What changed between two drawings of a board, as JSON the window applies to the tree it holds. `0` keeps the old subtree
//! (the same object, so React skips it), `"attrs":1` / `"style":1` keep the old object; everything else is new, written
//! as the tree is. The sharing is that of `shareTree` of `tree-cache.ts`: a child is compared with the child at its place.
use std::collections::HashMap;

use gora_canvas::render::{Child, Props, RNode};
use gora_canvas::write::to_json;

fn same(a: &Props, b: &Props) -> bool {
    // the order of the keys does not matter to `shareTree`
    a == b || (a.iter().count() == b.iter().count() && a.iter().all(|(k, v)| b.get(k) == Some(v)))
}

fn kids(n: &RNode) -> &[Child] {
    n.children.as_deref().unwrap_or_default()
}

/// Which subtrees of `new` equal the one at their place in `old`. No recursion: masks nest as deep as a parent has them.
fn compare(old: &RNode, new: &RNode) -> HashMap<*const RNode, bool> {
    let mut out: HashMap<*const RNode, bool> = HashMap::new();
    let mut stack = vec![(old, new, false)];
    while let Some((o, n, ready)) = stack.pop() {
        if !ready {
            stack.push((o, n, true));
            for pair in kids(o).iter().zip(kids(n)) {
                if let (Child::Node(a), Child::Node(b)) = pair {
                    stack.push((a, b, false));
                }
            }
            continue;
        }
        let equal = o.tag == n.tag
            && o.html == n.html
            && kids(o).len() == kids(n).len()
            && kids(o).iter().zip(kids(n)).all(|pair| match pair {
                (Child::Node(_), Child::Node(b)) => out.get(&std::ptr::from_ref(b)) == Some(&true),
                (Child::Text(a), Child::Text(b)) => a == b,
                _ => false,
            })
            && same(&o.attrs, &n.attrs)
            && same(&o.style, &n.style);
        out.insert(std::ptr::from_ref(n), equal);
    }
    out
}

enum Step<'a> {
    Pair(&'a RNode, &'a RNode),
    Whole(&'a RNode),
    Text(&'a String),
    Lit(&'static str),
}

pub fn patch(old: &RNode, new: &RNode) -> String {
    let equal = compare(old, new);
    let mut out = String::new();
    let mut stack = vec![Step::Pair(old, new)];
    while let Some(step) = stack.pop() {
        match step {
            Step::Lit(s) => out.push_str(s),
            Step::Text(s) => out.push_str(&to_json(s)),
            Step::Whole(n) => out.push_str(&to_json(n)),
            Step::Pair(o, n) => {
                if equal.get(&std::ptr::from_ref(n)) == Some(&true) {
                    out.push('0');
                    continue;
                }
                out.push_str("{\"tag\":\"");
                out.push_str(n.tag.as_str());
                out.push('"');
                for (key, was, is) in [(",\"attrs\":", &o.attrs, &n.attrs), (",\"style\":", &o.style, &n.style)] {
                    if !is.is_empty() {
                        out.push_str(key);
                        if same(was, is) {
                            out.push('1');
                        } else {
                            out.push_str(&to_json(is));
                        }
                    }
                }
                if let Some(html) = n.html {
                    out.push_str(",\"html\":");
                    out.push_str(&to_json(html));
                }
                let Some(children) = &n.children else {
                    out.push('}');
                    continue;
                };
                out.push_str(",\"children\":[");
                stack.push(Step::Lit("]}"));
                for (i, child) in children.iter().enumerate().rev() {
                    stack.push(match (kids(o).get(i), child) {
                        (Some(Child::Node(a)), Child::Node(b)) => Step::Pair(a, b),
                        (_, Child::Node(b)) => Step::Whole(b),
                        (_, Child::Text(t)) => Step::Text(t),
                    });
                    if i > 0 {
                        stack.push(Step::Lit(","));
                    }
                }
            }
        }
    }
    out
}
