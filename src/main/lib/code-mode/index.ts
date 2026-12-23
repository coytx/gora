/**
 * Code Mode: the `code` tool. The agent writes one JavaScript snippet that calls
 * its other tools as async functions (`await tools.server({ ... })`), loops,
 * filters and returns only what it needs. Many tool calls become one turn, and
 * big intermediate results never reach the model's context.
 *
 * The snippet runs in a separate Node process (the same rights as the agent's
 * own shell: sanitized env, the turn's folder), never inside the server. Every
 * tool call travels back over IPC and runs here through the tool's own
 * `execute`, so the turn's guards, hooks and project scope apply to it exactly
 * as to a direct call.
 */
import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { asSchema, tool as aiTool } from "ai"
import { z } from "zod"
import { buildSafeEnv, sanitizeEnv } from "../terminal/env"
import { withAgentToolsPath } from "../agent-tools/paths"

export const CODE_TOOL_NAME = "code"

/** Tools a snippet may not call: itself, the owner-facing cards and the turn's own control tools. */
const NOT_FROM_CODE = new Set([
  CODE_TOOL_NAME, "AskUserQuestion", "ExitPlanMode", "TodoWrite", "ask_main",
  "task_report", "task_wait", "release_lock", "show_image", "screenshot", "send_file",
])

const DEFAULT_TIMEOUT_MS = 5 * 60_000
const MAX_TIMEOUT_MS = 30 * 60_000
const MAX_CALLS = 500
const MAX_OUTPUT_CHARS = 40_000
const MAX_LOG_CHARS = 20_000

/** Runs in the child. No tool code here: only the bridge, console capture and the snippet. */
const RUNNER = String.raw`
const send = process.send.bind(process)
const pending = new Map(); let seq = 0
const logs = []; let logSize = 0
const fmt = (v) => typeof v === "string" ? v : (() => { try { return JSON.stringify(v) } catch { return String(v) } })()
const log = (...a) => { const s = a.map(fmt).join(" "); if (logSize < 200000) { logs.push(s); logSize += s.length } }
const cons = { log, info: log, warn: log, error: log, debug: log }
const call = (name, args) => new Promise((resolve, reject) => {
  const id = ++seq; pending.set(id, { resolve, reject })
  send({ t: "call", id, tool: String(name), args: args === undefined ? {} : args })
})
const tools = new Proxy({}, { get: (_, name) => typeof name === "string" && name !== "then" ? (args) => call(name, args) : undefined })
const safe = (v) => { if (v === undefined) return null; try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) } }
process.on("message", async (m) => {
  if (m.t === "result") {
    const p = pending.get(m.id); if (!p) return
    pending.delete(m.id)
    if (m.ok) p.resolve(m.value); else p.reject(new Error(m.error))
  } else if (m.t === "run") {
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
      const fn = new AsyncFunction("tools", "console", "require", "module", "exports", "process", m.code)
      const value = await fn(tools, cons, undefined, undefined, undefined, undefined)
      send({ t: "done", ok: true, value: safe(value), logs })
    } catch (e) {
      send({ t: "done", ok: false, error: String((e && e.stack) || e).slice(0, 4000), logs })
    }
  }
})
send({ t: "ready" })
`

