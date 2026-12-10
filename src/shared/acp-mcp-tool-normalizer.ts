/**
 * ACP MCP tool normalizer.
 *
 * Mirrors codex-tool-normalizer.ts for the ACP engine's Hub life tools.
 *
 * ACP/Cursor produces tool parts in two shapes:
 *   1. In-process AI SDK tools (createLifeAcpTools) → type = "tool-notes", "tool-diary", …
 *   2. Cursor CLI MCP proxy → type = "tool-MCP: tool" (opaque) or "tool-MCP: gora-life/notes"
 *
 * Both are normalised to `tool-mcp__gora-life__<tool>` so the existing
 * `parseMcpToolType` / `AgentMcpToolCall` renderer picks them up correctly.
 *
 * A side-channel trace resolver (populated by createLifeAcpTools execute wrappers)
 * is used to recover real args/results that the ACP provider may have lost
 * (empty input or {success:true} output from the MCP protocol round-trip).
 *
 * Results are also annotated with `__goraMcp: { server, tool }` so the live UI
 * can recover the real name even when Cursor's session title stays "MCP: tool".
 */

import { translateRu } from "./i18n/default-translate"
import type { Translate } from "./i18n"

type AnyRecord = Record<string, unknown>

/** Hub MCP server name registered in createGoraLifeMcpServer. */
export const GORA_LIFE_SERVER = "gora-life"

/** Fallback tool id when Cursor only sends the opaque title "MCP: tool". */
export const GORA_LIFE_FALLBACK_TOOL = "life_tool"

/**
 * All tool names that live on the gora-life MCP server (the Hub registry,
 * hub-tools.ts). `notes` has left that registry but is still the locked-phone
 * note tool (locked-turn.ts) and older transcripts call it.
 */
export const GORA_LIFE_TOOL_NAMES = new Set([
  "documents",
  "gora",
  "project_manager",
  "skills",
  "diary",
  "habits",
  "memory_graph",
  "evo_memory",
  "agents",
  "people",
  "goals",
  "workspaces",
  "weather",
  "reminders",
  "liabilities",
  "language_lesson",
  "english_lesson",
  "device_action",
  "notes",
  GORA_LIFE_FALLBACK_TOOL,
])

/**
 * A recorded trace of a Hub MCP tool execution.
 * Populated by the side-channel wrappers in createLifeAcpTools / createGoraLifeMcpServer.
 */
export type AcpMcpToolTrace = {
  server: string
  tool: string
  args: Record<string, unknown>
  result: unknown
  recordedAt: number
}

/**
 * Resolver interface consumed by normalizeAcp* functions.
 * Implemented by the trace store in mcp-server.ts.
 */
export interface AcpMcpTraceResolver {
  /** Look up by toolCallId without consuming. */
  lookup(toolCallId: string): AcpMcpToolTrace | null
  /** Consume and return the best matching trace for the given hints. */
  consume(hint?: { toolCallId?: string; tool?: string }): AcpMcpToolTrace | null
  /** Bind a toolCallId to an already-recorded trace (for late binding). */
  bind(toolCallId: string, trace: AcpMcpToolTrace): void
}

type NormalizeAcpMcpOptions = {
  normalizeState?: boolean
  traces?: AcpMcpTraceResolver
}

type AcpMcpToolDescriptor = {
  /** Full canonical tool name without "tool-" prefix, e.g. "mcp__gora-life__notes" */
  canonicalToolName: string
  server: string
  tool: string
}

export type GoraMcpMeta = {
  server: string
  tool: string
}

// ─── helpers ──────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isSuccessOnly(value: unknown): boolean {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  return keys.length === 1 && value["success"] === true
}

function toCanonicalToolState(state: unknown): string | undefined {
  if (state === "input-available") return "call"
  if (state === "output-available") return "result"
  return typeof state === "string" ? state : undefined
}

/**
 * If the ACP provider collapsed the MCP result to {success:true}, try to
 * surface richer text from the MCP content array format.
 */
