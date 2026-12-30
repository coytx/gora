/**
 * The model API: `GET /v1/models` and `POST /v1/chat/completions` in OpenAI's format, answered by the agents and
 * connections of this Gora (`./model-api-engines.ts`). The bearer key (`./model-api-keys.ts`) names the models it may
 * use and a daily limit, and opens nothing else: no files, commands, chats or procedures.
 *
 * Text in, text out. Unknown fields are ignored, as OpenAI-compatible servers do; what would change the meaning of the
 * answer (tools, images, several choices) is refused with a 400. `response_format` is asked for in the prompt and the
 * answer is checked to be JSON (not against the schema). `models: [...]` lists further models to try in order.
 * Prompts and answers are never logged.
 */
import { randomUUID } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { z } from "zod"
import type { KvSqlite } from "../main/lib/db/kv"
import type { AgentTokenRecord } from "./agent-tokens"
import { parseBearerToken } from "./auth"
import { isReasoningLevel, listApiModels, modelApiEngines, splitModelId, type ModelApiAnswer, type ModelApiEngines, type ModelApiRun } from "./model-api-engines"
import { MODEL_API_SCOPE, readModelApiSlots, readModelKey, takeModelRequest, type ModelApiSlotLimits } from "./model-api-keys"

export const MODEL_API_MODELS_PATH = "/v1/models"
export const MODEL_API_CHAT_PATH = "/v1/chat/completions"
export const isModelApiPath = (pathname: string) => pathname === MODEL_API_MODELS_PATH || pathname === MODEL_API_CHAT_PATH

const MAX_BODY_BYTES = 2 * 1024 * 1024
const TIMEOUT_MS = 280_000
const KEEP_ALIVE_MS = 15_000

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfter?: number) { super(message) }
  get body() {
    const type = this.status === 401 ? "authentication_error" : this.status === 429 ? "rate_limit_error" : this.status >= 500 ? "server_error" : "invalid_request_error"
    return { error: { message: this.message, type, param: null, code: this.code } }
  }
}

const textPart = z.object({ type: z.literal("text"), text: z.string() })
const message = z.object({
  role: z.enum(["system", "developer", "user", "assistant"]),
  content: z.union([z.string(), z.array(textPart).min(1)]).nullable(),
})
const chatInput = z.object({
  model: z.string().min(1).max(300),
  models: z.array(z.string().min(1).max(300)).max(5).optional(),
  messages: z.array(message).min(1).max(200),
  stream: z.boolean().nullish(),
  stream_options: z.object({ include_usage: z.boolean().nullish() }).nullish(),
  n: z.number().nullish(),
  tools: z.array(z.unknown()).nullish(),
  temperature: z.number().min(0).max(2).nullish(),
  max_tokens: z.number().int().positive().nullish(),
  max_completion_tokens: z.number().int().positive().nullish(),
  reasoning_effort: z.string().nullish(),
  reasoning: z.object({ enabled: z.boolean().nullish(), effort: z.string().nullish() }).nullish(),
  response_format: z.object({ type: z.enum(["text", "json_object", "json_schema"]), json_schema: z.object({ schema: z.unknown() }).nullish() }).nullish(),
})
type ChatInput = z.infer<typeof chatInput>

const textOf = (content: z.infer<typeof message>["content"]) => (typeof content === "string" ? content : (content ?? []).map((part) => part.text).join("\n"))

/** System messages become the instructions; one user message goes as it is, a longer talk as a labelled transcript. */
export function promptOf(input: Pick<ChatInput, "messages" | "response_format">): { system: string; prompt: string; json: boolean } {
  const isSystem = (role: string) => role === "system" || role === "developer"
  const system = input.messages.filter((m) => isSystem(m.role)).map((m) => textOf(m.content))
  const talk = input.messages.filter((m) => !isSystem(m.role))
  if (!talk.some((m) => m.role === "user" && textOf(m.content).trim())) throw new ApiError(400, "invalid_messages", "messages must hold a user message")
  const prompt = talk.length === 1
    ? textOf(talk[0]!.content)
    : `${talk.map((m) => `${m.role === "user" ? "User" : "Assistant"}:\n${textOf(m.content)}`).join("\n\n")}\n\nWrite the assistant's next message.`
  const format = input.response_format
  const json = format?.type === "json_object" || format?.type === "json_schema"
  if (json) system.push("Answer with one valid JSON value and nothing else: no code fences, no comments, no text around it.")
  if (format?.type === "json_schema" && format.json_schema?.schema) system.push(`The JSON must match this JSON Schema exactly:\n${JSON.stringify(format.json_schema.schema)}`)
  return { system: system.join("\n\n"), prompt, json }
}

const parses = (text: string): boolean => { try { JSON.parse(text); return true } catch { return false } }

