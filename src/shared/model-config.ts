/**
 * Model settings, one contract for every client (desktop, phone):
 *
 *   default            one global choice: provider, model, effort
 *   purposes[p]        optional override per purpose; null/absent = «как по умолчанию»
 *   per-chat           a client-side override set from the composer («только этот чат»)
 *
 * Resolution: per-chat → purposes[p] → default → legacy (the client's own
 * previous behaviour, so an unset config changes nothing).
 *
 * Effort is abstract (fast / normal / deep) for back-compat; a choice may name
 * a concrete reasoning `level` the model really supports (Claude `--effort`
 * low…max, a Codex `[level]` id, Kimi's ACP `thinking` option, a local
 * template's enable_thinking) and «Ультракод» (`ultra`). Without `level` the
 * abstract effort is mapped onto the model's levels (see levelForEffort).
 */

import { translateRu } from "./i18n/default-translate"
import type { Translate } from "./i18n"
import { isLocalCodingProviderId, localCodingProviderId } from "./local-coding"
import { isOpenAICompatibleProviderId } from "./openai-compatible"
import { HOSTED_EFFORT_CAPABILITY } from "./hosted-effort"

export const MODEL_EFFORTS = ["fast", "normal", "deep"] as const
export type ModelEffort = (typeof MODEL_EFFORTS)[number]
export function modelEffortLabel(effort: ModelEffort, t: Translate = translateRu): string {
  return t(`shared.model.effort.${effort}`)
}

export const MODEL_PURPOSES = ["hub", "tasks", "voice", "oneshot"] as const
export type ModelPurpose = (typeof MODEL_PURPOSES)[number]
export function modelPurposeLabel(purpose: ModelPurpose, t: Translate = translateRu): { title: string; detail: string } {
  return { title: t(`shared.model.purpose.${purpose}.title`), detail: t(`shared.model.purpose.${purpose}.detail`) }
}

export type ModelChoice = {
  provider: string
  /** Base model id (no effort suffix); null = the provider's own default. */
  model: string | null
  effort: ModelEffort
  /** A concrete level the model supports; null/absent = map `effort` (normal = the provider's own default). */
  level?: ReasoningLevel | null
  /** «Ультракод»: the provider's multi-agent mode, or max effort plus Gora's managed fan-out. */
  ultra?: boolean
}

export type ModelsConfig = {
  default: ModelChoice | null
  purposes: Partial<Record<ModelPurpose, ModelChoice | null>>
  revision: number
  updatedAt: number
}

export const EMPTY_MODELS_CONFIG: ModelsConfig = { default: null, purposes: {}, revision: 0, updatedAt: 0 }

export type EffectiveSource = "purpose" | "default" | "builtin" | "legacy"
export type EffectiveChoice = { choice: ModelChoice | null; source: EffectiveSource }

/**
 * The server's own choice for a purpose the owner never set (no override, no
 * default): voice answers fast — a spoken reply waits for the first sentence.
 */
export const BUILTIN_PURPOSE_CHOICES: Partial<Record<ModelPurpose, ModelChoice>> = {
  voice: { provider: "claude-code", model: "haiku", effort: "fast" },
}

/** The choice for a purpose: its override, else the default, else the built-in one, else legacy (null). */
export function effectiveChoice(config: ModelsConfig, purpose?: ModelPurpose | null): EffectiveChoice {
  const own = purpose ? config.purposes[purpose] : null
  if (own) return { choice: own, source: "purpose" }
  if (config.default) return { choice: config.default, source: "default" }
  const builtin = purpose ? BUILTIN_PURPOSE_CHOICES[purpose] : undefined
  if (builtin) return { choice: builtin, source: "builtin" }
  return { choice: null, source: "legacy" }
}

// ── model ids, variants and names ────────────────────────────────────────

const EFFORT_WORDS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const
type EffortWord = (typeof EFFORT_WORDS)[number]

/** `gpt-6-luna[xhigh]` · `gpt-5.3-codex/high` · `sonnet-4[effort=high,thinking=true]` → base + effort word + flags. */
export function parseModelVariant(id: string): { base: string; effort: EffortWord | null; thinking: boolean; fast: boolean } {
  const raw = id.trim()
  const bracket = raw.match(/^(.*?)\[([^\]]*)\]$/)
  if (bracket) {
    const base = bracket[1]!.trim()
    const inner = bracket[2]!.trim().toLowerCase()
    if (!inner.includes("=")) return { base, effort: (EFFORT_WORDS as readonly string[]).includes(inner) ? (inner as EffortWord) : null, thinking: false, fast: false }
    const attrs = Object.fromEntries(inner.split(",").map((kv) => kv.split("=").map((s) => s.trim()) as [string, string]))
    const effort = (attrs.effort || attrs.reasoning || null) as string | null
    return {
      base, effort: effort && (EFFORT_WORDS as readonly string[]).includes(effort) ? (effort as EffortWord) : null,
      thinking: attrs.thinking === "true", fast: attrs.fast === "true",
    }
  }
  const slash = raw.match(/^(.*)\/(none|minimal|low|medium|high|xhigh|max|ultra)$/i)
  if (slash) return { base: slash[1]!, effort: slash[2]!.toLowerCase() as EffortWord, thinking: false, fast: false }
  return { base: raw, effort: null, thinking: false, fast: false }
}