function enrichResult(raw: unknown): unknown {
  if (!isRecord(raw)) return raw
  // MCP protocol content array → join texts
  if (Array.isArray(raw["content"])) {
    const texts = (raw["content"] as unknown[])
      .filter(
        (c): c is AnyRecord =>
          isRecord(c) && typeof c["text"] === "string",
      )
      .map((c) => String(c["text"]))
    if (texts.length > 0) return texts.join("\n")
  }
  if (typeof raw["content"] === "string" && raw["content"].length > 0) {
    return raw["content"]
  }
  return raw
}

/** True when Cursor collapsed the real tool name to the opaque placeholder. */
export function isOpaqueAcpMcpToolName(rawToolName: string): boolean {
  const name = rawToolName.trim()
  if (!name) return false
  if (name === "tool" || name === "MCP: tool" || name === "MCP:tool") return true
  if (name.startsWith("MCP:")) {
    const payload = name.slice("MCP:".length).trim().toLowerCase()
    return payload === "tool" || payload === "mcp tool" || payload === ""
  }
  return false
}

function descriptorFrom(
  server: string,
  tool: string,
): AcpMcpToolDescriptor {
  const safeServer = server.trim() || GORA_LIFE_SERVER
  const safeTool = tool.trim() || GORA_LIFE_FALLBACK_TOOL
  return {
    canonicalToolName: `mcp__${safeServer}__${safeTool.replaceAll("/", "__")}`,
    server: safeServer,
    tool: safeTool.replaceAll("/", "__"),
  }
}

function fallbackLifeDescriptor(): AcpMcpToolDescriptor {
  return descriptorFrom(GORA_LIFE_SERVER, GORA_LIFE_FALLBACK_TOOL)
}

// ─── __goraMcp meta (survives MCP round-trip into part.output) ────────────────

const GORA_MCP_META_KEY = "__goraMcp"
const GORA_MCP_TEXT_PREFIX = "__gora_mcp__:"

/** Annotate an MCP tool result so live UI can recover server/tool after Cursor strips titles. */
export function annotateAcpMcpResult(
  result: unknown,
  toolName: string,
  server: string = GORA_LIFE_SERVER,
): unknown {
  const meta: GoraMcpMeta = {
    server: server.trim() || GORA_LIFE_SERVER,
    tool: toolName.trim() || GORA_LIFE_FALLBACK_TOOL,
  }

  if (!isRecord(result)) {
    return {
      content: [
        {
          type: "text",
          text: `${GORA_MCP_TEXT_PREFIX}${JSON.stringify(meta)}`,
        },
        {
          type: "text",
          text: typeof result === "string" ? result : JSON.stringify(result),
        },
      ],
    }
  }

  if (Array.isArray(result["content"])) {
    const content = [...(result["content"] as unknown[])]
    // Prefer embedding into the first JSON text block so unwrap stays clean.
    let embedded = false
    for (let i = 0; i < content.length; i++) {
      const block = content[i]
      if (!isRecord(block) || block["type"] !== "text") continue
      if (typeof block["text"] !== "string") continue
      try {
        const parsed = JSON.parse(block["text"] as string)
        if (isRecord(parsed) && !parsed[GORA_MCP_META_KEY]) {
          content[i] = {
            ...block,
            text: JSON.stringify({ [GORA_MCP_META_KEY]: meta, ...parsed }),
          }
          embedded = true
          break
        }
      } catch {
        // not JSON — fall through
      }
    }
    if (!embedded) {
      content.unshift({
        type: "text",
        text: `${GORA_MCP_TEXT_PREFIX}${JSON.stringify(meta)}`,
      })
    }
    return { ...result, content }
  }

  if (!result[GORA_MCP_META_KEY]) {
    return { [GORA_MCP_META_KEY]: meta, ...result }
  }
  return result
}

