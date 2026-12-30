//! `extract/resolve.ts`: a small module resolver and declaration finder over parsed files (no type checker).
use super::types::{Decl, NodeRef};
use super::jsonc;
use crate::ast::{DEFAULT, EQUALS, EXPORT, F, K, REST, SourceFile};
use crate::fs::ExtractorFs;
use crate::{js, jsre};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

pub struct Import {
    pub spec: String,
    pub name: String,
    /// `require(...)`: the binding is both the default export and the namespace.
    pub cjs: bool,
}

enum Names {
    All,
    Some(HashMap<String, String>),
}

struct Reexport {
    spec: String,
    names: Names,
}

#[derive(Default)]
pub struct FileSyms {
    pub decls: HashMap<String, Decl>,
    pub imports: HashMap<String, Import>,
    pub exports: HashMap<String, String>,
    reexports: Vec<Reexport>,
}

struct PathRule {
    prefix: String,
    suffix: String,
    wildcard: bool,
    targets: Vec<String>,
}

struct Tsconfig {
    base_url: Option<String>,
    paths: Vec<PathRule>,
}

struct RawTsconfig {
    base_url: Option<String>,
    paths: Option<Vec<(String, Vec<String>)>>,
    extends: Option<String>,
}

struct Package {
    name: String,
    dir: String,
    entry: Option<String>,
}

type Seen = HashSet<(u32, String, bool)>;

/// What `memberDecl` finds behind `Obj.member`.
#[derive(Clone, Copy)]
pub struct Member {
    pub file: u32,
    pub func: Option<NodeRef>,
    pub init: Option<NodeRef>,
}

#[derive(Default)]
pub struct Project {
    root: String,
    paths: Vec<String>,
    files: Vec<SourceFile>,
    by_path: HashMap<String, u32>,
    syms: RefCell<HashMap<u32, Rc<FileSyms>>>,
    packages: Vec<Package>,
    tsconfigs: RefCell<HashMap<String, Option<Rc<Tsconfig>>>>,
    tsconfig_text: HashMap<String, String>,
}

impl Project {
    pub fn new(root: &str) -> Project {
        Project { root: root.to_owned(), ..Project::default() }
    }

    pub fn add_file(&mut self, abs: &str, sf: SourceFile) {
        match self.by_path.get(abs) {
            Some(&i) => self.files[i as usize] = sf,
            None => {
                self.by_path.insert(abs.to_owned(), self.files.len() as u32);
                self.paths.push(abs.to_owned());
                self.files.push(sf);
            }
        }
    }

    /// Scanned files in the order they were added.
    pub fn file_ids(&self) -> std::ops::Range<u32> {
        0..self.files.len() as u32
    }
    pub fn sf(&self, f: u32) -> &SourceFile {
        &self.files[f as usize]
    }
    pub fn path(&self, f: u32) -> &str {
        &self.paths[f as usize]
    }
    pub fn file_of(&self, path: &str) -> Option<u32> {
        self.by_path.get(path).copied()
    }

    /// Reads the package.json files (workspace packages) and the tsconfig files given by the listing.
    pub fn load_configs(&mut self, fs: &dyn ExtractorFs, packages: &[String], tsconfigs: &[String]) {
        for abs in tsconfigs {
            if !jsre!(r"(^|\/)tsconfig\.json$").is_match(abs) {
                continue;
            }
            if let Ok(text) = fs.read_file(abs) {
                self.tsconfig_text.insert(js::dirname(abs).to_owned(), text);
            }
        }
        for abs in packages {
            let Ok(text) = fs.read_file(abs) else { continue };
            let Ok(Value::Object(json)) = serde_json::from_str::<Value>(&text) else { continue };
            let Some(name) = json.get("name").and_then(Value::as_str) else { continue };
            let dir = js::dirname(abs).to_owned();
            let entry = self.package_entry(&dir, &json);
            match self.packages.iter_mut().find(|p| p.name == name) {
                Some(p) => (p.dir, p.entry) = (dir, entry),
                None => self.packages.push(Package { name: name.to_owned(), dir, entry }),
            }
        }
    }

