import { spawn, type ChildProcess } from "node:child_process"
import { claudeReasoning, type ReasoningCapability } from "../../../shared/model-config"

/** A `supportedModels()` row; CLI 2.1.301 adds the effort capabilities (older CLIs omit them). */
type ModelRow = {
  value: string
  displayName: string
  description: string
  resolvedModel?: string
  supportsEffort?: boolean
  supportedEffortLevels?: string[]
  supportsAdaptiveThinking?: boolean
  supportsThinkingOff?: boolean
}

type ModelSession = {
  supportedModels(): Promise<ModelRow[]>
  /** The CLI's `get_settings` → applied.ultracodeAvailable (dynamic workflows on for this account); absent = unknown. */
  ultracodeAvailable?(): Promise<boolean>
  close(): void | Promise<void>
}

export type ClaudeModelCatalog = {
  models: Array<{ id: string; name: string; description: string; reasoning?: ReasoningCapability }>
  defaultModelId: null
  /** Whether `--effort ultracode` takes effect for this account (probed once per discovery). */
  ultracodeAvailable?: boolean
}

/**
 * The last discovery's ultracode probe (`get_settings` answers it for the
 * discovery session's own model: workflows on and that model takes xhigh).
 */
let lastUltracodeAvailable = false
export function claudeUltracodeAvailable(): boolean {
  return lastUltracodeAvailable
}

/** The last discovery's levels per model, by row value and by resolved id. */
const lastReasoning = new Map<string, ReasoningCapability>()

/**
 * A Claude model's levels for a turn (`model` as the turn names it; empty =
 * the CLI's default). Its `ultra` is `native` only where the CLI really runs
 * ultracode for that model (CLI 2.1.301: `ng(ultracode, model)` = workflows
 * on and the model takes xhigh); a model discovery has not seen goes by the
 * built-in table, else stays unknown (null: «Ультракод» fans out).
 */
export function claudeModelReasoning(model: string | null | undefined): ReasoningCapability | null {
  const id = model?.trim() || "default"
  const known = lastReasoning.get(id) ?? lastReasoning.get(id.toLowerCase())
  if (known) return known
  return claudeReasoning({ id }, { ultracodeAvailable: lastUltracodeAvailable })
}

export function resetClaudeModelReasoningForTests(): void {
  lastReasoning.clear()
  lastUltracodeAvailable = false
}

class DiscoveryTimeout extends Error {}

