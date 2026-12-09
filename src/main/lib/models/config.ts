/**
 * The owner's model settings (`models_config` in `hub_runtime`): one global
 * default and optional per-purpose overrides, shared by every client through
 * `models.config` / `models.setConfig`. Unset (the state after upgrade) means
 * «как сейчас»: each client and engine keeps its previous behaviour, so no
 * migration is needed. The catalog projects the providers' model lists into
 * base models with effort variants, plain-Russian names and the reason a
 * provider can't be used.
 */
import { z } from "zod"
import { getSqlite } from "../db"
import { tm } from "../i18n"
import { kv } from "../db/kv"
import { getProviderCredentialService } from "../provider-credentials"
import { getSubagentCatalog } from "../subagents/catalog"
import {
  adaptChoiceToPurpose, EMPTY_MODELS_CONFIG, effectiveChoice, groupModels, localModels, MODEL_EFFORTS, MODEL_PURPOSES, REASONING_LEVELS, resolveModelChoice,
  type ModelCatalog, type ModelCatalogProvider, type ModelChoice, type ModelPurpose, type ModelsConfig, type ModelUnavailableCode,
} from "../../../shared/model-config"
import { isOpenAICompatibleProviderId } from "../../../shared/openai-compatible"
import type { SubagentCatalogEntry } from "../../../shared/subagent-selection"
import { isLocalCodingProviderId } from "../../../shared/local-coding"
import { listLocalChatProviders, type LocalChatProvider } from "./local-providers"
import { modelTakesEffort } from "../../../shared/hosted-effort"
import { modelReasonText } from "./reasons"

const KEY = "models_config"

export const modelChoiceSchema = z.object({
  provider: z.string().min(1).max(80),
  model: z.string().max(200).nullable(),
  effort: z.enum(MODEL_EFFORTS),
  /** A concrete level of the model (absent = map `effort`); stored choices without it keep working. */
  level: z.enum(REASONING_LEVELS).nullable().optional(),
  ultra: z.boolean().optional(),
}).strict()

export const modelsConfigPatchSchema = z.object({
  /** The revision the change was based on; a stale one is refused (another client saved in between). */
  baseRevision: z.number().int().min(0).optional(),
  /** undefined = keep; null = clear («как сейчас»). */
  default: modelChoiceSchema.nullable().optional(),
  /** Per purpose: undefined = keep; null = «как по умолчанию». */
  purposes: z.object(Object.fromEntries(MODEL_PURPOSES.map((p) => [p, modelChoiceSchema.nullable().optional()])) as Record<ModelPurpose, z.ZodOptional<z.ZodNullable<typeof modelChoiceSchema>>>).strict().optional(),
}).strict()

export class ModelsConfigConflictError extends Error {
  constructor(readonly current: ModelsConfig) {
    super(tm("srvMisc.modelsConfig.conflict"))
  }
}

type Sqlite = ReturnType<typeof getSqlite>

export function readModelsConfig(sqlite: Sqlite = getSqlite()): ModelsConfig {
  try {
    const parsed = kv.getJson<Partial<ModelsConfig>>(KEY, sqlite)
    if (!parsed) return { ...EMPTY_MODELS_CONFIG, purposes: {} }
    const choice = (value: unknown) => { const r = modelChoiceSchema.safeParse(value); return r.success ? r.data : null }
    const purposes: ModelsConfig["purposes"] = {}
    for (const p of MODEL_PURPOSES) { const c = choice(parsed.purposes?.[p]); if (c) purposes[p] = c }
    return { default: choice(parsed.default), purposes, revision: Number(parsed.revision) || 0, updatedAt: Number(parsed.updatedAt) || 0 }
  } catch {
    return { ...EMPTY_MODELS_CONFIG, purposes: {} }
  }
}

export function writeModelsConfig(patch: z.infer<typeof modelsConfigPatchSchema>, sqlite: Sqlite = getSqlite(), now = Date.now()): ModelsConfig {
  const save = sqlite.transaction(() => {
    const current = readModelsConfig(sqlite)
    if (patch.baseRevision !== undefined && patch.baseRevision !== current.revision) throw new ModelsConfigConflictError(current)
    const next: ModelsConfig = {
      default: patch.default === undefined ? current.default : patch.default,
      purposes: { ...current.purposes },
      revision: current.revision + 1,
      updatedAt: now,
    }
    for (const p of MODEL_PURPOSES) {
      const value = patch.purposes?.[p]
      if (value === undefined) continue
      if (value === null) delete next.purposes[p]
      else next.purposes[p] = value
    }
    kv.setJson(KEY, next, sqlite)
    return next
  })
  return save()
}

