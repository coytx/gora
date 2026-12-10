/**
 * The project-task side of the one selection gate (subagents/routing-policy.ts):
 * create, retry, reassign and a resumed turn all ask `gateTaskEngine` which
 * engine runs. It applies the owner's routing policy to AI choices (an owner's
 * own action only gets warnings), walks the ranked candidates until one
 * resolves strictly against the catalog, and says in notes what it changed.
 */
import { isPolicyActive, type EffectiveRoutingPolicy } from "../../../shared/subagent-routing"
import { resolveProfile, type ProfileOverrides, type RoutingRequirement } from "../../../shared/model-profiles"
import type { SubagentCatalog } from "../../../shared/subagent-selection"
import { applyEffortCeiling, explicitOnlyRefusal, selectSubagent, type RoutingDefault } from "../subagents/routing-policy"
import { fallbackNote, isUsableEntry } from "../subagents/routing"
import { childrenOnSlot } from "../subagents/child-slots"
import { getEffectiveRoutingPolicy, readProfileOverrides } from "../subagents/routing-store"
import { resolveTaskEngine } from "./engine-catalog"
import { slotKeyOf } from "./slot-key"
import { isProjectTaskProvider } from "./types"

export interface EngineRef { provider: string; model: string | null; effort: string | null }

export interface GateInput {
  projectId: string | null
  taskKind?: string | null
  requires?: readonly RoutingRequirement[]
  /** Named by the caller: never replaced, only checked against the policy. */
  explicit?: { provider: string; model?: string | null; effort?: string | null }
  /** Nothing named: this engine stays when the policy allows it, else the next best takes the work. */
  current?: EngineRef
  /** Where an unnamed choice starts: the owner's default, the main chat's own engine. */
  defaults?: readonly RoutingDefault[]
  catalog: SubagentCatalog
  origin?: "ai" | "owner"
  /** The owner explicitly asked for the named engine (lets an explicit-only, slow/unreliable one through). */
  ownerRequested?: boolean
  /** A resumed turn: the current engine is also replaced when it cannot take work now (usage limit), not only when the policy forbids it. */
  moveWhenLimited?: boolean
  /** `current` is the owner's own choice (a chat's engine): the policy never moves it, only a limit does; alternatives still follow the policy. */
  currentFromOwner?: boolean
  policy?: EffectiveRoutingPolicy | null
  overrides?: ProfileOverrides | null
}

export type GateResult =
  | { ok: true; provider: string; model: string | null; effort: string | null; moved: string | null; notes: string[]; warnings: string[]; rationale: string[] }
  | { ok: false; error: string }

const busyLocal = (provider: string): boolean => {
  try { return childrenOnSlot(slotKeyOf(provider)) > 0 } catch { return false }
}

/**
 * Why an AI may not name this engine, or null: it is marked slow/unreliable (explicit only) and the owner did not ask for it.
 * Checked for every named engine, whether or not the owner's routing policy is active.
 */
export function explicitOnlyProblem(catalog: SubagentCatalog | null | undefined, provider: string, model: string | null): string | null {
  const entry = catalog?.providers.find((item) => item.id === provider)
  const checked = model ?? entry?.defaultModelId ?? entry?.ownDefaultModelId ?? null
  let overrides: ProfileOverrides | null = null
  try { overrides = readProfileOverrides() } catch { /* no stored overrides readable: built-in profile only */ }
  const profile = resolveProfile(provider, checked, { toolCalls: entry?.models.find((item) => item.id === checked)?.toolCalls, kind: entry?.kind }, overrides)
  return explicitOnlyRefusal(provider, checked, profile)
}

/** Whether anything in the policy, the kind or the requirements asks for the gate (an empty policy changes nothing). */
export function gateWanted(input: { policy: EffectiveRoutingPolicy | null; taskKind?: string | null; requires?: readonly RoutingRequirement[] }): boolean {
  return isPolicyActive(input.policy) || !!input.taskKind || !!input.requires?.length
}

