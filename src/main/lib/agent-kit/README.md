# agent-kit: API models as agents

Gora runs the loop of an OpenAI-compatible model itself (`openai-compatible/chat.ts`, `child.ts`, `stream.ts`) and executes
every tool. This folder is what makes that loop an agent.
Switch: Settings → Providers («Полный агент для API-моделей»), or `GORA_API_AGENT_KIT=0|1` (the environment wins), on by default.
Off = the plain 24-step loop of before.

| File | What |
|---|---|
| `guard.ts` | The one place every tool call passes: plan-mode rules, secrets and private projects, dev-server cap, redaction. `assertAllGuarded` is the contract. |
| `loop.ts`, `repair.ts`, `retry-fetch.ts` | Step limit with «Продолжить», repeat detector, call repair, retries with backoff. |
| `fs-tools.ts`, `edit-match.ts`, `gitignore.ts` | Grep (honours `.gitignore`; a path named explicitly is searched), MultiEdit, TodoWrite, tolerant Edit, Write. |
| `session-tools.ts` | AskUserQuestion, ExitPlanMode. |
| `background-bash.ts` | Bash `run_in_background`, BashOutput, KillShell. Caps: 6 running per chat, 24 on the server, 200 000 characters kept per stream, 4 h life; a Task child's shells end with it. |
| `web-tools.ts` | WebFetch (private networks refused by name and at connect time, 2 MB, 20 s, redirects checked per hop) and WebSearch (SearXNG, `deploy/searxng`, hidden when not configured). |
| `toolbox.ts`, `mcp-pool.ts` | Skills, MCP servers (the plugin registry and Gora's built-ins: browser, Blender, scrapling, decisions) and managed tools, assembled once for the chat and for a Task child; connections of a chat are pooled between its turns (idle close after 5 min, a dead server is dropped). `limitToolsToAgent` enforces an agent type's own tool limits. |
| `compaction.ts` | Near 75 % of the window the middle of a long turn becomes a summary the model writes; the first message, the owner's latest request, the todo list and the newest call/result pairs stay. Summary failure: a plain list of the calls. |
| `history.ts` | Earlier turns replay as real tool calls and results; a call that had no result comes back as «interrupted, effect unknown». |
| `resume.ts` | After a restart the interrupted turn's work is rebuilt from `run_events` into the chat (`metadata.resumable`); the owner presses «Продолжить». Nothing restarts by itself. |
| `usage.ts` | Tokens (summaries included) and the endpoint's own cost as message metadata, read by the chat and by the limits estimate. |

Other places: `shared/hosted-effort.ts` (effort levels for OpenRouter / OpenAI), `openai-compatible/stream.ts` (unique tool-call ids,
usage event), `openai-compatible/chat.ts` (limit errors are tagged for the limits service).

Tests: `__tests__/` here. `kit-scenarios.test.ts` and `parity.test.ts` run on Electron's node (`npm test`) with a scripted model and a real
migrated database; the parity table decides the same scenarios through the Claude path and the API path.

## P3: weak and local models

| File | What |
|---|---|
| `profile.ts` | The capability probe of a model, once per connection + model, kept in the profile store (7 days, per server address): `/props` or `/models` (window, slots, vision), then a one-tool request (`native`), the tool described in the prompt (`text`), a llama.cpp JSON-schema answer (`constrained`), else `none` («только чат»). A network error, a refused key or a 429 stores nothing. `isLeanProfile` decides the lean turn. |
| `text-tool-calls.ts` | Reads calls a model writes as text (Hermes `<tool_call>`, Qwen `<function=…>`, Mistral `[TOOL_CALLS]`, Llama `<|python_tag|>`, LFM pythonic lists, fenced JSON, bare `Name({…})`), balanced past stray brackets, never inside `<think>`. Also the model middleware: `text` mode holds the step and reads it, `marker` mode (every other model) streams live and holds only from an unambiguous marker on. |
| `prompted-tools.ts` | Tools for a model without native calls: signatures in the system prompt, no tools on the wire, earlier calls/results replayed as text. `constrained` adds `response_format: json_schema` (`{"tool","arguments"}` or `{"final"}`) that llama.cpp turns into a grammar. |
| `lean.ts` | The lean turn: Read, Write, Edit, Bash, Grep, Glob, AskUserQuestion, Task (plan mode: no Edit/Bash, ExitPlanMode), a prompt under 1500 characters, no guides, no MCP or skills, 40 steps. Lean when the model does not call tools natively, its window is under 32k, or it is a small / squeezed local model (name says ≤14B, ≤4B active, IQ1/IQ2/Q2). `GORA_API_AGENT_LEAN=1|0` forces it. |
| `slot-queue.ts` | A local server's slots (`/props` `total_slots`): requests queue in Gora in order, the chat shows `phase: queued` (+ `queuedAhead`) until its turn. The slot is held until the response body ends, so a turn waiting on its own tool holds none. |
| `turn-model.ts` | Plan + wrapped model of a turn, shared by the chat and the Task child. |
| `live-suite.ts` | The picker badge: «только чат» from the probe; «агент» / «ограниченный агент» from the live suite's pass rate (≥10 tasks, ≥80 %, ≤30 days old) recorded with `openaiCompatible.recordSuite`; nothing when unmeasured. |
| `browser-guard.ts` | The browser MCPs (`interix`, `scrapling`) refuse private addresses like WebFetch (by name and by resolved address). `GORA_API_AGENT_BROWSER_PRIVATE=allow` lifts it for a local dev server. Redirects and page scripts after the first load are not seen. |
| `fallback.ts` | Opt-in fallback model per connection (Settings → Providers, or `GORA_API_AGENT_FALLBACK_MODEL=<connection id>=<model>`): a usage limit in a turn moves it to that model, once, with a notice. |
| `shell-limits.ts` | Background shells: a cgroup v2 of their own when the cgroup tree is writable (not in rootless Docker, where `/sys/fs/cgroup` is read-only: checked), else a memory watch of the process group (`GORA_BG_SHELL_MEM_MB`, default 4096). No CPU cap without cgroups (nice 10 only). |

Also: the 400/422 field refusals (`stream_options`, effort) are kept in the profile store for 30 days (`retry-fetch.ts`); the local history cap goes toward the real window,
`min(75 % of the window, GORA_LOCAL_PREFILL_SECONDS (600) × GORA_LOCAL_PREFILL_TPS (150))` = 90k on the 128k Qwen, compaction starts at 75 % of that
(`openai-compatible/runtime.ts`); the sub-agent catalog marks a probed chat-only model `toolCalls: fails`, so Task never routes work to it.

Live suite: `__tests__/live-suite.live.test.ts` (22 tasks against a real endpoint, off unless `GORA_LIVE_SUITE=1`); a local Qwen 3.5 35B passed 21 of 22.