/** Which abstract effort a concrete variant stands for. */
export function variantEffort(id: string): ModelEffort {
  const v = parseModelVariant(id)
  if (v.fast || v.effort === "none" || v.effort === "minimal" || v.effort === "low") return "fast"
  if (v.thinking || v.effort === "xhigh" || v.effort === "max" || v.effort === "high" || v.effort === "ultra") return "deep"
  return "normal"
}

const EFFORT_PREFERENCE: Record<ModelEffort, Array<EffortWord | "plain" | "thinking" | "fast">> = {
  fast: ["fast", "low", "minimal", "none", "plain", "medium"],
  normal: ["plain", "medium", "high", "low"],
  deep: ["xhigh", "max", "thinking", "high", "plain", "medium"],
}

/**
 * The concrete catalog id for a base model and effort (null when the base is not in the catalog).
 * `ultra` (Codex: multi-agent, highest usage) ranks nowhere: only an explicit «Ультракод» picks it.
 */
export function variantFor(base: string, effort: ModelEffort, ids: readonly string[]): string | null {
  const variants = ids.filter((id) => parseModelVariant(id).base === base)
  if (!variants.length) return null
  const rank = (id: string) => {
    const v = parseModelVariant(id)
    const tag = v.fast ? "fast" : v.thinking && !v.effort ? "thinking" : v.effort ?? (v.thinking ? "thinking" : "plain")
    const i = EFFORT_PREFERENCE[effort].indexOf(tag as never)
    return i < 0 ? 99 : i
  }
  return [...variants].sort((a, b) => rank(a) - rank(b))[0]!
}

const NAME_FIXES: Array<[RegExp, string]> = [
  [/^gpt-?/i, "GPT-"], [/^o(\d)/i, "o$1"], [/^claude-?/i, "Claude "], [/^gemini-?/i, "Gemini "], [/^grok-?/i, "Grok "],
  [/^kimi-?/i, "Kimi "], [/^glm-?/i, "GLM-"], [/^composer-?/i, "Composer "], [/^qwen-?/i, "Qwen "], [/^deepseek-?/i, "DeepSeek "],
]

/** A human name for a model id, no brackets or effort suffixes: `gpt-6-luna[xhigh]` → «GPT-6 Luna». */
export function modelDisplayName(id: string | null | undefined, catalogName?: string | null, t: Translate = translateRu): string {
  if (!id) return t("shared.model.providerDefault")
  const { base } = parseModelVariant(id)
  if (base === "default" || base === "auto" || base === "") return t("shared.model.auto")
  let name = base
  for (const [re, rep] of NAME_FIXES) if (re.test(name)) { name = name.replace(re, rep); break }
  name = name.replace(/-/g, " ").replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/^GPT /, "GPT-").replace(/GPT-(\d) /, "GPT-$1 ")
  // Two single digits are one version: «Claude Opus 5 5» → «Claude Opus 5.5».
  name = name.replace(/\b(\d) (\d)\b/g, "$1.$2")
  if (/^(opus|sonnet|haiku|fable)/i.test(base)) name = name.replace(/^(Opus|Sonnet|Haiku|Fable)/, "Claude $1")
  name = name.trim()
  const fromCatalog = catalogName ? parseModelVariant(catalogName).base.replace(/\s*\((?:low|medium|high|xhigh|max|ultra)\)\s*$/i, "").trim() : ""
  if (fromCatalog && !/[[\]/]/.test(fromCatalog) && fromCatalog.toLowerCase() !== base.toLowerCase()) {
    // A provider label without the family («6 Luna» for gpt-6-luna) gets it back: «GPT-6 Luna».
    const family = name.match(/^(GPT-|GLM-|Claude |Gemini |Grok |Kimi |Composer |Qwen |DeepSeek )/)?.[1]
    if (family && !fromCatalog.toLowerCase().includes(family.trim().replace(/-$/, "").toLowerCase())) return `${family}${fromCatalog}`.trim()
    return fromCatalog
  }
  return name
}

