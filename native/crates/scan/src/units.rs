//! `units.ts`: which folders of a project are its own backends (workspace packages, compose services, Procfile
//! processes, nested manifests). It reads a few manifests and never runs project code.
use crate::extract::ordered::Ordered;
use crate::js::{self, Obj};
use crate::keys::slug;
use crate::mini_yaml::parse_yaml;
use crate::repo_layout::{detect_copy_dirs, under_dir};
use crate::{jsre, obj};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

pub struct DirEntry {
    pub name: String,
    pub dir: bool,
}

/// Paths are relative to the project root.
pub trait DetectFs: Sync {
    /// `None` when missing or unreadable.
    fn read_text(&self, rel: &str) -> Option<String>;
    /// `None` when the folder does not exist. Symlinks are left out; the order is Node's (by bytes).
    fn list_dir(&self, rel: &str) -> Option<Vec<DirEntry>>;
}

pub struct NodeDetectFs(pub String);

/// Larger files are no manifests.
const MAX_READ: u64 = 16 << 20;

impl NodeDetectFs {
    fn path(&self, rel: &str) -> PathBuf {
        PathBuf::from(js::join(&[&self.0, rel]))
    }
}

impl DetectFs for NodeDetectFs {
    fn read_text(&self, rel: &str) -> Option<String> {
        let path = self.path(rel);
        let meta = std::fs::metadata(&path).ok()?;
        // a fifo or a device would never end
        if !meta.is_file() || meta.len() > MAX_READ {
            return None;
        }
        let bytes = std::fs::read(path).ok()?;
        Some(String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
    }

    fn list_dir(&self, rel: &str) -> Option<Vec<DirEntry>> {
        let mut out = Vec::new();
        for e in std::fs::read_dir(self.path(rel)).ok()? {
            let e = e.ok()?;
            let kind = e.file_type().ok()?;
            if !kind.is_symlink() {
                out.push(DirEntry { name: e.file_name().to_string_lossy().into_owned(), dir: kind.is_dir() });
            }
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Some(out)
    }
}

#[derive(Clone, Debug, Default)]
pub struct DetectedUnit {
    pub key: String,
    pub name: String,
    pub dir: String,
    pub runtime: &'static str,
    pub stacks: Vec<String>,
    pub recognised: bool,
    pub source: &'static str,
    pub ports: Vec<u16>,
    pub depends_on: Vec<String>,
    /// Compose environment of the unit; values are strings.
    pub env: Map<String, Value>,
    pub db_services: Vec<String>,
    pub db_vars: Vec<String>,
    pub manifest_file: Option<String>,
    pub size: usize,
    pub compose_service: Option<String>,
    pub libs: Vec<String>,
}

impl DetectedUnit {
    /// The part of a unit that goes to the wire.
    pub fn to_unit(&self) -> Obj {
        let mut u = obj! { "key": self.key.as_str(), "name": self.name.as_str(), "dir": self.dir.as_str(), "runtime": self.runtime, "stacks": self.stacks.clone(), "recognised": self.recognised, "source": self.source };
        if !self.ports.is_empty() {
            u.insert("ports".into(), self.ports.clone().into());
        }
        if !self.depends_on.is_empty() {
            u.insert("dependsOn".into(), self.depends_on.clone().into());
        }
        u
    }

    fn to_json(&self) -> Value {
        let mut u = obj! { "key": self.key.as_str(), "name": self.name.as_str(), "dir": self.dir.as_str(), "runtime": self.runtime, "stacks": self.stacks.clone(), "recognised": self.recognised, "source": self.source };
        if !self.ports.is_empty() {
            u.insert("ports".into(), self.ports.clone().into());
        }
        u.insert("env".into(), self.env.clone().into());
        u.insert("dbServices".into(), self.db_services.clone().into());
        u.insert("dbVars".into(), self.db_vars.clone().into());
        if let Some(m) = &self.manifest_file {
            u.insert("manifestFile".into(), m.as_str().into());
        }
        u.insert("size".into(), self.size.into());
        if let Some(s) = self.compose_service.as_deref().filter(|s| !s.is_empty()) {
            u.insert("composeService".into(), s.into());
        }
        if !self.depends_on.is_empty() {
            u.insert("dependsOn".into(), self.depends_on.clone().into());
        }
        u.insert("libs".into(), self.libs.clone().into());
        u.into()
    }
}

#[derive(Clone, Debug)]
pub struct ComposeService {
    pub name: String,
    pub image: String,
    pub build: Option<String>,
    pub ports: Vec<u16>,
    pub depends_on: Vec<String>,
    pub env: Map<String, Value>,
    pub is_db: bool,
}

#[derive(Clone, Debug)]
pub struct UnitCopy {
    pub name: String,
    pub dir: String,
    pub of: String,
}

impl UnitCopy {
    pub fn to_json(&self) -> Value {
        obj! { "name": self.name.as_str(), "dir": self.dir.as_str(), "of": self.of.as_str() }.into()
    }
}

#[derive(Clone, Debug, Default)]
pub struct Detection {
    pub units: Vec<DetectedUnit>,
    /// Folders of non-unit packages that are not front-end apps.
    pub libraries: Vec<String>,
    pub compose_services: Vec<ComposeService>,
    pub compose_file: Option<String>,
    /// Frameworks seen in every manifest of the project.
    pub seen: Vec<String>,
    /// Folders that only copy another checkout.
    pub worktrees: Vec<String>,
    /// Folders that copy one of the units.
    pub copies: Vec<UnitCopy>,
}

impl Detection {
    /// The same JSON as `JSON.stringify` of the TypeScript `Detection`.
    pub fn to_json(&self) -> Value {
        let services: Vec<Value> = self
            .compose_services
            .iter()
            .map(|s| obj! { "name": s.name.as_str(), "image": s.image.as_str(), "build": s.build.clone(), "ports": s.ports.clone(), "dependsOn": s.depends_on.clone(), "env": s.env.clone(), "isDb": s.is_db }.into())
            .collect();
        let mut out = obj! {
            "units": self.units.iter().map(DetectedUnit::to_json).collect::<Vec<_>>(), "libraries": self.libraries.clone(), "composeServices": services,
            "composeFile": self.compose_file.clone(), "seen": self.seen.clone(), "worktrees": self.worktrees.clone(),
        };
        if !self.copies.is_empty() {
            out.insert("copies".into(), self.copies.iter().map(UnitCopy::to_json).collect::<Vec<_>>().into());
        }
        out.into()
    }
}

fn is_ignored(name: &str) -> bool {
    matches!(
        name,
        "node_modules" | "dist" | "build" | "out" | "target" | "vendor" | ".git" | ".venv" | "venv" | "env" | "__pycache__" | ".next" | ".turbo" | ".gora" | ".claude" | "coverage" | "tmp" | "temp"
            | "output" | "outputs" | "artifacts" | ".idea" | ".cache" | ".tox" | "site-packages" | "__fixtures__" | "__tests__" | "bin" | "obj" | ".gradle" | ".nuxt" | ".svelte-kit"
    )
}

const MAX_DEPTH: u32 = 4;
const MAX_DIRS: u32 = 2000;
const MANIFESTS: [&str; 11] = ["package.json", "pyproject.toml", "requirements.txt", "Pipfile", "go.mod", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts", "Gemfile", "composer.json"];
const COMPOSE_FILES: [&str; 4] = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"];

fn node_stack(dep: &str) -> Option<&'static str> {
    Some(match dep {
        "hono" | "@hono/node-server" => "hono",
        "drizzle-orm" => "drizzle",
        "express" => "express",
        "fastify" => "fastify",
        "koa" | "@koa/router" => "koa",
        "@nestjs/core" => "nestjs",
        "@hapi/hapi" => "hapi",
        "restify" => "restify",
        "@trpc/server" => "trpc",
        "elysia" => "elysia",
        "@adonisjs/core" => "adonis",
        "sails" => "sails",
        "@apollo/server" | "apollo-server" => "apollo",
        "graphql-yoga" => "graphql-yoga",
        "@feathersjs/feathers" => "feathers",
        "polka" => "polka",
        "prisma" | "@prisma/client" => "prisma",
        "typeorm" => "typeorm",
        "sequelize" => "sequelize",
        "mongoose" => "mongoose",
        "knex" => "knex",
        "socket.io" => "socket.io",
        "bullmq" => "bullmq",
        "bull" => "bull",
        "kafkajs" => "kafkajs",
        "amqplib" => "amqplib",
        "pg-boss" => "pg-boss",
        _ => return None,
    })
}

fn is_node_server(dep: &str) -> bool {
    matches!(
        dep,
        "hono" | "@hono/node-server" | "express" | "fastify" | "koa" | "@koa/router" | "@nestjs/core" | "@hapi/hapi" | "restify" | "@trpc/server" | "elysia" | "@adonisjs/core" | "sails" | "@apollo/server"
            | "apollo-server" | "graphql-yoga" | "@feathersjs/feathers" | "polka"
    )
}

fn is_node_front(dep: &str) -> bool {
    matches!(dep, "react" | "react-dom" | "vue" | "svelte" | "@sveltejs/kit" | "vite" | "@angular/core" | "next" | "nuxt" | "expo" | "react-native" | "solid-js" | "astro" | "gatsby" | "@remix-run/react" | "electron" | "preact" | "lit")
}

fn is_db_var(name: &str) -> bool {
    jsre!(r"^(?:DATABASE|DB|POSTGRES(?:QL)?|PG|MYSQL|MARIADB|MONGO(?:DB)?)(?:_[A-Z0-9]+)*_(?:URL|URI|DSN|CONNECTION_STRING|HOST)$").is_match(name)
}

fn is_db_image(s: &str) -> bool {
    jsre!(r"(postgres|postgis|mysql|mariadb|mongo|cockroach|timescale|clickhouse|cassandra|couchdb|mssql|sqlserver)", "i").is_match(s)
}

fn tokens(text: &str) -> HashSet<String> {
    jsre!(r"[a-z0-9@][a-z0-9@._/-]*").find_iter(&text.to_lowercase()).map(|m| m.as_str().to_owned()).collect()
}

struct Analysis {
    runtime: &'static str,
    has_manifest: bool,
    name: Option<String>,
    stacks: Vec<&'static str>,
    server: bool,
    front_only: bool,
    worker: bool,
    manifest: Option<String>,
    ref_text: String,
}

fn at(dir: &str, f: &str) -> String {
    if dir.is_empty() { f.to_owned() } else { format!("{dir}/{f}") }
}

fn analyse(fs: &dyn DetectFs, dir: &str) -> Analysis {
    let mut a = Analysis { runtime: "other", has_manifest: false, name: None, stacks: Vec::new(), server: false, front_only: false, worker: false, manifest: None, ref_text: String::new() };
    let mut front = false;
    let add = |stacks: &mut Vec<&'static str>, s: &'static str| {
        if !stacks.contains(&s) {
            stacks.push(s);
        }
    };
    let found = |a: &mut Analysis, file: &str, runtime: &'static str| {
        a.has_manifest = true;
        a.manifest.get_or_insert_with(|| at(dir, file));
        if a.runtime == "other" {
            a.runtime = runtime;
        }
    };
    let read = |f: &str| fs.read_text(&at(dir, f));

    let pkg_text = read("package.json");
    if let Some(text) = &pkg_text {
        found(&mut a, "package.json", "node");
        // invalid package.json: no stacks
        if let Ok(json) = serde_json::from_str::<Value>(text)
            && !json.is_null()
        {
            a.name = json.get("name").and_then(Value::as_str).map(str::to_owned);
            let mut deps: Vec<&str> = Vec::new();
            let mut seen = HashSet::new();
            for section in ["dependencies", "devDependencies", "peerDependencies"] {
                if let Some(o) = json.get(section).and_then(Value::as_object) {
                    deps.extend(js::js_entries(o).into_iter().map(|(k, _)| k.as_str()).filter(|k| seen.insert(*k)));
                }
            }
            for &d in &deps {
                if let Some(s) = node_stack(d) {
                    add(&mut a.stacks, s);
                }
                a.server |= is_node_server(d);
                front |= is_node_front(d);
                a.worker |= matches!(d, "bullmq" | "bull" | "kafkajs" | "amqplib" | "pg-boss" | "bee-queue" | "agenda");
            }
            let mut next_api = false;
            if seen.contains("next") {
                add(&mut a.stacks, "next");
                if ["app/api", "src/app/api", "pages/api", "src/pages/api"].iter().any(|p| fs.list_dir(&at(dir, p)).is_some()) {
                    a.server = true;
                    next_api = true;
                }
            }
            if seen.contains("nuxt") || seen.contains("@sveltejs/kit") || seen.contains("astro") {
                front = true;
            }
            // a front-end that only imports a typed-RPC library is still a client, not a backend
            let strong = deps.iter().any(|d| is_node_server(d) && !matches!(*d, "hono" | "@trpc/server" | "elysia")) || next_api;
            if front && !strong {
                a.server = false;
            }
        }
    }
    let py = [read("pyproject.toml"), read("requirements.txt"), read("Pipfile")];
    if py.iter().any(Option::is_some) {
        let file = if py[0].is_some() { "pyproject.toml" } else if py[1].is_some() { "requirements.txt" } else { "Pipfile" };
        found(&mut a, file, "python");
        let toks = tokens(&py.iter().flatten().map(String::as_str).collect::<Vec<_>>().join("\n"));
        for (pkg, server) in [
            ("fastapi", true), ("flask", true), ("django", true), ("starlette", true), ("aiohttp", true), ("tornado", true), ("sanic", true), ("litestar", true), ("bottle", true), ("falcon", true),
            ("quart", true), ("sqlalchemy", false), ("celery", false), ("alembic", false),
        ] {
            if toks.contains(pkg) {
                add(&mut a.stacks, pkg);
                a.server |= server;
            }
        }
        a.worker |= ["celery", "rq", "dramatiq"].iter().any(|t| toks.contains(*t));
    }
    if let Some(go) = read("go.mod") {
        found(&mut a, "go.mod", "go");
        let low = go.to_lowercase();
        for (needle, stack, server) in [
            ("gin-gonic/gin", "gin", true), ("labstack/echo", "echo", true), ("gofiber/fiber", "fiber", true), ("go-chi/chi", "chi", true), ("gorilla/mux", "gorilla-mux", true),
            ("google.golang.org/grpc", "grpc", true), ("gorm.io/gorm", "gorm", false),
        ] {
            if low.contains(needle) {
                add(&mut a.stacks, stack);
                a.server |= server;
            }
        }
    }
    if let Some(cargo) = read("Cargo.toml") {
        found(&mut a, "Cargo.toml", "rust");
        let toks = tokens(&cargo);
        for c in ["actix-web", "axum", "rocket", "warp", "tide", "poem"] {
            if toks.contains(c) {
                add(&mut a.stacks, c);
                a.server = true;
            }
        }
    }
    let java = [read("pom.xml"), read("build.gradle"), read("build.gradle.kts")];
    if java.iter().any(Option::is_some) {
        found(&mut a, if java[0].is_some() { "pom.xml" } else { "build.gradle" }, "java");
        let low = java.iter().flatten().map(String::as_str).collect::<Vec<_>>().join("\n").to_lowercase();
        for (needle, stack) in [("spring-boot", "spring-boot"), ("quarkus", "quarkus"), ("micronaut", "micronaut"), ("vertx", "vertx"), ("dropwizard", "dropwizard"), ("javalin", "javalin")] {
            if low.contains(needle) {
                add(&mut a.stacks, stack);
                a.server = true;
            }
        }
    }
    if let Some(gem) = read("Gemfile") {
        found(&mut a, "Gemfile", "ruby");
        let toks = tokens(&gem);
        for g in ["rails", "sinatra", "hanami", "grape", "roda"] {
            if toks.contains(g) {
                add(&mut a.stacks, g);
                a.server = true;
            }
        }
    }
    if let Some(composer) = read("composer.json") {
        found(&mut a, "composer.json", "php");
        let low = composer.to_lowercase();
        for (needle, stack) in [("laravel/framework", "laravel"), ("symfony/framework-bundle", "symfony"), ("slim/slim", "slim"), ("cakephp/cakephp", "cakephp")] {
            if low.contains(needle) {
                add(&mut a.stacks, stack);
                a.server = true;
            }
        }
    }
    let tsconfigs = [read("tsconfig.json"), read("tsconfig.base.json")];
    let parts: Vec<&str> = [&pkg_text].into_iter().chain(&py).chain(&tsconfigs).filter_map(|t| t.as_deref()).collect();
    a.ref_text = js::take(&parts.join("\n"), 100_000);
    a.stacks.truncate(12);
    a.front_only = front && !a.server;
    a
}

/// A workspace glob; `None` for one too long to compile (it then matches nothing).
fn glob_re(pattern: &str) -> Option<regex::Regex> {
    let body: Vec<String> = pattern
        .split('/')
        .map(|seg| {
            if seg == "**" {
                return ".*".to_owned();
            }
            let mut out = String::new();
            for c in seg.chars() {
                match c {
                    '.' | '+' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\' => {
                        out.push('\\');
                        out.push(c);
                    }
                    '*' => out.push_str("[^/]*"),
                    '?' => out.push_str("[^/]"),
                    c => out.push(c),
                }
            }
            out
        })
        .collect();
    crate::jsre::build(&format!("^{}$", body.join("/")), "").ok()
}

