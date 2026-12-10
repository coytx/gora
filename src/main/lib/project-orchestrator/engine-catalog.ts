import { claudeReasoningFallback, REASONING_LEVELS, sortReasoningLevels, type UltraMode } from "../../../shared/model-config"
import type { SubagentCatalog, SubagentCatalogEntry, SubagentProviderKind } from "../../../shared/subagent-selection"
import { claudeTaskEfforts, claudeTaskUltra, splitTaskEffort, TASK_EFFORT_MAX_LENGTH, ULTRA_EFFORT, ultraTaskEffort } from "../../../shared/task-effort"
import { isOpenAICompatibleProviderId } from "../../../shared/openai-compatible"
import { resolveProfile } from "../../../shared/model-profiles"
import { isClaudeFullModelId, parseModelId } from "./model-catalog"

/**
 * The engines the project's main agent can give a task: the managed coding
 * catalog (`getSubagentCatalog`) in the compact shape `project_tasks
 * action=providers` and the orchestrator prompt show, and the strict check of
 * an orchestrator's provider/model/effort choice against it. Pure: callers
 * load the catalog.
 */

export interface EngineModelView {
  /** Exactly what `create` accepts as `model`. */
  id: string
  name?: string
  /** Values `create` accepts as `effort` with this model. */
  efforts?: string[]
  /** Effort used when the model is named without one. */
  defaultEffort?: string
  /**
   * `effort: "ultra"` («Ультракод») with this model: `native` = the provider's
   * own mode (Claude ultracode, a Codex `[ultra]` id); `fanout` = its level
   * (the chosen one, else the deepest) plus a guide to split the work over
   * managed Task children. `ultra:<level>` picks the level where the mode keeps one.
   */
  ultra?: UltraMode
  /** Slow or unreliable by track record: no task is routed to it unless the owner explicitly asked (pass ownerRequested). */
  explicitOnly?: boolean
}

export interface EngineProviderView {
  id: string
  label: string
  kind?: SubagentProviderKind
  available: boolean
  /** Live availability in words: "available (42% …)", "limited until …", "not configured". */
  status?: string
  /** Why it is unavailable, or a catalog caveat. */
  detail?: string
  /** Stopped on its usage limit now ("limited until 10 Nov, 20:00 (Europe/Moscow): usage limit reached"): create and retry on it are refused. */
  limited?: string
  /** `limited` is only a window reading (extra usage may apply): tasks still start. */
  limitedAdvisory?: boolean
  hint?: string
  /** Model used when `model` is omitted; null = the provider's own current default. */
  defaultModel: string | null
  /** That own default, where the provider's config names it (Kimi): what an omitted model runs on. */
  ownDefaultModel?: string
  models: EngineModelView[]
  /** Any model id passes when the list is empty (the provider does not list its models). */
  modelsListed: boolean
}

/** The words a model id can carry as its level: `[high]`, `[ultra]`. `opus[1m]` is a model of its own, not a level. */
const ID_EFFORT_WORDS: ReadonlySet<string> = new Set([...REASONING_LEVELS.filter(level => level !== "off" && level !== "on"), ULTRA_EFFORT])

/** `gpt-6-luna[high]` → base + effort; ids with `=` attributes (Cursor) and other suffixes (`[1m]`) stay whole. */
function effortSuffix(id: string): { base: string; effort: string | null } {
  if (id.includes("=")) return { base: id, effort: null }
  const parsed = parseModelId(id)
  return parsed.effort && ID_EFFORT_WORDS.has(parsed.effort) ? parsed : { base: id, effort: null }
}

/** The level a model id itself carries (`gpt-6-luna[high]` → high, `…[ultra]` → ultra); null for a plain id. */
export function modelIdEffort(id: string | null | undefined): string | null {
  return id ? effortSuffix(id.trim()).effort : null
}

/** Whether the provider lists this base's levels as ids (`gpt-6-luna[high]`): the level then travels in the model id. */
function levelInId(entry: SubagentCatalogEntry, base: string): boolean {
  return entry.models.some(item => {
    const parsed = effortSuffix(item.id)
    return parsed.effort !== null && parsed.base === base
  })
}