/** A concrete id for people: `gpt-6-luna[xhigh]` → «GPT-6 Luna · Глубоко», `opus` → «Claude Opus». */
export function modelVariantLabel(id: string | null | undefined, catalogName?: string | null, t: Translate = translateRu): string {
  if (!id) return t("shared.model.defaultModel")
  const v = parseModelVariant(id)
  const tagged = Boolean(v.effort || v.thinking || v.fast)
  return `${modelDisplayName(id, catalogName, t)}${tagged ? ` · ${modelEffortLabel(variantEffort(id), t)}` : ""}`
}

/** «Claude Opus · Глубоко» for a choice. */
export function choiceLabel(choice: ModelChoice | null | undefined, providerLabel?: string, t: Translate = translateRu): string {
  if (!choice) return t("shared.model.asNow")
  const model = choice.model ? modelDisplayName(choice.model, undefined, t) : t("shared.model.providerDefaultModel", { provider: providerLabel ?? choice.provider })
  const effort = choice.level ? reasoningLevelLabel(choice.level, t) : modelEffortLabel(choice.effort, t)
  return `${model} · ${effort}${choice.ultra ? ` · ${t("shared.model.ultra.label")}` : ""}`
}

/** One plain line on what a model is good for. */
export function modelBlurb(base: string, t: Translate = translateRu): string {
  const b = base.toLowerCase()
  if (/opus/.test(b)) return t("shared.model.blurb.opus")
  if (/sonnet/.test(b)) return t("shared.model.blurb.sonnet")
  if (/fable/.test(b)) return t("shared.model.blurb.fable")
  if (/haiku|flash|mini|nano|lite|fast/.test(b)) return t("shared.model.blurb.fast")
  if (/codex/.test(b)) return t("shared.model.blurb.codex")
  if (/^gpt|^o\d/.test(b)) return t("shared.model.blurb.gpt")
  if (/gemini/.test(b)) return t("shared.model.blurb.gemini")
  if (/grok/.test(b)) return t("shared.model.blurb.grok")
  if (/composer/.test(b)) return t("shared.model.blurb.composer")
  if (/kimi|glm|qwen|deepseek/.test(b)) return t("shared.model.blurb.open")
  if (b === "default" || b === "auto" || b === "") return t("shared.model.blurb.auto")
  if (/luna|sol|astra/.test(b)) return t("shared.model.blurb.newGen")
  return t("shared.model.blurb.general")
}

// ── catalog shape (models.catalog) ───────────────────────────────────────

export type ModelCatalogModel = {
  /** Base id — what a ModelChoice stores. */
  id: string
  name: string
  blurb: string
  /** Concrete ids per effort (a provider without variants maps all three to the base). */
  variants: Partial<Record<ModelEffort, string>>
  /** The levels the model really has; absent = unknown (Settings keeps the abstract effort). */
  reasoning?: ReasoningCapability | null
  /** Concrete ids per level for providers that encode it in the id (`gpt-6-luna[xhigh]`); `ultra` too. */
  levelVariants?: Partial<Record<ReasoningLevel | "ultra", string>>
}
/**
 * Why a provider can't be used. `not-responding`: the model list could not be
 * read; `server-down`: a local server did not answer at all; `disabled`:
 * switched off in «Подключения»; `unavailable`: anything else.
 */
export type ModelUnavailableCode = "not-connected" | "not-responding" | "server-down" | "unsupported" | "disabled" | "unavailable"

export type ModelCatalogProvider = {
  id: string
  label: string
  available: boolean
  /** Why it can't be used, in the interface language (null when available). */
  reason: string | null
  /** The same as a stable code: what the client branches on (the text follows the language). */
  reasonCode?: ModelUnavailableCode | null
  models: ModelCatalogModel[]
  /** Purposes this provider can serve (a local model has no project tools, so no «tasks»). */
  purposes: ModelPurpose[]
  /** The exact model a choice without a model runs on (local connections need one); absent = the provider picks. */
  defaultModel?: string | null
  /** The listed model the provider itself picks then (Kimi's default_model): read for its levels only, never sent. */
  ownDefaultModel?: string | null
  /** How many models the server lists when a connection's model filter shows only some of them. */
  totalModels?: number
  /** "local": an OpenAI-compatible connection from «Подключения» → Local (chat only, no coding tools). */
  kind?: "local"
}
export type ModelCatalog = { providers: ModelCatalogProvider[] }