fn clean_dir(p: &str) -> Option<String> {
    let t = js::trim(p);
    let t = t.strip_prefix("./").unwrap_or(t).trim_end_matches('/');
    let n = js::normalize(if t.is_empty() { "." } else { t });
    if n == "." {
        return Some(String::new());
    }
    (!n.starts_with("..") && !n.starts_with('/')).then_some(n)
}

fn negatives(patterns: &[String]) -> Vec<regex::Regex> {
    patterns.iter().filter_map(|p| p.strip_prefix('!')).filter_map(|p| glob_re(&clean_dir(p).unwrap_or_else(|| p.to_owned()))).collect()
}

struct Globber<'a> {
    fs: &'a dyn DetectFs,
    out: Vec<String>,
    seen: HashSet<String>,
    /// Bounds patterns such as many `**` segments.
    visits: u32,
}

impl Globber<'_> {
    fn add(&mut self, dir: &str) {
        if self.seen.insert(dir.to_owned()) {
            self.out.push(dir.to_owned());
        }
    }

    fn visit(&mut self, segs: &[&str], base: &str, i: usize, depth: u32) {
        self.visits += 1;
        if self.out.len() > 400 || depth > MAX_DEPTH + 1 || self.visits > 200_000 {
            return;
        }
        let Some(&seg) = segs.get(i) else {
            if !base.is_empty() {
                self.add(base);
            }
            return;
        };
        if !seg.contains(['*', '?']) {
            let next = at(base, seg);
            if self.fs.list_dir(&next).is_some() {
                self.visit(segs, &next, i + 1, depth + 1);
            }
            return;
        }
        let entries = self.fs.list_dir(base).unwrap_or_default();
        if seg == "**" {
            self.visit(segs, base, i + 1, depth);
            for e in entries.iter().filter(|e| e.dir && !is_ignored(&e.name) && !e.name.starts_with('.')) {
                self.visit(segs, &at(base, &e.name), i, depth + 1);
            }
            return;
        }
        let Some(re) = glob_re(seg) else { return };
        for e in entries.iter().filter(|e| e.dir && !is_ignored(&e.name) && re.is_match(&e.name)) {
            self.visit(segs, &at(base, &e.name), i + 1, depth + 1);
        }
    }
}