/** Group `base[effort]` ids into one model with its efforts; keep the rest as they are. */
function groupModels(entry: SubagentCatalogEntry): { models: EngineModelView[]; defaultModel: string | null } {
  const models: EngineModelView[] = []
  const byBase = new Map<string, EngineModelView>()
  const fromIds = new Set<EngineModelView>()
  for (const model of entry.models) {
    const { base, effort } = effortSuffix(model.id)
    if (!effort) {
      const name = model.name && model.name !== model.id ? model.name : null
      const existing = byBase.get(base)
      if (existing) {
        // The bare row of a model whose `[level]` rows came first: it adds what the ids did not say.
        if (name && !existing.name) existing.name = name
        if (model.efforts?.length && !existing.efforts?.length) existing.efforts = [...model.efforts]
        if (model.ultra && !existing.ultra) existing.ultra = model.ultra
        continue
      }
      const explicitOnly = (model.profile ?? resolveProfile(entry.id, model.id, { kind: entry.kind })).explicitOnly
      const view: EngineModelView = {
        id: model.id,
        ...(name ? { name } : {}),
        ...(explicitOnly ? { explicitOnly: true } : {}),
        ...(model.efforts?.length ? { efforts: [...model.efforts] } : {}),
        ...(model.ultra ? { ultra: model.ultra } : {}),
      }
      byBase.set(base, view)
      models.push(view)
      continue
    }
    let view = byBase.get(base)
    if (!view) {
      view = { id: base, efforts: [] }
      byBase.set(base, view)
      models.push(view)
    }
    fromIds.add(view)
    // A Codex `[ultra]` id is its multi-agent mode, not a level.
    if (effort === ULTRA_EFFORT) {
      view.ultra = "native"
      continue
    }
    if (!view.efforts) view.efforts = []
    if (!view.efforts.includes(effort)) view.efforts.push(effort)
  }
  // Levels in the id but no `[ultra]`: «Ультракод» runs at one of them with Gora's fan-out guide (as in a chat).
  for (const view of fromIds) if (!view.ultra && view.efforts?.length) view.ultra = "fanout"
  const fallback = entry.defaultModelId ? effortSuffix(entry.defaultModelId) : null
  if (fallback?.effort && fallback.effort !== ULTRA_EFFORT) {
    const view = byBase.get(fallback.base)
    if (view) view.defaultEffort = fallback.effort
  }
  return { models, defaultModel: entry.defaultModelId ?? null }
}

export function presentEngineProvider(entry: SubagentCatalogEntry): EngineProviderView {
  const { models, defaultModel } = groupModels(entry)
  return {
    id: entry.id,
    label: entry.label,
    ...(entry.kind ? { kind: entry.kind } : {}),
    available: entry.available,
    ...(entry.status ? { status: entry.status } : {}),
    ...(entry.detail && (!entry.available || entry.modelSource !== "runtime") ? { detail: entry.detail } : {}),
    ...(entry.limited ? { limited: entry.limited.text } : {}),
    ...(entry.limited?.advisory ? { limitedAdvisory: true } : {}),
    ...(entry.hint ? { hint: entry.hint } : {}),
    defaultModel,
    ...(!defaultModel && entry.ownDefaultModelId && models.some(model => model.id === entry.ownDefaultModelId) ? { ownDefaultModel: entry.ownDefaultModelId } : {}),
    models,
    modelsListed: models.length > 0,
  }
}

/** Every engine a task can run on: coding-capable entries; usable ones first, then those at their usage limit, then unavailable ones. */
export function presentEngineCatalog(catalog: SubagentCatalog): EngineProviderView[] {
  // API agents (`openai:<id>`) run only as Task children; a project task has no adapter for them.
  const views = catalog.providers.filter(entry => entry.codingSubagentSupported && !isOpenAICompatibleProviderId(entry.id)).map(presentEngineProvider)
  return [
    ...views.filter(view => view.available && !view.limited),
    ...views.filter(view => view.available && view.limited),
    ...views.filter(view => !view.available),
  ]
}