/**
 * A local model has two ids: the connection (`openai:<id>`: chat, voice, one-shot) and its Qwen Code wrapper
 * (`acp:local-<id>`: project tasks). A stored choice names one of them, often the one the picker showed for another
 * purpose (a default `acp:local-…` used for the assistant). When the named provider can't serve `purpose` but its twin
 * can, the choice moves to the twin: the same model when the twin lists it, else the twin's own default. Anything
 * else comes back unchanged (the caller then reports why it can't run). The stored settings are never rewritten.
 */
export function adaptChoiceToPurpose(catalog: ModelCatalog | null | undefined, choice: ModelChoice, purpose: ModelPurpose): { choice: ModelChoice; mappedFrom: string | null } {
  const same = { choice, mappedFrom: null }
  if (!catalog) return same
  const own = catalog.providers.find((p) => p.id === choice.provider)
  if (own?.purposes.includes(purpose)) return same
  const twin = catalog.providers.find((p) => p.id !== choice.provider && p.purposes.includes(purpose) && (
    isLocalCodingProviderId(choice.provider) ? isOpenAICompatibleProviderId(p.id) && localCodingProviderId(p.id) === choice.provider
      : isOpenAICompatibleProviderId(choice.provider) && isLocalCodingProviderId(p.id) && localCodingProviderId(choice.provider as `openai:${string}`) === p.id
  ))
  if (!twin) return same
  const model = choice.model && twin.models.some((m) => m.id === choice.model) ? choice.model : null
  return { choice: { ...choice, provider: twin.id, model }, mappedFrom: choice.provider }
}

/**
 * Group concrete catalog ids into base models with their effort variants.
 * A row may carry its own `reasoning` (Claude's supportedEffortLevels); ids
 * with a level (`[high]`, `/high`) give it otherwise (codexReasoning).
 */
export function groupModels(models: ReadonlyArray<{ id: string; name: string; reasoning?: ReasoningCapability | null }>, t: Translate = translateRu): ModelCatalogModel[] {
  const byBase = new Map<string, { name: string | null; ids: string[]; reasoning: ReasoningCapability | null }>()
  for (const m of models) {
    const { base } = parseModelVariant(m.id)
    const entry = byBase.get(base) ?? { name: null, ids: [], reasoning: null }
    entry.ids.push(m.id)
    if (m.id === base || !entry.name) entry.name = m.name
    if (m.reasoning && !entry.reasoning) entry.reasoning = m.reasoning
    byBase.set(base, entry)
  }
  return [...byBase.entries()].map(([base, e]) => {
    const levelled = levelVariantsOf(base, e.ids)
    const reasoning = e.reasoning ?? (Object.keys(levelled).length ? codexReasoning(e.ids) : null)
    return {
      id: base,
      name: modelDisplayName(base, e.name, t),
      blurb: modelBlurb(base, t),
      variants: Object.fromEntries(MODEL_EFFORTS.map((effort) => [effort, variantFor(base, effort, e.ids) ?? base])) as Partial<Record<ModelEffort, string>>,
      ...(reasoning ? { reasoning } : {}),
      ...(Object.keys(levelled).length ? { levelVariants: levelled } : {}),
    }
  })
}

function levelVariantsOf(base: string, ids: readonly string[]): Partial<Record<ReasoningLevel | "ultra", string>> {
  const out: Partial<Record<ReasoningLevel | "ultra", string>> = {}
  for (const id of ids) {
    const v = parseModelVariant(id)
    if (v.base !== base || !v.effort || v.thinking || v.fast) continue
    out[v.effort] ??= id
  }
  return out
}

/**
 * Models of a local connection: ids are opaque (`org/model:q4`, `x/high` is a
 * name, not an effort), so every effort maps to the id itself.
 */
export function localModels(ids: readonly string[], t: Translate = translateRu, options: { thinkingToggle?: boolean; /** Hosted endpoint that takes an effort level (shared/hosted-effort.ts): which models get Низкий / Средний / Высокий. */ effort?: (id: string) => boolean } = {}): ModelCatalogModel[] {
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))].map((id) => ({
    id,
    name: id,
    blurb: t("shared.model.localBlurb"),
    variants: { fast: id, normal: id, deep: id },
    ...(options.thinkingToggle ? { reasoning: LOCAL_THINKING_TOGGLE } : options.effort?.(id) ? { reasoning: HOSTED_EFFORT_CAPABILITY } : {}),
  }))
}

export type ResolvedModelChoice = {
  provider: string
  modelId: string | null
  /** Claude's thinking budget: only models without adaptive thinking still read it. */
  maxThinkingTokens?: number
  /** The level and «Ультракод» the engine applies (absent = the provider's own default). */
  reasoning?: ReasoningSelection
}