/** Every purpose's effective choice and where it comes from. */
export function effectiveModels(config: ModelsConfig) {
  return Object.fromEntries(MODEL_PURPOSES.map((p) => [p, effectiveChoice(config, p)])) as Record<ModelPurpose, ReturnType<typeof effectiveChoice>>
}

/** What runs instead when a purpose's choice can't (resolvePurpose / routeHubTurn keep the built-in behaviour). */
export const purposeFallbacks = (): Record<ModelPurpose, string> => ({
  hub: tm("srvMisc.modelsConfig.fallback.chat"),
  voice: tm("srvMisc.modelsConfig.fallback.chat"),
  tasks: tm("srvMisc.modelsConfig.fallback.project"),
  oneshot: "Claude",
})

export type EffectiveWithUsability = ReturnType<typeof effectiveChoice> & {
  usable: boolean
  /** Why the choice can't run, in Russian (null when it can, or when unknown). */
  reason: string | null
  /** What runs instead while it can't (null when usable). */
  fallback: string | null
}

/**
 * Each purpose's choice, its source and whether it can actually run: a
 * provider that is not connected, or can't serve the purpose (a local model
 * has no project tools; Cursor and others have no one-shot path), is reported
 * with the reason and what runs instead — never silently ignored.
 */
export function describeEffective(config: ModelsConfig, catalog: ModelCatalog | null): Record<ModelPurpose, EffectiveWithUsability> {
  const effective = effectiveModels(config)
  const fallbacks = purposeFallbacks()
  return Object.fromEntries(MODEL_PURPOSES.map((p) => {
    const raw = effective[p]
    // A local model named by its other id (openai:… vs acp:local-…) runs on the one that can serve this purpose.
    const e = raw.choice && catalog ? { ...raw, choice: adaptChoiceToPurpose(catalog, raw.choice, p).choice } : raw
    const entry = e.choice ? catalog?.providers.find((x) => x.id === e.choice!.provider) : null
    const reason = !e.choice || !catalog ? null
      : !entry ? tm("srvMisc.modelsConfig.providerNotInstalled")
      : !entry.available ? entry.reason ?? tm("srvMisc.modelsConfig.unavailableNow")
      : !entry.purposes.includes(p) ? unsupportedReason(p, entry)
      : null
    return [p, { ...e, usable: reason === null, reason, fallback: reason === null ? null : fallbacks[p] }]
  })) as Record<ModelPurpose, EffectiveWithUsability>
}

function unsupportedReason(purpose: ModelPurpose, entry: ModelCatalogProvider): string {
  if (purpose === "tasks" && entry.kind === "local") return tm("srvMisc.modelsConfig.localNoTools")
  if (purpose === "oneshot") return tm("srvMisc.modelsConfig.notForAnalytics", { label: entry.label })
  return tm("srvMisc.modelsConfig.notForPurpose")
}

// ── catalog ──────────────────────────────────────────────────────────────

/** Why a catalog entry can't be used, as a code; the client branches on it (models-settings-pane.tsx). */
function reasonCodeOf(entry: SubagentCatalogEntry): ModelUnavailableCode | null {
  if (entry.available) return null
  const d = (entry.detail ?? "").toLowerCase()
  if (!entry.configured || /not (configured|connected|installed|signed)|no (api )?key|login|sign in|missing/.test(d)) return "not-connected"
  if (/discovery|timed out|refresh|reconnect/.test(d)) return "not-responding"
  if (/unsupported|no supported/.test(d)) return "unsupported"
  return "unavailable"
}

const withReason = (reasonCode: ModelUnavailableCode | null) => ({ reason: reasonCode ? modelReasonText(reasonCode) : null, reasonCode })

/** The catalog with each reason in the language of this call (a cached catalog may predate a language change). */
function localized(catalog: ModelCatalog): ModelCatalog {
  return { providers: catalog.providers.map((p) => (p.reasonCode ? { ...p, reason: modelReasonText(p.reasonCode) } : p)) }
}