    fn package_entry(&self, dir: &str, json: &js::Obj) -> Option<String> {
        let mut candidates: Vec<&str> = ["source", "types", "main", "module"].iter().filter_map(|k| json.get(*k).and_then(Value::as_str)).collect();
        match json.get("exports") {
            Some(Value::String(s)) => candidates.push(s),
            Some(exp @ (Value::Object(_) | Value::Array(_))) => {
                let dot = exp.get(".").filter(|d| !d.is_null()).unwrap_or(exp);
                match dot {
                    Value::String(s) => candidates.push(s),
                    Value::Object(o) => candidates.extend(js::js_entries(o).into_iter().filter_map(|(_, v)| v.as_str())),
                    Value::Array(a) => candidates.extend(a.iter().filter_map(Value::as_str)),
                    _ => {}
                }
            }
            _ => {}
        }
        candidates.extend(["src/index.ts", "src/index.tsx", "index.ts", "src/index.js", "index.js", "src/index.mjs", "index.mjs"]);
        candidates.into_iter().find_map(|c| self.resolve_file_like(&js::join(&[dir, c])))
    }

    /// `base` with extension mapping (.js -> .ts), extensions and index files, against the scanned files.
    fn resolve_file_like(&self, base: &str) -> Option<String> {
        let hit = |t: &str| self.by_path.contains_key(t).then(|| t.to_owned());
        if let Some(found) = hit(base) {
            return Some(found);
        }
        if let Some(m) = jsre!(r"\.(m?js|jsx)$").find(base) {
            let stem = &base[..m.start()];
            if let Some(found) = [".ts", ".tsx", ".mts"].iter().find_map(|e| hit(&format!("{stem}{e}"))) {
                return Some(found);
            }
        }
        [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.mjs", "/index.cjs"].iter().find_map(|e| hit(&format!("{base}{e}")))
    }

    fn tsconfig_for(&self, file: &str) -> Option<Rc<Tsconfig>> {
        let mut dir = js::dirname(file).to_owned();
        loop {
            if let Some(hit) = self.load_tsconfig(&dir) {
                return Some(hit);
            }
            if dir == self.root || dir == js::dirname(&dir) {
                return None;
            }
            dir = js::dirname(&dir).to_owned();
        }
    }

    fn parse_tsconfig(text: &str) -> RawTsconfig {
        let cfg = jsonc::parse(text).unwrap_or(Value::Null);
        let co = cfg.get("compilerOptions");
        let paths = co.and_then(|c| c.get("paths")).and_then(Value::as_object).map(|o| {
            js::js_entries(o)
                .into_iter()
                .map(|(k, v)| (k.clone(), v.as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default()))
                .collect()
        });
        let text_of = |v: Option<&Value>| v.and_then(Value::as_str).map(str::to_owned);
        RawTsconfig { base_url: text_of(co.and_then(|c| c.get("baseUrl"))), paths, extends: text_of(cfg.get("extends")) }
    }

    fn load_tsconfig(&self, dir: &str) -> Option<Rc<Tsconfig>> {
        if let Some(c) = self.tsconfigs.borrow().get(dir) {
            return c.clone();
        }
        let cfg = self.tsconfig_text.get(dir).map(|text| {
            let own = Self::parse_tsconfig(text);
            let mut base_url = own.base_url.filter(|b| !b.is_empty());
            let mut paths = own.paths;
            let mut base_dir = dir.to_owned();
            if let Some(extends) = own.extends.filter(|e| !e.is_empty() && (paths.is_none() || base_url.is_none())) {
                let ext_path = extends.starts_with('.').then(|| if extends.ends_with(".json") { js::join(&[dir, &extends]) } else { js::join(&[dir, &format!("{extends}.json")]) });
                if let Some(ext_path) = ext_path {
                    let ext_dir = js::dirname(&ext_path).to_owned();
                    // only a tsconfig.json of the same listing can be followed (one level)
                    if let Some(ext_text) = self.tsconfig_text.get(&ext_dir).filter(|t| !t.is_empty() && js::basename(&ext_path) == "tsconfig.json") {
                        let parent = Self::parse_tsconfig(ext_text);
                        let parent_base = parent.base_url.filter(|b| !b.is_empty());
                        if paths.is_none() && parent.paths.is_some() {
                            paths = parent.paths;
                            base_dir = ext_dir;
                        }
                        if base_url.is_none() {
                            base_url = parent_base;
                        }
                    }
                }
            }
            let base = base_url.as_ref().map_or_else(|| base_dir.clone(), |b| js::join(&[&base_dir, b]));
            Rc::new(Tsconfig {
                base_url: base_url.as_ref().map(|b| js::join(&[dir, b])),
                paths: paths
                    .unwrap_or_default()
                    .into_iter()
                    .map(|(pattern, targets)| {
                        let (prefix, suffix, wildcard) = match pattern.split_once('*') {
                            Some((a, b)) => (a.to_owned(), b.to_owned(), true),
                            None => (pattern.clone(), String::new(), false),
                        };
                        PathRule { prefix, suffix, wildcard, targets: targets.iter().map(|t| js::join(&[&base, t])).collect() }
                    })
                    .collect(),
            })
        });
        self.tsconfigs.borrow_mut().insert(dir.to_owned(), cfg.clone());
        cfg
    }

    fn resolve_path(&self, from: u32, spec: &str) -> Option<String> {
        let from_file = self.path(from);
        if spec.starts_with('.') {
            return self.resolve_file_like(&js::join(&[js::dirname(from_file), spec]));
        }
        if let Some(cfg) = self.tsconfig_for(from_file) {
            for p in &cfg.paths {
                let matches = if p.wildcard {
                    spec.starts_with(&p.prefix) && spec.ends_with(&p.suffix) && spec.len() >= p.prefix.len() + p.suffix.len()
                } else {
                    spec == p.prefix
                };
                if matches {
                    let mid = if p.wildcard { &spec[p.prefix.len()..spec.len() - p.suffix.len()] } else { "" };
                    if let Some(hit) = p.targets.iter().find_map(|t| self.resolve_file_like(&t.replacen('*', mid, 1))) {
                        return Some(hit);
                    }
                }
            }
            if let Some(base) = &cfg.base_url
                && let Some(hit) = self.resolve_file_like(&js::join(&[base, spec]))
            {
                return Some(hit);
            }
        }
        for pkg in &self.packages {
            if spec == pkg.name {
                return pkg.entry.clone();
            }
            if let Some(sub) = spec.strip_prefix(&pkg.name).and_then(|r| r.strip_prefix('/'))
                && let Some(hit) = self.resolve_file_like(&js::join(&[&pkg.dir, sub])).or_else(|| self.resolve_file_like(&js::join(&[&pkg.dir, "src", sub])))
            {
                return Some(hit);
            }
        }
        None
    }

    /// The scanned file a specifier points to; `None` for external packages.
    pub fn resolve_import(&self, from: u32, spec: &str) -> Option<u32> {
        self.resolve_path(from, spec).and_then(|p| self.file_of(&p))
    }

    // ---- symbols ----
    fn fn_of(&self, init: Option<NodeRef>) -> Option<NodeRef> {
        let i = init?;
        self.sf(i.f).fn_of_expr(Some(i.n)).map(|n| i.at(n))
    }

    /// `require("x")` or `require("x").name`: the specifier and the property taken from it.
    pub fn require_of(&self, expr: Option<NodeRef>) -> Option<(String, Option<String>)> {
        let e = expr?;
        let sf = self.sf(e.f);
        let mut n = sf.unwrap_expr(e.n);
        let mut prop = None;
        if sf.kind(n) == K::PropAccess {
            prop = sf.name(n).map(|c| sf.text_of(c).to_owned());
            n = sf.unwrap_expr(sf.expr(n)?);
        }
        if sf.kind(n) != K::Call || sf.expr(n).and_then(|c| sf.ident_text(c)) != Some("require") {
            return None;
        }
        let spec = sf.string_of(sf.arg(n, 0))?;
        Some((spec.to_owned(), prop.filter(|p| !p.is_empty())))
    }

    pub fn default_export(&self, file: u32) -> Option<Decl> {
        self.find_exported(file, "default", &mut Seen::new())
    }

    /// CommonJS: `module.exports = x`, `module.exports = { a, b }`, `module.exports.a = x`, `exports.a = x`.
    fn common_js_export(&self, s: &mut FileSyms, f: u32, st: u32, bin: u32) {
        let sf = self.sf(f);
        let (Some(left), Some(right)) = (sf.field(bin, F::Left), sf.field(bin, F::Right)) else { return };
        let left = sf.unwrap_expr(left);
        let right = sf.unwrap_expr(right);
        let at = |n: u32| NodeRef { f, n };
        let is_module_exports = |n: u32| sf.kind(n) == K::PropAccess && sf.expr(n).and_then(|e| sf.ident_text(e)) == Some("module") && sf.name(n).map(|c| sf.text_of(c)) == Some("exports");
        let put = |s: &mut FileSyms, name: &str, value: u32, node: u32| {
            let v = sf.unwrap_expr(value);
            if let Some(id) = sf.ident_text(v) {
                s.exports.insert(name.to_owned(), id.to_owned());
                return;
            }
            let key = format!("cjs:{name}");
            s.decls.insert(key.clone(), Decl { name: name.to_owned(), node: at(node), init: Some(at(v)), func: self.fn_of(Some(at(v))) });
            s.exports.insert(name.to_owned(), key);
        };
        if is_module_exports(left) {
            put(s, "default", right, st);
            if sf.kind(right) != K::Object {
                return;
            }
            for p in sf.properties(right) {
                let Some(name) = sf.name(p) else { continue };
                match sf.kind(p) {
                    K::Shorthand => {
                        s.exports.insert(sf.text_of(name).to_owned(), sf.text_of(name).to_owned());
                    }
                    K::PropAssign => {
                        if let (Some(k), Some(init)) = (sf.prop_key(name).filter(|k| !k.is_empty()), sf.init(p)) {
                            put(s, k, init, p);
                        }
                    }
                    K::Method => {
                        if let Some(k) = sf.prop_key(name).filter(|k| !k.is_empty()) {
                            let key = format!("cjs:{k}");
                            s.decls.insert(key.clone(), Decl { name: k.to_owned(), node: at(p), init: None, func: Some(at(p)) });
                            s.exports.insert(k.to_owned(), key);
                        }
                    }
                    _ => {}
                }
            }
        } else if sf.kind(left) == K::PropAccess
            && let (Some(object), Some(name)) = (sf.expr(left), sf.name(left))
            && (is_module_exports(sf.unwrap_expr(object)) || sf.ident_text(object) == Some("exports"))
        {
            put(s, sf.text_of(name), right, st);
        }
    }

    pub fn file_syms(&self, f: u32) -> Rc<FileSyms> {
        if let Some(s) = self.syms.borrow().get(&f) {
            return s.clone();
        }
        let s = Rc::new(self.build_syms(f));
        self.syms.borrow_mut().insert(f, s.clone());
        s
    }

    fn build_syms(&self, f: u32) -> FileSyms {
        let sf = self.sf(f);
        let at = |n: u32| NodeRef { f, n };
        let text = |n: Option<u32>| n.map(|c| sf.text_of(c).to_owned());
        let mut s = FileSyms::default();
        for st in sf.statements(0) {
            let node = sf.node(st);
            let exported = node.flags & EXPORT != 0;
            let is_default = node.flags & DEFAULT != 0;
            let export_name = |name: &str| if is_default { "default".to_owned() } else { name.to_owned() };
            match node.kind {
                K::ImportDecl => {
                    // `import "x"` has no clause
                    let Some(spec) = text(sf.field(st, F::Module)) else { continue };
                    if let Some(name) = text(sf.name(st)) {
                        s.imports.insert(name, Import { spec: spec.clone(), name: "default".into(), cjs: false });
                    }
                    for clause in sf.fields(st, F::Clause) {
                        if sf.kind(clause) == K::NamedImports {
                            for el in sf.elements(clause) {
                                let Some(local) = text(sf.name(el)) else { continue };
                                let imported = text(sf.field(el, F::PropertyName)).unwrap_or_else(|| local.clone());
                                s.imports.insert(local, Import { spec: spec.clone(), name: imported, cjs: false });
                            }
                        } else if let Some(local) = text(sf.name(clause)) {
                            s.imports.insert(local, Import { spec: spec.clone(), name: "*".into(), cjs: false });
                        }
                    }
                }
                K::VarStmt => {
                    for d in sf.fields(st, F::Decl) {
                        let Some(name) = sf.name(d) else { continue };
                        let init = sf.init(d).map(at);
                        if let Some((spec, prop)) = self.require_of(init) {
                            if sf.is_ident(name) {
                                let imported = prop.unwrap_or_else(|| "default".into());
                                s.imports.insert(sf.text_of(name).to_owned(), Import { spec, name: imported, cjs: true });
                            } else if sf.kind(name) == K::ObjectPattern {
                                for el in sf.elements(name) {
                                    let Some(local) = sf.name(el).and_then(|n| sf.ident_text(n)) else { continue };
                                    if sf.node(el).flags & REST != 0 {
                                        continue;
                                    }
                                    let imported = sf.field(el, F::PropertyName).and_then(|p| sf.ident_text(p)).unwrap_or(local);
                                    s.imports.insert(local.to_owned(), Import { spec: spec.clone(), name: imported.to_owned(), cjs: false });
                                }
                            }
                            continue;
                        }
                        let Some(name) = sf.ident_text(name) else { continue };
                        s.decls.insert(name.to_owned(), Decl { name: name.to_owned(), node: at(d), init, func: self.fn_of(init) });
                        if exported {
                            s.exports.insert(name.to_owned(), name.to_owned());
                        }
                    }
                }
                K::FnDecl => match sf.name_ident(st) {
                    None => {
                        if is_default {
                            s.decls.insert("default".into(), Decl { name: "default".into(), node: at(st), init: None, func: Some(at(st)) });
                            s.exports.insert("default".into(), "default".into());
                        }
                    }
                    Some(name) => {
                        s.decls.insert(name.to_owned(), Decl { name: name.to_owned(), node: at(st), init: None, func: Some(at(st)) });
                        if exported {
                            s.exports.insert(export_name(name), name.to_owned());
                        }
                    }
                },
                K::ClassDecl => {
                    if let Some(name) = sf.name_ident(st) {
                        s.decls.insert(name.to_owned(), Decl { name: name.to_owned(), node: at(st), init: None, func: None });
                        if exported {
                            s.exports.insert(export_name(name), name.to_owned());
                        }
                    }
                }
                K::ExportDecl => {
                    let spec = sf.field(st, F::Module).map(|m| sf.text_of(m).to_owned()).filter(|m| !m.is_empty());
                    match sf.field(st, F::Clause) {
                        None => {
                            if let Some(spec) = spec {
                                s.reexports.push(Reexport { spec, names: Names::All });
                            }
                        }
                        Some(clause) if sf.kind(clause) == K::NamedExports => {
                            let pairs: Vec<(String, String)> = sf
                                .elements(clause)
                                .filter_map(|e| {
                                    let name = text(sf.name(e))?;
                                    let from = text(sf.field(e, F::PropertyName)).unwrap_or_else(|| name.clone());
                                    Some((name, from))
                                })
                                .collect();
                            match spec {
                                Some(spec) => s.reexports.push(Reexport { spec, names: Names::Some(pairs.into_iter().collect()) }),
                                None => s.exports.extend(pairs),
                            }
                        }
                        Some(clause) => {
                            if let (Some(spec), Some(name)) = (spec, text(sf.name(clause))) {
                                s.reexports.push(Reexport { spec, names: Names::Some(HashMap::from([(name, "*".to_owned())])) });
                            }
                        }
                    }
                }
                K::ExportAssign => {
                    let Some(expr) = sf.expr(st) else { continue };
                    if node.flags & EQUALS == 0 && sf.is_ident(expr) {
                        s.exports.insert("default".into(), sf.text_of(expr).to_owned());
                        continue;
                    }
                    let init = sf.unwrap_expr(expr);
                    if let Some(id) = sf.ident_text(init) {
                        s.exports.insert("default".into(), id.to_owned());
                    } else {
                        s.decls.insert("default".into(), Decl { name: "default".into(), node: at(st), init: Some(at(init)), func: self.fn_of(Some(at(init))) });
                        s.exports.insert("default".into(), "default".into());
                    }
                }
                K::ExprStmt => {
                    if let Some(e) = sf.expr(st)
                        && sf.kind(e) == K::Binary
                        && sf.node(e).op == "="
                    {
                        self.common_js_export(&mut s, f, st, e);
                    }
                }
                _ => {}
            }
        }
        s
    }

    /// A top-level declaration of a file, following an import of the same name.
    pub fn find_declaration(&self, file: u32, name: &str, seen: &mut Seen) -> Option<Decl> {
        if !seen.insert((file, name.to_owned(), false)) {
            return None;
        }
        let s = self.file_syms(file);
        if let Some(local) = s.decls.get(name) {
            return Some(local.clone());
        }
        let imp = s.imports.get(name).filter(|i| i.name != "*")?;
        let target = self.resolve_import(file, &imp.spec)?;
        self.find_exported(target, &imp.name, seen)
    }

    /// `find_declaration` with a fresh cycle guard.
    pub fn declaration(&self, file: u32, name: &str) -> Option<Decl> {
        self.find_declaration(file, name, &mut Seen::new())
    }

    pub fn exported(&self, file: u32, name: &str) -> Option<Decl> {
        self.find_exported(file, name, &mut Seen::new())
    }

    pub fn find_exported(&self, file: u32, name: &str, seen: &mut Seen) -> Option<Decl> {
        if !seen.insert((file, name.to_owned(), true)) {
            return None;
        }
        // long re-export chains would overflow the stack before the cycle guard stops them
        if seen.len() > 2000 {
            return None;
        }
        let s = self.file_syms(file);
        if let Some(local) = s.exports.get(name)
            && let Some(d) = self.find_declaration(file, local, seen)
        {
            return Some(d);
        }
        for re in &s.reexports {
            if let Names::Some(names) = &re.names {
                let Some(imported) = names.get(name).filter(|i| *i != "*") else { continue };
                if let Some(hit) = self.resolve_import(file, &re.spec).and_then(|t| self.find_exported(t, imported, seen)) {
                    return Some(hit);
                }
            }
        }
        for re in &s.reexports {
            if matches!(re.names, Names::All)
                && name != "default"
                && let Some(hit) = self.resolve_import(file, &re.spec).and_then(|t| self.find_exported(t, name, seen))
            {
                return Some(hit);
            }
        }
        None
    }

    /// The file a namespace import (`import * as ns`) of `name` points to.
    pub fn namespace_file(&self, file: u32, name: &str) -> Option<u32> {
        let s = self.file_syms(file);
        let imp = s.imports.get(name).filter(|i| i.name == "*" || (i.cjs && i.name == "default"))?;
        self.resolve_import(file, &imp.spec)
    }

    /// Scope-aware lookup of an identifier used at `node`: enclosing blocks first, then the file (imports followed).
    pub fn resolve_ident(&self, node: NodeRef, name: &str) -> Option<Decl> {
        let sf = self.sf(node.f);
        let mut cur = sf.parent(node.n);
        while let Some(c) = cur {
            if matches!(sf.kind(c), K::Block | K::ModuleBlock) {
                for st in sf.statements(c) {
                    match sf.kind(st) {
                        K::VarStmt => {
                            for d in sf.fields(st, F::Decl) {
                                if sf.name_ident(d) == Some(name) {
                                    let init = sf.init(d).map(|i| node.at(i));
                                    return Some(Decl { name: name.to_owned(), node: node.at(d), init, func: self.fn_of(init) });
                                }
                            }
                        }
                        K::FnDecl if sf.name_ident(st) == Some(name) => {
                            return Some(Decl { name: name.to_owned(), node: node.at(st), init: None, func: Some(node.at(st)) });
                        }
                        _ => {}
                    }
                }
            }
            cur = sf.parent(c);
        }
        self.declaration(node.f, name)
    }

    /// `Name` or `ns.Name` used at `node`.
    pub fn resolve_expr(&self, expr: NodeRef) -> Option<Decl> {
        let sf = self.sf(expr.f);
        let e = sf.unwrap_expr(expr.n);
        if let Some(id) = sf.ident_text(e) {
            return self.resolve_ident(expr.at(e), id);
        }
        if sf.kind(e) == K::PropAccess {
            let object = sf.expr(e).and_then(|o| sf.ident_text(o))?;
            let target = self.namespace_file(expr.f, object)?;
            return self.exported(target, sf.text_of(sf.name(e)?));
        }
        None
    }

    /// A string known at analysis time: literals, templates of constants, `+`, consts (also imported ones).
    pub fn const_string(&self, node: Option<NodeRef>, depth: u32) -> Option<String> {
        let node = node?;
        if depth > 8 {
            return None;
        }
        let sf = self.sf(node.f);
        let n = sf.unwrap_expr(node.n);
        match sf.kind(n) {
            K::Str | K::NoSubTemplate => Some(sf.text_of(n).to_owned()),
            K::Template => {
                let mut out = sf.text_of(n).to_owned();
                for span in sf.elements(n) {
                    out += &self.const_string(sf.expr(span).map(|e| node.at(e)), depth + 1)?;
                    out += sf.text_of(span);
                    // constants that repeat each other would grow without bound
                    if out.len() > 100_000 {
                        return None;
                    }
                }
                Some(out)
            }
            K::Binary if sf.node(n).op == "+" => {
                let a = self.const_string(sf.field(n, F::Left).map(|e| node.at(e)), depth + 1);
                let b = self.const_string(sf.field(n, F::Right).map(|e| node.at(e)), depth + 1);
                Some(a? + &b?).filter(|s| s.len() <= 100_000)
            }
            K::Ident => {
                let d = self.resolve_ident(node.at(n), sf.text_of(n))?;
                self.const_string(d.init, depth + 1)
            }
            K::PropAccess => {
                if let Some(init) = self.resolve_expr(node.at(n)).and_then(|d| d.init) {
                    return self.const_string(Some(init), depth + 1);
                }
                let object = sf.expr(n).and_then(|o| sf.ident_text(o))?;
                let init = self.resolve_ident(node.at(n), object)?.init?;
                let prop = self.sf(init.f).object_prop(Some(init.n), sf.text_of(sf.name(n)?))?;
                self.const_string(Some(init.at(prop)), depth + 1)
            }
            _ => None,
        }
    }

    // ---- stage 2 helpers (flows) ----

    /// The import binding of `name` in `file`, if any: module specifier and imported name.
    pub fn import_of(&self, file: u32, name: &str) -> Option<(String, String)> {
        self.file_syms(file).imports.get(name).map(|i| (i.spec.clone(), i.name.clone()))
    }

    /// True when the specifier points to a file of the project (relative, tsconfig alias) or to a workspace package.
    pub fn is_project_spec(&self, from: u32, spec: &str) -> bool {
        spec.starts_with('.') || self.resolve_path(from, spec).is_some() || self.packages.iter().any(|p| spec.strip_prefix(&p.name).is_some_and(|r| r.is_empty() || r.starts_with('/')))
    }

    /// A top-level declaration of that name in any scanned file; exported ones first, `None` when none or ambiguous.
    pub fn find_global_decl(&self, name: &str) -> Option<Decl> {
        let mut found: Vec<(Decl, bool)> = Vec::new();
        for f in self.file_ids() {
            let s = self.file_syms(f);
            if let Some(d) = s.decls.get(name) {
                found.push((d.clone(), s.exports.values().any(|v| v == name)));
            }
        }
        if found.iter().any(|x| x.1) {
            found.retain(|x| x.1);
        }
        if found.len() == 1 { found.pop().map(|x| x.0) } else { None }
    }

    fn unwrap_frozen(&self, node: Option<NodeRef>) -> Option<NodeRef> {
        let node = node?;
        let sf = self.sf(node.f);
        let mut n = sf.unwrap_expr(node.n);
        if sf.kind(n) == K::Call
            && let Some(callee) = sf.expr(n)
            && sf.kind(callee) == K::PropAccess
            && sf.name(callee).map(|c| sf.text_of(c)) == Some("freeze")
            && let Some(first) = sf.arg(n, 0)
        {
            n = sf.unwrap_expr(first);
        }
        Some(node.at(n))
    }

    /// `Obj.member` or `ns.member`: the function or initializer behind it.
    pub fn member_decl(&self, expr: NodeRef) -> Option<Member> {
        let sf = self.sf(expr.f);
        let e = sf.unwrap_expr(expr.n);
        if sf.kind(e) != K::PropAccess {
            return None;
        }
        let object = sf.expr(e).and_then(|o| sf.ident_text(o))?;
        if let Some(d) = self.resolve_expr(expr.at(e)) {
            return Some(Member { file: d.node.f, func: d.func, init: d.init });
        }
        let holder = self.resolve_ident(expr.at(e), object)?;
        let obj = self.unwrap_frozen(holder.init)?;
        let osf = self.sf(obj.f);
        if osf.kind(obj.n) != K::Object {
            return None;
        }
        let wanted = sf.text_of(sf.name(e)?);
        let file = holder.node.f;
        for p in osf.properties(obj.n) {
            let Some(name) = osf.name(p) else { continue };
            match osf.kind(p) {
                K::Method if osf.prop_key(name) == Some(wanted) => return Some(Member { file, func: Some(obj.at(p)), init: None }),
                K::PropAssign if osf.prop_key(name) == Some(wanted) => {
                    let init = osf.init(p);
                    return Some(Member { file, func: osf.fn_of_expr(init).map(|x| obj.at(x)), init: init.map(|x| obj.at(x)) });
                }
                K::Shorthand if osf.text_of(name) == wanted => {
                    return self.resolve_ident(obj.at(name), wanted).map(|d| Member { file: d.node.f, func: d.func, init: d.init });
                }
                _ => {}
            }
        }
        None
    }

    /// The number behind an expression: literals, consts, `Obj.MEMBER` of an object-literal registry.
    pub fn const_number(&self, node: Option<NodeRef>, depth: u32) -> Option<f64> {
        let node = node?;
        if depth > 6 {
            return None;
        }
        let sf = self.sf(node.f);
        let n = sf.unwrap_expr(node.n);
        match sf.kind(n) {
            K::Num => Some(js::js_number_str(sf.text_of(n))),
            K::Ident => {
                let d = self.resolve_ident(node.at(n), sf.text_of(n))?;
                self.const_number(d.init, depth + 1)
            }
            K::PropAccess => {
                if let Some(init) = self.member_decl(node.at(n)).and_then(|m| m.init) {
                    return self.const_number(Some(init), depth + 1);
                }
                let init = self.resolve_expr(node.at(sf.expr(n)?)).and_then(|d| d.init);
                let obj = self.unwrap_frozen(init)?;
                let prop = self.sf(obj.f).object_prop(Some(obj.n), sf.text_of(sf.name(n)?))?;
                self.const_number(Some(obj.at(prop)), depth + 1)
            }
            _ => None,
        }
    }

    /// A URL as a template: constant parts are text, the rest `{name}`, environment values `{$NAME}`.
    pub fn eval_url(&self, node: Option<NodeRef>, depth: u32, params: Option<&HashMap<String, String>>) -> Option<String> {
        let mut budget = 20_000;
        self.eval_url_at(node?, depth, params, &mut budget)
    }

    fn eval_url_at(&self, node: NodeRef, depth: u32, params: Option<&HashMap<String, String>>, budget: &mut u32) -> Option<String> {
        if depth > 3 {
            return None;
        }
        *budget = budget.checked_sub(1)?;
        let sf = self.sf(node.f);
        let n = sf.unwrap_expr(node.n);
        let part = |e: u32, budget: &mut u32| -> String {
            if let Some(v) = self.eval_url_at(node.at(e), depth, params, budget) {
                return v;
            }
            let u = sf.unwrap_expr(e);
            match sf.kind(u) {
                K::Ident => format!("{{{}}}", sf.text_of(u)),
                K::PropAccess => format!("{{{}}}", sf.name(u).map_or("", |c| sf.text_of(c))),
                _ => "{param}".into(),
            }
        };
        let cap = |s: String| Some(s).filter(|s| s.len() <= 100_000);
        match sf.kind(n) {
            K::Str | K::NoSubTemplate => Some(sf.text_of(n).to_owned()),
            K::Template => {
                let mut out = sf.text_of(n).to_owned();
                for span in sf.elements(n) {
                    out += &sf.expr(span).map_or_else(String::new, |e| part(e, budget));
                    out += sf.text_of(span);
                    if out.len() > 100_000 {
                        return None;
                    }
                }
                Some(out)
            }
            K::Binary if sf.node(n).op == "+" => {
                let a = part(sf.field(n, F::Left)?, budget);
                let b = part(sf.field(n, F::Right)?, budget);
                cap(a + &b)
            }
            K::Ident => {
                if let Some(p) = params.and_then(|m| m.get(sf.text_of(n))) {
                    return Some(p.clone());
                }
                let init = self.resolve_ident(node.at(n), sf.text_of(n))?.init?;
                self.eval_url_at(init, depth + 1, None, budget)
            }
            K::PropAccess => {
                if let Some(env) = jsre!(r"^(?:process\.env|import\.meta\.env|(?:\w+\.)?env)\.([A-Za-z_]\w*)$").captures(sf.get_text(n)) {
                    return Some(format!("{{${}}}", &env[1]));
                }
                if let Some(init) = self.member_decl(node.at(n)).and_then(|m| m.init) {
                    return self.eval_url_at(init, depth + 1, None, budget);
                }
                if let Some(init) = self.resolve_expr(node.at(n)).and_then(|d| d.init) {
                    return self.eval_url_at(init, depth + 1, None, budget);
                }
                let root = sf.unwrap_expr(sf.expr(n)?);
                let init = self.resolve_ident(node.at(n), sf.ident_text(root)?)?.init?;
                let prop = self.sf(init.f).object_prop(Some(init.n), sf.text_of(sf.name(n)?))?;
                self.eval_url_at(init.at(prop), depth + 1, None, budget)
            }
            K::Call => {
                let callee = sf.unwrap_expr(sf.expr(n)?);
                let func = match sf.ident_text(callee) {
                    Some(id) => {
                        if matches!(id, "encodeURIComponent" | "encodeURI" | "String")
                            && let Some(first) = sf.arg(n, 0)
                        {
                            return cap(part(first, budget));
                        }
                        self.resolve_ident(node.at(callee), id).and_then(|d| d.func)
                    }
                    None if sf.kind(callee) == K::PropAccess => self.member_decl(node.at(callee)).and_then(|m| m.func),
                    None => None,
                }?;
                let fsf = self.sf(func.f);
                let mut ret = fsf.body(func.n)?;
                if fsf.kind(ret) == K::Block {
                    ret = fsf.statements(ret).filter(|&st| fsf.kind(st) == K::Return).filter_map(|st| fsf.expr(st)).last()?;
                }
                let args = sf.args(n);
                let mut map = HashMap::new();
                for (i, p) in fsf.params(func.n).into_iter().enumerate() {
                    let Some(name) = fsf.name_ident(p) else { continue };
                    let v = args.get(i).and_then(|&a| self.eval_url_at(node.at(a), depth + 1, params, budget));
                    let value = v.filter(|v| !v.contains('{')).unwrap_or_else(|| format!("{{{name}}}"));
                    map.insert(name.to_owned(), value);
                }
                self.eval_url_at(func.at(ret), depth + 1, Some(&map), budget)
            }
            _ => None,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.files.is_empty()
    }
}