/** What a client sends to the engine for a choice: the concrete model id, the reasoning level and Claude's thinking budget. */
export function resolveModelChoice(choice: ModelChoice, catalog?: ModelCatalog | null): ResolvedModelChoice {
  const provider = catalog?.providers.find((p) => p.id === choice.provider)
  const model = choice.model ? provider?.models.find((m) => m.id === choice.model) : null
  // No model named: the levels of the model the provider itself runs then, where it is known.
  const ownDefault = !choice.model && provider?.ownDefaultModel ? provider.models.find((m) => m.id === provider.ownDefaultModel) : null
  const capability = (model ?? ownDefault)?.reasoning ?? null
  // The abstract effort is mapped only onto known levels — and onto Claude's CLI, which lowers an
  // unsupported level itself. Elsewhere an unknown model gets nothing (a local «Быстро» must not mean «Вкл»).
  const ultra = choice.ultra === true && (!capability || capability.ultra !== null)
  // Under «Ультракод» only an explicit level counts: without one the mode runs at its own level.
  const level = choice.level !== undefined && choice.level !== null
    ? clampReasoningLevel(choice.level, capability)
    : !ultra && (capability || choice.provider === "claude-code") ? levelForEffort(choice.effort, capability) : null
  // No model named: the provider's own default — or, for a provider that needs an exact id, its default model.
  let modelId = choice.model ? model?.variants[choice.effort] ?? choice.model : provider?.defaultModel || null
  // A level encoded in the id (Codex): the exact variant; «Ультракод» takes `[ultra]` where the model has it,
  // else (fanned out) the chosen level or the deepest one.
  const levelled = model?.levelVariants
  if (levelled) {
    const atLevel = level && level !== "off" && level !== "on" ? levelled[level] : undefined
    const ultraId = ultra ? levelled.ultra ?? (choice.level ? atLevel : undefined) ?? deepestLevelVariant(levelled) : undefined
    modelId = ultraId ?? atLevel ?? modelId
  }
  const deep = choice.level ? isDeepLevel(level) : choice.effort === "deep"
  const reasoning = level || ultra ? { level, ultra } : undefined
  return {
    provider: choice.provider,
    modelId,
    ...(choice.provider === "claude-code" && deep && capability?.adaptive !== true ? { maxThinkingTokens: 32_000 } : {}),
    ...(reasoning ? { reasoning } : {}),
  }
}

function deepestLevelVariant(levelled: Partial<Record<ReasoningLevel | "ultra", string>>): string | undefined {
  for (const level of [...GRADED_LEVELS].reverse()) if (levelled[level]) return levelled[level]
  return undefined
}

// ── reasoning levels ─────────────────────────────────────────────────────

/**
 * Concrete reasoning levels across providers, from none to the deepest:
 * `off`/`on` for a plain toggle (a Kimi model without effort levels, a local
 * template's enable_thinking), graded levels for the rest. «Ультракод» is not
 * a level; it is `ultra` next to one.
 */