/**
 * Engines `oneShotLlm` can run on (life/hub-llm.ts): Claude, Kimi and Codex;
 * local connections are added with their own entries. Cursor, OpenCode, Qwen
 * and custom ACP agents have no one-shot path, so analytics falls back to Claude.
 */
export const ONE_SHOT_PROVIDERS: ReadonlySet<string> = new Set(["claude-code", "kimi", "codex"])

/** A local connection has no project file/shell tools: chats, voice and one-shot answers only. */
export const LOCAL_PURPOSES: ModelPurpose[] = ["hub", "voice", "oneshot"]

function localEntry(local: LocalChatProvider, noToolIds: ReadonlySet<string> = new Set()): ModelCatalogProvider {
  return {
    id: local.id,
    label: local.name,
    available: local.ok,
    ...withReason(local.ok ? null : local.reasonCode ?? (local.disabled ? "disabled" : "not-responding")),
    models: localModels(local.models, tm, { thinkingToggle: local.thinkingToggle === true, effort: local.effortHost ? (id) => modelTakesEffort(local.effortHost!, id) : undefined })
      .map(model => noToolIds.has(model.id) ? { ...model, name: `${model.name} (${tm("srvMisc.modelsConfig.noTools")})` } : model),
    purposes: [...LOCAL_PURPOSES],
    defaultModel: local.defaultModel ?? local.models[0] ?? null,
    ...(local.total ? { totalModels: local.total } : {}),
    kind: "local",
  }
}

/**
 * The Settings → Модели catalog. Subagent entries of OpenAI-compatible
 * connections (no coding adapter) are replaced by the local chat entries;
 * the subagent catalog itself is untouched, so project tasks and the
 * subagent picker never see a local connection as a coding agent.
 */
export function projectCatalog(entries: SubagentCatalogEntry[], local: LocalChatProvider[] = [], toolTestFailed: ReadonlyArray<{ providerId: string; model: string }> = []): ModelCatalog {
  const providers: ModelCatalogProvider[] = entries
    .filter((e) => !isOpenAICompatibleProviderId(e.id))
    .filter((e) => e.modelSource !== "unsupported" || e.configured)
    .map((e) => ({
      id: e.id,
      label: e.label,
      available: e.available,
      ...withReason(reasonCodeOf(e)),
      models: groupModels(e.models, tm),
      // A local connection's Qwen Code wrapper is a coding agent: project tasks only.
      purposes: isLocalCodingProviderId(e.id)
        ? (["tasks"] as ModelPurpose[])
        : MODEL_PURPOSES.filter((p) => p !== "oneshot" || ONE_SHOT_PROVIDERS.has(e.id)),
      // «Модель по умолчанию» of a provider that names it (Kimi): the level editor shows that model's levels.
      ...(e.ownDefaultModelId ? { ownDefaultModel: e.ownDefaultModelId } : {}),
    }))
  // A managed local model whose tool-call smoke test failed is marked «без инструментов»: it cannot do tool work.
  providers.push(...local.filter((l) => isOpenAICompatibleProviderId(l.id))
    .map((l) => localEntry(l, new Set(toolTestFailed.filter((m) => m.providerId === l.id).map((m) => m.model)))))
  return { providers }
}

let cached: { at: number; revision: number; ttl: number; catalog: ModelCatalog } | null = null
const CATALOG_TTL_MS = 10 * 60_000
/** A local server that did not answer is asked again soon (it may just be starting). */
const CATALOG_RETRY_TTL_MS = 60_000
/**
 * How long a turn waits for a local server's /models when there is no
 * catalog to serve (first call, or a connection changed). A slower server is
 * marked «не отвечает» for now and asked again at once in the background
 * with the full timeout, so a hub turn or a one-shot call never stalls 10 s.
 */
const LOCAL_DISCOVERY_WAIT_MS = 1500

function credentialRevision(): number {
  try {
    return getProviderCredentialService().revision
  } catch {
    return -1
  }
}

let building: Promise<ModelCatalog> | null = null