export function gateTaskEngine(input: GateInput): GateResult {
  const policy = input.policy === undefined ? getEffectiveRoutingPolicy(input.projectId) : input.policy
  const overrides = input.overrides === undefined ? readProfileOverrides() : input.overrides
  const origin = input.origin ?? "ai"
  const base = { taskKind: input.taskKind, requires: input.requires, catalog: input.catalog, policy, overrides, includeApiAgents: false, busy: busyLocal, origin, ownerRequested: input.ownerRequested } as const
  const notes: string[] = []
  const keepEffort = (effort: string | null | undefined) => {
    if (origin === "owner") return effort ?? null
    const clamped = applyEffortCeiling(effort, policy)
    if (clamped.note) notes.push(clamped.note)
    return clamped.effort
  }
  if (input.explicit) {
    const result = selectSubagent({ ...base, explicit: input.explicit })
    if (result.refusal) return { ok: false, error: result.refusal }
    return { ok: true, provider: input.explicit.provider, model: input.explicit.model ?? null, effort: keepEffort(input.explicit.effort), moved: null, notes, warnings: result.warnings, rationale: result.rationale }
  }
  if (input.current) {
    const own = input.currentFromOwner ? { refusal: undefined, warnings: [] as string[], rationale: [] as string[] } : selectSubagent({ ...base, explicit: input.current })
    // A limit is the caller's own refusal to make (retry says "pass another provider"): only the policy moves work here.
    const entry = input.catalog.providers.find((item) => item.id === input.current!.provider)
    const stuck = input.moveWhenLimited && !!entry && !isUsableEntry(entry)
    if (!own.refusal && !stuck) return { ok: true, ...input.current, effort: keepEffort(input.current.effort), moved: null, notes, warnings: own.warnings, rationale: own.rationale }
  }
  const defaults: RoutingDefault[] = [
    ...(input.current ? [{ provider: input.current.provider, model: input.current.model, effort: input.current.effort, source: "its current engine" }] : []),
    ...(input.defaults ?? []),
  ]
  const result = selectSubagent({ ...base, defaults })
  if (result.refusal) return { ok: false, error: result.refusal }
  let firstProblem: string | null = null
  for (const candidate of result.ordered) {
    if (!isProjectTaskProvider(candidate.provider)) continue
    const effort = candidate.effort ?? (candidate.provider === input.current?.provider && candidate.model === input.current?.model ? input.current?.effort ?? null : null)
    const resolved = resolveTaskEngine({ provider: candidate.provider, model: candidate.model, effort }, input.catalog)
    if (!resolved.ok) { firstProblem ??= resolved.error; continue }
    const first = defaults[0]
    const entry = input.catalog.providers.find((item) => item.id === first?.provider)
    const sameAsFirst = first && first.provider === candidate.provider && (first.model == null || candidate.model === first.model)
    const moved = sameAsFirst ? null
      : entry && !isUsableEntry(entry) ? fallbackNote(entry, input.catalog.providers.find((item) => item.id === candidate.provider)!)
      : `Routing chose ${candidate.label}${first ? ` instead of ${first.provider}${first.model ? `/${first.model}` : ""}` : ""}: ${result.rationale[0]}`
    return { ok: true, provider: resolved.provider, model: resolved.model, effort: keepEffort(resolved.effort), moved, notes: [...notes, ...resolved.notes], warnings: [], rationale: result.rationale }
  }
  return { ok: false, error: `No engine can take this task under the owner's routing rules. ${firstProblem ?? result.rationale.join(" ")}`.trim() }
}

/**
 * What the owner should be told when they move a task to an engine themselves: the policy does not refuse an owner's own choice, but
 * an engine it forbids, a tier above the ceiling or one stopped on its usage limit is named. Empty when nothing applies.
 */
export async function ownerEngineWarnings(projectId: string | null, engine: { provider: string; model?: string | null }): Promise<string[]> {
  try {
    const { getSubagentCatalog } = await import("../subagents/catalog")
    const catalog = await getSubagentCatalog()
    const gate = gateTaskEngine({ projectId, catalog, origin: "owner", explicit: { provider: engine.provider, model: engine.model ?? null } })
    const entry = catalog.providers.find((item) => item.id === engine.provider)
    return [
      ...(gate.ok ? gate.warnings : []),
      ...(entry?.limited && !entry.limited.advisory ? [`${entry.label}: ${entry.limited.text}. A run on it will fail until then.`] : []),
    ]
  } catch {
    return []
  }
}
