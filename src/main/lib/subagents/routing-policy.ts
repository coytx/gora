/**
 * The one gate every AI-initiated engine choice goes through (Task children,
 * project_tasks create / retry / reassign, automations, resumed task turns):
 * `selectSubagent`. Pure and deterministic; callers load the catalog, the
 * policy and the profile overrides. It returns the candidates in the order to
 * try (the caller walks them until one validates) and a plain explanation.
 *
 *  1. Pool: every (provider, model) of the catalog that is usable now, not
 *     stopped on a per-model limit, can do tool work and meets `requires`.
 *  2. Policy (AI choices only): forbid always wins, then allow, then the
 *     owner ceiling (highest model tier).
 *  3. A named provider/model is never moved: it passes the policy or is
 *     refused with the allowed alternatives. Priority never overrides it.
 *  4. Ranking: the owner's priorities for the task kind in order (strict:
 *     only these), then a score from the profile (strengths, weaknesses,
 *     speed, cost, headroom, a busy local slot), the defaults as a bonus,
 *     ties by the fixed engine order.
 *  5. onLimit: when the engine the owner's priorities/defaults point at is
 *     at its limit, the work moves on, waits for an answer, or is refused.
 */
import { parseModelId } from "../project-orchestrator/model-catalog"
import { resolveProfile, unmetRequirement, type ModelProfile, type ProfileOverrides, type RoutingRequirement } from "../../../shared/model-profiles"
import {
  anyRefMatches,
  clampEffort,
  refMatches,
  tierAllowed,
  type EffectiveRoutingPolicy,
} from "../../../shared/subagent-routing"
import type { SubagentCatalog, SubagentCatalogEntry, SubagentCatalogModel } from "../../../shared/subagent-selection"
import { isOpenAICompatibleProviderId } from "../../../shared/openai-compatible"
import { FALLBACK_ORDER, isUsableEntry } from "./routing"

/** The kind a built-in `subagent_type` stands for when the owner mapped nothing. */
const BUILTIN_SUBAGENT_KIND: Record<string, string> = { explore: "explore", browser: "research" }

export interface RoutingDefault { provider: string; model?: string | null; effort?: string | null; source: string }

export interface SelectSubagentInput {
  taskKind?: string | null
  subagentType?: string | null
  requires?: readonly RoutingRequirement[]
  explicit?: { provider?: string; model?: string | null; effort?: string | null }
  /** Where an omitted choice comes from, in order: Settings default, the parent's own engine. */
  defaults?: readonly RoutingDefault[]
  catalog: SubagentCatalog
  policy: EffectiveRoutingPolicy | null
  overrides?: ProfileOverrides | null
  /** API agents (`openai:<id>`) run only as Task children. */
  includeApiAgents: boolean
  /** Whether a local model's single slot is taken now. */
  busy?: (provider: string, model: string | null) => boolean
  /** The first default is the parent's own engine, inherited: it leads whatever the kind of work scores (owner priorities still come first). */
  pinFirstDefault?: boolean
  /** `owner`: an owner's own action; the policy does not refuse it, it only warns. */
  origin?: "ai" | "owner"
  /** The owner explicitly asked for the named engine: lets an explicit-only (slow/unreliable) one through. */
  ownerRequested?: boolean
}

export interface RoutingCandidate {
  provider: string
  /** null: the provider's own default model. */
  model: string | null
  effort: string | null
  label: string
  score: number
  reasons: string[]
  profile: ModelProfile
}

export interface RoutingExclusion { provider: string; model: string | null; code: "explicit-only" | "unusable" | "limit" | "tools" | "requires" | "forbidden" | "not-allowed" | "tier" | "strict"; reason: string }

export interface SelectSubagentResult {
  taskKind: string | null
  ordered: RoutingCandidate[]
  excluded: RoutingExclusion[]
  /** Plain sentences: why the first candidate leads, what was left out. */
  rationale: string[]
  /** Set when nothing may run: the words the caller returns to the agent. */
  refusal?: string
  /** An owner action that the policy would have refused. */
  warnings: string[]
}

const label = (provider: string, model: string | null) => (model ? `${provider}/${model}` : provider)
const providerOrder = (provider: string) => {
  const index = FALLBACK_ORDER.indexOf(provider)
  return index < 0 ? FALLBACK_ORDER.length : index
}

