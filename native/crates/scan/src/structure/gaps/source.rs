//! The file side of the tracker: the source line of an evidence, its language, and the frameworks of the nearest
//! manifest.
use super::mask::mask_secrets;
use crate::js;
use regex::Regex;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use std::io::Read;
use std::sync::LazyLock;

pub const SNIPPET_LIMIT: usize = 200;
pub const STACKS_LIMIT: usize = 8;
const MAX_MANIFEST: u64 = 512 * 1024;

/// `path.extname`, without the dot.
fn extension(file: &str) -> &str {
    let name = js::basename(file);
    match name.rfind('.') {
        Some(i) if i > 0 && name != ".." => &name[i + 1..],
        _ => "",
    }
}

pub fn language_of(file: &str) -> String {
    let ext = extension(file).to_lowercase();
    if ext.is_empty() {
        return "other".into();
    }
    let known = match ext.as_str() {
        "ts" | "tsx" | "mts" | "cts" => "typescript",
        "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "py" => "python",
        "go" => "go",
        "rb" => "ruby",
        "php" => "php",
        "java" => "java",
        "kt" | "kts" => "kotlin",
        "rs" => "rust",
        "cs" => "csharp",
        "ex" | "exs" => "elixir",
        "swift" => "swift",
        "scala" => "scala",
        "sql" => "sql",
        "prisma" => "prisma",
        "dart" => "dart",
        "vue" => "vue",
        "svelte" => "svelte",
        "yml" | "yaml" => "yaml",
        "json" => "json",
        "graphql" | "gql" => "graphql",
        "proto" => "protobuf",
        _ => "",
    };
    if !known.is_empty() {
        return known.into();
    }
    let kept: String = ext.chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '+' | '#' | '.' | '_' | '-')).take(24).collect();
    if kept.is_empty() { "other".into() } else { kept }
}

const FRAMEWORKS: &[(&str, &[&str])] = &[
    ("express", &["express"]),
    ("fastify", &["fastify"]),
    ("koa", &["koa"]),
    ("hono", &["hono"]),
    ("nest", &["@nestjs/core"]),
    ("next", &["next"]),
    ("hapi", &["@hapi/hapi"]),
    ("restify", &["restify"]),
    ("trpc", &["@trpc/server"]),
    ("prisma", &["prisma", "@prisma/client"]),
    ("drizzle", &["drizzle-orm"]),
    ("typeorm", &["typeorm"]),
    ("sequelize", &["sequelize"]),
    ("mongoose", &["mongoose"]),
    ("knex", &["knex"]),
    ("bullmq", &["bullmq"]),
    ("bull", &["bull"]),
    ("amqplib", &["amqplib"]),
    ("kafkajs", &["kafkajs"]),
    ("socket.io", &["socket.io"]),
    ("graphql", &["graphql"]),
    ("apollo", &["@apollo/server", "apollo-server", "apollo-server-express"]),
    ("nuxt", &["nuxt"]),
    ("sveltekit", &["@sveltejs/kit"]),
    ("remix", &["@remix-run/node"]),
    ("adonis", &["@adonisjs/core"]),
    ("strapi", &["@strapi/strapi"]),
    ("flask", &["flask"]),
    ("django", &["django"]),
    ("drf", &["djangorestframework"]),
    ("fastapi", &["fastapi"]),
    ("starlette", &["starlette"]),
    ("sqlalchemy", &["sqlalchemy"]),
    ("celery", &["celery"]),
    ("tornado", &["tornado"]),
    ("aiohttp", &["aiohttp"]),
    ("pyramid", &["pyramid"]),
    ("bottle", &["bottle"]),
    ("sanic", &["sanic"]),
    ("falcon", &["falcon"]),
    ("peewee", &["peewee"]),
    ("pika", &["pika"]),
    ("psycopg2", &["psycopg2", "psycopg2-binary"]),
    ("pymongo", &["pymongo"]),
    ("dramatiq", &["dramatiq"]),
    ("grpc", &["grpcio"]),
    ("gin", &["gin-gonic/gin"]),
    ("echo", &["labstack/echo"]),
    ("fiber", &["gofiber/fiber"]),
    ("chi", &["go-chi/chi"]),
    ("gorilla-mux", &["gorilla/mux"]),
    ("gorm", &["gorm.io/gorm"]),
    ("sqlx", &["jmoiron/sqlx"]),
    ("actix", &["actix-web"]),
    ("axum", &["axum"]),
    ("rocket", &["rocket"]),
    ("diesel", &["diesel"]),
    ("warp", &["warp"]),
    ("rails", &["rails"]),
    ("sinatra", &["sinatra"]),
    ("grape", &["grape"]),
    ("sidekiq", &["sidekiq"]),
    ("laravel", &["laravel/framework"]),
    ("symfony", &["symfony/framework-bundle", "symfony/symfony"]),
    ("slim", &["slim/slim"]),
    ("spring-boot", &["spring-boot", "spring-boot-starter-web"]),
    ("micronaut", &["micronaut"]),
    ("quarkus", &["quarkus"]),
    ("phoenix", &["phoenix"]),
    ("ecto", &["ecto"]),
];

const MANIFESTS: &[&str] = &["package.json", "requirements.txt", "pyproject.toml", "Pipfile", "go.mod", "Cargo.toml", "composer.json", "Gemfile", "pom.xml", "build.gradle", "build.gradle.kts", "mix.exs"];