/// Real folders matching workspace globs ("apps/*", "packages/**", "!packages/legacy").
fn expand_globs(fs: &dyn DetectFs, patterns: &[String]) -> Vec<String> {
    let mut g = Globber { fs, out: Vec::new(), seen: HashSet::new(), visits: 0 };
    let negative = negatives(patterns);
    for raw in patterns.iter().filter(|p| !p.starts_with('!')).take(1000) {
        let Some(pat) = clean_dir(raw) else { continue };
        if !pat.contains(['*', '?']) {
            if !pat.is_empty() && fs.list_dir(&pat).is_some() {
                g.add(&pat);
            }
            continue;
        }
        let segs: Vec<&str> = pat.split('/').take(64).collect();
        g.visit(&segs, "", 0, 0);
    }
    g.out.retain(|d| !negative.iter().any(|re| re.is_match(d)));
    g.out
}

fn record(v: Option<&Value>) -> Option<&Map<String, Value>> {
    v.and_then(Value::as_object)
}

fn list(v: Option<&Value>) -> &[Value] {
    v.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn port_of(n: f64) -> Option<u16> {
    (n.fract() == 0.0 && (1.0..=65535.0).contains(&n)).then_some(n as u16)
}

fn push_port(out: &mut Vec<u16>, n: f64) {
    if let Some(p) = port_of(n)
        && !out.contains(&p)
    {
        out.push(p);
    }
}

fn ports_of(v: Option<&Value>) -> Vec<u16> {
    let mut out = Vec::new();
    for p in list(v) {
        match p {
            Value::Object(r) => {
                push_port(&mut out, js::js_number(r.get("published")));
                push_port(&mut out, js::js_number(r.get("target")));
            }
            Value::Array(_) => {}
            // "3000", "3000:3001", "127.0.0.1:3000:3001", "3000-3005:3000-3005/tcp"
            _ => {
                let s = js::js_string(p);
                let s = jsre!(r"\/(tcp|udp)$", "i").replace(&s, "");
                let parts: Vec<&str> = s.split(':').collect();
                for part in &parts[parts.len().saturating_sub(2)..] {
                    if jsre!(r"^\d+$").is_match(part) {
                        push_port(&mut out, js::js_number_str(part));
                    }
                }
            }
        }
    }
    out.truncate(8);
    out
}

fn env_of(v: Option<&Value>) -> Map<String, Value> {
    let mut out = Map::new();
    let mut set = |k: &str, v: String| {
        if k != "__proto__" {
            out.insert(k.to_owned(), Value::String(v));
        }
    };
    match v {
        Some(Value::Array(items)) => {
            for item in items {
                let s = js::js_string(item);
                match s.split_once('=') {
                    Some((k, v)) => set(k, v.to_owned()),
                    None => set(&s, String::new()),
                }
            }
        }
        _ => {
            for (k, val) in record(v).into_iter().flat_map(js::js_entries) {
                set(k, if val.is_null() { String::new() } else { js::js_string(val) });
            }
        }
    }
    out
}

fn read_compose(fs: &dyn DetectFs) -> Vec<ComposeService> {
    let mut out: Vec<ComposeService> = Vec::new();
    let mut names = HashSet::new();
    for file in COMPOSE_FILES {
        let Some(text) = fs.read_text(file) else { continue };
        let Some(doc) = parse_yaml(&text) else { continue };
        let services = record(doc.as_object().and_then(|d| d.get("services")));
        for (name, raw) in services.into_iter().flat_map(js::js_entries) {
            if !names.insert(name.clone()) {
                continue;
            }
            let svc = raw.as_object();
            let get = |k: &str| svc.and_then(|s| s.get(k));
            let build = get("build");
            let context = match build {
                Some(Value::String(s)) => Some(s.clone()),
                Some(b @ (Value::Object(_) | Value::Array(_))) => {
                    let mut context = b.get("context").and_then(Value::as_str).unwrap_or(".").to_owned();
                    // context "." with a dockerfile in a sub folder: the folder is the service
                    if clean_dir(&context).as_deref() == Some("")
                        && let Some(dockerfile) = b.get("dockerfile").and_then(Value::as_str)
                        && let Some(d) = clean_dir(js::dirname(dockerfile)).filter(|d| !d.is_empty())
                    {
                        context = d;
                    }
                    Some(context)
                }
                _ => None,
            };
            let image = get("image").and_then(Value::as_str).unwrap_or("").to_owned();
            let depends_on = match get("depends_on") {
                Some(Value::Array(a)) => a.iter().map(js::js_string).collect(),
                other => record(other).into_iter().flat_map(js::js_entries).map(|(k, _)| k.clone()).collect(),
            };
            out.push(ComposeService { is_db: build.is_none() && (is_db_image(&image) || is_db_image(name)), name: name.clone(), image, build: context, ports: ports_of(get("ports")), depends_on, env: env_of(get("environment")) });
        }
    }
    out
}

fn read_procfile(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for line in text.split('\n') {
        let Some(m) = jsre!(r"^([A-Za-z0-9_-]+):\s*(.+)$").captures(js::trim(line)) else { continue };
        if !jsre!(r"^(web|worker|api|server|consumer|jobs?)\b").is_match(&m[1]) {
            continue;
        }
        let cmd = &m[2];
        let dir = [jsre!(r"\bcd\s+([^\s;&|]+)"), jsre!(r"--prefix[= ]([^\s;&|]+)"), jsre!(r"\s-C\s+([^\s;&|]+)"), jsre!(r"--chdir[= ]([^\s;&|]+)")]
            .iter()
            .find_map(|re| re.captures(cmd).and_then(|c| c.get(1).map(|x| x.as_str())))
            .unwrap_or("");
        out.push((m[1].to_owned(), clean_dir(dir).unwrap_or_default()));
        // a generated Procfile of thousands of lines is not a list of services
        if out.len() >= 1000 {
            break;
        }
    }
    out
}

fn nested_manifest_dirs(fs: &dyn DetectFs, skip: &dyn Fn(&str) -> bool) -> Vec<String> {
    fn visit(fs: &dyn DetectFs, skip: &dyn Fn(&str) -> bool, dir: &str, depth: u32, visited: &mut u32, found: &mut Vec<String>) {
        *visited += 1;
        if *visited > MAX_DIRS + 1 || skip(dir) {
            return;
        }
        let Some(mut entries) = fs.list_dir(dir) else { return };
        if depth > 0 && entries.iter().any(|e| !e.dir && MANIFESTS.contains(&e.name.as_str())) {
            found.push(dir.to_owned());
        }
        if depth >= MAX_DEPTH {
            return;
        }
        entries.sort_by(|a, b| js::cmp_utf16(&a.name, &b.name));
        for e in entries.iter().filter(|e| e.dir && !is_ignored(&e.name) && !e.name.starts_with('.')) {
            visit(fs, skip, &at(dir, &e.name), depth + 1, visited, found);
        }
    }
    let (mut visited, mut found) = (0, Vec::new());
    visit(fs, skip, "", 0, &mut visited, &mut found);
    found
}

/// Database-style env var names mentioned by the code of a folder (bounded). Only the names are kept.
fn scan_db_vars(fs: &dyn DetectFs, dir: &str, skip: &dyn Fn(&str) -> bool) -> Vec<String> {
    fn visit(fs: &dyn DetectFs, skip: &dyn Fn(&str) -> bool, d: &str, depth: u32, files: &mut u32, found: &mut HashSet<String>) {
        if depth > 6 || *files >= 300 {
            return;
        }
        let Some(entries) = fs.list_dir(d) else { return };
        for e in entries {
            let rel = at(d, &e.name);
            if e.dir {
                if !is_ignored(&e.name) && !e.name.starts_with('.') && !skip(&rel) {
                    visit(fs, skip, &rel, depth + 1, files, found);
                }
                continue;
            }
            if !jsre!(r"\.(ts|tsx|js|mjs|cjs|py|go|rs|java|kt|rb|php)$").is_match(&e.name) && !jsre!(r"^\.env(\.|$)").is_match(&e.name) {
                continue;
            }
            if *files >= 300 {
                return;
            }
            *files += 1;
            let Some(text) = fs.read_text(&rel) else { continue };
            if text.len() > 200_000 && js::js_len(&text) > 200_000 {
                continue;
            }
            for m in jsre!(r"[A-Z][A-Z0-9_]{2,}").find_iter(&text) {
                if is_db_var(m.as_str()) && !found.contains(m.as_str()) {
                    found.insert(m.as_str().to_owned());
                }
            }
        }
    }
    let (mut files, mut found) = (0, HashSet::new());
    visit(fs, skip, dir, 0, &mut files, &mut found);
    let mut out: Vec<String> = found.into_iter().collect();
    js::sort_strings(&mut out);
    out.truncate(12);
    out
}

fn dockerfile_ports(fs: &dyn DetectFs, dir: &str) -> Vec<u16> {
    let Some(text) = fs.read_text(&at(dir, "Dockerfile")) else { return Vec::new() };
    let mut out = Vec::new();
    for m in jsre!(r"^\s*EXPOSE\s+(.+)$", "im").captures_iter(&text) {
        for p in m[1].split(js::is_js_space) {
            push_port(&mut out, js::js_number_str(&jsre!(r"\/\w+$").replace(p, "")));
            if out.len() >= 4 {
                return out;
            }
        }
    }
    out
}

/// A folder segment that says "this is a kept copy, not the live thing".
fn snapshot_like(dir: &str) -> bool {
    dir.split('/').any(|s| jsre!(r"^(audits?|archives?|archived|backups?|snapshots?|candidates?|baselines?|old|attic|trash|deprecated|copies|checkpoints?|dumps?|releases?-tmp)$", "i").is_match(s))
}

const FP_MAX_FILES: usize = 3000;

/// The source files of a folder, relative to it (bounded): the fingerprint two copies share.
fn fingerprint(fs: &dyn DetectFs, dir: &str, skip: &dyn Fn(&str) -> bool) -> HashSet<String> {
    fn visit(fs: &dyn DetectFs, skip: &dyn Fn(&str) -> bool, root: &str, d: &str, depth: u32, visited: &mut u32, files: &mut HashSet<String>) {
        if depth > 8 || files.len() >= FP_MAX_FILES {
            return;
        }
        *visited += 1;
        if *visited > 1501 {
            return;
        }
        let Some(entries) = fs.list_dir(d) else { return };
        for e in entries {
            let rel = at(d, &e.name);
            if e.dir {
                if !is_ignored(&e.name) && !matches!(e.name.as_str(), "public" | "static" | "assets" | "bundles") && !e.name.starts_with('.') && !skip(&rel) {
                    visit(fs, skip, root, &rel, depth + 1, visited, files);
                }
            } else if jsre!(r"\.(ts|tsx|mts|js|jsx|mjs|cjs|py)$").is_match(&e.name)
                && !jsre!(r"(\.(test|spec)\.(ts|tsx|mts|js|jsx|mjs|cjs)|\.(min|bundle|chunk)\.[mc]?js|\.config\.[mc]?js|\.d\.(ts|mts)|(^|\/)test_[^/]*\.py|_test\.py)$").is_match(&e.name)
                && files.len() < FP_MAX_FILES
            {
                files.insert(if root.is_empty() { rel } else { rel.get(root.len() + 1..).unwrap_or("").to_owned() });
            }
        }
    }
    let (mut visited, mut files) = (0, HashSet::new());
    visit(fs, skip, dir, dir, 0, &mut visited, &mut files);
    files
}

fn overlap(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    let (small, big) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    if small.is_empty() {
        return 0.0;
    }
    small.iter().filter(|f| big.contains(*f)).count() as f64 / small.len() as f64
}

struct Cand {
    dir: String,
    source: &'static str,
    compose_service: Option<String>,
    ports: Vec<u16>,
    depends_on: Vec<String>,
    env: Map<String, Value>,
    declared_backend: bool,
}

impl Cand {
    fn new(dir: &str, source: &'static str) -> Cand {
        Cand { dir: dir.to_owned(), source, compose_service: None, ports: Vec::new(), depends_on: Vec::new(), env: Map::new(), declared_backend: false }
    }
}

fn source_rank(s: &str) -> u8 {
    match s {
        "root" => 0,
        "compose" => 1,
        "procfile" => 2,
        "workspace" => 3,
        "manifest" => 4,
        _ => 5,
    }
}

struct Cands<'a> {
    map: Ordered<Cand>,
    worktrees: &'a [String],
}