export function resolveTaskKind(input: Pick<SelectSubagentInput, "taskKind" | "subagentType" | "policy">): string | null {
  if (input.taskKind?.trim()) return input.taskKind.trim().toLowerCase()
  const type = input.subagentType?.trim()
  if (!type) return null
  return input.policy?.subagentTypes[type] ?? BUILTIN_SUBAGENT_KIND[type] ?? null
}

/** Codex lists one id per level; the pool keeps one per base model (the middle level, else the first). */
function representativeModels(models: readonly SubagentCatalogModel[]): SubagentCatalogModel[] {
  const groups = new Map<string, SubagentCatalogModel[]>()
  for (const model of models) {
    const base = parseModelId(model.id).base
    groups.set(base, [...(groups.get(base) ?? []), model])
  }
  const prefer = ["", "medium", "high"]
  return [...groups.values()].map((group) => {
    for (const level of prefer) {
      const found = group.find((model) => (parseModelId(model.id).effort ?? "") === level)
      if (found) return found
    }
    return group[0]!
  })
}

interface PoolItem { entry: SubagentCatalogEntry; model: SubagentCatalogModel | null }

function poolOf(catalog: SubagentCatalog, includeApiAgents: boolean): PoolItem[] {
  const pool: PoolItem[] = []
  for (const entry of catalog.providers) {
    if (!entry.codingSubagentSupported) continue
    if (!includeApiAgents && isOpenAICompatibleProviderId(entry.id)) continue
    const models = representativeModels(entry.models)
    for (const model of models) pool.push({ entry, model })
    if (!models.length || (entry.supportsProviderDefault && !entry.defaultModelId)) pool.push({ entry, model: null })
  }
  return pool
}

function profileOf(item: PoolItem, overrides: ProfileOverrides | null | undefined): ModelProfile {
  return resolveProfile(item.entry.id, item.model?.id ?? item.entry.defaultModelId ?? item.entry.ownDefaultModelId ?? null, { toolCalls: item.model?.toolCalls, kind: item.entry.kind }, overrides ?? null)
}

interface Scored { item: PoolItem; profile: ModelProfile; score: number; reasons: string[]; priorityRank: number; effort: string | null; defaultIndex: number }

function scoreItem(item: PoolItem, profile: ModelProfile, kind: string | null, input: SelectSubagentInput): { score: number; reasons: string[] } {
  let score = 0
  const reasons: string[] = []
  if (kind) {
    if (profile.strengths.includes(kind)) { score += 30; reasons.push(`strong at ${kind}`) }
    if (profile.weakAt.includes(kind)) { score -= 40; reasons.push(`weak at ${kind}`) }
    if (kind === "bulk" || kind === "explore") score += profile.speed * 2
    if (kind === "bulk") {
      const bonus = { free: 15, low: 8, mid: 0, high: -8 }[profile.cost]
      score += bonus
      if (bonus >= 8) reasons.push(profile.cost === "free" ? "free" : "cheap")
    }
  } else {
    score += profile.speed
  }
  const used = item.entry.usedPercent
  if (used != null) {
    score += Math.max(0, 100 - used) / 5
    if (used >= 80) reasons.push(`${Math.round(used)}% of its usage window used`)
  } else {
    score += 10
  }
  if (profile.cost === "high") score -= 4
  if ((item.entry.kind === "local" || item.entry.kind === "api-agent") && input.busy?.(item.entry.id, item.model?.id ?? null)) { score -= 25; reasons.push("its single local slot is busy") }
  if (item.model && item.model.id === item.entry.defaultModelId) score += 3
  return { score, reasons }
}

function priorityLists(policy: EffectiveRoutingPolicy | null, kind: string | null) {
  const lists: Array<{ entry: EffectiveRoutingPolicy["priorities"][number]; kind: string }> = []
  if (!policy) return lists
  if (kind) for (const entry of policy.priorities) if (entry.taskKind.toLowerCase() === kind) lists.push({ entry, kind })
  for (const entry of policy.priorities) if (entry.taskKind === "*") lists.push({ entry, kind: "*" })
  return lists
}

type Gate = { ok: true } | { ok: false; code: "forbidden" | "not-allowed" | "tier"; reason: string }

