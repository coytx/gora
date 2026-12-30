//! `extract/py-registry.ts`: router and blueprint variables across the files of a Python project, import resolution
//! and the url prefix chain (shared by Flask and FastAPI).
use super::py_parse::{PyFile, PyVar};
use crate::js::{self, Obj};
use crate::keys::{LIMIT_MIDDLEWARE, LIMIT_NAME, LIMIT_PATH, LIMIT_SUMMARY, endpoint_key, normalize_path};
use crate::{jsre, obj};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const MAX_VARIANTS: usize = 6;
const MAX_DEPTH: u32 = 8;

/// A variable: file index and name.
pub type VarId<'a> = (usize, &'a str);

pub struct PyHandler {
    pub key: String,
    pub file: usize,
    /// Index into the file's `funcs()`.
    pub func: usize,
}

pub struct PyRoutes {
    pub items: Vec<Obj>,
    pub handlers: Vec<PyHandler>,
}

pub struct RouteHit {
    pub file: usize,
    /// The line of the decorator or of the add_url_rule call.
    pub line: usize,
    pub func: Option<usize>,
    pub methods: Vec<String>,
    pub path: String,
    pub summary: Option<String>,
    pub middleware: Vec<String>,
    pub prefixes: Vec<String>,
}

pub fn join_path(parts: &[&str]) -> String {
    parts.iter().filter(|p| !p.is_empty()).map(|p| p.trim_matches('/')).filter(|p| !p.is_empty()).collect::<Vec<_>>().join("/")
}

struct Edge<'a> {
    parent: Option<VarId<'a>>,
    prefix: Option<&'a str>,
    include: bool,
}

pub struct PyRegistry<'a> {
    pub files: &'a [PyFile],
    defs_by_name: HashMap<&'a str, Vec<VarId<'a>>>,
    edges: HashMap<VarId<'a>, Vec<Edge<'a>>>,
    /// module path -> files that can be imported by it
    modules: HashMap<String, Vec<usize>>,
    /// Bounds the prefix search of a tangle of registrations.
    steps: std::cell::Cell<u32>,
}

impl<'a> PyRegistry<'a> {
    pub fn new(files: &'a [PyFile]) -> PyRegistry<'a> {
        let mut reg = PyRegistry { files, defs_by_name: HashMap::new(), edges: HashMap::new(), modules: HashMap::new(), steps: std::cell::Cell::new(0) };
        for (i, f) in files.iter().enumerate() {
            for v in f.vars.values() {
                reg.defs_by_name.entry(v.name.as_str()).or_default().push((i, v.name.as_str()));
            }
            // every `/`-separated suffix of the path names the file
            if let Some(stem) = f.rel.strip_suffix(".py") {
                let stem = stem.strip_suffix("/__init__").unwrap_or(stem);
                let mut at = 0;
                for _ in 0..64 {
                    reg.modules.entry(stem[at..].to_owned()).or_default().push(i);
                    match stem[at..].find('/') {
                        Some(n) => at += n + 1,
                        None => break,
                    }
                }
                // `x/__init__.py` also answers to the module `x/__init__`
                if let Some(own) = f.rel.strip_suffix(".py").filter(|s| s.ends_with("/__init__") || *s == "__init__") {
                    let mut at = 0;
                    for _ in 0..64 {
                        reg.modules.entry(own[at..].to_owned()).or_default().push(i);
                        match own[at..].find('/') {
                            Some(n) => at += n + 1,
                            None => break,
                        }
                    }
                }
            }
        }
        for (i, f) in files.iter().enumerate() {
            for r in &f.regs {
                let Some(child) = reg.resolve_var(i, &r.child) else { continue };
                let parent = reg.resolve_var(i, &r.parent);
                reg.edges.entry(child).or_default().push(Edge { parent, prefix: r.prefix.as_deref(), include: r.include });
            }
        }
        reg
    }

    pub fn var(&self, id: VarId<'a>) -> Option<&'a PyVar> {
        self.files[id.0].vars.get(id.1)
    }

    fn files_of_module(&self, module: &str) -> &[usize] {
        let path = module.trim_start_matches('.').replace('.', "/");
        if path.is_empty() {
            return &[];
        }
        self.modules.get(&path).map_or(&[], Vec::as_slice)
    }

    fn unique(&self, name: &str) -> Option<VarId<'a>> {
        match self.defs_by_name.get(name).map(Vec::as_slice) {
            Some([one]) => Some(*one),
            _ => None,
        }
    }

    fn var_in(&self, file: usize, name: &str) -> Option<VarId<'a>> {
        self.files[file].vars.get(name).map(|v| (file, v.name.as_str()))
    }

