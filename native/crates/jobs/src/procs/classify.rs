//! What kind of process an agent left behind, from its command line alone. Pure.
use crate::verify::command::re;
use regex::Regex;
use serde::Serialize;
use std::sync::LazyLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProcessKind {
    DevServer,
    Service,
    Engine,
    Short,
}

// `\s_` is JavaScript's `\s` (see `verify::command::re`); `\b` and `\w` are ASCII, as without the `u` flag.
const SERVICE: &str = r"(^|[\s_/])(postgres:?|postgresql|pg_ctl|redis-server|mysqld|mariadbd|mongod|memcached|mailpit|mailhog|caddy|nginx|haproxy|traefik|dockerd|containerd|docker-proxy|rootlesskit|sshd|elasticsearch|minio|rabbitmq-server|etcd)(\s_|$)";
const ENGINE: &str = r"(kimi-code|claude-code|/claude(\s_|$)|^claude(\s_|$)|codex(\s_|-acp)|opencode|gemini-cli|blender-mcp|MCP Protocol|mcp-server|@modelcontextprotocol|gora-server|/opt/gora/)";
const ONE_SHOT: &str = r"<b>(vite|next|nuxt|nuxi|astro|webpack|storybook|expo)(\.js)?\s_+(build|export|lint|info|telemetry|generate|typegen|prebuild)<b>";
const WATCH_FLAG: &str = r"\s_--(watch|reload|hot)(\s_|$)";

const DEV_SERVER: &[&str] = &[
    r"<b>next\s_+(dev|start)<b>",
    r"<b>next/dist/(bin/next|server|compiled)",
    r"\.next/(dev|server)/",
    r"<b>nuxt(\.js)?\s_+dev<b>|<b>nuxi\s_+dev<b>",
    r"<b>vite(\.js)?(\s_+(dev|serve|preview)<b>|\s_+--|\s_*$)|/vite/bin/vite(\.js)?(\s_+(dev|serve|preview)<b>|\s_+--|\s_*$)|<b>vitest\s_+(--watch|watch)<b>",
    r"<b>webpack(-dev-server|\s_+serve|\s_+--watch)<b>",
    r"<b>(astro|remix|svelte-kit|sveltekit|storybook|expo|metro)\s_+(dev|start|serve)<b>",
    r"<b>nodemon<b>|<b>ts-node-dev<b>|<b>tsx\s_+(watch|-w)<b>|<b>node\s_+--watch<b>|<b>bun\s_+--(watch|hot)<b>",
    r"<b>(npm|pnpm|yarn|bun)\s_+(run\s_+)?(dev|start|serve|watch|storybook)<b>",
    r"<b>uvicorn<b>|<b>gunicorn<b>|<b>hypercorn<b>|<b>flask\s_+run<b>|<b>manage\.py\s_+runserver<b>|<b>python3?\s_+-m\s_+(http\.server|flask|uvicorn|streamlit)<b>|<b>streamlit\s_+run<b>|<b>gradio<b>",
    r"<b>rails\s_+(s|server)<b>|<b>php\s_+(-S|artisan\s_+serve)<b>|<b>hugo\s_+server<b>|<b>jekyll\s_+serve<b>",
    r"<b>cargo\s_+watch<b>",
    r"<b>(live-server|http-server|browser-sync|json-server|ngrok|cloudflared|localtunnel)(\s_|$)",
    r"--loop(\s_|=|$)",
];

struct Patterns {
    service: Option<Regex>,
    engine: Option<Regex>,
    one_shot: Option<Regex>,
    watch_flag: Option<Regex>,
    watch_value: Option<Regex>,
    dev_server: Vec<Option<Regex>>,
}

fn compile(source: &str) -> Option<Regex> {
    re(&source.replace("<b>", r"(?-u:\b)"))
}

static PATTERNS: LazyLock<Patterns> = LazyLock::new(|| Patterns {
    service: compile(SERVICE),
    engine: compile(ENGINE),
    one_shot: compile(ONE_SHOT),
    watch_flag: compile(WATCH_FLAG),
    watch_value: compile(r"\s_--(watch|reload|hot)="),
    dev_server: DEV_SERVER.iter().map(|p| compile(p)).collect(),
});