/// One expression per framework: any of its names standing alone.
static MENTIONS: LazyLock<Vec<(&str, Option<Regex>)>> = LazyLock::new(|| {
    FRAMEWORKS
        .iter()
        .map(|(name, aliases)| {
            let any = aliases.iter().map(|a| regex::escape(a)).collect::<Vec<_>>().join("|");
            (*name, Regex::new(&format!("(?:^|[^a-z0-9_.-])(?:{any})(?:$|[^a-z0-9_-])")).ok())
        })
        .collect()
});

fn stacks_of_manifest(name: &str, text: &str, out: &mut BTreeSet<&'static str>) {
    if matches!(name, "package.json" | "composer.json")
        && let Ok(json) = serde_json::from_str::<Value>(text)
        // `null.dependencies` throws, and the text is matched instead
        && !json.is_null()
    {
        let mut deps: Vec<String> = Vec::new();
        for field in ["dependencies", "devDependencies", "peerDependencies", "require", "require-dev"] {
            match json.get(field) {
                Some(Value::Object(o)) => deps.extend(o.keys().map(|k| k.to_lowercase())),
                Some(Value::Array(a)) => deps.extend((0..a.len()).map(|i| i.to_string())),
                _ => {}
            }
        }
        out.extend(FRAMEWORKS.iter().filter(|(_, aliases)| aliases.iter().any(|a| deps.iter().any(|d| d == a))).map(|f| f.0));
        return;
    }
    let lower = text.to_lowercase();
    out.extend(MENTIONS.iter().filter(|(_, re)| re.as_ref().is_some_and(|re| re.is_match(&lower))).map(|f| f.0));
}

/// Regular files only: reading a pipe would never end.
fn read_manifest(path: &str) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_MANIFEST {
        return None;
    }
    Some(String::from_utf8_lossy(&std::fs::read(path).ok()?).into_owned())
}

fn absolute(path: &str) -> String {
    if path.starts_with('/') {
        return resolve(path);
    }
    let cwd = std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_else(|_| "/".into());
    resolve(&format!("{cwd}/{path}"))
}

/// `path.resolve` of an absolute path: normalised, no trailing slash.
fn resolve(path: &str) -> String {
    let n = js::normalize(path);
    let t = n.trim_end_matches('/');
    if t.is_empty() { "/".into() } else { t.to_owned() }
}

fn under(root: &str, file: &str) -> String {
    if file.starts_with('/') { resolve(file) } else { resolve(&format!("{root}/{file}")) }
}

/// Frameworks named in the manifests of the closest directory (from the file up to the root) that has any.
pub fn detect_stacks(root: &str, file: &str, cache: &mut HashMap<String, Vec<String>>) -> Vec<String> {
    let root = absolute(root);
    let joined = if file.starts_with('/') { file.to_owned() } else { js::join(&[&root, file]) };
    let mut dir = js::dirname(&joined).to_owned();
    let mut walked: Vec<String> = Vec::new();
    let remember = |walked: Vec<String>, result: Vec<String>, cache: &mut HashMap<String, Vec<String>>| {
        for d in walked {
            cache.insert(d, result.clone());
        }
        result
    };
    for _ in 0..24 {
        if dir != root && !dir.strip_prefix(root.as_str()).is_some_and(|rest| rest.starts_with('/')) {
            break;
        }
        if let Some(hit) = cache.get(&dir).cloned() {
            return remember(walked, hit, cache);
        }
        walked.push(dir.clone());
        let found: Vec<(&str, String)> = MANIFESTS.iter().map(|m| (*m, js::join(&[&dir, m]))).filter(|(_, p)| std::fs::metadata(p).is_ok()).collect();
        if !found.is_empty() {
            let mut names = BTreeSet::new();
            for (manifest, path) in found {
                if let Some(text) = read_manifest(&path).filter(|t| !t.is_empty()) {
                    stacks_of_manifest(manifest, &text, &mut names);
                }
            }
            let result = names.into_iter().take(STACKS_LIMIT).map(str::to_owned).collect();
            return remember(walked, result, cache);
        }
        if dir == root {
            break;
        }
        dir = js::dirname(&dir).to_owned();
    }
    remember(walked, Vec::new(), cache)
}

pub struct SourceLine {
    pub raw: String,
    pub snippet: String,
    pub root: String,
}

fn head_of(path: &str) -> Option<String> {
    let mut buf = Vec::new();
    std::fs::File::open(path).ok()?.take(1024 * 1024).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// Line `line` (1-based) of `file` under one of the roots: trimmed, secrets masked. `None` when unreadable.
pub fn read_source_line(roots: &[&str], file: &str, line: f64) -> Option<SourceLine> {
    if line.is_nan() || line < 1.0 || line.fract() != 0.0 {
        return None;
    }
    for root in roots {
        let root = absolute(root);
        let abs = under(&root, file);
        if js::relative(&root, &abs).starts_with("..") || !std::fs::metadata(&abs).is_ok_and(|m| m.is_file()) {
            continue;
        }
        // the first MiB is enough: evidence lines of a source file sit far above it
        let Some(text) = head_of(&abs) else { continue };
        let mut lines = text.split('\n');
        let Some(found) = lines.nth(line as usize - 1) else { continue };
        // `split(/\r?\n/)`: a `\r` goes only with the `\n` that ends the line
        let found = if lines.next().is_some() { found.strip_suffix('\r').unwrap_or(found) } else { found };
        let raw = js::take(js::trim(found), SNIPPET_LIMIT * 4);
        let masked = mask_secrets(&raw, "***");
        let snippet = js::trim(js::js_take(&masked, SNIPPET_LIMIT)).to_owned();
        return Some(SourceLine { raw, snippet, root });
    }
    None
}
