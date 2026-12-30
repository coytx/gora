//! The last pictures by what was drawn (`measureBoardFull` keeps 48 MB of them).
use crate::{Measure, Options};
use gora_canvas::render::{Child, RNode};
use indexmap::IndexMap;
use sha1::{Digest, Sha1};

const DEFAULT_BYTES: usize = 48 * 1024 * 1024;

pub type Key = [u8; 20];

/// Everything a picture follows from: the fonts are those of the renderer.
pub fn key(tree: &RNode, width: u32, height: Option<f64>, options: &Options) -> Key {
    let mut h = Sha1::new();
    let text = |h: &mut Sha1, v: &str| {
        h.update((v.len() as u64).to_le_bytes());
        h.update(v.as_bytes());
    };
    h.update(width.to_le_bytes());
    h.update(height.map_or(u64::MAX, f64::to_bits).to_le_bytes());
    h.update(options.scale.to_bits().to_le_bytes());
    let band = options.band.map(|b| (b.top.to_bits(), b.height.to_bits()));
    h.update(format!("{band:?}{}", options.no_png).as_bytes());
    // by a stack of its own: a tree may be deeper than the thread's
    let mut stack = vec![Some(tree)];
    while let Some(node) = stack.pop() {
        let Some(node) = node else {
            h.update([2]);
            continue;
        };
        h.update([1]);
        text(&mut h, node.tag.as_str());
        for props in [&node.attrs, &node.style] {
            for (k, v) in props.iter() {
                text(&mut h, k);
                text(&mut h, v);
            }
            h.update([3]);
        }
        text(&mut h, node.html.unwrap_or_default());
        // the end of this node's children
        stack.push(None);
        for child in node.children.iter().flatten().rev() {
            match child {
                Child::Node(n) => stack.push(Some(n)),
                Child::Text(t) => {
                    h.update([4]);
                    text(&mut h, t);
                }
            }
        }
    }
    h.finalize().into()
}

fn size(m: &Measure) -> usize {
    m.png.len() + (m.boxes.len() + m.text.len()) * 96 + 256
}

pub struct Pictures {
    /// The least recently used first.
    taken: IndexMap<Key, Measure>,
    bytes: usize,
    limit: usize,
}

impl Default for Pictures {
    fn default() -> Self {
        Pictures { taken: IndexMap::new(), bytes: 0, limit: DEFAULT_BYTES }
    }
}

impl Pictures {
    pub fn keeps(&self) -> bool {
        self.limit > 0
    }

    pub fn clear(&mut self) {
        self.taken.clear();
        self.bytes = 0;
    }

    pub fn set_limit(&mut self, bytes: usize) {
        self.limit = bytes;
        self.shrink();
    }

    pub fn get(&mut self, key: &Key) -> Option<Measure> {
        let at = self.taken.get_index_of(key)?;
        self.taken.move_index(at, self.taken.len() - 1);
        self.taken.get(key).cloned()
    }

    pub fn keep(&mut self, key: Key, m: &Measure) {
        self.bytes += size(m);
        if let Some(old) = self.taken.insert(key, m.clone()) {
            self.bytes -= size(&old);
        }
        self.shrink();
    }

    fn shrink(&mut self) {
        while self.bytes > self.limit
            && let Some((_, m)) = self.taken.shift_remove_index(0)
        {
            self.bytes -= size(&m);
        }
    }
}