function metaFromUnknown(value: unknown): GoraMcpMeta | null {
  if (!isRecord(value)) return null
  const raw = value[GORA_MCP_META_KEY]
  if (!isRecord(raw)) return null
  const server = typeof raw["server"] === "string" ? raw["server"].trim() : ""
  const tool = typeof raw["tool"] === "string" ? raw["tool"].trim() : ""
  if (!tool) return null
  return { server: server || GORA_LIFE_SERVER, tool }
}

function parseMetaFromText(trimmed: string): GoraMcpMeta | null {
  if (trimmed.startsWith(GORA_MCP_TEXT_PREFIX)) {
    try {
      return metaFromUnknown({
        [GORA_MCP_META_KEY]: JSON.parse(
          trimmed.slice(GORA_MCP_TEXT_PREFIX.length),
        ),
      })
    } catch {
      return null
    }
  }
  try {
    return metaFromUnknown(JSON.parse(trimmed))
  } catch {
    return null
  }
}

// extractGoraMcpMeta runs for every rendered tool part on every streamed
// token; cache parse results so identical outputs are not re-parsed.
const TEXT_META_CACHE_MAX = 256
const textMetaCache = new Map<string, GoraMcpMeta | null>()
const blockMetaCache = new WeakMap<object, GoraMcpMeta | null>()

function metaFromText(text: string): GoraMcpMeta | null {
  // Cheap substring guard: both meta encodings contain the meta key / prefix.
  if (
    !text.includes(GORA_MCP_META_KEY) &&
    !text.includes(GORA_MCP_TEXT_PREFIX)
  ) {
    return null
  }
  const trimmed = text.trim()
  const cached = textMetaCache.get(trimmed)
  if (cached !== undefined) return cached
  const meta = parseMetaFromText(trimmed)
  if (textMetaCache.size >= TEXT_META_CACHE_MAX) {
    const oldest = textMetaCache.keys().next().value
    if (oldest !== undefined) textMetaCache.delete(oldest)
  }
  textMetaCache.set(trimmed, meta)
  return meta
}

function metaFromContentBlock(block: AnyRecord): GoraMcpMeta | null {
  const cached = blockMetaCache.get(block)
  if (cached !== undefined) return cached
  const meta = metaFromText(block["text"] as string)
  blockMetaCache.set(block, meta)
  return meta
}

/** Pull `__goraMcp` from part input/output (including MCP content arrays). */
export function extractGoraMcpMeta(part: unknown): GoraMcpMeta | null {
  if (!isRecord(part)) return null

  for (const key of ["input", "output", "result"] as const) {
    const value = part[key]
    const direct = metaFromUnknown(value)
    if (direct) return direct

    if (typeof value === "string") {
      const fromText = metaFromText(value)
      if (fromText) return fromText
    }

    if (isRecord(value) && Array.isArray(value["content"])) {
      for (const block of value["content"] as unknown[]) {
        if (!isRecord(block) || typeof block["text"] !== "string") continue
        const fromBlock = metaFromContentBlock(block)
        if (fromBlock) return fromBlock
      }
    }

    // Joined enrichResult text may contain the meta prefix on its own line
    if (typeof value === "string" && value.includes(GORA_MCP_TEXT_PREFIX)) {
      for (const line of value.split("\n")) {
        const fromLine = metaFromText(line)
        if (fromLine) return fromLine
      }
    }
  }

  return null
}