/** Managed local models whose tool-call smoke test failed (the Local models manager records it per model). */
async function failedToolTests(): Promise<Array<{ providerId: string; model: string }>> {
  try {
    const { getLocalModelsService } = await import("../local-models/service")
    return getLocalModelsService().registry.list()
      .filter((record) => record.providerId && record.toolCalls === "fails")
      .map((record) => ({ providerId: record.providerId!, model: record.alias }))
  } catch {
    return []
  }
}

async function buildCatalog(revision: number, discoveryTimeoutMs?: number): Promise<{ catalog: ModelCatalog; local: LocalChatProvider[] }> {
  const [subagents, local] = await Promise.all([
    getSubagentCatalog(),
    listLocalChatProviders({ timeoutMs: discoveryTimeoutMs }).catch((error) => {
      console.log(`[models] local connections: ${error instanceof Error ? error.message : String(error)}`)
      return [] as LocalChatProvider[]
    }),
  ])
  const catalog = projectCatalog(subagents.providers, local, await failedToolTests())
  // A switched-off connection is not a reason to ask again soon; a change in «Подключения» bumps the revision.
  const ttl = local.some((l) => !l.ok && !l.disabled) ? CATALOG_RETRY_TTL_MS : CATALOG_TTL_MS
  if (credentialRevision() === revision) cached = { at: Date.now(), revision, ttl, catalog }
  return { catalog, local }
}

/** A full refresh off the turn path; concurrent callers share it. */
function refreshInBackground(): Promise<ModelCatalog> {
  if (!building) {
    building = buildCatalog(credentialRevision())
      .then((r) => r.catalog)
      .finally(() => { building = null })
    building.catch((error) => console.log(`[models] catalog refresh failed: ${error instanceof Error ? error.message : String(error)}`))
  }
  return building
}

/**
 * The catalog. `refresh` (Settings → Модели «обновить») waits for every
 * server. Otherwise an expired catalog is served at once and refreshed in
 * the background; with none to serve, local servers get a short wait.
 */
export async function getModelCatalog(input: { refresh?: boolean } = {}): Promise<ModelCatalog> {
  const revision = credentialRevision()
  if (input.refresh) return localized((await buildCatalog(revision)).catalog)
  // A connection enabled or changed in «Подключения» shows up at once, not after the TTL.
  if (cached && cached.revision === revision) {
    if (Date.now() - cached.at >= cached.ttl) void refreshInBackground().catch(() => {})
    return localized(cached.catalog)
  }
  const { catalog, local } = await buildCatalog(revision, LOCAL_DISCOVERY_WAIT_MS)
  if (local.some((l) => !l.ok && !l.disabled)) void refreshInBackground().catch(() => {})
  return localized(catalog)
}

/** A purpose's runtime engine (server-side callers): null = legacy, keep the old behaviour. */
export async function resolvePurpose(purpose: ModelPurpose): Promise<(ReturnType<typeof resolveModelChoice> & { choice: ModelChoice }) | null> {
  const stored = effectiveChoice(readModelsConfig(), purpose).choice
  if (!stored) return null
  let choice = stored
  let catalog: ModelCatalog | null = cached && cached.revision === credentialRevision() ? cached.catalog : null
  if (!catalog) {
    try {
      catalog = await getModelCatalog()
    } catch {
      catalog = null
    }
  }
  const adapted = adaptChoiceToPurpose(catalog, stored, purpose)
  choice = adapted.choice
  if (adapted.mappedFrom) console.log(`[models] ${purpose}: ${adapted.mappedFrom} can't serve it, its twin ${choice.provider} does`)
  // Not connected, or can't serve this purpose: keep the caller's own behaviour (and say why).
  const entry = catalog?.providers.find((p) => p.id === choice.provider)
  if (catalog && (!entry || !entry.available || !entry.purposes.includes(purpose))) {
    console.log(`[models] ${purpose}: ${choice.provider} ${!entry ? "not installed" : !entry.available ? `unavailable (${entry.reason ?? "?"})` : "can't serve it"} — kept the built-in behaviour`)
    return null
  }
  console.log(`[models] ${purpose}: ${choice.provider}/${choice.model ?? "default"} · ${choice.level ?? choice.effort}${choice.ultra ? " · ultra" : ""}`)
  return { ...resolveModelChoice(choice, catalog), choice }
}

export function resetModelCatalogCacheForTests() {
  cached = null
  building = null
}