/** Forbid, then allow, then the tier ceiling, for one engine. */
export function checkPolicy(policy: EffectiveRoutingPolicy | null, provider: string, model: string | null, profile: ModelProfile): Gate {
  if (!policy) return { ok: true }
  const name = label(provider, model)
  if (anyRefMatches(policy.forbid, provider, model)) return { ok: false, code: "forbidden", reason: `${name} is on the owner's forbidden list` }
  if (policy.allow !== null && !anyRefMatches(policy.allow, provider, model)) return { ok: false, code: "not-allowed", reason: `${name} is not on the owner's allowed list` }
  if (!tierAllowed(profile.tier, policy.ceiling)) return { ok: false, code: "tier", reason: `${name} is a "${profile.tier}" tier model and the owner's ceiling is "${policy.ceiling.maxTier}"` }
  return { ok: true }
}

/** The refusal for an AI naming an engine marked explicit-only (slow/unreliable), or null. */
export function explicitOnlyRefusal(provider: string, model: string | null, profile: ModelProfile): string | null {
  if (!profile.explicitOnly) return null
  return `${label(provider, model)} is marked slow/unreliable: it is used only when the owner explicitly asks for it. Nothing was started. ` +
    "Pick another engine; if the owner really asked for this one, repeat the call with ownerRequested: true."
}

/** The effort an AI asked for, lowered to the owner's ceiling; the note says so. */
export function applyEffortCeiling(effort: string | null | undefined, policy: EffectiveRoutingPolicy | null): { effort: string | null; note: string | null } {
  if (!policy) return { effort: effort ?? null, note: null }
  const clamped = clampEffort(effort, policy.ceiling)
  return { effort: clamped.effort, note: clamped.changed ? `The owner's ceiling allows effort up to "${policy.ceiling.maxEffort}": "${effort}" was lowered to "${clamped.effort}".` : null }
}