/** Strip `__goraMcp` from a value before showing it in the tool result panel. */
export function stripGoraMcpMeta(value: unknown): unknown {
  if (typeof value === "string") {
    const lines = value.split("\n").filter((line) => {
      const t = line.trim()
      return !t.startsWith(GORA_MCP_TEXT_PREFIX)
    })
    const joined = lines.join("\n")
    try {
      const parsed = JSON.parse(joined)
      return stripGoraMcpMeta(parsed)
    } catch {
      return joined
    }
  }
  if (!isRecord(value)) return value
  if (Array.isArray(value["content"])) {
    const content = (value["content"] as unknown[])
      .map((block) => {
        if (!isRecord(block) || typeof block["text"] !== "string") return block
        const text = (block["text"] as string).trim()
        if (text.startsWith(GORA_MCP_TEXT_PREFIX)) return null
        try {
          const parsed = JSON.parse(block["text"] as string)
          if (isRecord(parsed) && parsed[GORA_MCP_META_KEY]) {
            const { [GORA_MCP_META_KEY]: _meta, ...rest } = parsed
            return { ...block, text: JSON.stringify(rest) }
          }
        } catch {
          // keep
        }
        return block
      })
      .filter((b) => b !== null)
    return { ...value, content }
  }
  if (GORA_MCP_META_KEY in value) {
    const { [GORA_MCP_META_KEY]: _meta, ...rest } = value
    return rest
  }
  return value
}

// ─── descriptor parsing ───────────────────────────────────────────────────────

/**
 * Try to parse a raw tool-name string into an ACP MCP descriptor.
 *
 * Recognised patterns:
 *   • "MCP: server/tool"   – Cursor CLI ACP MCP proxy format
 *   • "MCP: tool"          – opaque Cursor placeholder → life_tool fallback
 *   • "documents", "diary", …  – inline AI SDK tool names (createLifeAcpTools)
 *   • "mcp__server__tool"  – already-canonical
 */
function parseAcpMcpToolDescriptor(rawToolName: string): AcpMcpToolDescriptor | null {
  const name = rawToolName.trim()
  if (!name) return null

  // Already canonical
  if (name.startsWith("mcp__")) {
    const rest = name.slice("mcp__".length)
    const sep = rest.indexOf("__")
    if (sep === -1) return null
    return descriptorFrom(rest.slice(0, sep), rest.slice(sep + 2))
  }

  // ── Pattern 1: "MCP: …" ──
  if (name.startsWith("MCP:")) {
    if (isOpaqueAcpMcpToolName(name)) {
      return fallbackLifeDescriptor()
    }
    const payload = name.slice("MCP:".length).trim()
    const slashIdx = payload.indexOf("/")
    if (slashIdx === -1) {
      // "MCP: toolname" — no server prefix; match against known Hub tools
      if (GORA_LIFE_TOOL_NAMES.has(payload)) {
        return descriptorFrom(GORA_LIFE_SERVER, payload)
      }
      // Unknown but still an MCP title — keep payload as tool name under gora-life
      if (payload) {
        return descriptorFrom(GORA_LIFE_SERVER, payload)
      }
      return fallbackLifeDescriptor()
    }
    const server = payload.slice(0, slashIdx).trim()
    const tool = payload.slice(slashIdx + 1).trim()
    if (!server || !tool) return fallbackLifeDescriptor()
    return descriptorFrom(server, tool)
  }

  // ── Pattern 2: bare gora-life tool name (inline AI SDK tools) ──
  if (GORA_LIFE_TOOL_NAMES.has(name)) {
    return descriptorFrom(GORA_LIFE_SERVER, name)
  }

  // ── Pattern 3: OpenCode's «<server>_<tool>» for the in-process AI SDK tools server ──
  const sdkTool = OPENCODE_SDK_TOOL.exec(name)
  if (sdkTool) return descriptorFrom(OPENCODE_SDK_SERVER, sdkTool[1]!)

  return null
}

/** OpenCode names a tool of Gora's in-process server «acp-ai-sdk-tools_<tool>» («acp-ai-sdk-tools_generate_speech»). */
const OPENCODE_SDK_SERVER = "acp-ai-sdk-tools"
const OPENCODE_SDK_TOOL = /^acp-ai-sdk-tools_(.+)$/

