/**
 * The context breakdown of the session panel: the rows of Claude Code's /context (system prompt, system tools, MCP
 * tools, MCP instructions, skills, memory files, messages, autocompact buffer, free space) as a bar and a list.
 *
 * Source of the numbers, best first:
 *  1. what the engine reported (`normalizeContextReport`: the Claude Agent SDK's context-usage answer, kept in the answer's
 *     metadata as `contextReport`) - every row is then a reading;
 *  2. otherwise, for Claude Code only, an estimate from what the session init lists (tool, skill and memory-file counts) with
 *     the whole used total taken from the engine; every row except the total is then marked estimated;
 *  3. other engines: no rows, the total alone.
 * Nothing here invents a window: without one the percent and the free row are absent.
 */

export const CONTEXT_ROW_IDS = ["systemPrompt", "systemTools", "mcpTools", "mcpInstructions", "skills", "memoryFiles", "messages", "autocompactBuffer", "free"] as const
export type ContextRowId = (typeof CONTEXT_ROW_IDS)[number]

/** What an engine reported about the context, normalised (tokens per row, plus the lists behind some rows). */
export interface ContextReport {
  rows: Partial<Record<Exclude<ContextRowId, "free">, number>>
  total?: number
  window?: number
  memoryFiles?: Array<{ path: string; tokens: number }>
  mcpTools?: Array<{ name: string; serverName?: string; tokens: number }>
  skills?: Array<{ name: string; tokens: number }>
}

const isTokens = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0
const cap = <T>(list: T[], max: number): T[] => list.slice(0, max)

/** Which row a category name of the engine's report belongs to; null for a name that is no row (custom agents, ...). */
export function rowOfCategory(name: string): Exclude<ContextRowId, "free"> | "free" | null {
  const text = name.trim().toLowerCase()
  if (/^system prompt/.test(text)) return "systemPrompt"
  if (/^system tools/.test(text)) return "systemTools"
  if (/^mcp tools/.test(text)) return "mcpTools"
  if (/^mcp (server )?instructions/.test(text)) return "mcpInstructions"
  if (/^skills?/.test(text)) return "skills"
  if (/^memory/.test(text)) return "memoryFiles"
  if (/^messages?/.test(text)) return "messages"
  if (/^autocompact|^auto-compact/.test(text)) return "autocompactBuffer"
  if (/^free/.test(text)) return "free"
  return null
}

/** Tolerant read of an engine's context-usage answer (`{ categories: [{ name, tokens }], totalTokens, maxTokens, ... }`). */
export function normalizeContextReport(raw: unknown): ContextReport | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const rows: ContextReport["rows"] = {}
  let any = false
  if (Array.isArray(r.categories)) {
    for (const entry of r.categories) {
      const e = entry as { name?: unknown; tokens?: unknown } | null
      if (!e || typeof e.name !== "string" || !isTokens(e.tokens)) continue
      const row = rowOfCategory(e.name)
      if (!row || row === "free") continue
      rows[row] = (rows[row] ?? 0) + e.tokens
      any = true
    }
  }
  if (!any) return null
  const out: ContextReport = { rows }
  if (isTokens(r.totalTokens)) out.total = r.totalTokens
  if (isTokens(r.maxTokens) && r.maxTokens > 0) out.window = r.maxTokens
  if (Array.isArray(r.memoryFiles)) {
    out.memoryFiles = cap(
      r.memoryFiles.flatMap((f) => {
        const e = f as { path?: unknown; tokens?: unknown } | null
        return e && typeof e.path === "string" && isTokens(e.tokens) ? [{ path: e.path, tokens: e.tokens }] : []
      }),
      60,
    )
  }
  if (Array.isArray(r.mcpTools)) {
    out.mcpTools = cap(
      r.mcpTools.flatMap((t) => {
        const e = t as { name?: unknown; serverName?: unknown; tokens?: unknown } | null
        return e && typeof e.name === "string" && isTokens(e.tokens)
          ? [{ name: e.name, ...(typeof e.serverName === "string" ? { serverName: e.serverName } : {}), tokens: e.tokens }]
          : []
      }),
      400,
    )
  }
  if (Array.isArray(r.skills)) {
    out.skills = cap(
      r.skills.flatMap((s) => {
        const e = s as { name?: unknown; tokens?: unknown } | null
        return e && typeof e.name === "string" && isTokens(e.tokens) ? [{ name: e.name, tokens: e.tokens }] : []
      }),
      200,
    )
  }
  return out
}

// ----- the estimate (Claude Code only, marked as one) -----

/** Rough sizes of what a Claude Code session carries before the first message; the real ones come from the engine. */
export const ESTIMATE = {
  systemPrompt: 3_000,
  perBuiltinTool: 350,
  perMcpTool: 200,
  perSkill: 60,
  /** Claude Code keeps this much of the window free for the compaction itself */
  autocompactBuffer: 33_000,
  charsPerToken: 4,
} as const

export interface ContextBreakdownInput {
  provider: string | null | undefined
  /** The context in use (what the last model call sent), as the meter reads it */
  used: number
  window: number | null
  /** Tool names from the session init (`mcp__server__tool` is an MCP tool) */
  tools?: readonly string[]
  skills?: readonly string[]
  /** Instruction and memory files with their sizes in bytes */
  memoryFiles?: ReadonlyArray<{ name: string; bytes: number }>
  report?: ContextReport | null
}

export interface ContextRow {
  id: ContextRowId
  tokens: number
}

