/**
 * What one model can do as an agent, found by asking it once and kept per connection + model.
 *
 * The probe (three small requests at most, run before the first agent turn on a model):
 *  1. `/props` (llama.cpp) or `/models` (everyone else): the context window, the number of slots, vision.
 *  2. A request with one tool and `tool_choice: auto`: a `tool_calls` answer means `native`.
 *  3. If not: the same ask with the tool described in the prompt, no tools on the wire. A call the text parser
 *     reads means `text`; else on llama.cpp a JSON-schema constrained answer that parses means `constrained`.
 *     Nothing worked: `none`, the model is «только чат» and Task never routes work to it.
 * A request that failed for a network reason or a refusal of the key says nothing about the model: nothing is stored.
 *
 * From the profile (and the model's name) the turn decides on the trimmed tool set and the short prompt («lean»):
 * a model that does not call tools natively, one with a small window, and a local model that is small or heavily
 * quantized get the core tools only. `GORA_API_AGENT_LEAN=1|0` forces it.
 */
import { kv, type KvSqlite } from "../db/kv"
import { isDemoMode } from "../demo"
import { localFetch } from "../openai-compatible/local-fetch"
import { boundedJson } from "../openai-compatible/config"
import { isLocalBaseUrl, contextSizeOfModelEntry } from "../openai-compatible/context-size"
import { parseTextToolCalls } from "./text-tool-calls"
import { envelopeSchema, toolsPromptBlock } from "./prompted-tools"
import { withSlotQueue } from "./slot-queue"

export type ToolMode = "native" | "text" | "constrained" | "none"

export interface CapabilityProfile {
  v: 1
  baseUrl: string
  toolMode: ToolMode
  /** The server answers `response_format: json_schema` with JSON that fits (measured), or null when it was not measured. */
  jsonMode: boolean | null
  /** llama.cpp: the server builds a grammar from a JSON schema. */
  grammar: boolean
  contextSize: number | null
  /** Parallel requests the server takes (llama.cpp `total_slots`); null when it does not say. */
  slots: number | null
  vision: boolean | null
  local: boolean
  probedAt: number
}

const PROFILE_TTL_MS = 7 * 24 * 3_600_000
const PROBE_TOOL = {
  type: "function" as const,
  function: {
    name: "probe_echo",
    description: "Echoes a word back.",
    parameters: { type: "object", properties: { word: { type: "string", description: "The word to echo." } }, required: ["word"] },
  },
}
// i18n-ignore: probe prompt
const PROBE_ASK = 'Call the tool probe_echo with the word "ping". Reply with the tool call only.'

const memory = new Map<string, CapabilityProfile>()
const inflight = new Map<string, Promise<CapabilityProfile | null>>()
/** A probe that found nothing out (server down, key refused, no verdict) is not repeated for this long: every turn would otherwise pay it again. */
const NO_VERDICT_MS = 5 * 60_000
const noVerdictUntil = new Map<string, number>()
const keyOf = (providerId: string, model: string) => `apiagent:profile:${providerId}:${model}`

export function resetProfileCacheForTests(): void { memory.clear(); inflight.clear(); noVerdictUntil.clear() }

function stored(key: string, sqlite?: KvSqlite): CapabilityProfile | null {
  try { return kv.getJson<CapabilityProfile>(key, sqlite) } catch { return null }
}

/** The profile kept for this connection and model, when it is fresh and the connection still points at the same server. */
export function cachedProfile(providerId: string, model: string, baseUrl: string, now = Date.now(), sqlite?: KvSqlite): CapabilityProfile | null {
  const key = keyOf(providerId, model)
  const hit = memory.get(key) ?? stored(key, sqlite)
  if (!hit || hit.v !== 1 || hit.baseUrl !== baseUrl || now - hit.probedAt > PROFILE_TTL_MS) return null
  memory.set(key, hit)
  return hit
}

/** Forget a profile (the owner changed the server or the model file): the next turn probes again. */
export function forgetProfile(providerId: string, model: string, sqlite?: KvSqlite): void {
  const key = keyOf(providerId, model)
  memory.delete(key)
  noVerdictUntil.delete(key)
  try { kv.remove(key, sqlite) } catch { /* no profile database open */ }
}

/**
 * What the probe found for each model of a connection, as the sub-agent catalog's tool-call facts: a model that neither
 * calls tools nor writes calls the loop can read is `fails` (no helper work is routed to it), one that does is `works`.
 */