export const REASONING_LEVELS = ["off", "on", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const
export type ReasoningLevel = (typeof REASONING_LEVELS)[number]
const GRADED_LEVELS: readonly ReasoningLevel[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]

/** Claude Code's `--effort` levels (CLI 2.1.301: low, medium, high, xhigh, max; ultracode is its own mode). */
export const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const
export type ClaudeEffortLevel = (typeof CLAUDE_EFFORT_LEVELS)[number]

/**
 * How «Ультракод» runs on a model. `native`: the provider's own multi-agent
 * mode (Claude `--effort ultracode`, a Codex `[ultra]` id). `fanout`: the
 * deepest level plus an instruction to split the task over Gora's managed
 * subagents (Task). null: not offered.
 */
export type UltraMode = "native" | "fanout"

export type ReasoningCapability = {
  /** From light to deep; only what the model really accepts. */
  levels: ReasoningLevel[]
  /** What it runs at when nothing is sent (null: unknown). */
  defaultLevel: ReasoningLevel | null
  ultra: UltraMode | null
  /** Claude: thinking is adaptive (the 32K budget is ignored, `effort` decides). */
  adaptive?: boolean
}

/** What a chat or a choice asks for. level null = the provider's own default. */
export type ReasoningSelection = { level: ReasoningLevel | null; ultra: boolean }

export const LOCAL_THINKING_TOGGLE: ReasoningCapability = { levels: ["off", "on"], defaultLevel: "on", ultra: null }

export function isReasoningLevel(value: unknown): value is ReasoningLevel {
  return typeof value === "string" && (REASONING_LEVELS as readonly string[]).includes(value)
}

/** Order from none to the deepest (`on` sits between medium and high). */
export function reasoningLevelRank(level: ReasoningLevel): number {
  if (level === "off") return -1
  if (level === "on") return 3.5
  return GRADED_LEVELS.indexOf(level)
}

/** A level that asks for long thinking (`on`: a budget-only Claude model's 32K budget). */
function isDeepLevel(level: ReasoningLevel | null): boolean {
  return level === "on" || level === "high" || level === "xhigh" || level === "max"
}

/** «Средний» for `medium`; null = «По умолчанию». */
export function reasoningLevelLabel(level: ReasoningLevel | null | undefined, t: Translate = translateRu): string {
  return t(`shared.model.level.${level ?? "default"}`)
}

/** Known levels in order, without duplicates or unknown values. */
export function sortReasoningLevels(levels: Iterable<string>): ReasoningLevel[] {
  return [...new Set([...levels].map((l) => l.toLowerCase()).filter(isReasoningLevel))].sort((a, b) => reasoningLevelRank(a) - reasoningLevelRank(b))
}

/**
 * A wanted level on a model: itself when supported, else the deepest
 * supported one not above it (the lightest when none is below). A toggle
 * model maps any graded level to `on`; a graded model maps `on` to its
 * default. Null stays null (the provider's default); an unknown capability
 * keeps the wanted level (the engine lowers an unsupported one itself).
 */
export function clampReasoningLevel(level: ReasoningLevel | null, capability: ReasoningCapability | null | undefined): ReasoningLevel | null {
  if (level === null || !capability) return level
  const levels = capability.levels
  if (!levels.length) return null
  if (levels.includes(level)) return level
  const toggle = levels.every((l) => l === "off" || l === "on")
  if (toggle) return level === "off" || level === "none" ? (levels.includes("off") ? "off" : null) : levels.includes("on") ? "on" : null
  if (level === "on") return capability.defaultLevel && levels.includes(capability.defaultLevel) ? capability.defaultLevel : null
  if (level === "off") return levels[0] ?? null
  const rank = reasoningLevelRank(level)
  const below = levels.filter((l) => l !== "off" && reasoningLevelRank(l) <= rank)
  return below.length ? below[below.length - 1]! : levels.find((l) => l !== "off") ?? null
}

/**
 * The abstract effort on a model's levels: fast → low, else the lightest
 * graded level (`off` for a toggle), normal → null (the provider's default),
 * deep → xhigh, else max, else high (`on` for a toggle). Unknown capability:
 * fast → low, deep → xhigh (an engine lowers it to what the model has).
 */
export function levelForEffort(effort: ModelEffort, capability: ReasoningCapability | null | undefined): ReasoningLevel | null {
  if (effort === "normal") return null
  if (!capability) return effort === "fast" ? "low" : "xhigh"
  const levels = capability.levels
  if (!levels.length) return null
  if (effort === "fast") return levels.includes("low") ? "low" : levels.find((l) => l !== "on" && l !== "off" && l !== "none") ?? (levels.includes("off") ? "off" : null)
  for (const wanted of ["xhigh", "max", "high", "on"] as const) if (levels.includes(wanted)) return wanted
  return levels[levels.length - 1] ?? null
}

/** The deepest graded level a model has (what a fanned-out «Ультракод» runs at). */
export function deepestReasoningLevel(capability: ReasoningCapability | null | undefined): ReasoningLevel | null {
  if (!capability) return "max"
  const graded = capability.levels.filter((l) => l !== "off")
  return graded.length ? graded[graded.length - 1]! : null
}

/**
 * Whether a chosen level still applies under «Ультракод»: yes for Gora's
 * fan-out (it runs at that level) and for Claude's ultracode (its settings key
 * works at any effort level); no for a Codex `[ultra]` id, which is its own level.
 */
export function ultraKeepsLevel(provider: string, capability: ReasoningCapability | null | undefined): boolean {
  if (!capability?.ultra) return false
  return capability.ultra === "fanout" || provider === "claude-code"
}

/** Whether a picker has anything to offer: two levels or more, or «Ультракод». */
export function hasReasoningChoice(capability: ReasoningCapability | null | undefined): boolean {
  return Boolean(capability && (capability.levels.length > 1 || capability.ultra))
}

/** A stored selection that still fits the model (null level when it no longer does). */
export function fitReasoningSelection(selection: ReasoningSelection | null | undefined, capability: ReasoningCapability | null | undefined): ReasoningSelection {
  const level = selection?.level ? clampReasoningLevel(selection.level, capability) : null
  const ultra = Boolean(selection?.ultra && capability?.ultra)
  return { level: level && capability && !capability.levels.includes(level) ? null : level, ultra }
}

/**
 * Claude's levels from the CLI's model row (2.1.301 `supportedModels()`:
 * supportsEffort, supportedEffortLevels, supportsAdaptiveThinking), else a
 * small table by canonical id. `ultracodeAvailable` comes from the CLI's own
 * `get_settings` (dynamic workflows on for this account); ultracode means
 * effort xhigh, so only a model with xhigh gets it natively — the rest fan out.
 */
export function claudeReasoning(
  row: { id: string; resolvedModel?: string | null; supportsEffort?: boolean; supportedEffortLevels?: readonly string[]; supportsAdaptiveThinking?: boolean; supportsThinkingOff?: boolean },
  options: { ultracodeAvailable?: boolean } = {},
): ReasoningCapability | null {
  const known = claudeReasoningFallback(row.resolvedModel || row.id)
  const fromRow = row.supportsEffort === true && row.supportedEffortLevels?.length
    ? sortReasoningLevels(row.supportedEffortLevels).filter((l) => (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(l))
    : null
  // A capability-aware CLI (it always sends supportsThinkingOff) that names no effort: a budget-only
  // model (Haiku 4.5, Opus 4.5) gets Вкл/Выкл for the 32K thinking budget; anything else, nothing.
  // «Вкл» is its default: CLI 2.1.301 thinks on these models unless thinking is turned off
  // (alwaysThinkingEnabled: «When absent or true, thinking is enabled automatically»).
  const capabilityAware = row.supportsEffort !== undefined || row.supportsThinkingOff !== undefined
  if (capabilityAware && row.supportsEffort !== true) {
    return row.supportsAdaptiveThinking ? null : { levels: ["off", "on"], defaultLevel: "on", ultra: null, adaptive: false }
  }
  // A row without capabilities (a full id discovery does not list) on a budget-only model of the table.
  if (!fromRow && known && isThinkingToggle(known)) return known
  const levels = fromRow ?? known?.levels ?? null
  if (!levels?.length) return null
  const ultra: UltraMode = options.ultracodeAvailable && levels.includes("xhigh") ? "native" : "fanout"
  const adaptive = row.supportsAdaptiveThinking ?? known?.adaptive ?? true
  const defaultLevel = known?.defaultLevel && levels.includes(known.defaultLevel) ? known.defaultLevel : null
  return { levels, defaultLevel, ultra, adaptive }
}

/**
 * The CLI 2.1.301 model table (levels and default effort per model), for
 * rows that come without capabilities. Aliases (`opus`, `default`) are unknown here.
 * Haiku 4.5 is budget-only (checked live: `--effort` is not applied to it,
 * thinking off and the 32K budget are), so it gets Вкл/Выкл and no «Ультракод».
 */
export function claudeReasoningFallback(id: string): ReasoningCapability | null {
  const m = id.toLowerCase().replace(/\[1m\]$/, "")
  const full: ReasoningLevel[] = ["low", "medium", "high", "xhigh", "max"]
  if (/(opus|sonnet|haiku)-5-5/.test(m)) return { levels: full, defaultLevel: "medium", ultra: "fanout", adaptive: true }
  if (/opus-4-7/.test(m)) return { levels: full, defaultLevel: "xhigh", ultra: "fanout", adaptive: true }
  if (/(opus|sonnet)-5(?!-\d)|fable-5|mythos-5|opus-4-8/.test(m)) return { levels: full, defaultLevel: "high", ultra: "fanout", adaptive: true }
  if (/(opus|sonnet)-4-6/.test(m)) return { levels: ["low", "medium", "high", "max"], defaultLevel: "high", ultra: "fanout", adaptive: true }
  if (/haiku-4-5/.test(m)) return { levels: ["off", "on"], defaultLevel: "on", ultra: null, adaptive: false }
  return null
}

/** Codex levels from its exact ids (`gpt-5.6-terra[high]`, `…[ultra]`): `ultra` is «Ультракод», not a level. */
export function codexReasoning(ids: readonly string[]): ReasoningCapability | null {
  const words = ids.map((id) => parseModelVariant(id).effort).filter((e): e is EffortWord => Boolean(e))
  const levels = sortReasoningLevels(words.filter((w) => w !== "ultra"))
  if (!levels.length && !words.includes("ultra")) return null
  return { levels, defaultLevel: levels.includes("medium") ? "medium" : null, ultra: words.includes("ultra") ? "native" : levels.length ? "fanout" : null }
}

/**
 * An ACP agent's thought-level select (`session/new` configOptions, category
 * `thought_level`; Kimi: `thinking` with off/on, or off + its support_efforts).
 */
export function acpThoughtReasoning(option: { currentValue?: unknown; options?: ReadonlyArray<{ value?: unknown }> } | null | undefined): ReasoningCapability | null {
  if (!option || !Array.isArray(option.options)) return null
  const levels = sortReasoningLevels(option.options.map((o) => String(o?.value ?? "")))
  if (!levels.length) return null
  const current = typeof option.currentValue === "string" && isReasoningLevel(option.currentValue) ? option.currentValue : null
  const graded = levels.some((l) => l !== "off" && l !== "on")
  return { levels, defaultLevel: current, ultra: graded ? "fanout" : null }
}

/** The thinking budget «Вкл» gives a Claude model without effort levels (the SDK adds 1; 64K would exceed Opus 4.5's output limit). */
export const CLAUDE_THINKING_BUDGET = 32_000

/** A model whose only choice is thinking on or off (a budget-only Claude model, a local template). */
export function isThinkingToggle(capability: ReasoningCapability | null | undefined): boolean {
  return Boolean(capability?.levels.length && capability.levels.every((l) => l === "off" || l === "on"))
}

export type ClaudeTurnReasoning = {
  /** `--effort`: low…max, or `ultracode` (= xhigh + the CLI's own orchestration). */
  effort?: ClaudeEffortLevel | "ultracode"
  /**
   * Ultracode on top of the chosen level: the CLI's `ultracode` settings key
   * (`--settings`), which runs «at any effort level» (CLI 2.1.301).
   */
  ultracodeAtLevel: boolean
  /** Gora's own fan-out guide (the model has no native ultracode). */
  fanout: boolean
  /** A model without effort levels: 0 = thinking off, else this budget. Undefined: send nothing. */
  thinkingBudget?: number
}

/**
 * The Claude Code CLI options for a selection on a model. `capability` is
 * that model's (discovery); `ultra: "native"` only where the CLI really runs
 * ultracode for it (workflows on and the model takes xhigh) — anything else,
 * unknown included, gets the chosen level (else the deepest) plus Gora's
 * fan-out guide. A budget-only model (Вкл/Выкл) gets a thinking budget instead
 * of an effort: «Выкл» turns thinking off, «Вкл» and its default the 32K budget.
 */
export function claudeEffortOptions(
  selection: ReasoningSelection | null | undefined,
  options: {
    capability?: ReasoningCapability | null
    /** A spoken or lock-screen turn: no «Ультракод», only the level. */
    quick?: boolean
  } = {},
): ClaudeTurnReasoning {
  const capability = options.capability ?? null
  const none: ClaudeTurnReasoning = { ultracodeAtLevel: false, fanout: false }
  if (isThinkingToggle(capability)) {
    const level = selection?.level ? clampReasoningLevel(selection.level, capability) : capability!.defaultLevel
    return { ...none, thinkingBudget: level === "off" ? 0 : CLAUDE_THINKING_BUDGET }
  }
  if (!selection) return none
  const raw = selection.level
  // Claude has no `none`/`minimal`: the lightest level it has. off/on belong to budget-only models.
  const asked: ClaudeEffortLevel | undefined = raw && (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(raw)
    ? raw as ClaudeEffortLevel
    : raw === "none" || raw === "minimal" ? "low" : undefined
  // A level this model does not take (xhigh on a 4.6 model): the deepest one it has below it. The CLI
  // lowers it the same way; sending the real one keeps the log and the request in step.
  const fitted = asked && capability && !capability.levels.includes(asked) ? clampReasoningLevel(asked, capability) : asked
  const level: ClaudeEffortLevel | undefined = fitted && (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(fitted) ? fitted as ClaudeEffortLevel : undefined
  if (selection.ultra && !options.quick) {
    if (capability?.ultra === "native") return level ? { effort: level, ultracodeAtLevel: true, fanout: false } : { ...none, effort: "ultracode" }
    const deepest = deepestReasoningLevel(capability)
    const fallback: ClaudeEffortLevel = deepest && (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(deepest) ? deepest as ClaudeEffortLevel : "max"
    return { effort: level ?? fallback, ultracodeAtLevel: false, fanout: true }
  }
  // An explicit off/on on an unknown model (no discovery yet): the budget it asks for.
  if (raw === "off" || raw === "on") return { ...none, thinkingBudget: raw === "off" ? 0 : CLAUDE_THINKING_BUDGET }
  return level ? { ...none, effort: level } : none
}

/** A local template's enable_thinking for a selection (undefined: send nothing, the template decides). */
export function localThinkingFlag(selection: ReasoningSelection | null | undefined): boolean | undefined {
  const level = selection?.level
  if (!level) return undefined
  return !(level === "off" || level === "none")
}