/** One compact line per engine for the orchestrator's system prompt. */
export function describeEngineLine(view: EngineProviderView): string {
  const head = `- ${view.id} (${view.label}${view.kind ? `, ${view.kind}` : ""})`
  if (!view.available) return `${head}: unavailable${view.detail ? ` — ${view.detail}` : ""}`
  if (view.limited && !view.limitedAdvisory) return `${head}: ${view.limited}. Tasks on it are refused until then: use another provider.`
  const models = view.models.map(model => {
    const ultra = model.ultra ? `ultra ${model.ultra === "native" ? "native" : "fan-out"}` : null
    const slow = model.explicitOnly ? " (slow/unreliable: explicit only, only if the owner asked)" : ""
    if (!model.efforts?.length) return (ultra ? `${model.id} [${ultra}]` : model.id) + slow
    const efforts = model.efforts.map(effort => effort === model.defaultEffort ? `${effort}*` : effort).join("|")
    return `${model.id} [effort ${efforts}${ultra ? `; ${ultra}` : ""}]${slow}`
  })
  const list = models.length ? `models: ${models.join(", ")}` : "models: not listed (omit model for its default)"
  const fallback = view.defaultModel ? `; default ${view.defaultModel}` : view.ownDefaultModel ? `; default (model omitted) ${view.ownDefaultModel}` : ""
  const advisory = view.limitedAdvisory ? ` It ${view.limited}, but no run has failed on it: tasks still start.` : ""
  return `${head}: ${list}${fallback}.${view.hint ? ` ${view.hint}` : ""}${advisory}`
}

export type TaskEngineChoice =
  | { ok: true; provider: string; model: string | null; effort: string | null; notes: string[] }
  | { ok: false; error: string }

function commonPrefix(a: string, b: string): number {
  let index = 0
  while (index < a.length && index < b.length && a[index] === b[index]) index += 1
  return index
}

function closest(wanted: string, ids: string[]): string | null {
  let best: string | null = null
  let score = 0
  for (const id of ids) {
    const s = commonPrefix(id.toLowerCase(), wanted.toLowerCase())
    if (s > score) { score = s; best = id }
  }
  return score >= 2 ? best : null
}

/** A provider whose run failed on its limit: nothing starts on it. A window that merely reads as used up (`advisory`) does not stop one. */
export function isRefusedByLimit(entry: SubagentCatalogEntry): boolean {
  return Boolean(entry.limited && !entry.limited.advisory)
}

/** What a task on an advisory-limited provider is told: it starts, and may fail on the limit. */
export function advisoryLimitNote(entry: SubagentCatalogEntry | undefined): string | null {
  return entry?.limited?.advisory
    ? `${entry.label} (${entry.id}) reads as ${entry.limited.text}, but no run has failed on it (the plan may have extra usage), so the task was started. If it fails on the limit, run it again on another provider.`
    : null
}

/** Providers a task can start on now: available and not at their usage limit. */
function availableIds(catalog: SubagentCatalog): string[] {
  return catalog.providers.filter(entry => entry.codingSubagentSupported && !isOpenAICompatibleProviderId(entry.id) && entry.available && !isRefusedByLimit(entry)).map(entry => entry.id)
}

/** Why nothing starts on a provider at its usage limit, with the providers that can take the work now. */
export function limitedProviderError(entry: SubagentCatalogEntry, catalog: SubagentCatalog): string {
  const others = availableIds(catalog).filter(id => id !== entry.id)
  return `${entry.label} (${entry.id}) is ${entry.limited?.text ?? "limited"}. Nothing was started on it. ` +
    `${others.length ? `Available now: ${others.join(", ")}` : "No other provider is available now"}.`
}

/**
 * Check an orchestrator's engine choice. Unknown providers, unlisted models
 * and efforts a provider does not take are refused with the valid values;
 * nothing is replaced silently. `model: null` = the provider's default.
 *
 * A level a provider does not write into its ids (`opus[high]`,
 * `kimi-code/k3[high]`) is read as model + effort, never stored as the model.
 */
