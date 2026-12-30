/**
 * Hub turns run on the owner's model settings, decided by the server on every
 * turn (no restart, whatever the client remembers): the sub-chat's own choice
 * («только этот чат», `setChatOverride`) → the purpose's override («Голосовой
 * режим» for spoken and lock-screen turns, else «Ассистент») → the default →
 * the built-in choice → what the client asked for (legacy). A spoken turn
 * takes a set «Голосовой режим» model first, ahead of the chat's own choice:
 * the owner set it for the speed of the answer. The other exception is a
 * choice the client marks as the owner's own pick (`providerSource: "user"` with
 * an explicit provider): it wins over a stale stored override and is saved as the
 * chat's choice, so every device converges. `provider: "auto"` (the phone, the
 * Telegram bot) never carries one and follows the stored rules. A choice the
 * provider can't serve right now (not connected, no such purpose, a locked
 * turn on an engine that can't be restricted) falls back to the client's
 * request; the reason is logged and shown in Settings → Модели.
 */
import type Database from "better-sqlite3"
import { getSqlite } from "../db"
import { kv } from "../db/kv"
import { createId } from "../db/utils"
import { isVoiceTurn, type DeviceContext } from "../../../shared/device-context"
import { adaptChoiceToPurpose, effectiveChoice, parseModelVariant, resolveModelChoice, type ModelCatalog, type ModelChoice, type ModelPurpose, type ReasoningCapability, type ReasoningSelection } from "../../../shared/model-config"
import { isOpenAICompatibleProviderId } from "../../../shared/openai-compatible"
import { getModelCatalog, readModelsConfig } from "./config"
import { anyRefMatches } from "../../../shared/subagent-routing"
import { getEffectiveRoutingPolicy } from "../subagents/routing-store"

const overrideKey = (subChatId: string) => `model_override:${subChatId}`

/**
 * The level of a typed Home turn nobody chose one for: «Низкий», where the model has levels (undefined: leave it).
 *
 * Chosen or not is read off the turn itself. A stored choice (chat override, purpose, default) chose when it has
 * a `level`, an `effort` other than "normal" or «Ультракод»: `resolveModelChoice` then puts `reasoning` on the
 * turn. A choice of `effort: "normal"` with no level (the setting as saved by picking only a model, and «the
 * model's own level») puts none, the same as no setting. A client's own pick and a task's effort arrive as
 * `reasoning` / `effort` too. Nothing is written to the settings.
 */
export function homeDefaultReasoning(capability: ReasoningCapability | null): ReasoningSelection | undefined {
  // An unknown model (an alias before discovery): the CLI drops a level the model does not take.
  return !capability || capability.levels.includes("low") ? { level: "low", ultra: false } : undefined
}

/** The sub-chat's own model («только этот чат»), or null (it follows the settings). */
export function readChatOverride(subChatId: string, sqlite: Database.Database = getSqlite()): ModelChoice | null {
  const value = kv.getJson<ModelChoice>(overrideKey(subChatId), sqlite)
  return value && typeof value.provider === "string" ? value : null
}

export function writeChatOverride(subChatId: string, choice: ModelChoice | null, sqlite: Database.Database = getSqlite()): ModelChoice | null {
  if (!choice) kv.remove(overrideKey(subChatId), sqlite)
  else kv.setJson(overrideKey(subChatId), choice, sqlite)
  return choice
}

export type TurnStart = { provider: string; clientMessageId: string; input: Record<string, unknown> }
export type TurnRoute = {
  purpose: ModelPurpose
  source: "chat" | "purpose" | "default" | "builtin" | "legacy" | "client"
  /** Applied: the turn runs on the choice. Otherwise why the client's request was kept. */
  applied: boolean
  reason?: string
  choice: ModelChoice | null
  /** The chosen engine was stopped on its usage limit, so this one took the turn (the label shows it as moved). */
  movedFrom?: string
  note?: string
  /** What the client asked for, and what the turn runs on (the chat shows a route note when they differ). */
  asked?: { provider: string; model: string | null; label?: string }
  ran?: { provider: string; model: string | null; label?: string }
}

/**
 * The route note stored on the user message and shown in the chat («Claude в лимите — ход выполнил Kimi»).
 * Structured so every client formats it in its own language; `note` is the server's plain text for clients that only show text.
 */
export type RouteNote = {
  kind: "limit" | "chat" | "purpose" | "default" | "builtin"
  asked: { provider: string; model: string | null; label?: string }
  ran: { provider: string; model: string | null; label?: string }
  note?: string
}