export function selectSubagent(input: SelectSubagentInput): SelectSubagentResult {
  const ownerAction = input.origin === "owner"
  const policy = ownerAction ? null : input.policy
  const kind = resolveTaskKind({ taskKind: input.taskKind, subagentType: input.subagentType, policy: input.policy })
  const warnings: string[] = []
  const excluded: RoutingExclusion[] = []
  const exclude = (item: PoolItem, code: RoutingExclusion["code"], reason: string) =>
    excluded.push({ provider: item.entry.id, model: item.model?.id ?? null, code, reason })

  // A named engine passes the policy or is refused: it is never replaced by another one.
  if (input.explicit?.provider !== undefined) {
    const entry = input.catalog.providers.find((item) => item.id === input.explicit!.provider)
    const wanted = input.explicit.model?.trim() || null
    const checked = wanted ?? entry?.defaultModelId ?? entry?.ownDefaultModelId ?? null
    const profile = resolveProfile(input.explicit.provider, checked, { toolCalls: entry?.models.find((model) => model.id === checked)?.toolCalls, kind: entry?.kind }, input.overrides ?? null)
    const gate = checkPolicy(input.policy, input.explicit.provider, checked, profile)
    if (!gate.ok) {
      if (ownerAction) warnings.push(`${gate.reason}; it was allowed because you chose it yourself.`)
      else {
        const alternatives = selectSubagent({ ...input, explicit: undefined }).ordered.slice(0, 3)
        return {
          taskKind: kind, ordered: [], excluded, warnings,
          rationale: [gate.reason],
          refusal: `Refused by the owner's routing policy: ${gate.reason}. Nothing was started.` +
            (alternatives.length ? ` Allowed now: ${alternatives.map((candidate) => label(candidate.provider, candidate.model)).join("; ")}.` : " No other engine is allowed and usable now."),
        }
      }
    }
    if (!ownerAction && !input.ownerRequested) {
      const refusal = explicitOnlyRefusal(input.explicit.provider, checked, profile)
      if (refusal) return { taskKind: kind, ordered: [], excluded, warnings, rationale: [refusal], refusal }
    }
    const candidate: RoutingCandidate = { provider: input.explicit.provider, model: wanted, effort: input.explicit.effort ?? null, label: label(input.explicit.provider, wanted), score: 0, reasons: ["named by the caller"], profile }
    return { taskKind: kind, ordered: [candidate], excluded, warnings, rationale: [`${candidate.label} was named explicitly${gate.ok ? "" : " by the owner"}.`] }
  }

  const lists = priorityLists(policy, kind)
  const strictLists = lists.filter((list) => list.entry.strict)
  const scored: Scored[] = []
  const unavailable: Scored[] = []
  for (const item of poolOf(input.catalog, input.includeApiAgents)) {
    const profile = profileOf(item, input.overrides)
    const gate = checkPolicy(policy, item.entry.id, item.model?.id ?? null, profile)
    if (!gate.ok) { exclude(item, gate.code, gate.reason); continue }
    let priorityRank = Number.POSITIVE_INFINITY
    let effort: string | null = null
    let offset = 0
    for (const list of lists) {
      const index = list.entry.prefer.findIndex((ref) => refMatches(ref, item.entry.id, item.model?.id ?? item.entry.defaultModelId ?? null))
      if (index >= 0) { priorityRank = offset + index; effort = list.entry.prefer[index]!.effort ?? null; break }
      offset += list.entry.prefer.length
    }
    if (strictLists.length && !strictLists.some((list) => list.entry.prefer.some((ref) => refMatches(ref, item.entry.id, item.model?.id ?? item.entry.defaultModelId ?? null)))) {
      exclude(item, "strict", `the owner's list for ${kind ?? "any work"} allows only specific engines`)
      continue
    }
    const defaultIndex = (input.defaults ?? []).findIndex((def) => def.provider === item.entry.id && (def.model == null ? item.model === null || item.model.id === item.entry.defaultModelId : parseModelId(def.model).base === parseModelId(item.model?.id ?? "").base))
    if (profile.explicitOnly && !ownerAction && defaultIndex < 0) { exclude(item, "explicit-only", `${label(item.entry.id, item.model?.id ?? null)} is slow/unreliable, explicit only`); continue }
    if (defaultIndex >= 0 && effort === null) effort = input.defaults![defaultIndex]!.effort ?? null
    const { score, reasons } = scoreItem(item, profile, kind, input)
    const row: Scored = { item, profile, score: score + (defaultIndex >= 0 ? (kind && !input.pinFirstDefault ? 15 - defaultIndex * 7 : 1000 - defaultIndex * 100) : 0), reasons: defaultIndex >= 0 ? [...reasons, input.defaults![defaultIndex]!.source] : reasons, priorityRank, effort, defaultIndex }
    const modelLimit = item.model?.limited && !item.model.limited.advisory ? item.model.limited : null
    if (!isUsableEntry(item.entry)) { unavailable.push(row); exclude(item, "unusable", `${label(item.entry.id, item.model?.id ?? null)}: ${item.entry.status ?? item.entry.detail ?? "not usable now"}`); continue }
    if (modelLimit) { unavailable.push(row); exclude(item, "limit", `${label(item.entry.id, item.model!.id)} is ${modelLimit.text}`); continue }
    if (item.model?.toolCalls === "fails") { exclude(item, "tools", `${label(item.entry.id, item.model.id)} failed the tool-call test`); continue }
    const unmet = unmetRequirement(profile, input.requires)
    if (unmet) { exclude(item, "requires", `${label(item.entry.id, item.model?.id ?? null)} cannot meet "${unmet}"`); continue }
    scored.push(row)
  }
  // Ranks can be Infinity (no owner priority): compare them explicitly, never by subtraction.
  const compare = (a: Scored, b: Scored) => {
    if (a.priorityRank !== b.priorityRank) return a.priorityRank < b.priorityRank ? -1 : 1
    return b.score - a.score || providerOrder(a.item.entry.id) - providerOrder(b.item.entry.id) ||
      (a.item.model?.id ?? "").localeCompare(b.item.model?.id ?? "")
  }
  scored.sort(compare)

  // The engine the owner's rules point at is at its limit: move on, ask, or refuse, as the policy says.
  if (policy && policy.onLimit !== "next-priority") {
    const wanted = [...scored, ...unavailable].filter((row) => row.priorityRank !== Number.POSITIVE_INFINITY || row.defaultIndex >= 0).sort(compare)[0]
    if (wanted && unavailable.includes(wanted)) {
      const why = excluded.find((item) => item.provider === wanted.item.entry.id && item.model === (wanted.item.model?.id ?? null))?.reason ?? "not usable now"
      return {
        taskKind: kind, ordered: [], excluded, warnings, rationale: [why],
        refusal: policy.onLimit === "refuse"
          ? `${why}. The owner's routing policy says not to move the work to another engine, so nothing was started. Report this to the owner.`
          : `${why}. The owner's routing policy says to ask before using another engine: ask the owner which engine to use, then name it explicitly.`,
      }
    }
  }

  const ordered: RoutingCandidate[] = scored.map((row) => {
    // The owner's exact default (a Codex id with its level) wins over the pool's representative of that base model.
    const exact = row.defaultIndex >= 0 ? input.defaults![row.defaultIndex]!.model ?? null : null
    return { ...candidateOf(row), model: exact ?? row.item.model?.id ?? null, label: label(row.item.entry.id, exact ?? row.item.model?.id ?? null) }
  })
  function candidateOf(row: Scored): RoutingCandidate {
    return {
    provider: row.item.entry.id, model: row.item.model?.id ?? null, effort: row.effort, label: label(row.item.entry.id, row.item.model?.id ?? null),
    score: Math.round(row.score * 10) / 10,
    reasons: [...(Number.isFinite(row.priorityRank) ? [`owner priority #${row.priorityRank + 1}`] : []), ...row.reasons],
    profile: row.profile,
    }
  }
  const rationale: string[] = []
  const top = ordered[0]
  if (top) {
    rationale.push(`${top.label} leads${kind ? ` for ${kind}` : ""}: ${top.reasons.length ? top.reasons.join(", ") : "best overall score"}.`)
  } else {
    rationale.push("No engine is both allowed by the owner's policy and usable now.")
  }
  const byCode = (code: RoutingExclusion["code"]) => excluded.filter((item) => item.code === code)
  for (const code of ["explicit-only", "forbidden", "not-allowed", "tier", "limit", "unusable", "tools", "requires"] as const) {
    const items = byCode(code)
    if (items.length) rationale.push(`Left out (${code}): ${items.slice(0, 4).map((item) => item.reason).join("; ")}${items.length > 4 ? `; and ${items.length - 4} more` : ""}.`)
  }
  return { taskKind: kind, ordered, excluded, rationale, warnings }
}