    /// The Flask/Blueprint/FastAPI/APIRouter variable an expression such as `bp`, `auth.bp` or an alias refers to.
    pub fn resolve_var(&self, from: usize, expr: &str) -> Option<VarId<'a>> {
        let e = js::trim(expr);
        if !jsre!(r"^[A-Za-z_][\w.]*$").is_match(e) {
            return None;
        }
        let parts: Vec<&str> = e.split('.').collect();
        let attr = parts.last().copied().unwrap_or("");
        let file = &self.files[from];
        if parts.len() == 1 {
            if let Some(local) = self.var_in(from, attr) {
                return Some(local);
            }
            let imp = file.imports.get(attr);
            let orig = imp.and_then(|i| i.name.as_deref()).unwrap_or(attr);
            if let Some(i) = imp.filter(|i| !i.module.is_empty())
                && let Some(v) = self.files_of_module(&i.module).iter().find_map(|&f| self.var_in(f, orig))
            {
                return Some(v);
            }
            return self.unique(orig);
        }
        if let Some(imp) = file.imports.get(parts[0]) {
            let module = match &imp.name {
                Some(n) => format!("{}.{n}", imp.module),
                None => imp.module.clone(),
            };
            let module = if parts.len() > 2 { format!("{module}.{}", parts[1..parts.len() - 1].join(".")) } else { module };
            if let Some(v) = self.files_of_module(&module).iter().find_map(|&f| self.var_in(f, attr)) {
                return Some(v);
            }
        }
        self.unique(attr)
    }

    fn walk(&self, v: VarId<'a>, seen: &mut Vec<VarId<'a>>, depth: u32) -> Vec<String> {
        let own = self.var(v).and_then(|x| x.prefix.as_deref()).unwrap_or("");
        let edges = self.edges.get(&v).map_or(&[] as &[Edge], Vec::as_slice);
        self.steps.set(self.steps.get().saturating_add(1));
        if edges.is_empty() || seen.contains(&v) || depth > MAX_DEPTH || self.steps.get() > 2_000_000 {
            return vec![own.to_owned()];
        }
        seen.push(v);
        let mut out: Vec<String> = Vec::new();
        'edges: for e in edges {
            let mid = if e.include { join_path(&[e.prefix.unwrap_or(""), own]) } else { e.prefix.unwrap_or(own).to_owned() };
            let parents = match e.parent {
                Some(p) => self.walk(p, seen, depth + 1),
                None => vec![String::new()],
            };
            for p in parents {
                let joined = join_path(&[&p, &mid]);
                if !out.contains(&joined) {
                    out.push(joined);
                }
                if out.len() >= MAX_VARIANTS {
                    break 'edges;
                }
            }
        }
        seen.pop();
        out
    }

    /// Every url prefix the variable can be mounted under (own prefix, registration prefixes, parents).
    pub fn prefixes(&self, v: Option<VarId<'a>>) -> Vec<String> {
        self.steps.set(self.steps.get().min(1_000_000));
        match v {
            Some(v) => self.walk(v, &mut Vec::new(), 0),
            None => vec![String::new()],
        }
    }
}

/// Turns hits into endpoint items (one per method and prefix variant); the first hit for a key wins.
pub fn emit_routes(files: &[PyFile], hits: &[RouteHit]) -> PyRoutes {
    let mut out = PyRoutes { items: Vec::new(), handlers: Vec::new() };
    let mut seen = HashSet::new();
    for h in hits {
        let file = &files[h.file];
        for prefix in &h.prefixes {
            let path = normalize_path(&join_path(&[prefix, &h.path]));
            for m in &h.methods {
                if !matches!(m.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS") {
                    continue;
                }
                let key = endpoint_key(m, &path);
                if !seen.insert(key.clone()) {
                    continue;
                }
                let mut details = Obj::new();
                if !h.middleware.is_empty() {
                    let mw: Vec<String> = h.middleware.iter().take(LIMIT_MIDDLEWARE).map(|n| js::take(n, 80)).collect();
                    details.insert("middleware".into(), mw.into());
                }
                let mut item = obj! { "key": key.clone(), "kind": "endpoint", "name": js::take(&format!("{m} {path}"), LIMIT_NAME), "method": m.as_str(), "path": js::take(&path, LIMIT_PATH) };
                if let Some(s) = h.summary.as_deref().filter(|s| !s.is_empty()) {
                    item.insert("summary".into(), js::take(s, LIMIT_SUMMARY).into());
                }
                let mut evidence = obj! { "file": file.rel.as_str(), "line": h.line };
                if let Some(f) = h.func {
                    evidence.insert("symbol".into(), file.funcs()[f].name.as_str().into());
                }
                item.insert("evidence".into(), json!([Value::Object(evidence)]));
                item.insert("confidence".into(), "exact".into());
                item.insert("origin".into(), "extractor".into());
                item.insert("details".into(), details.into());
                out.items.push(item);
                if let Some(func) = h.func {
                    out.handlers.push(PyHandler { key, file: h.file, func });
                }
                // a generated project cannot turn into millions of routes: the caller keeps 4000 items
                if out.items.len() >= 20_000 {
                    return out;
                }
            }
        }
    }
    out
}