export interface CodeCall { tool: string; ok: boolean; ms: number }
export interface CodeRunResult {
  ok: boolean
  result?: unknown
  error?: string
  logs?: string
  calls: CodeCall[]
  timedOut?: boolean
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…[${text.length - max} more characters cut; return less]` : text
}

/** A tool result as a snippet sees it: MCP-style content becomes its parsed text, an error a thrown Error. */
export async function unwrapToolResult(value: unknown): Promise<unknown> {
  let v: any = value
  if (v && typeof v === "object" && typeof v[Symbol.asyncIterator] === "function") {
    let last: unknown = null
    for await (const part of v) last = part
    v = last
  }
  if (v && typeof v === "object" && Array.isArray(v.content)) {
    const parts = v.content as Array<{ type?: string; text?: string }>
    const text = parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n")
    let parsed: unknown = text
    try { parsed = JSON.parse(text) } catch { /* plain text */ }
    if (v.isError) throw new Error(typeof parsed === "string" ? parsed : JSON.stringify(parsed))
    const other = parts.length - parts.filter((p) => p?.type === "text").length
    return other ? { value: parsed, omitted: `${other} non-text part(s) (images, files): call that tool directly to see them` } : parsed
  }
  return v
}

async function validated(tool: any, args: unknown): Promise<unknown> {
  if (!tool?.inputSchema) return args
  const schema = asSchema(tool.inputSchema)
  if (!schema.validate) return args
  const result = await schema.validate(args)
  if (result.success) return result.value
  throw new Error(`invalid arguments: ${result.error?.message ?? "schema mismatch"}`)
}

export async function runCode(options: {
  code: string
  tools: () => Record<string, any>
  cwd?: string | null
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<CodeRunResult> {
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS)
  const calls: CodeCall[] = []
  const env = withAgentToolsPath(buildSafeEnv(sanitizeEnv(process.env) ?? {}))
  const child = spawn(process.execPath, ["-e", RUNNER], {
    cwd: options.cwd || tmpdir(),
    env: { ...env, ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "--max-old-space-size=512" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  })
  const callAbort = new AbortController()
  let stderr = ""
  child.stderr?.on("data", (chunk: Buffer) => { if (stderr.length < 8_000) stderr += chunk.toString("utf8") })
  child.stdout?.on("data", () => { /* console is captured in the child; stray writes are dropped */ })

  return await new Promise<CodeRunResult>((resolve) => {
    let settled = false
    const finish = (result: CodeRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
      callAbort.abort()
      try { child.kill("SIGKILL") } catch { /* gone */ }
      resolve(result)
    }
    const timer = setTimeout(() => finish({ ok: false, timedOut: true, error: `stopped after ${Math.round(timeoutMs / 1000)} s`, calls }), timeoutMs)
    const onAbort = () => finish({ ok: false, error: "interrupted", calls })
    if (options.signal?.aborted) { onAbort(); return }
    options.signal?.addEventListener("abort", onAbort, { once: true })

    const reply = (id: number, ok: boolean, payload: unknown) => {
      if (settled || !child.connected) return
      try {
        child.send(ok ? { t: "result", id, ok: true, value: payload ?? null } : { t: "result", id, ok: false, error: String(payload) })
      } catch { /* the child is gone */ }
    }

    child.on("message", async (message: any) => {
      if (!message || typeof message !== "object") return
      if (message.t === "ready") { child.send({ t: "run", code: options.code }); return }
      if (message.t === "done") {
        const logs = Array.isArray(message.logs) && message.logs.length ? clip(message.logs.join("\n"), MAX_LOG_CHARS) : undefined
        finish(message.ok
          ? { ok: true, result: message.value, ...(logs ? { logs } : {}), calls }
          : { ok: false, error: String(message.error), ...(logs ? { logs } : {}), calls })
        return
      }
      if (message.t !== "call") return
      const id = Number(message.id)
      const name = String(message.tool)
      if (calls.length >= MAX_CALLS) { reply(id, false, `call limit reached (${MAX_CALLS} per snippet)`); return }
      const registry = options.tools()
      const tool = NOT_FROM_CODE.has(name) ? undefined : registry[name]
      if (!tool?.execute) {
        const known = Object.keys(registry).filter((n) => !NOT_FROM_CODE.has(n) && registry[n]?.execute)
        reply(id, false, `no tool "${name}" in code; available: ${known.join(", ")}`)
        return
      }
      const started = Date.now()
      try {
        const args = await validated(tool, message.args)
        const value = await unwrapToolResult(await tool.execute(args, { toolCallId: `code-${id}`, messages: [], abortSignal: callAbort.signal }))
        calls.push({ tool: name, ok: true, ms: Date.now() - started })
        reply(id, true, value)
      } catch (error) {
        calls.push({ tool: name, ok: false, ms: Date.now() - started })
        reply(id, false, error instanceof Error ? error.message : String(error))
      }
    })
    child.on("error", (error) => finish({ ok: false, error: `could not start: ${error.message}`, calls }))
    child.on("exit", (code, signal) => finish({ ok: false, error: `the snippet process ended (${signal ?? code})${stderr ? `: ${stderr.slice(0, 2000)}` : ""}`, calls }))
  })
}

/** `name({ a: string, b?: number })` from a tool's JSON schema; just `name(args)` when the schema is not at hand. */
export function toolSignature(name: string, tool: any): string {
  let props: Record<string, any> | undefined
  let required = new Set<string>()
  try {
    const json: any = tool?.inputSchema ? asSchema(tool.inputSchema).jsonSchema : null
    if (json && typeof json.then !== "function" && json.properties) {
      props = json.properties
      required = new Set(Array.isArray(json.required) ? json.required : [])
    }
  } catch { /* no schema */ }
  if (!props) return `${name}(args)`
  const typeOf = (p: any): string => {
    if (Array.isArray(p?.enum)) return p.enum.slice(0, 8).map((v: unknown) => JSON.stringify(v)).join("|") + (p.enum.length > 8 ? "|…" : "")
    if (Array.isArray(p?.anyOf)) return p.anyOf.map(typeOf).join("|")
    if (p?.type === "array") return `${typeOf(p.items)}[]`
    return Array.isArray(p?.type) ? p.type.join("|") : (p?.type ?? "any")
  }
  const fields = Object.entries(props).map(([key, p]) => `${key}${required.has(key) ? "" : "?"}: ${typeOf(p)}`)
  const sig = `${name}({ ${fields.join(", ")} })`
  return sig.length > 320 ? `${sig.slice(0, 317)}…` : sig
}

function firstSentence(text: unknown): string {
  const s = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : ""
  const cut = s.search(/[.!?](\s|$)/)
  const one = cut > 0 ? s.slice(0, cut + 1) : s
  return one.length > 140 ? `${one.slice(0, 137)}…` : one
}

export function codeToolDescription(tools: Record<string, any>): string {
  const lines: string[] = []
  let size = 0
  for (const [name, tool] of Object.entries(tools)) {
    if (NOT_FROM_CODE.has(name) || !tool?.execute) continue
    const line = `- ${toolSignature(name, tool)}${tool.description ? ` — ${firstSentence(tool.description)}` : ""}`
    if (size + line.length > 9_000) { lines.push(`- … ${Object.keys(tools).length - lines.length} more: call any by name; a wrong name lists them all`); break }
    lines.push(line); size += line.length
  }
  return [
    "Code Mode: run one JavaScript snippet (an async function body) that calls your other tools and returns only what you need.",
    "Use it for several calls in a row, loops over many items, or big outputs you only need a part of: one `code` call instead of many tool calls.",
    "Call a tool with `await tools.<name>({ ...args })`; it resolves to the tool's result (JSON-parsed when it is JSON) and throws on a tool error. Run independent calls with Promise.all.",
    "`return` the answer (keep it small: filter, count, summarise); console.log lines come back as logs. No require, no imports; the snippet has your shell's rights and a time limit.",
    "For a single simple call, or one whose images/files the owner should see, call that tool directly instead.",
    lines.length ? `Tools available in code:\n${lines.join("\n")}` : "",
  ].filter(Boolean).join("\n")
}

const codeInputShape = {
  code: z.string().min(1).max(100_000).describe("Body of an async function. Use `await tools.<name>({...})` and `return` the result."),
  timeoutSeconds: z.number().int().min(1).max(1800).optional().describe("Time limit, default 300."),
}

export function formatCodeResult(result: CodeRunResult): string {
  const counts = new Map<string, number>()
  for (const call of result.calls) counts.set(call.tool, (counts.get(call.tool) ?? 0) + 1)
  const failed = result.calls.filter((c) => !c.ok).length
  const body: Record<string, unknown> = {
    ok: result.ok,
    ...(result.ok ? { result: result.result } : { error: result.error }),
    ...(result.logs ? { logs: result.logs } : {}),
    calls: Object.fromEntries(counts),
    ...(failed ? { failedCalls: failed } : {}),
  }
  let text: string
  try { text = JSON.stringify(body, null, 1) } catch { text = String(body.result ?? body.error) }
  return clip(text, MAX_OUTPUT_CHARS)
}

export interface CodeToolOptions {
  /** The turn's folder: the snippet process starts there. */
  cwd?: string | null
  /** The turn's abort signal, when the engine does not pass one per call. */
  signal?: AbortSignal
}

/**
 * The `code` tool over a tool record. `tools` is read at call time, so the
 * record may still change (guards, hooks and wrappers added later apply).
 */
export function createCodeTool(tools: () => Record<string, any>, options: CodeToolOptions = {}) {
  return aiTool({
    description: codeToolDescription(tools()),
    inputSchema: z.object(codeInputShape),
    execute: async (args: { code: string; timeoutSeconds?: number }, callOptions?: { abortSignal?: AbortSignal }) => {
      const result = await runCode({
        code: args.code,
        tools,
        cwd: options.cwd,
        timeoutMs: args.timeoutSeconds ? args.timeoutSeconds * 1000 : undefined,
        signal: callOptions?.abortSignal ?? options.signal,
      })
      return { content: [{ type: "text" as const, text: formatCodeResult(result) }], ...(result.ok ? {} : { isError: true as const }) }
    },
  })
}

/** Adds `code` to a record of AI SDK tools (in place) and returns it. Skipped when nothing could be called from code. */
export function withCodeTool<T extends Record<string, any>>(tools: T, options: CodeToolOptions = {}): T {
  const callable = Object.keys(tools).filter((name) => !NOT_FROM_CODE.has(name) && tools[name]?.execute)
  if (!callable.length) return tools
  ;(tools as Record<string, any>)[CODE_TOOL_NAME] = createCodeTool(() => tools, options)
  return tools
}

export { codeInputShape }