fn hit(pattern: &Option<Regex>, text: &str) -> bool {
    pattern.as_ref().is_some_and(|re| re.is_match(text))
}

/// `\s--(watch|reload|hot)=(?!false|0\b|no\b)`.
fn watch_value(text: &str) -> bool {
    let word_ends = |rest: &str, word: &str| {
        rest.strip_prefix(word).is_some_and(|after| !after.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
    };
    PATTERNS.watch_value.as_ref().is_some_and(|re| {
        re.find_iter(text).any(|m| {
            let rest = &text[m.end()..];
            !(rest.starts_with("false") || word_ends(rest, "0") || word_ends(rest, "no"))
        })
    })
}

pub fn classify_command(cmd: &str) -> ProcessKind {
    let text = gora_files::jsutil::js_trim(cmd);
    if text.is_empty() {
        return ProcessKind::Short;
    }
    let p = &*PATTERNS;
    if hit(&p.engine, text) {
        return ProcessKind::Engine;
    }
    // A one-shot build or export of a dev tool is not a server.
    if hit(&p.one_shot, text) && !hit(&p.watch_flag, text) {
        return ProcessKind::Short;
    }
    if hit(&p.service, text) {
        return ProcessKind::Service;
    }
    let dev = p.dev_server.iter().any(|re| hit(re, text)) || hit(&p.watch_flag, text) || watch_value(text);
    if dev { ProcessKind::DevServer } else { ProcessKind::Short }
}

/// The most protective kind of any member (engine, then service), else dev-server if any member is one.
pub fn classify_group<S: AsRef<str>>(commands: &[S], has_port: bool) -> ProcessKind {
    let kinds: Vec<ProcessKind> = commands.iter().map(|c| classify_command(c.as_ref())).collect();
    for kind in [ProcessKind::Engine, ProcessKind::Service, ProcessKind::DevServer] {
        if kinds.contains(&kind) {
            return kind;
        }
    }
    // A listener the patterns do not know is still a server for the cap and the listing.
    if has_port { ProcessKind::DevServer } else { ProcessKind::Short }
}

/// The command as shown to people and models: values of secret-looking flags and variables replaced.
pub fn redact_command(cmd: &str) -> String {
    static FLAG: LazyLock<Option<Regex>> = LazyLock::new(|| {
        compile(r"((?:--?|<b>)[A-Za-z_-]*(?i-u:token|secret|password|passwd|api[-_]?key|apikey|auth)[A-Za-z_-]*)(=|\s_+)(\S_+)")
    });
    static BEARER: LazyLock<Option<Regex>> = LazyLock::new(|| compile(r"((?i-u:Bearer)\s_+)\S_+"));
    let mut out = cmd.to_owned();
    if let Some(flag) = FLAG.as_ref() {
        out = flag.replace_all(&out, "${1}${2}***").into_owned();
    }
    if let Some(bearer) = BEARER.as_ref() {
        out = bearer.replace_all(&out, "${1}***").into_owned();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_pattern_compiles() {
        let p = &*PATTERNS;
        let all = [&p.service, &p.engine, &p.one_shot, &p.watch_flag, &p.watch_value];
        assert!(all.into_iter().chain(&p.dev_server).all(Option::is_some));
        assert_eq!(p.dev_server.len(), DEV_SERVER.len());
        assert_eq!(redact_command("x --api-key abc Bearer zz"), "x --api-key *** Bearer ***");
    }

    #[test]
    fn kinds() {
        use ProcessKind::*;
        for (cmd, kind) in [
            ("next dev", DevServer),
            ("vite build", Short),
            ("vite build --watch", DevServer),
            ("tsc --watch=false", Short),
            ("tsc --watch=true", DevServer),
            ("x --reload=nope", DevServer),
            ("postgres: writer", Service),
            ("/usr/bin/claude --print", Engine),
            ("npm test", Short),
        ] {
            assert_eq!(classify_command(cmd), kind, "{cmd}");
        }
    }
}
