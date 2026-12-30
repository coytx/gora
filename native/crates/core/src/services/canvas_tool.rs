//! `canvas_tool.run`: one call of the agents' `canvas` tool, from the raw arguments to the answer text. The files are this
//! process's; what only Node has (the database, the browser, the reviewer's model, the network, ffmpeg) is asked through the
//! host methods `canvas.*`, each with the `call` token of the request so that Node answers with that call's dependencies.
use crate::host::{Host as Node, HostError};
use crate::registry::{Plan, Service};
use crate::reply::{Reply, Request, fail, no_method, params};
use crate::sched::Lane;
use crate::services::paint;
use gora_canvas::figma::FontUse;
use gora_canvas::json as js_json;
use gora_canvas::tokens::CanvasTheme;
use gora_canvas_tool::{ByBrowser, CanvasTool as Tool, ChatInfo, Claim, ClaimResult, Context, Drawing, Host, Measure, Options, Page, Picture, Rejected, Role, SheetItem};
use gora_media::google_fonts::{FetchRequest, FetchResponse, FontEnv, FontFetch, download_google_fonts};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The store, the writer and the turns of every working copy: one for the process, shared with `canvas.*`.
pub fn tool() -> &'static Tool {
    static TOOL: LazyLock<Tool> = LazyLock::new(Tool::new);
    &TOOL
}

/// A database row, an answer about a file.
const ASK: Duration = Duration::from_secs(60);
/// A picture may wait behind the others in Node's browser; the reviewer is a model call.
const SLOW: Duration = Duration::from_secs(10 * 60);
const FONT_FETCH: Duration = Duration::from_secs(12);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    root: PathBuf,
    project_id: String,
    project_path: Option<PathBuf>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fonts {
    css_base: Option<String>,
    file_hosts: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    /// Names the dependencies of this call in Node.
    call: u64,
    chat_id: String,
    run_id: Option<String>,
    sub_chat_id: Option<String>,
    info: Info,
    role: String,
    #[serde(default)]
    short: bool,
    #[serde(default = "yes")]
    gates: bool,
    #[serde(default = "yes")]
    skill: bool,
    #[serde(default)]
    browser: bool,
    #[serde(default)]
    parallel: usize,
    shots_dir: Option<PathBuf>,
    /// Node gave the call its own clock.
    #[serde(default)]
    clock: bool,
    /// Absent: no font is downloaded.
    fonts: Option<Fonts>,
    /// Node's switch `paint`.
    #[serde(default)]
    paint: String,
}

fn yes() -> bool {
    true
}

struct NodeHost {
    node: Node,
    run: Run,
}

fn gone(e: &HostError) -> bool {
    matches!(e.code.as_str(), "CANCELLED" | "GONE")
}

impl NodeHost {
    /// `method` with the call token added to `params`.
    fn ask(&self, method: &str, mut params: Value, body: &[u8], timeout: Duration) -> Result<crate::reply::Reply, HostError> {
        params["call"] = self.run.call.into();
        self.node.call(method, &params, body, timeout)
    }

    /// An answer the tool can do without: a failure is noted and stands for "nothing".
    fn optional(&self, method: &str, params: Value) -> Option<Value> {
        match self.ask(method, params, &[], ASK) {
            Ok(reply) => Some(reply.value),
            Err(e) => {
                eprintln!("canvas_tool: {method} failed ({})", e.code);
                None
            }
        }
    }
}

fn text(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn number(v: &Value, key: &str) -> f64 {
    v.get(key).and_then(Value::as_f64).unwrap_or_default()
}

fn list<'v>(v: &'v Value, key: &str) -> impl Iterator<Item = &'v Value> {
    v.get(key).and_then(Value::as_array).into_iter().flatten()
}

fn strings(values: &Value) -> Vec<String> {
    values.as_array().into_iter().flatten().filter_map(|s| s.as_str().map(str::to_string)).collect()
}

/// One open page in Node's browser.
struct NodePage<'a> {
    host: &'a NodeHost,
    id: Value,
}

impl NodePage<'_> {
    fn command(&self, method: &str, mut params: Value) -> Result<crate::reply::Reply, String> {
        params["page"] = self.id.clone();
        self.host.ask(method, params, &[], SLOW).map_err(|e| e.message)
    }
}