export interface ContextBreakdown {
  /** "reported": every row is the engine's reading; "estimated": rows are a guess from the session; "total": no rows */
  source: "reported" | "estimated" | "total"
  used: number
  window: number | null
  /** Used share of the window, 0..100; null without a window */
  percent: number | null
  rows: ContextRow[]
  mcpToolCount: number
  skillCount: number
  memoryFileCount: number
  /** The lists behind the expandable rows (names, with tokens when the engine reported them) */
  mcpTools: Array<{ name: string; serverName?: string; tokens?: number }>
  skillList: Array<{ name: string; tokens?: number }>
  memoryList: Array<{ name: string; tokens: number }>
}

const isMcpTool = (name: string) => name.startsWith("mcp__")

/** Splits `mcp__server__tool` into the server and the tool. */
export function splitMcpTool(name: string): { serverName?: string; name: string } {
  const match = /^mcp__(.+?)__(.+)$/.exec(name)
  return match ? { serverName: match[1], name: match[2] } : { name }
}

export function bytesToTokens(bytes: number): number {
  return Math.round(bytes / ESTIMATE.charsPerToken)
}

export function buildContextBreakdown(input: ContextBreakdownInput): ContextBreakdown {
  const { used, window, report } = input
  const tools = input.tools ?? []
  const skills = input.skills ?? []
  const mcpNames = tools.filter(isMcpTool)
  const builtinCount = tools.length - mcpNames.length
  const memory = (input.memoryFiles ?? []).map((file) => ({ name: file.name, tokens: bytesToTokens(file.bytes) }))
  const percent = window ? Math.min(100, Math.round((used / window) * 1000) / 10) : null
  const base = {
    used,
    window,
    percent,
    mcpToolCount: report?.mcpTools?.length ?? mcpNames.length,
    skillCount: report?.skills?.length ?? skills.length,
    memoryFileCount: report?.memoryFiles?.length ?? memory.length,
    mcpTools: report?.mcpTools ? report.mcpTools.map((t) => ({ name: t.name, serverName: t.serverName, tokens: t.tokens })) : mcpNames.map(splitMcpTool),
    skillList: report?.skills ? report.skills.map((s) => ({ name: s.name, tokens: s.tokens })) : skills.map((name) => ({ name })),
    memoryList: report?.memoryFiles ? report.memoryFiles.map((f) => ({ name: f.path, tokens: f.tokens })) : memory,
  }

  const tail = (fixed: number, buffer: number): ContextRow[] => {
    const rows: ContextRow[] = []
    rows.push({ id: "messages", tokens: Math.max(0, used - fixed) })
    if (window) {
      rows.push({ id: "autocompactBuffer", tokens: Math.min(buffer, Math.max(0, window - used)) })
      rows.push({ id: "free", tokens: Math.max(0, window - used - buffer) })
    }
    return rows
  }

  if (report) {
    const r = report.rows
    const fixedIds = ["systemPrompt", "systemTools", "mcpTools", "mcpInstructions", "skills", "memoryFiles"] as const
    const fixed = fixedIds.reduce((sum, id) => sum + (r[id] ?? 0), 0)
    const rows: ContextRow[] = fixedIds.map((id) => ({ id, tokens: r[id] ?? 0 }))
    rows.push({ id: "messages", tokens: r.messages ?? Math.max(0, used - fixed) })
    const buffer = r.autocompactBuffer ?? 0
    if (window) {
      rows.push({ id: "autocompactBuffer", tokens: buffer })
      rows.push({ id: "free", tokens: Math.max(0, window - used - buffer) })
    }
    return { ...base, source: "reported", rows }
  }

  if (input.provider === "claude-code" && used > 0) {
    const systemPrompt = ESTIMATE.systemPrompt
    const systemTools = builtinCount * ESTIMATE.perBuiltinTool
    const mcpTokens = mcpNames.length * ESTIMATE.perMcpTool
    const skillTokens = skills.length * ESTIMATE.perSkill
    const memoryTokens = memory.reduce((sum, file) => sum + file.tokens, 0)
    const fixed = systemPrompt + systemTools + mcpTokens + skillTokens + memoryTokens
    const rows: ContextRow[] = [
      { id: "systemPrompt", tokens: systemPrompt },
      { id: "systemTools", tokens: systemTools },
      { id: "mcpTools", tokens: mcpTokens },
      { id: "skills", tokens: skillTokens },
      { id: "memoryFiles", tokens: memoryTokens },
      ...tail(Math.min(fixed, used), ESTIMATE.autocompactBuffer),
    ]
    return { ...base, source: "estimated", rows }
  }

  return { ...base, source: "total", rows: [] }
}

/** Rows that draw a segment of the bar (everything but the free space), with the tokens that are not zero. */
export function barSegments(breakdown: ContextBreakdown): ContextRow[] {
  return breakdown.rows.filter((row) => row.id !== "free" && row.tokens > 0)
}

/** A stored report (message metadata is JSON): the object when it has the shape of one. */
export function asContextReport(value: unknown): ContextReport | null {
  if (!value || typeof value !== "object") return null
  const rows = (value as { rows?: unknown }).rows
  return rows && typeof rows === "object" && !Array.isArray(rows) ? (value as ContextReport) : null
}

/** The report of the newest answer that carries one (an answer without it, e.g. a stopped turn, does not erase it). */
export function latestContextReport(messages: ReadonlyArray<{ role?: string; metadata?: unknown }>): ContextReport | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role !== "assistant") continue
    const report = asContextReport((message.metadata as { contextReport?: unknown } | undefined)?.contextReport)
    if (report) return report
  }
  return null
}