/** Same model once effort variants are stripped; no model (null, empty, the «default» sentinel) on either side matches anything. */
function sameBaseModel(a: string | null | undefined, b: string | null | undefined): boolean {
  const base = (m: string | null | undefined) => {
    if (!m) return null
    const id = parseModelVariant(m).base
    return !id || id === "default" ? null : id
  }
  const x = base(a), y = base(b)
  return x === null || y === null || x === y
}

/** The note a rerouted turn carries, or null when it ran where the client asked (or the route kept the client's request). */
export function routeNoteFor(route: TurnRoute | null): RouteNote | null {
  if (!route || !route.applied || !route.asked || !route.ran) return null
  const { asked, ran } = route
  if (!route.movedFrom) {
    // An adopted explicit pick runs where it was asked by definition; a different id string (effort variant, default model) is not a move.
    if (route.source === "client") return null
    if (asked.provider === ran.provider && sameBaseModel(asked.model, ran.model)) return null
  }
  const kind: RouteNote["kind"] = route.movedFrom ? "limit" : route.source === "chat" || route.source === "purpose" || route.source === "default" || route.source === "builtin" ? route.source : "default"
  return { kind, asked, ran, ...(route.note ? { note: route.note } : {}) }
}

/** The order the owner's own engines are tried in when the chosen one is at its limit (subscription engines first). */
const LIMIT_FALLBACK_ORDER = ["claude-code", "kimi", "codex", "cursor", "opencode", "qwen"]

/**
 * The next provider that can serve `purpose` when the chosen one is stopped on its usage limit: not limited itself, connected, able to
 * serve the purpose (and, for a lock-screen turn, able to be restricted). Null: nothing else can, the turn keeps the choice and fails
 * with the provider's own message.
 */
export function pickLimitFallback(catalog: ModelCatalog, purpose: ModelPurpose, excludeId: string, limited: (providerId: string) => boolean, locked = false, allowed: (providerId: string) => boolean = () => true): ModelCatalog["providers"][number] | null {
  const pool = catalog.providers.filter((p) => p.id !== excludeId && p.available && p.purposes.includes(purpose) && !limited(p.id) && allowed(p.id)
    && (!locked || p.id === "claude-code" || isOpenAICompatibleProviderId(p.id)) && !(isOpenAICompatibleProviderId(p.id) && !p.defaultModel && !p.models.length))
  for (const id of LIMIT_FALLBACK_ORDER) {
    const found = pool.find((p) => p.id === id)
    if (found) return found
  }
  return pool[0] ?? null
}

/**
 * A turn of a project's main chat or a workspace chat on an engine stopped on its usage limit: the run would only fail, so the next usable
 * engine (inside the owner's routing rules) takes it and the route says so. An unlimited engine, or nothing else usable, leaves it alone.
 */
export async function routeLimitedChatTurn(
  start: TurnStart,
  options: { limit?: (providerId: string) => { advisory?: boolean; until: number | null; text: string } | null; catalog?: () => Promise<import("../../../shared/subagent-selection").SubagentCatalog> } = {},
): Promise<{ start: TurnStart; movedFrom?: string; note?: string }> {
  const { isProjectTaskProvider } = await import("../project-orchestrator/types")
  if (!isProjectTaskProvider(start.provider)) return { start }
  const limit = hardLimit(start.provider, options.limit)
  if (!limit) return { start }
  try {
    const [{ getSubagentCatalog }, { gateTaskEngine }, { projectIdOfChat }] = await Promise.all([import("../subagents/catalog"), import("../project-orchestrator/engine-gate"), import("../subagents/routing-store")])
    const catalog = await (options.catalog ?? getSubagentCatalog)()
    const input = start.input
    const gate = gateTaskEngine({
      projectId: projectIdOfChat(String(input.chatId ?? "")), catalog, currentFromOwner: true, moveWhenLimited: true,
      current: { provider: start.provider, model: typeof input.model === "string" ? input.model : null, effort: null },
    })
    if (!gate.ok || gate.provider === start.provider) return { start }
    const next: Record<string, unknown> = Object.fromEntries(COMMON.filter((k) => input[k] !== undefined).map((k) => [k, input[k]]))
    if (gate.model) next.model = gate.model
    next.runId = typeof input.runId === "string" ? input.runId : createId()
    return { start: { ...start, provider: gate.provider, input: next }, movedFrom: start.provider, note: gate.moved ?? `${start.provider}: ${limit.text}; the turn runs on ${gate.provider}.` }
  } catch {
    return { start }
  }
}

/** The owner's routing rules for an automatic move: a provider the policy forbids (or leaves off its allowed list) is never moved to. */
function policyAllowsProvider(): (providerId: string) => boolean {
  try {
    const policy = getEffectiveRoutingPolicy(null)
    return (id) => !anyRefMatches(policy.forbid, id, null) && (policy.allow === null || anyRefMatches(policy.allow, id, null))
  } catch {
    return () => true
  }
}