export function probedToolCalls(providerId: string, sqlite?: KvSqlite): Map<string, "works" | "fails"> | null {
  const prefix = keyOf(providerId, "")
  const out = new Map<string, "works" | "fails">()
  try {
    for (const entry of kv.listPrefix(prefix, {}, sqlite)) {
      let parsed: CapabilityProfile | null = null
      try { parsed = entry.value ? JSON.parse(entry.value) as CapabilityProfile : null } catch { parsed = null }
      if (!parsed || parsed.v !== 1) continue
      out.set(entry.key.slice(prefix.length), parsed.toolMode === "none" ? "fails" : "works")
    }
  } catch { return null }
  return out.size ? out : null
}

function save(providerId: string, model: string, profile: CapabilityProfile, sqlite?: KvSqlite): void {
  const key = keyOf(providerId, model)
  memory.set(key, profile)
  try { kv.setJson(key, profile, sqlite) } catch { /* kept in memory only */ }
}

interface ProbeDeps {
  fetcher?: typeof fetch
  now?: () => number
  timeoutMs?: number
  sqlite?: KvSqlite
  signal?: AbortSignal
}

interface Endpoint { baseUrl: string; apiKey?: string }

const headers = (endpoint: Endpoint) => ({ "Content-Type": "application/json", Accept: "application/json", ...(endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {}) })

/** Window, slots and vision from `/props` (llama.cpp) or the model list (others). */
export async function readServerFacts(endpoint: Endpoint, model: string, fetcher: typeof fetch, timeoutMs = 4000, signal?: AbortSignal): Promise<{ llamaCpp: boolean; contextSize: number | null; slots: number | null; vision: boolean | null }> {
  const facts = { llamaCpp: false, contextSize: null as number | null, slots: null as number | null, vision: null as boolean | null }
  const timeout = () => AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
  try {
    const origin = new URL(endpoint.baseUrl).origin
    const response = await fetcher(`${origin}/props`, { headers: headers(endpoint), redirect: "error", signal: timeout() })
    if (response.ok) {
      const props = await boundedJson(response) as any
      const n = Number(props?.default_generation_settings?.n_ctx ?? props?.n_ctx)
      // `default_generation_settings` and a build number are what llama-server sends; other servers have no /props.
      facts.llamaCpp = Boolean(props?.default_generation_settings || props?.build_info || typeof props?.total_slots === "number")
      if (Number.isFinite(n) && n >= 512) facts.contextSize = Math.floor(n)
      const slots = Number(props?.total_slots)
      if (Number.isFinite(slots) && slots >= 1) facts.slots = Math.floor(slots)
      if (props?.modalities && typeof props.modalities.vision === "boolean") facts.vision = props.modalities.vision
    } else await response.body?.cancel().catch(() => {})
  } catch { /* not llama.cpp, or not reachable: the list below may still answer */ }
  if (facts.contextSize === null) {
    try {
      const response = await fetcher(`${endpoint.baseUrl.replace(/\/+$/, "")}/models`, { headers: headers(endpoint), redirect: "error", signal: timeout() })
      if (response.ok) {
        const payload = await boundedJson(response) as any
        const list: any[] = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : []
        const entry = list.find((item) => item?.id === model)
        facts.contextSize = contextSizeOfModelEntry(entry)
        const modalities: unknown = entry?.architecture?.input_modalities
        if (Array.isArray(modalities)) facts.vision = modalities.includes("image")
      } else await response.body?.cancel().catch(() => {})
    } catch { /* unknown */ }
  }
  return facts
}

type Attempt = { kind: "answer"; message: any; status: number; finish: string | null } | { kind: "refused"; status: number; text: string } | { kind: "unreachable"; error: string }

