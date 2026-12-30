//! `graph.ts`: which scanned files each source file imports, statically or not.
use super::context::ScanContext;
use super::files::FileKind;
use super::js;
use super::syntax;
use crate::ast::{K, SourceFile};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub struct ImportGraph {
    /// File -> files it imports (root-relative, deduped, sorted).
    pub imports: HashMap<String, Vec<String>>,
    /// File -> files that import it.
    pub importers: HashMap<String, Vec<String>>,
}

impl ImportGraph {
    pub fn imports_of(&self, file: &str) -> &[String] {
        self.imports.get(file).map_or(&[], Vec::as_slice)
    }
    pub fn importers_of(&self, file: &str) -> &[String] {
        self.importers.get(file).map_or(&[], Vec::as_slice)
    }
}

/// `import x from`, `import "x"`, `export ... from`, `import("x")`, `require("x")`.
pub fn module_specs(sf: &SourceFile) -> Vec<&str> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    sf.walk(0, &mut |n| {
        let spec = match sf.kind(n) {
            K::ImportDecl | K::ExportDecl => syntax::module_of(sf, n),
            K::Call => sf.arg(n, 0).filter(|&a| matches!(sf.kind(a), K::Str | K::NoSubTemplate)).and_then(|arg| {
                let callee = sf.expr(n)?;
                let loads = sf.kind(callee) == K::ImportKw || sf.ident_text(callee) == Some("require");
                loads.then(|| sf.text_of(arg))
            }),
            _ => None,
        };
        if let Some(spec) = spec
            && seen.insert(spec)
        {
            out.push(spec);
        }
    });
    out
}

pub fn build_import_graph(ctx: &ScanContext) -> ImportGraph {
    let mut graph = ImportGraph::default();
    let mut importers: HashMap<String, HashSet<&str>> = HashMap::new();
    for f in &ctx.files {
        if f.kind != FileKind::Source {
            continue;
        }
        let Some(sf) = ctx.source(&f.path) else { continue };
        let mut targets: Vec<String> = module_specs(sf).into_iter().filter_map(|s| ctx.resolve_import(&f.path, s)).filter(|r| *r != f.path).collect();
        targets.sort_by(|a, b| js::cmp_utf16(a, b));
        targets.dedup();
        for t in &targets {
            importers.entry(t.clone()).or_default().insert(&f.path);
        }
        graph.imports.insert(f.path.clone(), targets);
    }
    for (k, v) in importers {
        let mut list: Vec<String> = v.into_iter().map(str::to_owned).collect();
        list.sort_by(|a, b| js::cmp_utf16(a, b));
        graph.importers.insert(k, list);
    }
    graph
}

/// Files reachable from `start` (itself included) through imports, in the order they were reached: at most `max_depth`
/// hops and `max_files` files, breadth first.
pub fn reachable(graph: &ImportGraph, start: &str, max_depth: u32, max_files: usize) -> Vec<(String, u32)> {
    let mut order = vec![(start.to_owned(), 0)];
    let mut seen: HashSet<String> = HashSet::from([start.to_owned()]);
    let mut frontier = 0..1;
    for d in 1..=max_depth {
        if frontier.is_empty() || order.len() >= max_files {
            break;
        }
        let from = order.len();
        'files: for i in frontier.clone() {
            for t in graph.imports_of(&order[i].0.clone()) {
                if seen.contains(t) {
                    continue;
                }
                seen.insert(t.clone());
                order.push((t.clone(), d));
                if order.len() >= max_files {
                    break;
                }
            }
            if order.len() >= max_files {
                break 'files;
            }
        }
        frontier = from..order.len();
    }
    order
}