impl Page for NodePage<'_> {
    fn evaluate(&mut self, script: &str) -> Result<Value, String> {
        self.command("canvas.page.eval", json!({ "script": script })).map(|r| r.value)
    }
    fn resize(&mut self, height: u32) -> Result<(), String> {
        self.command("canvas.page.resize", json!({ "height": height })).map(drop)
    }
    fn screenshot(&mut self) -> Result<Vec<u8>, String> {
        self.command("canvas.page.shot", json!({})).map(|r| r.body)
    }
}

/// A request for a font's css or file, made by Node's handler `method`.
pub(crate) fn node_fetch(node: &Node, method: &str, call: u64, request: &FetchRequest<'_>) -> Result<FetchResponse, String> {
    let headers: serde_json::Map<String, Value> = request.headers.iter().map(|(k, v)| (k.to_string(), (*v).into())).collect();
    let timeout = request.timeout.map(|t| t.as_millis() as u64);
    let params = json!({ "call": call, "url": request.url, "headers": headers, "maxBytes": request.max_bytes, "timeoutMs": timeout });
    let reply = node.call(method, &params, &[], SLOW).map_err(|e| e.message)?;
    Ok(FetchResponse { ok: reply.value["ok"] == true, body: reply.body })
}

impl FontFetch for NodeHost {
    fn fetch(&self, request: &FetchRequest<'_>) -> Result<FetchResponse, String> {
        node_fetch(&self.node, "canvas.fetch", self.run.call, request)
    }
}

impl Host for NodeHost {
    fn chat_info(&self, _chat_id: &str) -> Option<ChatInfo> {
        let info = &self.run.info;
        Some(ChatInfo { root: info.root.clone(), project_id: info.project_id.clone(), project_path: info.project_path.clone() })
    }
    // Node has looked before it sent the call
    fn enabled(&self, _project_id: &str) -> bool {
        true
    }
    fn run_cancelled(&self, run_id: &str) -> bool {
        match self.ask("canvas.stopped", json!({ "runId": run_id }), &[], ASK) {
            Ok(reply) => reply.value == true,
            // nobody waits for this call any more: it must not write
            Err(e) => gone(&e),
        }
    }
    fn now(&self) -> f64 {
        if self.run.clock
            && let Some(now) = self.optional("canvas.now", json!({})).and_then(|v| v.as_f64())
        {
            return now;
        }
        SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
    }
    fn claim_on(&self, project_id: &str, key: &str, now: f64) -> Result<Option<Claim>, String> {
        let v = self.ask("canvas.claimOn", json!({ "projectId": project_id, "key": key, "now": now }), &[], ASK).map_err(|e| e.message)?.value;
        Ok(v.is_object().then(|| Claim { key: text(&v, "key"), by: text(&v, "by"), expires_at: number(&v, "expiresAt") }))
    }
    fn claim_screens(&self, project_id: &str, by: &str, keys: &[String], now: f64) -> ClaimResult {
        let Some(v) = self.optional("canvas.claimScreens", json!({ "projectId": project_id, "by": by, "keys": keys, "now": now })) else { return ClaimResult::default() };
        ClaimResult {
            claimed: strings(&v["claimed"]),
            rejected: list(&v, "rejected").map(|r| Rejected { key: text(r, "key"), until: number(r, "until") }).collect(),
        }
    }
    fn release_screens(&self, project_id: &str, by: &str, keys: Option<&[String]>, now: f64) -> Vec<String> {
        self.optional("canvas.releaseScreens", json!({ "projectId": project_id, "by": by, "keys": keys, "now": now })).map(|v| strings(&v)).unwrap_or_default()
    }
    fn locate_file(&self, chat_id: &str, path: &str) -> Result<PathBuf, String> {
        let v = self.ask("canvas.locate", json!({ "chatId": chat_id, "path": path }), &[], ASK).map_err(|e| e.message)?.value;
        if v["ok"] == true { Ok(PathBuf::from(text(&v, "real"))) } else { Err(text(&v, "message")) }
    }
    fn to_webp(&self, input: &Path, output: &Path, max_side: u32) -> Result<(), String> {
        let params = json!({ "input": input, "output": output, "maxSide": max_side });
        self.ask("canvas.toWebp", params, &[], SLOW).map(drop).map_err(|e| e.message)
    }
    fn browser_available(&self) -> bool {
        self.run.browser
    }
    fn browser_parallel(&self) -> usize {
        self.run.parallel.max(1)
    }
    fn picture(&self, html: &str, width: u32, height: u32, scale: f64, work: &mut gora_canvas_tool::host::PageWork<'_>) -> Result<(), String> {
        let params = json!({ "width": width, "height": height, "scale": scale });
        let opened = self.ask("canvas.page.open", params, html.as_bytes(), SLOW).map_err(|e| e.message)?;
        let id = opened.value;
        loop {
            let result = work(&mut NodePage { host: self, id: id.clone() });
            let params = json!({ "page": id, "error": result.as_ref().err() });
            let closed = self.ask("canvas.page.close", params, &[], SLOW).map_err(|e| e.message)?.value;
            // the browser died under the page and another one stands ready: the work runs again, as in `canvasBrowser.picture`
            if closed["retry"] != true {
                // what ended the page (its deadline) says more than the command that failed on it
                return match closed["error"].as_str() {
                    Some(error) => Err(error.to_string()),
                    None => result,
                };
            }
        }
    }
    fn paints(&self) -> bool {
        paint::Mode::of(&self.run.paint) == paint::Mode::On
    }
    fn draw(&self, board: &Drawing<'_, '_>, browser: &mut ByBrowser<'_, Measure>) -> Result<Measure, String> {
        paint::board(paint::Mode::of(&self.run.paint), board, browser)
    }
    fn sheet(&self, items: &[SheetItem], theme: CanvasTheme, browser: &mut ByBrowser<'_, Picture>) -> Result<Picture, String> {
        paint::sheet(paint::Mode::of(&self.run.paint), items, theme, browser)
    }
    fn critic(&self, system: &str, user: &str, images: &[String]) -> Result<String, String> {
        let body = js_json::stringify(&json!({ "system": system, "user": user, "images": images }));
        let v = self.ask("canvas.critic", json!({}), body.as_bytes(), SLOW).map_err(|e| e.message)?.value;
        v.as_str().map(str::to_string).ok_or_else(|| "the reviewer gave no text".to_string())
    }
    fn download_fonts(&self, root: &Path, uses: &[FontUse]) {
        let Some(fonts) = &self.run.fonts else { return };
        let mut env = FontEnv { timeout: Some(FONT_FETCH), ..FontEnv::default() };
        if let Some(base) = &fonts.css_base {
            env.css_base.clone_from(base);
        }
        if let Some(hosts) = &fonts.file_hosts {
            env.file_hosts.clone_from(hosts);
        }
        // failures are not the call's
        let _ = download_google_fonts(&tool().writer, root, uses, &env, self, &|_, _| {});
    }
    fn shots_dir(&self, _root: &Path) -> Option<PathBuf> {
        self.run.shots_dir.clone()
    }
}