function hardLimit(providerId: string, read?: (providerId: string) => { advisory?: boolean; until: number | null; text: string } | null): { until: number | null; text: string } | null {
  try {
    const limit = (read ?? defaultLimitReader)(providerId)
    return limit && !limit.advisory ? limit : null
  } catch {
    return null
  }
}
let defaultLimitReader: (providerId: string) => { advisory?: boolean; until: number | null; text: string } | null = () => null
void import("../usage-limits/runtime").then((module) => { defaultLimitReader = module.providerLimit }).catch(() => {})

/** Fields every engine's turn input shares (a provider switch keeps only these). */
const COMMON = ["subChatId", "chatId", "prompt", "documentContext", "deviceContext", "legacySubagentSelection", "cwd", "projectPath", "mode", "images"] as const

/**
 * The choice an explicit client pick stands for: the stored one itself when it already names the same provider and model (it keeps its
 * level), the pick with the stored effort kept when only the model differs, else the pick alone.
 */
export function explicitClientChoice(provider: string, model: string | null, stored: ModelChoice | null): ModelChoice {
  if (stored && stored.provider === provider && (stored.model ?? null) === model) return stored
  if (stored && stored.provider === provider) return { provider, model, effort: stored.effort, ...(stored.ultra ? { ultra: true } : {}) }
  return { provider, model, effort: "normal" }
}

function labelOf(catalog: ModelCatalog | null, providerId: string): { label?: string } {
  const label = catalog?.providers.find((p) => p.id === providerId)?.label
  return label ? { label } : {}
}

