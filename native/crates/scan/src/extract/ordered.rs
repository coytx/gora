//! The part of a JavaScript `Map` the extractors rely on: insertion order, overwrite in place, delete and re-add.
use std::collections::HashMap;

pub struct Ordered<V> {
    slots: Vec<(String, Option<V>)>,
    at: HashMap<String, usize>,
}

impl<V> Default for Ordered<V> {
    fn default() -> Self {
        Ordered { slots: Vec::new(), at: HashMap::new() }
    }
}

impl<V> Ordered<V> {
    pub fn contains(&self, key: &str) -> bool {
        self.at.contains_key(key)
    }
    pub fn get(&self, key: &str) -> Option<&V> {
        self.at.get(key).and_then(|&i| self.slots[i].1.as_ref())
    }
    pub fn get_mut(&mut self, key: &str) -> Option<&mut V> {
        match self.at.get(key) {
            Some(&i) => self.slots[i].1.as_mut(),
            None => None,
        }
    }
    pub fn insert(&mut self, key: &str, value: V) {
        match self.at.get(key) {
            Some(&i) => self.slots[i].1 = Some(value),
            None => {
                self.at.insert(key.to_owned(), self.slots.len());
                self.slots.push((key.to_owned(), Some(value)));
            }
        }
    }
    /// `map.get(key) ?? map.set(key, make())`
    pub fn entry(&mut self, key: &str, make: impl FnOnce() -> V) -> &mut V {
        let i = match self.at.get(key) {
            Some(&i) => i,
            None => {
                self.at.insert(key.to_owned(), self.slots.len());
                self.slots.push((key.to_owned(), None));
                self.slots.len() - 1
            }
        };
        self.slots[i].1.get_or_insert_with(make)
    }
    pub fn remove(&mut self, key: &str) -> Option<V> {
        let i = self.at.remove(key)?;
        self.slots[i].1.take()
    }
    pub fn len(&self) -> usize {
        self.at.len()
    }
    pub fn is_empty(&self) -> bool {
        self.at.is_empty()
    }
    pub fn iter(&self) -> impl Iterator<Item = (&str, &V)> {
        self.slots.iter().filter_map(|(k, v)| v.as_ref().map(|v| (k.as_str(), v)))
    }
    pub fn values(&self) -> impl Iterator<Item = &V> {
        self.slots.iter().filter_map(|(_, v)| v.as_ref())
    }
    pub fn into_values(self) -> Vec<V> {
        self.slots.into_iter().filter_map(|(_, v)| v).collect()
    }
}