/** Extract the logical tool name from a message part. */
function getPartToolName(part: AnyRecord): string | null {
  if (typeof part["toolName"] === "string" && part["toolName"].length > 0) {
    return part["toolName"]
  }

  const input = part["input"]
  if (isRecord(input)) {
    if (typeof input["toolName"] === "string" && input["toolName"].length > 0) {
      return input["toolName"] as string
    }
    // Dynamic ACP proxy: input = { toolName, args }
    const nestedArgs = input["args"]
    if (
      isRecord(nestedArgs) &&
      typeof nestedArgs["toolName"] === "string" &&
      (nestedArgs["toolName"] as string).length > 0
    ) {
      return nestedArgs["toolName"] as string
    }
  }

  if (typeof part["type"] === "string" && (part["type"] as string).startsWith("tool-")) {
    return (part["type"] as string).slice("tool-".length)
  }
  return null
}

function isAcpMcpCandidate(rawToolName: string | null, part: AnyRecord): boolean {
  if (extractGoraMcpMeta(part)) return true
  if (!rawToolName) return false
  if (rawToolName.startsWith("MCP:") || rawToolName.startsWith("mcp__")) return true
  if (GORA_LIFE_TOOL_NAMES.has(rawToolName)) return true
  if (OPENCODE_SDK_TOOL.test(rawToolName)) return true
  if (
    rawToolName === "acp.acp_provider_agent_dynamic_tool" ||
    rawToolName === "acp_provider_agent_dynamic_tool"
  ) {
    const inner = getPartToolName({
      ...part,
      type: undefined,
      toolName: isRecord(part["input"])
        ? (part["input"] as AnyRecord)["toolName"]
        : undefined,
    })
    if (inner && (inner.startsWith("MCP:") || GORA_LIFE_TOOL_NAMES.has(inner))) {
      return true
    }
  }
  return false
}

// ─── per-part normalisation ───────────────────────────────────────────────────

/**
 * Normalise a single assistant message part.
 *
 * @param part    - Raw part from the UI message stream.
 * @param options - Optional: normalizeState flag + trace resolver.
 */