export async function routeHubTurn(start: TurnStart, options: { sqlite?: Database.Database; log?: (line: string) => void; purpose?: "hub" | "voice" | "locked"; /** The client's provider/model is the owner's own pick (`providerSource: "user"`): it wins over the stored override and replaces it. */ explicit?: boolean; /** The client named no provider (`provider: "auto"`). */ auto?: boolean; limit?: (providerId: string) => { advisory?: boolean; until: number | null; text: string } | null } = {}): Promise<{ start: TurnStart; route: TurnRoute }> {
  const log = options.log ?? ((line: string) => console.log(line))
  const input = start.input
  const subChatId = String(input.subChatId ?? "")
  const deviceContext = (input.deviceContext ?? null) as DeviceContext | null
  const locked = Boolean(deviceContext?.locked) || options.purpose === "locked"
  // The client may name the purpose (`provider: "auto"`); otherwise the turn's context says it.
  const purpose: ModelPurpose = options.purpose === "hub" ? "hub" : locked || options.purpose === "voice" || isVoiceTurn(deviceContext) ? "voice" : "hub"
  const sqlite = options.sqlite ?? getSqlite()
  const stored = subChatId ? readChatOverride(subChatId, sqlite) : null
  // The owner's own pick sent with the turn outranks a stale stored override; the stored one stays when it already says the same.
  const askedModel = typeof input.model === "string" && input.model ? input.model : null
  const explicitChoice = options.explicit && subChatId ? explicitClientChoice(start.provider, askedModel, stored) : null
  const spoken = purpose === "voice" ? readModelsConfig(sqlite).purposes.voice ?? null : null
  const own = spoken ? null : explicitChoice ?? stored
  let adopted = !spoken && explicitChoice !== null && explicitChoice !== stored
  const effective = own ? { choice: own, source: adopted ? "client" as const : "chat" as const } : effectiveChoice(readModelsConfig(sqlite), purpose)
  const keep = (reason: string): { start: TurnStart; route: TurnRoute } => {
    const route: TurnRoute = { purpose, source: effective.source, applied: false, reason, choice: effective.choice }
    log(`[models] hub turn sub=${subChatId.slice(-8)} purpose=${purpose} source=${effective.source} kept ${start.provider}/${String(input.model ?? "default")} (${reason})`)
    return { start, route }
  }
  if (!effective.choice) return keep("no setting")
  const catalog = await getModelCatalog().catch(() => null)
  // A local model stored under its other id (default `acp:local-…` for the assistant, which serves tasks only) runs on its `openai:` twin.
  const adapted = adaptChoiceToPurpose(catalog, effective.choice, purpose)
  if (adapted.mappedFrom) {
    log(`[models] hub turn sub=${subChatId.slice(-8)} ${adapted.mappedFrom} can't serve ${purpose}; its twin ${adapted.choice.provider} does`)
    effective.choice = adapted.choice
  }
  let entry = catalog?.providers.find((p) => p.id === effective.choice!.provider)
  // A client pick of a provider that no longer exists (a stale local selection on a device) must not break the
  // turn: fall back to the chat's stored choice, else the purpose's configured choice.
  if (adopted && catalog && !entry) {
    const configured = effectiveChoice(readModelsConfig(sqlite), purpose)
    const fallback = stored ?? configured.choice
    if (fallback) {
      log(`[models] hub turn sub=${subChatId.slice(-8)} client pick ${effective.choice.provider} is unusable; using ${fallback.provider}`)
      effective.choice = fallback
      ;(effective as { source: string }).source = stored ? "chat" : configured.source
      adopted = false
      entry = catalog.providers.find((p) => p.id === fallback.provider)
    }
  }
  // The voice model can't run now: the chat's own choice is next in line, as the Models screen promises.
  if (spoken && stored && catalog && (!entry?.available || !entry.purposes.includes(purpose))) {
    log(`[models] hub turn sub=${subChatId.slice(-8)} voice model ${effective.choice.provider} can't run; using the chat's ${stored.provider}`)
    effective.choice = adaptChoiceToPurpose(catalog, stored, purpose).choice
    ;(effective as { source: string }).source = "chat"
    entry = catalog.providers.find((p) => p.id === effective.choice!.provider)
  }
  if (catalog && !entry) return keep(`${effective.choice.provider} is not installed`)
  if (entry && !entry.available) return keep(`${entry.label}: ${entry.reason ?? "unavailable"}`)
  if (entry && !entry.purposes.includes(purpose)) return keep(`${entry.label} can't serve ${purpose}`)
  // The pick is servable: remember it as this chat's choice so every device (and a turn that names no provider) follows it.
  if (adopted && explicitChoice) writeChatOverride(subChatId, explicitChoice, sqlite)
  let resolved = resolveModelChoice(effective.choice, catalog)
  // The chosen provider is stopped on its usage limit: the run would only fail. The next one that can serve the purpose takes the turn, and the route says so.
  let movedFrom: string | undefined
  let movedNote: string | undefined
  const limit = hardLimit(resolved.provider, options.limit)
  if (limit && catalog) {
    const next = pickLimitFallback(catalog, purpose, resolved.provider, (id) => hardLimit(id, options.limit) !== null, locked, policyAllowsProvider())
    if (next) {
      movedFrom = resolved.provider
      movedNote = `${entry?.label ?? resolved.provider}: ${limit.text}; the turn runs on ${next.label}.`
      resolved = resolveModelChoice({ provider: next.id, model: null, effort: effective.choice.effort }, catalog)
    }
  }
  if (locked && resolved.provider !== "claude-code" && !isOpenAICompatibleProviderId(resolved.provider)) return keep(`${resolved.provider} can't run a lock-screen turn`)
  if (isOpenAICompatibleProviderId(resolved.provider) && !resolved.modelId) return keep(`${resolved.provider} needs a model`)

  let next: Record<string, unknown>
  if (resolved.provider === start.provider) {
    next = { ...input }
    if (resolved.modelId) next.model = resolved.modelId
    else delete next.model
  } else {
    // Another engine: its own session and run id; nothing provider-specific carries over.
    next = Object.fromEntries(COMMON.filter((k) => input[k] !== undefined).map((k) => [k, input[k]]))
    if (resolved.modelId) next.model = resolved.modelId
    next.runId = typeof input.runId === "string" ? input.runId : createId()
  }
  if (resolved.provider === "claude-code") {
    if (resolved.maxThinkingTokens) next.maxThinkingTokens = resolved.maxThinkingTokens
    else delete next.maxThinkingTokens
  }
  // The choice's level and «Ультракод» replace whatever the client asked for.
  if (resolved.reasoning) next.reasoning = resolved.reasoning
  else delete next.reasoning
  const route: TurnRoute = {
    purpose, source: effective.source, applied: true, choice: effective.choice,
    ran: { provider: resolved.provider, model: resolved.modelId ?? null, ...labelOf(catalog, resolved.provider) },
    ...(movedFrom ? { movedFrom, note: movedNote, asked: { provider: movedFrom, model: effective.choice.model ?? null, ...labelOf(catalog, movedFrom) } } : {}),
    // What the client asked for: only when it named a provider (a turn that asked for nothing has nothing to differ from).
    ...(!movedFrom && !options.auto ? { asked: { provider: start.provider, model: askedModel, ...labelOf(catalog, start.provider) } } : {}),
  }
  log(`[models] hub turn sub=${subChatId.slice(-8)} purpose=${purpose} source=${effective.source} → ${resolved.provider}/${resolved.modelId ?? "default"}${resolved.reasoning ? ` · ${resolved.reasoning.level ?? "default"}${resolved.reasoning.ultra ? "+ultra" : ""}` : ""} (asked ${start.provider}/${String(input.model ?? "default")})`)
  return { start: { ...start, provider: resolved.provider, input: next }, route }
}
