//! `verify/command.ts`: a shell command as the ledger reads it.
use gora_files::hash::sha256_hex;
use gora_files::jsutil::{js_trim, normalize, utf16_cmp};
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

/// JavaScript's `\s`.
const S: &str = r"\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedCommand {
    /// The command without the cd and env prefixes, whitespace collapsed.
    pub command: String,
    /// Working folder from a leading `cd`, relative to the root when inside it.
    pub cwd: Option<String>,
    /// Env assignments of the prefix, in order of first appearance. Values are only ever hashed.
    pub env: Vec<(String, String)>,
    /// The assignments as `export K=v; ` text, exactly as typed.
    pub env_prefix: String,
}

pub(crate) fn re(source: &str) -> Option<Regex> {
    Regex::new(&source.replace("\\S_", &format!("[^{S}]")).replace("\\s_", &format!("[{S}]"))).ok()
}

const IGNORED_ENV: &[&str] = &["HOME", "PWD", "TMPDIR", "OLDPWD", "SHLVL", "_"];

fn unquote(value: &str) -> &str {
    if value.len() >= 2 && ((value.starts_with('"') && value.ends_with('"')) || (value.starts_with('\'') && value.ends_with('\''))) {
        &value[1..value.len() - 1]
    } else {
        value
    }
}