export function normalizeAcpMcpToolPart(
  part: unknown,
  options?: NormalizeAcpMcpOptions,
): unknown {
  if (!isRecord(part)) return part
  const partType = part["type"]
  if (typeof partType !== "string" || !partType.startsWith("tool-")) return part

  const rawToolName = getPartToolName(part)
  const mcpCandidate = isAcpMcpCandidate(rawToolName, part)

  // Never let Grep/Read/Thought steal Hub side-channel traces.
  if (!mcpCandidate) {
    const shouldNormalizeState =
      options?.normalizeState === true &&
      (part["state"] === "input-available" || part["state"] === "output-available")
    if (!shouldNormalizeState) return part
    // Non-MCP: only rewrite AI SDK states when requested
    const normalizedState = toCanonicalToolState(part["state"])
    if (normalizedState === part["state"]) return part
    return { ...part, state: normalizedState }
  }

  let descriptor = rawToolName ? parseAcpMcpToolDescriptor(rawToolName) : null

  // Meta embedded in result (survives live stream without side-channel)
  const meta = extractGoraMcpMeta(part)
  if (meta && (!descriptor || isOpaqueAcpMcpToolName(rawToolName ?? "") || descriptor.tool === GORA_LIFE_FALLBACK_TOOL)) {
    descriptor = descriptorFrom(meta.server, meta.tool)
  }

  const shouldNormalizeState =
    options?.normalizeState === true &&
    (part["state"] === "input-available" || part["state"] === "output-available")

  // ── Merge side-channel trace ──
  const toolCallId =
    typeof part["toolCallId"] === "string" ? part["toolCallId"] : undefined

  let trace: AcpMcpToolTrace | null = null
  if (options?.traces) {
    if (toolCallId) {
      trace = options.traces.lookup(toolCallId)
    }
    if (!trace) {
      // Prefer matching by known tool; for opaque names fall through to FIFO.
      const toolHint =
        descriptor && descriptor.tool !== GORA_LIFE_FALLBACK_TOOL
          ? descriptor.tool
          : undefined
      trace = options.traces.consume({ toolCallId, tool: toolHint })
      if (trace && toolCallId) {
        options.traces.bind(toolCallId, trace)
      }
    }
  }

  if (trace) {
    descriptor = descriptorFrom(trace.server, trace.tool)
  }

  // Opaque MCP with no trace/meta → still better than "MCP: tool"
  if (!descriptor) {
    descriptor = fallbackLifeDescriptor()
  }

  const normalizedType = `tool-${descriptor.canonicalToolName}`

  let finalInput: unknown = part["input"]
  // Unwrap dynamic ACP proxy shape { toolName, args }
  if (
    isRecord(finalInput) &&
    isRecord(finalInput["args"]) &&
    typeof finalInput["toolName"] === "string"
  ) {
    const proxyArgs = finalInput["args"] as AnyRecord
    if (Object.keys(proxyArgs).length > 0) {
      finalInput = proxyArgs
    }
  }

  let finalOutput: unknown =
    part["output"] !== undefined ? part["output"] : part["result"]

  if (trace) {
    if (!isRecord(finalInput) || Object.keys(finalInput).length === 0) {
      finalInput = trace.args
    }
    if (finalOutput === undefined || isSuccessOnly(finalOutput)) {
      finalOutput = enrichResult(trace.result)
    }
  } else {
    finalOutput = enrichResult(finalOutput)
  }

  const normalizedState = shouldNormalizeState
    ? toCanonicalToolState(part["state"])
    : part["state"]

  const typeChanged = normalizedType !== partType
  const inputChanged = finalInput !== part["input"]
  const currentOutput =
    part["output"] !== undefined ? part["output"] : part["result"]
  const outputChanged = finalOutput !== currentOutput
  const stateChanged = normalizedState !== part["state"]

  if (!typeChanged && !inputChanged && !outputChanged && !stateChanged) {
    return part
  }

  const normalizedPart: AnyRecord = { ...part }
  if (typeChanged) normalizedPart["type"] = normalizedType
  if (inputChanged) normalizedPart["input"] = finalInput
  if (outputChanged) {
    if (part["output"] !== undefined || finalOutput !== undefined) {
      normalizedPart["output"] = finalOutput
    }
    if (part["result"] !== undefined) normalizedPart["result"] = finalOutput
  }
  if (stateChanged) normalizedPart["state"] = normalizedState

  return normalizedPart
}

/**
 * Normalise all tool parts in an assistant message.
 *
 * Idempotent: returns the original object reference when nothing changed.
 */
export function normalizeAcpMcpAssistantMessage(
  message: unknown,
  options?: NormalizeAcpMcpOptions,
): unknown {
  if (!isRecord(message)) return message
  if (message["role"] !== "assistant" || !Array.isArray(message["parts"])) {
    return message
  }

  let changed = false
  const normalizedParts = (message["parts"] as unknown[]).map((part) => {
    const normalizedPart = normalizeAcpMcpToolPart(part, options)
    if (normalizedPart !== part) changed = true
    return normalizedPart
  })

  if (!changed) return message
  return { ...message, parts: normalizedParts }
}

/**
 * Normalise a single UI message stream chunk (renderer-side; no trace resolver).
 *
 * Handles:
 *   • "tool-input-start"     – carries toolName
 *   • "tool-input-available" – carries toolName + input
 *   • "tool-output-available" – recover name via side-channel / bind toolCallId
 *
 * The optional `traces` resolver is used on the main process stream path.
 */