fn run(request: Request) -> anyhow::Result<Reply> {
    let Request { params: p, body, host, .. } = request;
    let run: Run = params(&p)?;
    let Some(raw) = js_json::parse(&String::from_utf8_lossy(&body)) else { return Err(fail("BAD_REQUEST", "the arguments are not JSON")) };
    let role = if run.role == "task" { Role::Task } else { Role::Orchestrator };
    let options = Options { short: run.short, gates: run.gates, skill: run.skill };
    let context = Context { chat_id: run.chat_id.clone(), run_id: run.run_id.clone(), sub_chat_id: run.sub_chat_id.clone() };
    let answer = tool().run(&NodeHost { node: host, run }, raw, &context, role, options);
    Ok(answered(&answer))
}

/// The agent reads the answer as `JSON.stringify(answer, null, 2)`: ready here when Node has nothing to add to it. An answer
/// with pictures goes compact, since Node reads it, attaches the files and writes it out itself.
fn answered(answer: &Value) -> Reply {
    let shots = answer["shots"].as_array().is_some_and(|s| !s.is_empty());
    let mut out = if shots { js_json::stringify(answer) } else { js_json::pretty_file(answer) };
    if !shots {
        out.pop();
    }
    Reply::new(json!({ "ok": answer["ok"] != false, "shots": shots }), out)
}

pub struct CanvasTool;

impl Service for CanvasTool {
    fn plan(&self, method: &str, _params: &Value) -> Option<Plan> {
        (method == "run").then(|| Lane::Long.into())
    }

    fn call(&self, request: Request) -> anyhow::Result<Reply> {
        match request.method.as_str() {
            "run" => run(request),
            other => Err(no_method(other)),
        }
    }
}