impl Cands<'_> {
    fn add(&mut self, dir: &str, source: &'static str, extra: Option<Cand>) {
        if self.worktrees.iter().any(|w| under_dir(dir, w)) {
            return;
        }
        let src = if dir.is_empty() { "root" } else { source };
        let Some(cur) = self.map.get_mut(dir) else {
            let mut c = extra.unwrap_or_else(|| Cand::new(dir, src));
            (c.dir, c.source) = (dir.to_owned(), src);
            self.map.insert(dir, c);
            return;
        };
        if source_rank(src) < source_rank(cur.source) {
            cur.source = src;
        }
        let Some(extra) = extra else { return };
        cur.compose_service = cur.compose_service.take().or(extra.compose_service);
        cur.ports = js::unique(cur.ports.iter().copied().chain(extra.ports));
        cur.ports.truncate(8);
        cur.depends_on = js::unique(std::mem::take(&mut cur.depends_on).into_iter().chain(extra.depends_on));
        cur.env.extend(extra.env);
        cur.declared_backend |= extra.declared_backend;
    }
}

fn workspace_globs(fs: &dyn DetectFs, root_pkg: Option<&str>) -> Vec<String> {
    let mut globs: Vec<String> = Vec::new();
    let strings = |v: Option<&Value>| list(v).iter().filter_map(|w| w.as_str().map(str::to_owned)).collect::<Vec<_>>();
    if let Some(Ok(json)) = root_pkg.map(serde_json::from_str::<Value>) {
        let ws = json.get("workspaces");
        globs.extend(match ws {
            Some(Value::Array(_)) => strings(ws),
            _ => strings(ws.and_then(|w| w.get("packages"))),
        });
    }
    if let Some(doc) = fs.read_text("pnpm-workspace.yaml").and_then(|t| parse_yaml(&t)) {
        globs.extend(strings(doc.as_object().and_then(|d| d.get("packages"))));
    }
    if let Some(nx) = fs.read_text("nx.json") {
        match serde_json::from_str::<Value>(&nx) {
            Ok(json) if !json.is_null() => {
                let layout = json.get("workspaceLayout");
                for (key, fallback) in [("appsDir", "apps"), ("libsDir", "libs")] {
                    match layout.and_then(|l| l.get(key)) {
                        None | Some(Value::Null) => globs.push(format!("{fallback}/*")),
                        Some(Value::String(d)) => globs.push(format!("{d}/*")),
                        Some(_) => {}
                    }
                }
            }
            _ => globs.extend(["apps/*".to_owned(), "libs/*".to_owned()]),
        }
    }
    if fs.read_text("turbo.json").is_some() && globs.is_empty() {
        globs.extend(["apps/*".to_owned(), "packages/*".to_owned(), "services/*".to_owned()]);
    }
    globs
}