/** The line a defaulted choice carries when the first candidate was not the one asked for. */
export function movedNote(wanted: string, chosen: RoutingCandidate, why: string): string {
  return `${wanted} ${why}; the work was moved to ${chosen.label} (${chosen.reasons[0] ?? "next best"}).`
}

/** The catalog the agent reads: every model with its profile and policy state; forbidden ones stay listed with the reason. */
export function annotateCatalog(catalog: SubagentCatalog, policy: EffectiveRoutingPolicy | null, overrides: ProfileOverrides | null, kinds: readonly string[] = []): SubagentCatalog {
  return {
    providers: catalog.providers.map((entry) => {
      const models = (entry.models.length ? entry.models : []).map((model) => {
        const profile = resolveProfile(entry.id, model.id, { toolCalls: model.toolCalls, kind: entry.kind }, overrides)
        const gate = checkPolicy(policy, entry.id, model.id, profile)
        const rank = (kind: string) => {
          const list = policy?.priorities.find((item) => item.taskKind.toLowerCase() === kind)
          const index = list?.prefer.findIndex((ref) => refMatches(ref, entry.id, model.id)) ?? -1
          return index >= 0 ? `preferred#${index + 1}(${kind})` : null
        }
        const preferred = kinds.map(rank).filter((item): item is string => !!item)
        return {
          ...model,
          profile: { strengths: profile.strengths, weakAt: profile.weakAt, speed: profile.speed, cost: profile.cost, tier: profile.tier, tools: profile.tools, vision: profile.vision, ...(profile.contextTokens ? { contextTokens: profile.contextTokens } : {}), ...(profile.note ? { note: profile.note } : {}), ...(profile.explicitOnly ? { explicitOnly: true } : {}) },
          policy: gate.ok ? (profile.explicitOnly ? "explicit only (slow/unreliable): name it only when the owner asked" : preferred.length ? preferred.join(",") : "allowed") : `forbidden: ${gate.reason}`,
        }
      })
      const allBlocked = models.length > 0 && models.every((model) => model.policy?.startsWith("forbidden"))
      const providerGate = checkPolicy(policy, entry.id, null, resolveProfile(entry.id, null, { kind: entry.kind }, overrides))
      if ((allBlocked || (!models.length && !providerGate.ok)) && entry.state !== "not-configured") {
        const reason = !providerGate.ok ? providerGate.reason : models[0]!.policy!.replace(/^forbidden: /, "")
        return { ...entry, models: models.length ? models : entry.models, state: "forbidden" as const, status: `forbidden by owner policy: ${reason}` }
      }
      return { ...entry, models: models.length ? models : entry.models }
    }),
  }
}