/** The JSON of an answer, without a code fence or a sentence around it; null = no JSON object or list in it. */
export function jsonOf(text: string): string | null {
  const bare = text.trim().replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```$/, "").trim()
  if (parses(bare)) return bare
  // "Here is the JSON: {…} I hope it helps": from the first bracket to the last one of its kind.
  const start = bare.search(/[[{]/)
  if (start < 0) return null
  const end = bare.lastIndexOf(bare[start] === "{" ? "}" : "]")
  const inner = end > start ? bare.slice(start, end + 1) : ""
  return inner && parses(inner) ? inner : null
}

/** Why an answer is not JSON, for the server's log: the parser's words and the length, one line. */
const jsonFault = (text: string): string => {
  try { JSON.parse(text.trim()); return "" } catch (error) { return `${(error as Error).message.replace(/\s+/g, " ").slice(0, 160)} (${text.length} characters)` }
}

function levelOf(input: ChatInput) {
  const asked = input.reasoning_effort ?? input.reasoning?.effort
  if (isReasoningLevel(asked)) return asked
  return input.reasoning?.enabled === false ? "low" as const : null
}

const PATHS = /(?:\/[\w.@-]+){2,}/g
/** A provider's reason for the server's log: one line, no paths. The caller gets a fixed text: a reason may name accounts and hosts. */
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").replace(PATHS, "…").slice(0, 300)
const LIMIT = /usage limit|limit reached|hit your .{0,30}limit|rate.?limit|quota|too many requests|\b429\b/i

/** Runs at most `running` jobs at once, first come first served. The limits are asked every time: a change needs no restart. */
export class Slots {
  private active = 0
  private readonly queue: Array<() => void> = []
  constructor(private readonly limits: () => ModelApiSlotLimits) {}
  get full(): boolean {
    const { running, waiting } = this.limits()
    return this.active >= running && this.queue.length >= waiting
  }
  private fill(): void {
    const { running } = this.limits()
    while (this.active < running && this.queue.length > 0) { this.active++; this.queue.shift()!() }
  }
  async take(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const turn = () => { signal.removeEventListener("abort", left); resolve() }
      const left = () => { this.queue.splice(this.queue.indexOf(turn), 1); reject(new Error("the caller left")) }
      signal.addEventListener("abort", left, { once: true })
      this.queue.push(turn)
      this.fill()
    })
    let released = false
    return () => { if (released) return; released = true; this.active--; this.fill() }
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(Buffer.byteLength(payload)), "Cache-Control": "no-store", ...headers })
  res.end(payload)
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw new ApiError(413, "request_too_large", `The request is larger than ${MAX_BODY_BYTES} bytes`)
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString("utf8")
}

export interface ModelApiOptions {
  tokens: { authenticate(token: string): AgentTokenRecord | null }
  engines?: ModelApiEngines
  sqlite?: KvSqlite
  slots?: Slots
  timeoutMs?: number
  log?: (line: string) => void
}

export function createModelApiHandler(options: ModelApiOptions) {
  const engines = options.engines ?? modelApiEngines
  const slots = options.slots ?? new Slots(() => readModelApiSlots(options.sqlite))
  const log = options.log ?? console.log

  function authorize(req: IncomingMessage) {
    const token = parseBearerToken(req.headers.authorization)
    const record = token ? options.tokens.authenticate(token) : null
    const limits = record?.scopes.some((scope) => scope === MODEL_API_SCOPE) ? readModelKey(record.id, options.sqlite) : null
    if (!record || !limits) throw new ApiError(401, "invalid_api_key", "Unknown, expired or revoked API key")
    return { record, limits }
  }

  /** Tries the models in order; the last one's failure is the answer. */
  async function answer(models: string[], input: Omit<ModelApiRun, "provider" | "model" | "timeoutMs">, json: boolean, deadline: number): Promise<ModelApiAnswer & { model: string }> {
    const known = listApiModels(await engines.catalog())
    let failure: ApiError | null = null
    for (const id of models) {
      const entry = known.find((model) => model.id === id)
      if (!entry) { failure = new ApiError(404, "model_not_found", `Model ${id} is not offered by this server`); continue }
      if (!entry.available) { failure = new ApiError(503, "model_unavailable", `Model ${id} is not connected right now`); continue }
      const left = deadline - Date.now()
      if (left < 1000) break
      try {
        const result = await engines.run({ ...input, ...splitModelId(id)!, timeoutMs: left })
        const text = json ? jsonOf(result.text) : result.text
        if (text === null) { log(`[model-api] ${id} gave no JSON: ${jsonFault(result.text)}`); failure = new ApiError(502, "invalid_json_output", `Model ${id} did not answer with JSON`); continue }
        return { ...result, text, model: id }
      } catch (error) {
        if (input.signal.aborted) throw error
        const reason = reasonOf(error)
        log(`[model-api] ${id} failed: ${reason}`)
        failure = LIMIT.test(reason) ? new ApiError(429, "model_limit_reached", `The provider's limit for ${id} is reached`, 600) : new ApiError(502, "model_failed", `${id} did not answer`)
      }
    }
    throw failure ?? new ApiError(504, "timeout", "The models did not answer in time")
  }

  async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { record, limits } = authorize(req)
    let body: unknown
    try { body = JSON.parse(await readBody(req)) } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError(400, "invalid_json", "The body is not valid JSON")
    }
    const parsed = chatInput.safeParse(body)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!
      throw new ApiError(400, "invalid_request", `${issue.path.join(".") || "body"}: ${issue.message}`)
    }
    const input = parsed.data
    if (input.tools?.length) throw new ApiError(400, "tools_not_supported", "This API answers with text only; tools are not supported")
    if (input.n && input.n !== 1) throw new ApiError(400, "n_not_supported", "Only n = 1 is supported")
    const models = [...new Set([input.model, ...(input.models ?? [])])]
    const denied = models.find((id) => !limits.models.includes(id))
    if (denied) throw new ApiError(403, "model_not_allowed", `This key may not use ${denied}`)
    const { system, prompt, json } = promptOf(input)
    // Before the counter: a refused request costs nothing, and a stream can still answer with a real status.
    if (slots.full) throw new ApiError(429, "server_busy", "Too many requests are waiting; try again later", 30)
    if (!takeModelRequest(record.id, options.sqlite)) throw new ApiError(429, "daily_limit_reached", `This key's limit of ${limits.dailyLimit} requests a day is spent`, 3600)

    const gone = new AbortController()
    res.on("close", () => { if (!res.writableFinished) gone.abort() })
    if (res.destroyed) gone.abort()
    const started = Date.now()
    const limitMs = options.timeoutMs ?? TIMEOUT_MS
    const late = AbortSignal.timeout(limitMs)
    const stop = AbortSignal.any([gone.signal, late])
    const id = `chatcmpl-${randomUUID()}`
    const created = Math.floor(started / 1000)
    let beat: NodeJS.Timeout | null = null
    const event = (data: unknown) => res.write(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`)
    if (input.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" })
      res.write(": waiting\n\n")
      beat = setInterval(() => res.write(": waiting\n\n"), KEEP_ALIVE_MS)
    }
    let release: (() => void) | null = null
    try {
      release = await slots.take(stop)
      const result = await answer(models, {
        system, prompt, level: levelOf(input), signal: stop,
        ...(typeof input.temperature === "number" ? { temperature: input.temperature } : {}),
        ...(input.max_completion_tokens ?? input.max_tokens ? { maxOutputTokens: (input.max_completion_tokens ?? input.max_tokens)! } : {}),
      }, json, started + limitMs)
      log(`[model-api] ${record.name}: ${result.model} answered in ${Date.now() - started} ms`)
      const usage = result.usage && {
        prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens, total_tokens: result.usage.promptTokens + result.usage.completionTokens,
      }
      if (input.stream) {
        const chunk = (delta: unknown, finish: string | null) => ({ id, object: "chat.completion.chunk", created, model: result.model, choices: [{ index: 0, delta, finish_reason: finish }] })
        event(chunk({ role: "assistant", content: result.text }, null))
        event(chunk({}, "stop"))
        if (usage && input.stream_options?.include_usage) event({ ...chunk({}, null), choices: [], usage })
        event("[DONE]")
        res.end()
        return
      }
      sendJson(res, 200, {
        id, object: "chat.completion", created, model: result.model,
        choices: [{ index: 0, message: { role: "assistant", content: result.text, refusal: null }, logprobs: null, finish_reason: "stop" }],
        ...(usage ? { usage } : {}),
      })
    } catch (error) {
      if (gone.signal.aborted) return
      const failure = error instanceof ApiError ? error : late.aborted ? new ApiError(504, "timeout", "The model did not answer in time") : new ApiError(500, "internal_error", "The request failed")
      log(`[model-api] ${record.name}: ${failure.status} ${failure.code} after ${Date.now() - started} ms`)
      // The status of a stream is already sent: its error is an event, as OpenAI does.
      if (input.stream) { event(failure.body); res.end() } else throw failure
    } finally {
      if (beat) clearInterval(beat)
      release?.()
    }
  }

  async function models(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { limits } = authorize(req)
    const known = listApiModels(await engines.catalog()).filter((model) => model.available && limits.models.includes(model.id))
    sendJson(res, 200, { object: "list", data: known.map((model) => ({ id: model.id, object: "model", created: 0, owned_by: splitModelId(model.id)!.provider })) })
  }

  return async (req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> => {
    const method = pathname === MODEL_API_MODELS_PATH ? "GET" : "POST"
    try {
      if (req.method !== method) { sendJson(res, 405, new ApiError(405, "method_not_allowed", `Use ${method}`).body, { Allow: method }); return }
      await (pathname === MODEL_API_MODELS_PATH ? models(req, res) : chat(req, res))
    } catch (error) {
      if (res.headersSent) { res.end(); return }
      const failure = error instanceof ApiError ? error : new ApiError(500, "internal_error", "The request failed")
      if (!(error instanceof ApiError)) log(`[model-api] ${pathname}: ${reasonOf(error)}`)
      sendJson(res, failure.status, failure.body, {
        ...(failure.retryAfter ? { "Retry-After": String(failure.retryAfter) } : {}),
        ...(failure.status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
        ...(failure.status === 413 ? { Connection: "close" } : {}),
      })
    }
  }
}