/** Control-plane discovery only: the prompt iterator never submits a user message. */
export function createClaudeModelCatalog(
  query: (input: any) => ModelSession,
  timeoutMs = 15000,
  /** How long a discovery is reused, and how soon a `refresh` may bypass it again (the desktop asks with refresh on every mount). */
  { ttlMs = 5 * 60_000, refreshFloorMs = 60_000 }: { ttlMs?: number; refreshFloorMs?: number } = {},
) {
  let cache: { scope: string; expires: number; at: number; result: ClaudeModelCatalog } | null = null
  /** The last good list, kept through a refresh: a busy machine that cannot start the CLI in time has not changed it. */
  let last: { scope: string; result: ClaudeModelCatalog } | null = null
  const pending = new Map<string, Promise<ClaudeModelCatalog>>()

  return {
    async get(input: {
      scope: string
      options: Record<string, unknown>
      refresh?: boolean
    }): Promise<ClaudeModelCatalog> {
      const fresh = cache?.scope === input.scope && cache.expires > Date.now()
      const recent = cache?.scope === input.scope && Date.now() - cache.at < refreshFloorMs
      if (fresh && (!input.refresh || recent)) return cache!.result
      if (input.refresh) cache = null
      const existing = pending.get(input.scope)
      if (existing) return existing

      const run = (async () => {
        let release!: () => void
        const done = new Promise<void>((resolve) => { release = resolve })
        async function* prompt() { await done }
        const session = query({
          prompt: prompt(),
          options: {
            ...input.options,
            tools: [],
            mcpServers: {},
            strictMcpConfig: true,
            settingSources: [],
            persistSession: false,
          },
        })
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const [rows, ultracode] = await Promise.race([
            Promise.all([
              session.supportedModels(),
              // A CLI without get_settings, or one that refuses it, just means «not available».
              session.ultracodeAvailable ? session.ultracodeAvailable().catch(() => false) : Promise.resolve(undefined),
            ]),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new DiscoveryTimeout(
                "Claude model discovery timed out. Retry or reconnect the account.",
              )), timeoutMs)
            }),
          ])
          const seen = new Set<string>()
          const models: ClaudeModelCatalog["models"] = []
          const byId = new Map<string, ReasoningCapability>()
          for (const row of rows) {
            if (typeof row.value !== "string" || !row.value.trim() || seen.has(row.value)) continue
            seen.add(row.value)
            const reasoning = claudeReasoning({ ...row, id: row.value }, { ultracodeAvailable: ultracode === true })
            models.push({ id: row.value, name: row.displayName || row.value, description: row.description || "", ...(reasoning ? { reasoning } : {}) })
            if (reasoning) {
              byId.set(row.value, reasoning)
              if (row.resolvedModel && !byId.has(row.resolvedModel)) byId.set(row.resolvedModel, reasoning)
            }
          }
          if (!models.length) throw new Error("No Claude models were returned for the current account.")
          const result: ClaudeModelCatalog = { models, defaultModelId: null, ...(ultracode !== undefined ? { ultracodeAvailable: ultracode } : {}) }
          if (ultracode !== undefined) lastUltracodeAvailable = ultracode
          lastReasoning.clear()
          for (const [id, reasoning] of byId) lastReasoning.set(id, reasoning)
          return result
        } finally {
          if (timer) clearTimeout(timer)
          release()
          await session.close()
        }
      })()
      pending.set(input.scope, run)
      try {
        const result = await run
        cache = { scope: input.scope, expires: Date.now() + ttlMs, at: Date.now(), result }
        last = { scope: input.scope, result }
        return result
      } catch (error) {
        if (!(error instanceof DiscoveryTimeout) || last?.scope !== input.scope) throw error
        cache = { scope: input.scope, expires: Date.now() + refreshFloorMs, at: Date.now(), result: last.result }
        return last.result
      } finally {
        pending.delete(input.scope)
      }
    },
  }
}

/** Wait for the discovery CLI to exit before its temporary config is removed. */
export function createClaudeModelSession(query: (input: any) => ModelSession, input: any): ModelSession {
  let child: ChildProcess | undefined
  let exited: Promise<void> | undefined
  const session = query({
    ...input,
    options: {
      ...input.options,
      spawnClaudeCodeProcess: (options: any) => {
        child = spawn(options.command, options.args, {
          cwd: options.cwd,
          env: options.env,
          signal: options.signal,
          stdio: ["pipe", "pipe", "pipe"],
        })
        exited = new Promise<void>((resolve) => {
          child!.once("close", () => resolve())
        })
        return child
      },
    },
  })
  return {
    supportedModels: () => session.supportedModels(),
    // A control request of the SDK's own transport (no prompt, no tokens): CLI 2.1.301 answers
    // get_settings with applied.ultracodeAvailable. The SDK wrapper (0.2.45) has no typed method for it.
    async ultracodeAvailable() {
      const request = (session as { request?: (body: unknown) => Promise<{ response?: { applied?: { ultracodeAvailable?: unknown } } }> }).request
      if (typeof request !== "function") return false
      const reply = await Promise.race([
        request.call(session, { subtype: "get_settings" }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("get_settings timed out")), 5000).unref?.()),
      ])
      return reply?.response?.applied?.ultracodeAvailable === true
    },
    async close() {
      session.close()
      if (!exited || !child) return
      let killTimer: ReturnType<typeof setTimeout> | undefined
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          exited,
          new Promise<never>((_, reject) => {
            killTimer = setTimeout(() => child?.kill("SIGKILL"), 5000)
            timeoutTimer = setTimeout(() => reject(new DiscoveryTimeout("Claude discovery process did not close.")), 6500)
          }),
        ])
      } finally {
        if (killTimer) clearTimeout(killTimer)
        if (timeoutTimer) clearTimeout(timeoutTimer)
      }
    },
  }
}