export function resolveTaskEngine(
  choice: { provider: string; model?: string | null; effort?: string | null },
  catalog: SubagentCatalog,
): TaskEngineChoice {
  const entry = catalog.providers.find(item => item.id === choice.provider && item.codingSubagentSupported)
  const valid = availableIds(catalog)
  if (!entry) {
    return { ok: false, error: `Unknown provider "${choice.provider}". Valid providers: ${valid.join(", ") || "none available"}.` }
  }
  if (!entry.available) {
    return {
      ok: false,
      error: `${entry.label} (${entry.id}) is unavailable${entry.detail ? `: ${entry.detail}` : ""}. Available providers: ${valid.join(", ") || "none"}.`,
    }
  }
  if (isRefusedByLimit(entry)) return { ok: false, error: limitedProviderError(entry, catalog) }
  const view = presentEngineProvider(entry)
  const notes: string[] = []
  let wantedModel = choice.model?.trim() || null
  const wantedEffort = choice.effort?.trim() || null
  if (wantedEffort && wantedEffort.length > TASK_EFFORT_MAX_LENGTH) return { ok: false, error: "effort is too long." }
  const passed = splitTaskEffort(wantedEffort)
  if (wantedEffort && !passed) {
    return { ok: false, error: `Effort "${wantedEffort}" is not valid. Pass a level, "ultra", or "ultra:<level>".` }
  }

  // The model: listed id, a grouped base, or (Claude) a full model id.
  let model: EngineModelView | null = null
  /** The level the named id carries (`gpt-6-luna[high]`), used when no effort is passed. */
  let idEffort: string | null = null
  /** A full Claude id discovery does not list: its levels come from the CLI's model table, if it is there. */
  let unlistedClaude = false
  if (wantedModel) {
    const named = wantedModel
    const suffix = effortSuffix(named)
    // A provider whose levels are listed beside the model (Claude, Kimi), not written into its ids.
    const beside = view.models.find(item => item.id === suffix.base)?.efforts?.length || isClaudeFullModelId(entry.id, suffix.base)
    if (suffix.effort && beside && !entry.models.some(item => item.id === named) && !levelInId(entry, suffix.base)) {
      // `opus[high]`, `kimi-code/k3[high]`: this provider has no such id. The suffix is the effort, not the model.
      wantedModel = suffix.base
      idEffort = suffix.effort
      notes.push(`"${named}" is not a model id of ${entry.label}; it is read as model "${suffix.base}" with effort "${wantedEffort ?? suffix.effort}"${wantedEffort ? " (the effort passed)" : ""}.`)
    }
    const id = wantedModel
    const parsed = effortSuffix(id)
    model = view.models.find(item => item.id === id) ?? null
    if (!model && parsed.effort && entry.models.some(item => item.id === id)) {
      model = view.models.find(item => item.id === parsed.base) ?? null
      idEffort = parsed.effort
    }
    if (!model) {
      // The runner's per-turn check (checkModelAgainstCatalog) keeps a full Claude id as is too.
      if (isClaudeFullModelId(entry.id, id)) {
        unlistedClaude = true
        const known = claudeReasoningFallback(id)
        const efforts = claudeTaskEfforts(known)
        const ultra = claudeTaskUltra(known)
        model = { id, ...(efforts.length ? { efforts } : {}), ...(ultra ? { ultra } : {}) }
        notes.push(`"${id}" is not one of the listed Claude aliases; it is passed to Claude Code as is.`)
        if (!known && passed) notes.push(`Gora does not know the levels of "${id}"; Claude Code lowers or drops an effort that model does not take.`)
      } else if (view.modelsListed) {
        const ids = view.models.map(item => item.id)
        const near = closest(parsed.base, ids)
        return {
          ok: false,
          error: `Unknown model "${id}" for ${entry.id}.${near ? ` Did you mean "${near}"?` : ""} Valid models: ${ids.join(", ")}` +
            `${view.defaultModel ? ` (omit model for the default ${view.defaultModel})` : " (or omit model for the provider default)"}.`,
        }
      } else {
        notes.push(`${entry.label} does not list its models; "${id}" was not checked.`)
      }
    }
  } else {
    // No model named: the levels of the model that then runs (the catalog default, Kimi's default_model, Claude's `default` row).
    const own = entry.defaultModelId ?? entry.ownDefaultModelId ?? (entry.id === "claude-code" ? "default" : null)
    if (own) {
      const parsed = effortSuffix(own)
      model = view.models.find(item => item.id === own || item.id === parsed.base) ?? null
    }
  }
  const modelId: string | null = wantedModel

  // The effort: the one passed, else the one the id carries.
  const effort = passed ?? splitTaskEffort(idEffort)
  if (!effort) return { ok: true, provider: entry.id, model: modelId, effort: null, notes }
  if (effort.ultra) {
    return resolveUltra(entry, view, { model, modelId, unlistedClaude, level: effort.level, idLevel: idEffort && idEffort !== ULTRA_EFFORT ? idEffort : null }, notes)
  }
  const level = effort.level!
  // An unnamed Claude model with no `default` row: the levels of the first listed one.
  const efforts = model?.efforts ?? (entry.id === "claude-code" && !wantedModel ? view.models.find(item => item.efforts?.length)?.efforts : undefined)
  if (!efforts?.length) {
    return {
      ok: false,
      error: model || wantedModel
        ? `${entry.label} model ${model?.id ?? wantedModel} takes no effort level. Omit effort.`
        : `${entry.label} lists no effort levels for its default model. Name a model that lists efforts, or omit effort.`,
    }
  }
  if (!efforts.includes(level)) {
    return { ok: false, error: `Effort "${level}" is not offered for ${model?.id ?? entry.id}. Valid: ${efforts.join(", ")}.` }
  }
  const suffixed = model !== null && entry.models.some(item => item.id === `${model!.id}[${level}]`)
  const finalModel = suffixed ? `${model!.id}[${level}]` : modelId
  if (idEffort && modelId && finalModel !== modelId) notes.push(`effort "${level}" replaces the [${idEffort}] of "${modelId}".`)
  return { ok: true, provider: entry.id, model: finalModel, effort: level, notes }
}