/// One shell word (quoted or bare) from the start of `text`, and the rest.
fn word(text: &str) -> Option<(&str, &str)> {
    static WORD: LazyLock<Option<Regex>> = LazyLock::new(|| {
        re(&format!(r#"^(?:"(?:[^"\\]|\\[^\n\r\u{{2028}}\u{{2029}}])*"|'[^']*'|(?:[^{S}"'&;|]|\\[^\n\r\u{{2028}}\u{{2029}}])+)+"#))
    });
    let found = WORD.as_ref()?.find(text)?;
    Some((found.as_str(), &text[found.end()..]))
}

/// `path.posix.resolve(base, path)` for an absolute base.
pub(crate) fn resolve(base: &str, path: &str) -> String {
    let joined = if path.starts_with('/') { path.to_owned() } else { format!("{base}/{path}") };
    let mut out = normalize(&joined);
    if out.len() > 1 && out.ends_with('/') {
        out.pop();
    }
    out
}

/// `path.posix.relative` of two absolute paths.
pub(crate) fn relative(from: &str, to: &str) -> String {
    let (from, to) = (resolve("/", from), resolve("/", to));
    let a: Vec<&str> = from.split('/').filter(|p| !p.is_empty()).collect();
    let b: Vec<&str> = to.split('/').filter(|p| !p.is_empty()).collect();
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let mut parts: Vec<&str> = vec![".."; a.len() - common];
    parts.extend(&b[common..]);
    parts.join("/")
}

pub fn parse_command(input: &str, root: Option<&str>) -> ParsedCommand {
    static SPACES: LazyLock<Option<Regex>> = LazyLock::new(|| re(r"\s_+"));
    static CD: LazyLock<Option<Regex>> = LazyLock::new(|| re(r"^cd\s_+"));
    static SEPARATOR: LazyLock<Option<Regex>> = LazyLock::new(|| re(r"^\s_*(?:&&|;)\s_*"));
    static ASSIGN: LazyLock<Option<Regex>> = LazyLock::new(|| re(r"^(?:export\s_+)?([A-Za-z_][A-Za-z0-9_]*)="));
    let mut parsed = ParsedCommand::default();
    let (Some(spaces), Some(cd), Some(separator), Some(assign)) = (SPACES.as_ref(), CD.as_ref(), SEPARATOR.as_ref(), ASSIGN.as_ref())
    else {
        return parsed;
    };
    let collapsed = spaces.replace_all(js_trim(input), " ").into_owned();
    let mut text = collapsed.as_str();
    for _ in 0..40 {
        if text.is_empty() {
            break;
        }
        if let Some(m) = cd.find(text) {
            if let Some((found, rest)) = word(&text[m.end()..])
                && let Some(after) = separator.find(rest)
            {
                let dir = unquote(found);
                parsed.cwd = Some(match root {
                    Some(root) => {
                        let absolute = if dir.starts_with('/') { dir.to_owned() } else { resolve(root, dir) };
                        let rel = relative(root, &absolute);
                        if rel.starts_with("..") { absolute } else if rel.is_empty() { ".".into() } else { rel }
                    }
                    None => dir.to_owned(),
                });
                text = js_trim(&rest[after.end()..]);
                continue;
            }
            break;
        }
        let Some(m) = assign.captures(text) else { break };
        let (Some(whole), Some(name)) = (m.get(0), m.get(1)) else { break };
        let tail = &text[whole.end()..];
        let (found, rest) = word(tail).unwrap_or(("", tail));
        let name = name.as_str();
        if !IGNORED_ENV.contains(&name) {
            let value = unquote(found).to_owned();
            match parsed.env.iter_mut().find(|(key, _)| key == name) {
                Some(entry) => entry.1 = value,
                None => parsed.env.push((name.to_owned(), value)),
            }
            parsed.env_prefix.push_str(&format!("export {name}={found}; "));
        }
        text = js_trim(separator.find(rest).map_or(rest, |after| &rest[after.end()..]));
    }
    parsed.command = text.to_owned();
    parsed.cwd = parsed.cwd.filter(|cwd| !cwd.is_empty());
    parsed
}

/// The first `length` hex digits of the sha256 of `text` (all of them for 0).
pub fn sha(text: &str, length: usize) -> String {
    let mut hex = sha256_hex(text.as_bytes());
    if length > 0 {
        hex.truncate(length);
    }
    hex
}

/// Names sorted and without repeats, and a hash of their values that tells unset from empty.
pub fn hash_env(names: &[String], source: &HashMap<String, String>) -> (String, Vec<String>) {
    let mut sorted = names.to_vec();
    sorted.sort_by(|a, b| utf16_cmp(a, b));
    sorted.dedup();
    let lines: Vec<String> = sorted
        .iter()
        .map(|name| format!("{name}={}", source.get(name).map_or_else(|| "\0unset".to_owned(), |value| sha(value, 0))))
        .collect();
    (sha(&lines.join("\n"), 16), sorted)
}

fn has_word(command: &str, words: &str) -> bool {
    Regex::new(&format!(r"(?-u:\b)(?:{words})(?-u:\b)")).is_ok_and(|re| re.is_match(command))
}

/// Default toolchain probes for the tools the command uses.
pub fn default_toolchain(command: &str) -> Vec<String> {
    static NODE: LazyLock<Option<Regex>> = LazyLock::new(|| re(r"(?-u:\b)(node|npm|npx|pnpm|yarn|tsc|vitest|jest|playwright|next|vite|tsx)(?-u:\b)"));
    static PYTHON: LazyLock<Option<Regex>> = LazyLock::new(|| re(r"(?-u:\b)(python3?|pytest|pip3?|uv|poetry|ruff|mypy)(?-u:\b)"));
    static DOCKER: LazyLock<Option<Regex>> = LazyLock::new(|| re(r"(?-u:\b)(docker|docker-compose)(?-u:\b)"));
    static TOOLS: LazyLock<Vec<(&str, Option<Regex>)>> = LazyLock::new(|| {
        ["tsc", "playwright", "next", "vitest", "jest", "vite"].into_iter().map(|t| (t, re(&format!(r"(?-u:\b){t}(?-u:\b)")))).collect()
    });
    let matches = |re: &Option<Regex>| re.as_ref().is_some_and(|re| re.is_match(command));
    let mut probes = Vec::new();
    for (pattern, probe) in [(&NODE, "node -v"), (&PYTHON, "python3 -V"), (&DOCKER, "docker --version")] {
        if matches(pattern) {
            probes.push(probe.to_owned());
        }
    }
    probes.extend(TOOLS.iter().filter(|(_, re)| matches(re)).map(|(tool, _)| format!("{tool} --version")));
    probes
}

pub fn is_docker_command(command: &str) -> bool {
    has_word(command, "docker|docker-compose|psql|pg_dump|redis-cli|mysql")
}

const PROBE_TOOLS: &[&str] = &[
    "node", "npm", "npx", "pnpm", "yarn", "bun", "deno", "python", "python3", "pip", "pip3", "uv", "poetry", "ruff", "mypy", "pytest",
    "tsc", "vitest", "jest", "vite", "next", "playwright", "go", "cargo", "rustc", "java", "ruby", "php", "docker", "docker-compose",
    "make",
];

/// A probe that may run: `<listed tool> -v|-V|--version|version`.
pub fn parse_probe(probe: &str) -> Option<(String, String)> {
    let (bin, arg) = js_trim(probe).split_once(' ')?;
    let known = PROBE_TOOLS.contains(&bin) && matches!(arg, "-v" | "-V" | "--version" | "version");
    known.then(|| (bin.to_owned(), arg.to_owned()))
}

/// Commands whose result depends on something outside the repository.
pub fn is_external_command(command: &str) -> bool {
    static EXTERNAL: LazyLock<Option<Regex>> = LazyLock::new(|| {
        // `(?i-u:…)`: without the `u` flag, `/i` never folds a non-ASCII letter onto an ASCII one.
        re(r"(?-u:\b)(?i-u:docker|docker-compose|podman|psql|pg_dump|pg_restore|redis-cli|mysql|mongosh|kubectl|helm|terraform|ansible|systemctl|rsync|scp|ssh|curl|wget|migrate|deploy|publish)(?-u:\b)|(?-u:\b)(?i-u:git)\s_+(?i-u:push)(?-u:\b)|(?-u:\b)(?i-u:prisma)\s_+(?i-u:migrate|db)(?-u:\b)")
    });
    EXTERNAL.as_ref().is_some_and(|re| re.is_match(command))
}