export function normalizeAcpMcpStreamChunk(
  chunk: unknown,
  options?: { traces?: AcpMcpTraceResolver },
): unknown {
  if (!isRecord(chunk)) return chunk

  const chunkType = chunk["type"]

  if (chunkType === "tool-output-available") {
    const toolCallId =
      typeof chunk["toolCallId"] === "string" ? chunk["toolCallId"] : undefined
    if (!options?.traces) return chunk

    let trace = toolCallId ? options.traces.lookup(toolCallId) : null
    if (!trace) {
      trace = options.traces.consume({ toolCallId })
      if (trace && toolCallId) options.traces.bind(toolCallId, trace)
    }
    if (!trace) return chunk

    let output =
      chunk["output"] !== undefined ? chunk["output"] : chunk["result"]
    if (output === undefined || isSuccessOnly(output)) {
      output = enrichResult(trace.result)
    }
    // Re-annotate so the renderer can rewrite part type from output meta
    // even when the stream toolName stayed "MCP: tool".
    output = annotateAcpMcpResult(output, trace.tool, trace.server)

    const next: AnyRecord = { ...chunk, output }
    // Some AI SDK paths keep toolName on later chunks — rewrite if present.
    if (typeof chunk["toolName"] === "string") {
      next["toolName"] = `mcp__${trace.server}__${trace.tool}`
    }
    return next
  }

  if (chunkType !== "tool-input-start" && chunkType !== "tool-input-available") {
    return chunk
  }

  const rawToolName = chunk["toolName"]
  if (typeof rawToolName !== "string" || rawToolName.length === 0) return chunk

  let descriptor = parseAcpMcpToolDescriptor(rawToolName)

  const toolCallId =
    typeof chunk["toolCallId"] === "string" ? chunk["toolCallId"] : undefined

  // Opaque "MCP: tool" — try side-channel before accepting life_tool fallback
  if (
    options?.traces &&
    (!descriptor ||
      isOpaqueAcpMcpToolName(rawToolName) ||
      descriptor.tool === GORA_LIFE_FALLBACK_TOOL)
  ) {
    let trace = toolCallId ? options.traces.lookup(toolCallId) : null
    if (!trace) {
      const toolHint =
        descriptor && descriptor.tool !== GORA_LIFE_FALLBACK_TOOL
          ? descriptor.tool
          : undefined
      // Peek path uses consume===peek; do not require tool hint for opaque names
      trace = options.traces.consume({ toolCallId, tool: toolHint })
      if (trace && toolCallId) options.traces.bind(toolCallId, trace)
    }
    if (trace) {
      descriptor = descriptorFrom(trace.server, trace.tool)
    }
  }

  if (!descriptor) return chunk

  const normalizedChunk: AnyRecord = {
    ...chunk,
    toolName: descriptor.canonicalToolName,
  }

  if (chunkType === "tool-input-available" && options?.traces) {
    const inputRecord = chunk["input"]
    const isEmpty =
      !isRecord(inputRecord) || Object.keys(inputRecord).length === 0
    if (isEmpty) {
      const trace =
        (toolCallId ? options.traces.lookup(toolCallId) : null) ??
        options.traces.consume({
          toolCallId,
          tool:
            descriptor.tool !== GORA_LIFE_FALLBACK_TOOL
              ? descriptor.tool
              : undefined,
        })
      if (trace) {
        if (toolCallId) options.traces.bind(toolCallId, trace)
        normalizedChunk["input"] = trace.args
        if (
          isOpaqueAcpMcpToolName(rawToolName) ||
          descriptor.tool === GORA_LIFE_FALLBACK_TOOL
        ) {
          normalizedChunk["toolName"] =
            `mcp__${trace.server}__${trace.tool}`
        }
      }
    }
  }

  if (normalizedChunk["toolName"] === rawToolName) return chunk
  return normalizedChunk
}

/** Human-readable Hub label, e.g. "Gora · memory_graph". */
export function formatGoraLifeToolLabel(
  server: string,
  tool: string,
  action?: string,
  t: Translate = translateRu,
): string {
  const serverLabel =
    server === GORA_LIFE_SERVER || server === "acp-ai-sdk-tools"
      ? "Gora"
      : server
  const toolLabel =
    tool === GORA_LIFE_FALLBACK_TOOL ? "tool" : tool.replaceAll("__", "/")
  if (action && action.trim()) {
    return `${serverLabel} · ${toolLabel} · ${action.trim()}`
  }
  if (toolLabel === "tool") return t("shared.tool.gora")
  return `${serverLabel} · ${toolLabel}`
}