async function ask(endpoint: Endpoint, body: Record<string, unknown>, fetcher: typeof fetch, timeoutMs: number, signal?: AbortSignal): Promise<Attempt> {
  try {
    const response = await fetcher(`${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST", headers: headers(endpoint), body: JSON.stringify({ stream: false, temperature: 0, max_tokens: 400, ...body }), redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
    })
    if (!response.ok) return { kind: "refused", status: response.status, text: (await response.text().catch(() => "")).slice(0, 600) }
    const payload = await boundedJson(response) as any
    return { kind: "answer", status: response.status, message: payload?.choices?.[0]?.message ?? {}, finish: payload?.choices?.[0]?.finish_reason ?? null }
  } catch (error) {
    return { kind: "unreachable", error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * An answer that says nothing about the model: it ran into the token limit (a thinking model spends the budget on hidden
 * reasoning) or came back empty. «No tools» is never decided from such an answer.
 */
function inconclusive(attempt: Attempt): boolean {
  if (attempt.kind !== "answer") return false
  const message = attempt.message ?? {}
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) return false
  return attempt.finish === "length" || String(message.content ?? "").trim() === ""
}

/** An answer with a `tool_calls` entry that names the probe tool and carries its argument. */
function nativeCallOf(message: any): boolean {
  const call = message?.tool_calls?.[0]
  if (call?.function?.name !== "probe_echo") return false
  try { return typeof JSON.parse(call.function.arguments || "{}").word === "string" } catch { return false }
}

/** A refusal that says the endpoint does not take tools at all (the model is asked again in text). */
const NO_TOOLS = /tools?\b[^"]{0,80}(not supported|unsupported|does not support|invalid)|does not support tool|function calling/i

export async function probeCapabilities(providerId: string, endpoint: Endpoint, model: string, deps: ProbeDeps = {}): Promise<CapabilityProfile | null> {
  if (isDemoMode()) return null
  const now = deps.now ?? Date.now
  const local = isLocalBaseUrl(endpoint.baseUrl)
  const plain = deps.fetcher ?? (local ? localFetch : fetch)
  const timeoutMs = deps.timeoutMs ?? (local ? 180_000 : 45_000)
  const facts = await readServerFacts(endpoint, model, plain, 4000, deps.signal)
  // A server with one slot is asked in its turn, like the chat's own requests, not ahead of or between them.
  let fetcher = plain
  if (local && facts.slots) { try { fetcher = withSlotQueue(plain, { key: new URL(endpoint.baseUrl).origin, slots: facts.slots }) } catch { /* no origin: not queued */ } }
  // A thinking template would spend the probe's budget on thoughts; a hosted thinking model gets room for them.
  const quiet = local ? { chat_template_kwargs: { enable_thinking: false } } : { max_tokens: 2000 }
  const base = { model, ...quiet }
  const profile: CapabilityProfile = { v: 1, baseUrl: endpoint.baseUrl, toolMode: "none", jsonMode: null, grammar: facts.llamaCpp, contextSize: facts.contextSize, slots: facts.slots, vision: facts.vision, local, probedAt: now() }

  // 2. Native tool calls.
  const native = await ask(endpoint, { ...base, messages: [{ role: "user", content: PROBE_ASK }], tools: [PROBE_TOOL], tool_choice: "auto" }, fetcher, timeoutMs, deps.signal)
  if (native.kind === "unreachable") return null
  if (native.kind === "refused" && (native.status === 401 || native.status === 403 || native.status === 404 || native.status === 429 || native.status >= 500)) return null
  if (native.kind === "answer" && nativeCallOf(native.message)) {
    profile.toolMode = "native"
    save(providerId, model, profile, deps.sqlite)
    return profile
  }
  // A server that takes tools but gets the model to print the call as text: the text is a call too (the loop then reads it).
  const printed = native.kind === "answer" ? parseTextToolCalls(String(native.message?.content ?? ""), ["probe_echo"], { loose: true }) : null
  if (native.kind === "refused" && native.status !== 400 && native.status !== 422) return null
  if (native.kind === "refused" && !NO_TOOLS.test(native.text) && native.status === 400 && /api key|auth|quota|rate/i.test(native.text)) return null

  // 3a. The tool described in the prompt, no tools on the wire.
  const described = toolsPromptBlock([{ type: "function", name: "probe_echo", description: PROBE_TOOL.function.description, inputSchema: PROBE_TOOL.function.parameters }], "text")
  const text = await ask(endpoint, { ...base, messages: [{ role: "system", content: described }, { role: "user", content: PROBE_ASK }] }, fetcher, timeoutMs, deps.signal)
  if (text.kind === "unreachable") return null
  // The verdict «no tools» needs a request the server did answer: a refusal of a parameter (an o-series model rejecting max_tokens or temperature) says nothing about tools.
  if (text.kind !== "answer") return null
  const textCalls = text.kind === "answer" ? parseTextToolCalls(String(text.message?.content ?? ""), ["probe_echo"], { loose: true }) : null
  if ((textCalls && textCalls.calls.some((call) => typeof call.input.word === "string")) || (printed && printed.calls.length)) {
    profile.toolMode = "text"
    // The server may still do JSON mode: say so when it is llama.cpp (measured below only on need).
    save(providerId, model, profile, deps.sqlite)
    return profile
  }
  // No call anywhere and an answer that ran out of tokens or was empty (either request): no verdict, not «only chat».
  if (inconclusive(text) || inconclusive(native)) return null
  // 3b. llama.cpp: a grammar from a JSON schema.
  if (facts.llamaCpp) {
    const schema = envelopeSchema([{ type: "function", name: "probe_echo", inputSchema: PROBE_TOOL.function.parameters }])
    const constrained = await ask(endpoint, {
      ...base,
      messages: [{ role: "system", content: toolsPromptBlock([{ type: "function", name: "probe_echo", description: PROBE_TOOL.function.description, inputSchema: PROBE_TOOL.function.parameters }], "constrained") }, { role: "user", content: PROBE_ASK }],
      response_format: { type: "json_schema", json_schema: { name: "agent_step", strict: true, schema } },
    }, fetcher, timeoutMs, deps.signal)
    if (constrained.kind === "unreachable") return null
    if (constrained.kind === "answer") {
      const parsed = parseTextToolCalls(String(constrained.message?.content ?? ""), ["probe_echo"], { envelope: true })
      profile.jsonMode = (() => { try { JSON.parse(String(constrained.message?.content ?? "")); return true } catch { return false } })()
      if (parsed.calls.some((call) => typeof call.input.word === "string")) profile.toolMode = "constrained"
    } else profile.jsonMode = false
  }
  save(providerId, model, profile, deps.sqlite)
  return profile
}

/** The profile of a model: the kept one, else the probe (once at a time per model). null: unknown, nothing stored. */
export async function resolveCapabilities(providerId: string, endpoint: Endpoint, model: string, deps: ProbeDeps = {}): Promise<CapabilityProfile | null> {
  const now = (deps.now ?? Date.now)()
  const known = cachedProfile(providerId, model, endpoint.baseUrl, now, deps.sqlite)
  if (known) return known
  const key = keyOf(providerId, model)
  const running = inflight.get(key)
  if (running) return running
  if ((noVerdictUntil.get(key) ?? 0) > now) return null
  const job = probeCapabilities(providerId, endpoint, model, deps)
    .then((found) => { if (!found) noVerdictUntil.set(key, now + NO_VERDICT_MS); return found })
    .finally(() => inflight.delete(key))
  inflight.set(key, job)
  return job
}

/** A model name that says it is small or squeezed: 14B or less in total, 4B or less active, or a 1-2 bit quantization. */
export function smallModelName(model: string): boolean {
  const id = model.toLowerCase()
  if (/(?:^|[^a-z0-9])(?:iq1|iq2|q2)(?:[^a-z0-9]|$)|[-_.](?:iq1|iq2|q2)[-_a-z0-9]*/.test(id)) return true
  const active = /(?:^|[-_.])a(\d+(?:\.\d+)?)b(?:[-_.]|$)/.exec(id)
  if (active && Number(active[1]) <= 4) return true
  const total = /(?:^|[-_.:/ ])(\d+(?:\.\d+)?)b(?:[-_.:]|$)/.exec(id)
  return Boolean(total && Number(total[1]) <= 14)
}

/**
 * Whether a turn gets the trimmed tool set and the short prompt. A model that does not call tools natively, a window under
 * 32k, a local model that is small or squeezed. `GORA_API_AGENT_LEAN=1|0` decides when set.
 */
export function isLeanProfile(profile: CapabilityProfile | null, model: string, local: boolean): boolean {
  const env = process.env.GORA_API_AGENT_LEAN?.trim().toLowerCase()
  if (env && ["1", "on", "true", "yes"].includes(env)) return true
  if (env && ["0", "off", "false", "no"].includes(env)) return false
  if (profile && profile.toolMode !== "native") return true
  if (profile?.contextSize && profile.contextSize < 32_768) return true
  return local && smallModelName(model)
}

/** The step cap a lean turn gets (a weak model that has not finished in this many steps is going round in circles). */
export const LEAN_MAX_STEPS = 40
