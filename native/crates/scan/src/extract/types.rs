//! `extract/types.ts`: what the extractors share.
use crate::ast::SourceFile;
use crate::js::{self, Obj};
use std::cell::RefCell;

use super::resolve::Project;

/// A node of one of the scanned files.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct NodeRef {
    pub f: u32,
    pub n: u32,
}

impl NodeRef {
    pub fn at(self, n: u32) -> NodeRef {
        NodeRef { f: self.f, n }
    }
}

/// A top-level (or scope-local) declaration found by name; its file is `node.f`.
#[derive(Clone, Debug)]
pub struct Decl {
    pub name: String,
    pub node: NodeRef,
    pub init: Option<NodeRef>,
    pub func: Option<NodeRef>,
}

#[derive(Clone, Copy, Debug)]
pub struct HandlerRef {
    pub func: NodeRef,
    /// A branch of a hand-written dispatcher: only this code belongs to the route (`func` is the dispatcher).
    pub body: Option<NodeRef>,
}

/// The messages of a scan: at most 50, each cut to 300 characters.
#[derive(Default)]
pub struct Warnings(RefCell<Vec<String>>);

impl Warnings {
    pub fn push(&self, message: &str) {
        let mut list = self.0.borrow_mut();
        if list.len() < 50 && !list.iter().any(|w| w == message) {
            list.push(js::take(message, 300));
        }
    }
    pub fn take(&self) -> Vec<String> {
        std::mem::take(&mut self.0.borrow_mut())
    }
}

/// Endpoint key -> its handler functions, in the order the keys were added.
#[derive(Default)]
pub struct Handlers {
    order: Vec<String>,
    map: std::collections::HashMap<String, Vec<HandlerRef>>,
}

impl Handlers {
    pub fn get(&self, key: &str) -> Option<&Vec<HandlerRef>> {
        self.map.get(key)
    }
    pub fn entry(&mut self, key: &str) -> &mut Vec<HandlerRef> {
        if !self.map.contains_key(key) {
            self.order.push(key.to_owned());
        }
        self.map.entry(key.to_owned()).or_default()
    }
    pub fn values(&self) -> impl Iterator<Item = &Vec<HandlerRef>> {
        self.order.iter().filter_map(|k| self.map.get(k))
    }
}

pub struct PackageJson {
    pub dir: String,
    pub json: Obj,
}

pub struct Ctx<'a> {
    pub root: String,
    pub warnings: &'a Warnings,
    pub project: &'a Project,
    /// Filled by the endpoint extractors, read by links and flows.
    pub handlers: &'a RefCell<Handlers>,
    /// True when the time or file budget ran out.
    pub expired: &'a dyn Fn() -> bool,
    pub package_jsons: &'a [PackageJson],
}

impl Ctx<'_> {
    pub fn warn(&self, message: &str) {
        self.warnings.push(message);
    }
    pub fn sf(&self, n: NodeRef) -> &SourceFile {
        self.project.sf(n.f)
    }
    /// The root-relative path of a scanned file.
    pub fn rel(&self, f: u32) -> String {
        js::relative(&self.root, self.project.path(f))
    }
}