/**
 * `effort: "ultra"` / `"ultra:<level>"` («Ультракод»). Claude: the CLI's
 * ultracode where that model has it (at the chosen level, else its own), else
 * the level (or the deepest) plus the fan-out guide. A provider with levels in
 * its ids: the model's `[ultra]` id (its own level), else the id at the level
 * plus the fan-out guide. Kimi: its level plus the fan-out guide. A model
 * without the mode is refused.
 */
function resolveUltra(
  entry: SubagentCatalogEntry,
  view: EngineProviderView,
  named: { model: EngineModelView | null; modelId: string | null; unlistedClaude: boolean; level: string | null; idLevel: string | null },
  notes: string[],
): TaskEngineChoice {
  const { model, modelId, level } = named
  const withUltra = view.models.filter(item => item.ultra).map(item => item.id)
  const listed = withUltra.length ? ` Models with it: ${withUltra.join(", ")}.` : ""
  const graded = (model?.efforts ?? []).filter(item => item !== "off" && item !== "on")
  if (level && model && !graded.includes(level)) {
    return { ok: false, error: `Effort "${ultraTaskEffort(level)}": level "${level}" is not offered for ${model.id}.${graded.length ? ` Valid: ${graded.join(", ")}.` : ""}` }
  }
  if (entry.id === "claude-code") {
    // An unlisted full id or the CLI default: the turn decides by that model's own capability.
    const mode = !model ? "unknown" : !model.ultra ? null : named.unlistedClaude ? "unknown" : model.ultra
    if (!mode) return { ok: false, error: `Claude model ${model!.id} has no ultra mode.${listed}` }
    const at = level ? ` at effort ${level}` : ""
    notes.push(mode === "native"
      ? `ultra: Claude Code's own ultracode mode${at}.`
      : mode === "fanout"
        ? `ultra: no native ultracode for this model here; it runs at ${level ? `effort ${level}` : "its deepest effort"} and is told to fan the work out over Task subagents.`
        : `ultra: native ultracode${at} where Claude Code runs it for this model, else ${level ? `effort ${level}` : "its deepest effort"} plus a fan-out over Task subagents.`)
    return { ok: true, provider: entry.id, model: modelId, effort: ultraTaskEffort(level), notes }
  }
  if (!model || !model.ultra) {
    const subject = model ? `${entry.label} model ${model.id}` : `The ${entry.label} default model`
    return { ok: false, error: `${subject} has no ultra mode.${listed || ` No listed ${entry.label} model has it; omit it or pick a level.`}` }
  }
  const inId = levelInId(entry, model.id)
  if (model.ultra === "native") {
    if (level) return { ok: false, error: `${model.id}[${ULTRA_EFFORT}] is its own level; pass effort "ultra" without a level.` }
    if (inId && named.idLevel && modelId) notes.push(`effort "ultra" replaces the [${named.idLevel}] of "${modelId}".`)
    return { ok: true, provider: entry.id, model: inId ? `${model.id}[${ULTRA_EFFORT}]` : modelId, effort: ULTRA_EFFORT, notes }
  }
  if (inId) {
    // No `[ultra]` variant: the id at the chosen level (else the one it carries, else the deepest) plus the fan-out guide.
    const at = level ?? named.idLevel ?? sortReasoningLevels(graded).at(-1) ?? null
    if (!at) return { ok: false, error: `${entry.label} model ${model.id} lists no level to run ultra at.` }
    notes.push(`ultra: ${model.id} has no [ultra] variant; it runs at [${at}] and is told to fan the work out over Task subagents.`)
    return { ok: true, provider: entry.id, model: `${model.id}[${at}]`, effort: ULTRA_EFFORT, notes }
  }
  notes.push(`ultra: ${entry.label} has no multi-agent mode of its own; it runs at ${level ? `effort ${level}` : "its deepest effort"} and is told to fan the work out over Task subagents.`)
  return { ok: true, provider: entry.id, model: modelId, effort: ultraTaskEffort(level), notes }
}