fn strip_scope(name: &str) -> &str {
    jsre!(r"^@[^/]+\/").find(name).map_or(name, |m| &name[m.end()..])
}

fn is_under(rel: &str, dir: &str) -> bool {
    rel.strip_prefix(dir).is_some_and(|r| r.is_empty() || r.starts_with('/'))
}

/// Does `text` name the shared library `lib` (by package name or by a relative path)?
fn refers_to(text: &str, lib: &str, name: Option<&str>) -> bool {
    let matches = |pattern: String| crate::jsre::build(&pattern, "").is_ok_and(|re| re.is_match(text));
    if let Some(n) = name.filter(|n| !n.is_empty())
        && matches(format!(r"(^|[^\w@/.-]){}([^\w-]|$)", regex::escape(n)))
    {
        return true;
    }
    matches(format!(r#"(?:["':]|\s)(?:\.{{1,2}}\/)+(?:[^"'\s]*\/)?{}(?:\/|["'\s]|$)"#, regex::escape(js::basename(lib))))
}

pub fn detect_units(fs: &dyn DetectFs) -> Detection {
    // copies of another checkout are not services: nothing below them is a candidate
    let worktrees = detect_copy_dirs(fs);
    let in_copy = |dir: &str| worktrees.iter().any(|w| under_dir(dir, w));
    let mut cands = Cands { map: Ordered::default(), worktrees: &worktrees };

    let root_pkg = fs.read_text("package.json");
    let globs = workspace_globs(fs, root_pkg.as_deref());
    for dir in expand_globs(fs, &globs) {
        cands.add(&dir, "workspace", None);
    }

    let compose = read_compose(fs);
    for svc in &compose {
        let Some(build) = &svc.build else { continue };
        let Some(dir) = clean_dir(build) else { continue };
        if fs.list_dir(&dir).is_none() {
            continue;
        }
        let mut extra = Cand::new(&dir, "compose");
        extra.compose_service = Some(svc.name.clone());
        extra.ports = svc.ports.clone();
        extra.depends_on = svc.depends_on.clone();
        extra.env = svc.env.clone();
        extra.declared_backend = !svc.ports.is_empty();
        cands.add(&dir, "compose", Some(extra));
    }

    if let Some(procfile) = fs.read_text("Procfile") {
        for (_, dir) in read_procfile(&procfile) {
            if dir.is_empty() || fs.list_dir(&dir).is_some() {
                let mut extra = Cand::new(&dir, "procfile");
                extra.declared_backend = true;
                cands.add(&dir, "procfile", Some(extra));
            }
        }
    }

    // a folder the workspace globs exclude is not picked up again as a nested manifest
    let excluded = negatives(&globs);
    for dir in nested_manifest_dirs(fs, &in_copy) {
        if !excluded.iter().any(|re| re.is_match(&dir)) {
            cands.add(&dir, "manifest", None);
        }
    }
    if root_pkg.is_some() || MANIFESTS.iter().any(|m| fs.read_text(m).is_some()) {
        cands.add("", "root", None);
    }
    let cands = cands.map;

    let analysed: HashMap<&str, Analysis> = cands.values().map(|c| (c.dir.as_str(), analyse(fs, &c.dir))).collect();
    let is_unit = |c: &Cand| {
        analysed.get(c.dir.as_str()).is_some_and(|a| a.server || (!a.front_only && ((c.compose_service.as_deref().is_some_and(|s| !s.is_empty()) && a.worker) || c.declared_backend)))
    };
    let all: Vec<&Cand> = cands.values().filter(|c| is_unit(c)).collect();
    // a nested manifest below another backend is a part of it, not a service of its own
    let backend_dirs: HashSet<&str> = all.iter().map(|c| c.dir.as_str()).collect();
    let below_backend = |dir: &str| dir.match_indices('/').any(|(i, _)| backend_dirs.contains(&dir[..i]));
    let mut backends: Vec<&Cand> = all.into_iter().filter(|c| c.source != "manifest" || !below_backend(&c.dir)).collect();
    backends.sort_by(|a, b| b.dir.is_empty().cmp(&a.dir.is_empty()).then_with(|| js::cmp_utf16(&a.dir, &b.dir)));
    // detection is for a handful of services; a generated tree of manifests is cut before the pairwise comparisons
    backends.truncate(200);

    let skip_of = |dir: &str, copies: &[String], backends: &[&Cand], rel: &str| {
        in_copy(rel)
            || copies.iter().any(|d| is_under(rel, d))
            || backends.iter().any(|o| o.dir != dir && !o.dir.is_empty() && is_under(rel, &o.dir) && (dir.is_empty() || o.dir.strip_prefix(dir).is_some_and(|r| r.starts_with('/'))))
    };
    let mut sizes: HashMap<&str, usize> = HashMap::new();
    let mut prints: HashMap<&str, HashSet<String>> = HashMap::new();
    for c in backends.iter().filter(|c| !c.dir.is_empty()) {
        let fp = fingerprint(fs, &c.dir, &|rel| skip_of(&c.dir, &[], &backends, rel));
        sizes.insert(&c.dir, fp.len());
        prints.insert(&c.dir, fp);
    }
    let has_git: HashMap<&str, bool> = backends.iter().filter(|c| !c.dir.is_empty()).map(|c| (c.dir.as_str(), fs.list_dir(&c.dir).unwrap_or_default().iter().any(|e| e.name == ".git"))).collect();
    let name_of = |c: &Cand| analysed.get(c.dir.as_str()).and_then(|a| a.name.as_deref()).map_or_else(String::new, |n| js::trim(n).to_lowercase());
    let empty = HashSet::new();
    // share of the common files (a bounded sample) whose text is identical; same paths alone do not make a copy
    let same_text = |c: &Cand, k: &Cand| {
        let a = prints.get(c.dir.as_str()).unwrap_or(&empty);
        let b = prints.get(k.dir.as_str()).unwrap_or(&empty);
        let mut common: Vec<&String> = a.iter().filter(|f| b.contains(*f)).collect();
        common.sort_by(|x, y| js::cmp_utf16(x, y));
        let step = (common.len() / 24).max(1);
        let (mut compared, mut same) = (0, 0);
        for f in common.iter().step_by(step) {
            if compared >= 16 {
                break;
            }
            let (Some(x), Some(y)) = (fs.read_text(&format!("{}/{f}", c.dir)), fs.read_text(&format!("{}/{f}", k.dir))) else { continue };
            if x.len() < 120 && y.len() < 120 && js::js_len(&x) < 40 && js::js_len(&y) < 40 {
                continue;
            }
            compared += 1;
            same += u32::from(x == y);
        }
        if compared == 0 { 1.0 } else { f64::from(same) / f64::from(compared) }
    };
    let is_copy_of = |c: &Cand, k: &Cand| {
        let a = prints.get(c.dir.as_str()).unwrap_or(&empty);
        let b = prints.get(k.dir.as_str()).unwrap_or(&empty);
        let small = a.len().min(b.len());
        let o = overlap(a, b);
        let name = name_of(c);
        if !name.is_empty() && name == name_of(k) {
            if a.is_empty() {
                return true;
            }
            let snap = snapshot_like(&c.dir) && !snapshot_like(&k.dir);
            return small >= 1 && o >= if snap { 0.3 } else { 0.6 } && (snapshot_like(&c.dir) || same_text(c, k) >= 0.5);
        }
        o >= 0.9 && small >= 8 && same_text(c, k) >= 0.8
    };
    let mut non_root: Vec<&Cand> = backends.iter().copied().filter(|c| !c.dir.is_empty()).collect();
    non_root.sort_by(|a, b| {
        let git = |c: &Cand| has_git.get(c.dir.as_str()).copied().unwrap_or(false);
        let size = |c: &Cand| sizes.get(c.dir.as_str()).copied().unwrap_or(0);
        git(b)
            .cmp(&git(a))
            .then_with(|| snapshot_like(&a.dir).cmp(&snapshot_like(&b.dir)))
            .then_with(|| a.dir.split('/').count().cmp(&b.dir.split('/').count()))
            .then_with(|| size(b).cmp(&size(a)))
            .then_with(|| js::cmp_utf16(&a.dir, &b.dir))
    });
    // (copy, original)
    let mut copy_of: Vec<(&str, &str)> = Vec::new();
    let mut canon: Vec<&Cand> = Vec::new();
    for c in non_root {
        match canon.iter().find(|k| is_copy_of(c, k)) {
            Some(k) => copy_of.push((&c.dir, &k.dir)),
            None => canon.push(c),
        }
    }
    let copy_dirs: Vec<String> = copy_of.iter().map(|(d, _)| (*d).to_owned()).collect();
    backends.retain(|c| !copy_of.iter().any(|(d, _)| *d == c.dir));
    let is_copy_dir = |rel: &str| copy_dirs.iter().any(|d| is_under(rel, d));
    if backends.iter().any(|c| c.dir.is_empty()) {
        let size = fingerprint(fs, "", &|rel| skip_of("", &copy_dirs, &backends, rel)).len();
        sizes.insert("", size);
    }

    let mut used: HashSet<String> = HashSet::new();
    let db_names: HashSet<&str> = compose.iter().filter(|s| s.is_db).map(|s| s.name.as_str()).collect();
    let mut units: Vec<DetectedUnit> = Vec::new();
    for c in &backends {
        let Some(a) = analysed.get(c.dir.as_str()) else { continue };
        let stripped = strip_scope(a.name.as_deref().unwrap_or(""));
        let from = c.compose_service.as_deref().unwrap_or_else(|| if c.dir.is_empty() { stripped } else { js::basename(&c.dir) });
        let base = Some(slug(from)).filter(|s| !s.is_empty()).unwrap_or_else(|| "root".into());
        let mut key = base.clone();
        let mut i = 2;
        while used.contains(&key) {
            key = format!("{base}-{i}");
            i += 1;
        }
        used.insert(key.clone());

        let mut db_services: Vec<String> = c.depends_on.iter().filter(|d| db_names.contains(d.as_str())).cloned().collect();
        for (_, v) in js::js_entries(&c.env) {
            let host = v.as_str().and_then(|v| jsre!(r"^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:?#]+)", "i").captures(v));
            if let Some(h) = host.filter(|h| db_names.contains(&h[1])) {
                db_services.push(h[1].to_owned());
            }
        }
        let db_services = js::unique(db_services);
        let mut db_vars: Vec<String> = js::js_entries(&c.env).into_iter().map(|(k, _)| k.clone()).filter(|k| is_db_var(k)).collect();
        db_vars.extend(scan_db_vars(fs, &c.dir, &|rel| skip_of(&c.dir, &copy_dirs, &backends, rel)));
        let mut db_vars = js::unique(db_vars);
        js::sort_strings(&mut db_vars);
        db_vars.truncate(12);
        let mut ports = js::unique(c.ports.iter().copied().chain(dockerfile_ports(fs, &c.dir)));
        ports.truncate(8);
        let compose_name = c.compose_service.as_deref().filter(|s| !s.is_empty());
        let name = if !stripped.is_empty() {
            stripped.to_owned()
        } else if let Some(s) = compose_name {
            s.to_owned()
        } else if !c.dir.is_empty() {
            js::basename(&c.dir).to_owned()
        } else {
            key.clone()
        };
        units.push(DetectedUnit {
            key,
            name,
            dir: c.dir.clone(),
            runtime: a.runtime,
            stacks: a.stacks.iter().map(|s| (*s).to_owned()).collect(),
            recognised: a.stacks.iter().any(|s| matches!(*s, "hono" | "drizzle" | "flask" | "fastapi" | "sqlalchemy" | "next" | "express" | "fastify" | "nestjs" | "prisma" | "trpc")),
            source: c.source,
            ports,
            depends_on: Vec::new(),
            env: c.env.clone(),
            db_services,
            db_vars,
            manifest_file: a.manifest.clone(),
            size: sizes.get(c.dir.as_str()).copied().unwrap_or(0),
            compose_service: c.compose_service.clone(),
            libs: Vec::new(),
        });
    }
    let by_service: HashMap<String, String> = units.iter().filter_map(|u| u.compose_service.clone().filter(|s| !s.is_empty()).map(|s| (s, u.key.clone()))).collect();
    for u in &mut units {
        let Some(c) = cands.get(&u.dir) else { continue };
        u.depends_on = js::unique(c.depends_on.iter().filter_map(|d| by_service.get(d)).filter(|k| !k.is_empty() && **k != u.key).cloned());
    }

    let unit_dirs: HashSet<String> = units.iter().map(|u| u.dir.clone()).collect();
    let mut libraries: Vec<String> = cands
        .values()
        .filter(|c| !c.dir.is_empty() && !unit_dirs.contains(&c.dir) && !is_copy_dir(&c.dir) && !snapshot_like(&c.dir))
        .filter(|c| analysed.get(c.dir.as_str()).is_some_and(|a| a.has_manifest && !a.front_only))
        .map(|c| c.dir.clone())
        .collect();
    js::sort_strings(&mut libraries);
    let mut seen: Vec<String> = js::unique(cands.values().filter_map(|c| analysed.get(c.dir.as_str())).flat_map(|a| a.stacks.iter().map(|s| (*s).to_owned())));
    js::sort_strings(&mut seen);
    let compose_file = COMPOSE_FILES.iter().find(|f| fs.read_text(f).is_some()).map(|f| (*f).to_owned());
    // a unit reads only the libraries it names
    for u in &mut units {
        let text = analysed.get(u.dir.as_str()).map_or("", |a| a.ref_text.as_str());
        u.libs = libraries.iter().take(500).filter(|l| refers_to(text, l, analysed.get(l.as_str()).and_then(|a| a.name.as_deref()))).cloned().collect();
    }
    let key_of_dir: HashMap<&str, &str> = units.iter().map(|u| (u.dir.as_str(), u.key.as_str())).collect();
    let mut copies: Vec<UnitCopy> = copy_of
        .iter()
        .filter_map(|(dir, of)| {
            let of = key_of_dir.get(of)?;
            let name = strip_scope(analysed.get(dir).and_then(|a| a.name.as_deref()).unwrap_or(""));
            let name = if name.is_empty() { js::basename(dir) } else { name };
            Some(UnitCopy { name: js::take(name, 120), dir: js::take(dir, 300), of: (*of).to_owned() })
        })
        .collect();
    copies.sort_by(|a, b| js::cmp_utf16(&a.dir, &b.dir));
    copies.truncate(60);
    Detection { units, libraries, compose_services: compose, compose_file, seen, worktrees, copies }
}
