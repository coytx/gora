import { probedToolCalls } from "../agent-kit/profile"
import { isOpenRouterBaseUrl } from "../../../shared/openrouter"
import { isCustomAcpProviderId } from "../../../shared/custom-acp"
import { isLocalCodingProviderId, localCodingProviderId } from "../../../shared/local-coding"
import { applyModelFilter, isOpenAICompatibleProviderId, type PublicOpenAICompatibleProvider } from "../../../shared/openai-compatible"
import type { ToolCallsState } from "../local-models/types"
import { AGENT_PROVIDER_IDS, isAgentProviderId, PROVIDER_LABELS, type ProviderAvailabilitySnapshot, type AgentProviderId } from "../../../shared/provider-policy"
import type { SubagentCatalog, SubagentCatalogEntry, SubagentCatalogModel } from "../../../shared/subagent-selection"
import type { ReasoningCapability } from "../../../shared/model-config"
import { catalogProfile, resolveProfile, type ProfileOverrides } from "../../../shared/model-profiles"
import { getCustomAcpAgent, listCodingAcpAgents, type CustomAcpAgentPublic } from "../custom-acp-agents"
import { claudeTaskEfforts, claudeTaskUltra } from "../../../shared/task-effort"
import { providerHint, providerKind } from "./provider-hints"
import { readKimiCliDefaultModel, readKimiCliModels } from "./kimi-models"
import { getProviderAvailability } from "../provider-availability"
import { specAvailability } from "../acp-agents/availability"
import { discoverSpecModels, type DiscoveredModels } from "../acp-agents/service"
import { isSpecAgentProviderId, specAgents, specForProvider } from "../acp-agents/specs"
import type { AcpAgentSpec } from "../../../shared/acp-agent-spec"
import { getProviderCredentialService, type ProviderSecrets } from "../provider-credentials"
import { probeCursorRuntime, type CursorRuntimeProbe } from "../provider-runtime"
import { createHeadlessContext } from "../trpc"
import { getRuntime } from "../../runtime"
import { getSqlite } from "../db"
import { assertSubagentPreferencesRuntime } from "./preferences"
import { demoRuntimeModels, isDemoMode } from "../demo"


/** Per-provider cap on runtime model discovery (codex already caps its handshake at 15 s). */
export const RUNTIME_MODEL_DISCOVERY_TIMEOUT_MS = 20_000

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref?.()
  })
  promise.catch(() => {})
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export interface RuntimeSubagentModels {
  models: Array<{ id: string; name: string; reasoning?: ReasoningCapability }>
  defaultModelId: string | null
  stale?: boolean
}
/** A local model connection's Qwen Code wrapper with its discovered models. */
export interface LocalSubagentAgent {
  providerId: string
  label: string
  available: boolean
  detail: string | null
  models: string[]
  defaultModelId: string | null
}
export interface SubagentCatalogDependencies {
  availability(options?: { only?: AgentProviderId }): Promise<ProviderAvailabilitySnapshot>
  customAgents(): CustomAcpAgentPublic[]
  secrets(): Promise<ProviderSecrets>
  runtimeModels(provider: "claude-code" | "codex" | "cursor"): Promise<RuntimeSubagentModels>
  /** Local model connections as coding agents (`acp:local-*`); none when omitted. */
  localAgents?(): Promise<LocalSubagentAgent[]>
  /**
   * The models a registry agent (OpenCode, Qwen Code, Antigravity, Grok) offers, from what it said about itself; null while it has
   * told nothing. Called only for an agent that is available. None when omitted.
   */
  specModels?(spec: AcpAgentSpec): Promise<DiscoveredModels | null>
  /** Whether a registry agent can run now (installed, signed in). Registry agents are listed only when this is given. */
  specStatus?(spec: AcpAgentSpec): { available: boolean; configured: boolean; detail: string | null }
  /** Kimi Code CLI models from its own config, when no Gora API model is set. */
  kimiModels?(): SubagentCatalogModel[]
  /** The model that config names as its default (what an omitted model runs on). */
  kimiDefaultModel?(): string | null
  /** The usage limit a provider is stopped on right now (usage-limits), if any. */
  limited?(providerId: string): SubagentCatalogEntry["limited"] | null
  /** The limit of one model alone (Claude weekly Opus / Sonnet window), when the provider as a whole is not limited. */
  modelLimited?(providerId: string, modelId: string): SubagentCatalogModel["limited"] | null
  /** The owner's capability overrides; when this dependency exists every model carries its profile. */
  profileOverrides?(): ProfileOverrides | null
  /** How full a provider's tightest usage window is (0-100), when its limits are known. */
  usedPercent?(providerId: string): number | null
  /** The tool-call smoke test results of managed local models, by their OpenAI-compatible connection id (model alias → state). */
  toolCalls?(providerId: string): ReadonlyMap<string, ToolCallsState> | null
  assertCurrentScope?(): void
}
export interface SubagentCatalogInput { provider?: string; signal?: AbortSignal }

function unsupported(id: string, label = id): SubagentCatalogEntry {
  return {
    id, label, codingSubagentSupported: false, configured: false, available: false,
    detail: "This provider has no supported managed coding-subagent adapter.",
    modelSource: "unsupported", models: [], supportsProviderDefault: false,
    defaultModelId: null, allowsCustomModel: false, stale: false,
  }
}

/** A projection only: availability, custom ACP and models retain their existing owners. */
export function createSubagentCatalog(deps: SubagentCatalogDependencies) {
  // A provider at its usage limit stays listed, marked `limited`: callers refuse to start work on it.
  // Every entry says how it can be used now (`state` / `status`), so an agent does not pick a blocked one.
  return async (input: SubagentCatalogInput = {}): Promise<SubagentCatalog> => {
    const catalog = await build(input)
    return {
      providers: catalog.providers.map(entry => {
        const limited = entry.codingSubagentSupported ? deps.limited?.(entry.id) ?? null : null
        const usedPercent = entry.codingSubagentSupported ? deps.usedPercent?.(entry.id) ?? null : null
        const base = limited ? { ...entry, limited } : entry
        return withAvailability(withModelFacts(base, deps, limited != null), usedPercent)
      }),
    }
  }
  /** A registry agent (`acp:antigravity`, `acp:grok`) as a Task provider: its spec, availability and discovered models. */
  async function specEntry(spec: AcpAgentSpec, signal?: AbortSignal): Promise<SubagentCatalogEntry> {
    const status = deps.specStatus!(spec)
    const kind = providerKind(spec.providerId)
    const base: SubagentCatalogEntry = {
      id: spec.providerId, label: spec.label, kind, hint: providerHint(spec.providerId, kind), codingSubagentSupported: true,
      configured: status.configured, available: status.available, detail: status.detail,
      modelSource: "unavailable", models: [], supportsProviderDefault: true, defaultModelId: null, allowsCustomModel: true, stale: false,
    }
    if (!status.available) return base
    const found = deps.specModels
      ? await withTimeout(deps.specModels(spec), RUNTIME_MODEL_DISCOVERY_TIMEOUT_MS, `${spec.label} model discovery timed out`).catch(() => null)
      : null
    signal?.throwIfAborted()
    if (!found?.models.length) return { ...base, modelSource: "configured", detail: base.detail ?? "The agent has not listed its models yet; omit model to use its default." }
    return { ...base, modelSource: "runtime", models: found.models, defaultModelId: found.defaultModelId, stale: found.stale }
  }
  async function build(input: SubagentCatalogInput): Promise<SubagentCatalog> {
    input.signal?.throwIfAborted()
    deps.assertCurrentScope?.()
    if (input.provider && !isAgentProviderId(input.provider) && !isCustomAcpProviderId(input.provider) && !isOpenAICompatibleProviderId(input.provider)) {
      return { providers: [unsupported(input.provider)] }
    }
    if (input.provider && isOpenAICompatibleProviderId(input.provider)) {
      const secrets = await deps.secrets()
      input.signal?.throwIfAborted()
      deps.assertCurrentScope?.()
      const provider = secrets.openaiCompatible?.find(provider => provider.id === input.provider)
      return { providers: [provider ? apiAgentEntry(provider, deps.toolCalls?.(provider.id) ?? null) : unsupported(input.provider)] }
    }
    if (input.provider && isSpecAgentProviderId(input.provider) && deps.specStatus) {
      return { providers: [await specEntry(specForProvider(input.provider)!, input.signal)] }
    }
    const custom = input.provider && !isCustomAcpProviderId(input.provider) ? [] : deps.customAgents()
    if (input.provider && isCustomAcpProviderId(input.provider)) {
      const agent = custom.find(agent => agent.providerId === input.provider)
      if (agent) return { providers: [customEntry(agent)] }
      if (isLocalCodingProviderId(input.provider)) {
        const local = (await deps.localAgents?.() ?? []).find(agent => agent.providerId === input.provider)
        input.signal?.throwIfAborted()
        deps.assertCurrentScope?.()
        if (local) return { providers: [localEntry(local)] }
      }
      return { providers: [unsupported(input.provider)] }
    }
    const availability = await deps.availability(input.provider
      ? { only: isAgentProviderId(input.provider) ? input.provider : "cursor" }
      : undefined)
    input.signal?.throwIfAborted()
    deps.assertCurrentScope?.()
    const ids = input.provider && isAgentProviderId(input.provider) ? [input.provider]
      : input.provider ? [] : [...AGENT_PROVIDER_IDS]
    const providers = await Promise.all(ids.map(async (id): Promise<SubagentCatalogEntry> => {
      const status = availability.providers[id]
      const kind = providerKind(id)
      const base: SubagentCatalogEntry = {
        id, label: PROVIDER_LABELS[id], kind, hint: providerHint(id, kind), codingSubagentSupported: true,
        configured: status.configured, available: status.available, detail: status.detail,
        modelSource: "unavailable", models: [], supportsProviderDefault: true,
        defaultModelId: null, allowsCustomModel: false, stale: false,
      }
      if (!status.available) return base
      if (id === "claude-code" || id === "codex" || id === "cursor") {
        try {
          // A wedged provider (e.g. a hung codex-acp) must not hang the whole
          // catalog — and with it every project tool that lists providers.
          const runtime = await withTimeout(deps.runtimeModels(id), RUNTIME_MODEL_DISCOVERY_TIMEOUT_MS,
            `${PROVIDER_LABELS[id]} model discovery timed out`)
          input.signal?.throwIfAborted()
          const seen = new Set<string>()
          const models = runtime.models.filter(model => typeof model.id === "string" && !!model.id && !seen.has(model.id) && !!seen.add(model.id))
            // Claude takes a level per task or child: the model's own levels and how «Ультракод» runs on it
            // (Codex and Cursor encode the level in the id).
            .map(model => ({ id: model.id, name: model.name || model.id, ...(model.reasoning ? { reasoning: model.reasoning } : {}), ...(id === "claude-code" ? claudeModelEfforts(model.reasoning) : {}) }))
          if (!models.length) throw new Error("Empty runtime model catalog")
          return { ...base, modelSource: "runtime", models, defaultModelId: runtime.defaultModelId || null, stale: runtime.stale ?? false }
        } catch {
          input.signal?.throwIfAborted()
          return { ...base, available: false, detail: `${base.label} model discovery is unavailable. Refresh the catalog or reconnect the provider.` }
        }
      }
      // OpenCode and Qwen Code say which models they offer on their own providers.
      const spec = specForProvider(id)
      if (spec && deps.specModels) {
        const found = await withTimeout(deps.specModels(spec), RUNTIME_MODEL_DISCOVERY_TIMEOUT_MS, `${spec.label} model discovery timed out`).catch(() => null)
        input.signal?.throwIfAborted()
        if (found?.models.length) {
          return { ...base, modelSource: "runtime", models: found.models, defaultModelId: found.defaultModelId, allowsCustomModel: true, stale: found.stale, detail: null }
        }
      }
      const secrets = await deps.secrets()
      input.signal?.throwIfAborted()
      const model = id === "kimi" ? secrets.kimi?.model : secrets.customModel?.model
      // Kimi on its own login: the models of the Kimi Code CLI config.
      const cli = id === "kimi" && !model ? deps.kimiModels?.() ?? [] : []
      if (cli.length) {
        // The default stays the CLI's own (model omitted); its id is known only to read that model's levels.
        const own = deps.kimiDefaultModel?.() ?? null
        return {
          ...base, modelSource: "configured", models: cli,
          defaultModelId: null, ...(own && cli.some(item => item.id === own) ? { ownDefaultModelId: own } : {}), allowsCustomModel: true,
          detail: "Models from the Kimi Code CLI config; omit model to use its default_model.",
        }
      }
      return {
        ...base, modelSource: "configured", models: model ? [{ id: model, name: model }] : [],
        defaultModelId: model || null, allowsCustomModel: true,
        detail: "Only the configured/current model is known; this adapter does not expose a complete runtime model catalog.",
      }
    }))
    input.signal?.throwIfAborted()
    deps.assertCurrentScope?.()
    if (!input.provider) {
      if (deps.specStatus) providers.push(...await Promise.all(specAgents().map(spec => specEntry(spec, input.signal))))
      providers.push(...custom.map(customEntry))
      const taken = new Set(providers.map(provider => provider.id))
      const local = await deps.localAgents?.() ?? []
      input.signal?.throwIfAborted()
      deps.assertCurrentScope?.()
      providers.push(...local.filter(agent => !taken.has(agent.providerId)).map(localEntry))
    }
    for (const provider of availability.openaiCompatible ?? []) {
      if (input.provider && input.provider !== provider.id) continue
      providers.push(apiAgentEntry(provider, deps.toolCalls?.(provider.id) ?? null))
    }
    if (input.provider && !providers.length) providers.push(unsupported(input.provider))
    return { providers }
  }
}

/**
 * An OpenAI-compatible connection as a Task provider (`openai:<id>`): Gora's own agent loop on that
 * endpoint with workspace tools. Every model the connection offers is listed; one whose tool smoke
 * test failed says so, because it cannot do tool work.
 */
function apiAgentEntry(provider: Pick<PublicOpenAICompatibleProvider, "id" | "name" | "models" | "defaultModel" | "enabled" | "modelFilter">, toolCalls: ReadonlyMap<string, ToolCallsState> | null): SubagentCatalogEntry {
  const ids = [...new Set([...(provider.defaultModel ? [provider.defaultModel] : []), ...applyModelFilter(provider.models, provider.modelFilter)])]
  const models: SubagentCatalogModel[] = ids.map(id => ({ id, name: id, ...(toolCalls?.has(id) ? { toolCalls: toolCalls.get(id)! } : {}) }))
  const ready = provider.enabled && models.length > 0
  return {
    id: provider.id, label: provider.name, kind: "api-agent", hint: providerHint(provider.id, "api-agent"), codingSubagentSupported: true,
    configured: provider.enabled, available: ready,
    detail: ready ? null : provider.enabled ? "The connection lists no models; add one in Settings." : "The connection is switched off in Settings.",
    modelSource: ready ? "configured" : "unavailable", models,
    supportsProviderDefault: Boolean(provider.defaultModel), defaultModelId: provider.defaultModel, allowsCustomModel: false, stale: false,
  }
}

/** Per-model facts: its own usage window (not the provider's) and its capability profile. */
function withModelFacts(entry: SubagentCatalogEntry, deps: SubagentCatalogDependencies, providerLimited: boolean): SubagentCatalogEntry {
  if (!entry.codingSubagentSupported || (!deps.modelLimited && !deps.profileOverrides)) return entry
  const overrides = deps.profileOverrides?.() ?? null
  return {
    ...entry,
    models: entry.models.map(model => {
      const limited = !providerLimited && deps.modelLimited ? deps.modelLimited(entry.id, model.id) : null
      return {
        ...model,
        ...(limited ? { limited } : {}),
        ...(deps.profileOverrides ? { profile: catalogProfile(resolveProfile(entry.id, model.id, { toolCalls: model.toolCalls, kind: entry.kind }, overrides)) } : {}),
      }
    }),
  }
}

/** What the agent reads about one provider: available / limited until … / not configured (and why not usable). */
function withAvailability(entry: SubagentCatalogEntry, usedPercent: number | null): SubagentCatalogEntry {
  const hardLimit = entry.limited && !entry.limited.advisory
  const state: NonNullable<SubagentCatalogEntry["state"]> = !entry.configured ? "not-configured"
    : !entry.available ? "unavailable"
    : hardLimit ? "limited" : "available"
  const used = usedPercent == null ? "" : ` (${Math.round(usedPercent)}% of its tightest usage window used)`
  const status = state === "not-configured" ? `not configured${entry.detail ? `: ${entry.detail}` : ""}`
    : state === "unavailable" ? `unavailable${entry.detail ? `: ${entry.detail}` : ""}`
    : state === "limited" ? entry.limited!.text
    : entry.limited ? `available${used}; its usage window reads as ${entry.limited.text}, but no run has failed on it yet` : `available${used}`
  return { ...entry, state, status, ...(usedPercent != null ? { usedPercent } : {}) }
}

/** A Claude model's task efforts and «Ультракод» mode (none listed when it has no level at all). */
function claudeModelEfforts(reasoning: ReasoningCapability | undefined): Pick<SubagentCatalogModel, "efforts" | "ultra"> {
  const efforts = claudeTaskEfforts(reasoning)
  const ultra = claudeTaskUltra(reasoning)
  return { ...(efforts.length ? { efforts } : {}), ...(ultra ? { ultra } : {}) }
}

/**
 * A local connection through Qwen Code: the server's models are the whole
 * catalog, so a model it does not serve is refused instead of passed through.
 */
function localEntry(agent: LocalSubagentAgent): SubagentCatalogEntry {
  const models = agent.models.map(id => ({ id, name: id }))
  return {
    id: agent.providerId, label: agent.label, kind: "local", hint: providerHint(agent.providerId, "local"),
    codingSubagentSupported: true, configured: true, available: agent.available && models.length > 0,
    detail: agent.detail ?? (models.length ? null : "The local server lists no models."),
    modelSource: agent.available && models.length ? "configured" : "unavailable", models,
    supportsProviderDefault: true, defaultModelId: agent.defaultModelId, allowsCustomModel: false, stale: false,
  }
}

function customEntry(agent: CustomAcpAgentPublic): SubagentCatalogEntry {
  return {
    id: agent.providerId, label: agent.label, kind: "custom-acp", hint: providerHint(agent.providerId, "custom-acp"), codingSubagentSupported: true,
    configured: agent.enabled, available: agent.available, modelSource: agent.available ? "configured" : "unavailable",
    detail: agent.detail ?? "Only the configured/current model is known; this custom ACP adapter has no complete discovered catalog.",
    models: agent.model ? [{ id: agent.model, name: agent.model }] : [],
    supportsProviderDefault: true, defaultModelId: agent.model || null, allowsCustomModel: true, stale: false,
  }
}

async function runtimeModels(provider: "claude-code" | "codex" | "cursor"): Promise<RuntimeSubagentModels> {
  // Demo mode: canned catalogs; no claude / codex-acp / cursor-agent spawn.
  if (isDemoMode()) return demoRuntimeModels(provider)
  if (provider === "claude-code") {
    const { claudeRouter } = await import("../trpc/routers/claude")
    return claudeRouter.createCaller(createHeadlessContext("subagent-catalog")).models()
  }
  if (provider === "codex") {
    const { codexRouter } = await import("../trpc/routers/codex")
    return codexRouter.createCaller(createHeadlessContext("subagent-catalog")).models()
  }
  const secrets = await getProviderCredentialService().getSecrets()
  const probe = await probeCursorRuntime(secrets.cursorApiKey)
  return cursorSubagentModels(probe)
}

/** Local connections' Qwen Code wrappers with the models their servers answer with now. */
async function localAgents(): Promise<LocalSubagentAgent[]> {
  await getProviderCredentialService().getSecrets()
  const { local } = listCodingAcpAgents()
  if (!local.length) return []
  const { listLocalChatProviders } = await import("../models/local-providers")
  const live = await listLocalChatProviders({ timeoutMs: LOCAL_DISCOVERY_TIMEOUT_MS }).catch(() => [])
  return local.map(agent => {
    const server = live.find(item => item.id === agent.connectionId)
    const reachable = server?.ok ?? false
    return {
      providerId: agent.providerId,
      label: agent.label,
      available: agent.available && reachable,
      detail: agent.detail ?? (reachable ? null : server?.reason ?? "The local server is not answering."),
      models: server?.models.length ? server.models : agent.models,
      defaultModelId: server?.defaultModel ?? agent.model,
    }
  })
}

/** How long the catalog waits for one local server's /models. */
export const LOCAL_DISCOVERY_TIMEOUT_MS = 4_000

export function cursorSubagentModels(probe: CursorRuntimeProbe): RuntimeSubagentModels {
  if (!probe.installed || !probe.authenticated || !probe.models.length) throw new Error("Cursor model discovery is unavailable")
  const models = probe.models.map(model => ({ id: model.modelId, name: model.name }))
  return { models, defaultModelId: models.some(model => model.id === "default[]") ? "default[]" : null }
}

/** Managed local models' tool smoke tests by connection id (a failed one is shown to agents as «toolCalls: fails»). */
async function localToolCallRecords(): Promise<Array<{ providerId: string | null; alias: string; toolCalls: ToolCallsState }>> {
  try {
    const { getLocalModelsService } = await import("../local-models/service")
    return getLocalModelsService().registry.list()
  } catch {
    return []
  }
}

function hasOpenRouter(): boolean {
  try {
    const custom = getProviderCredentialService().peekSecrets().customModel
    return Boolean(custom?.token && isOpenRouterBaseUrl(custom.baseUrl))
  } catch {
    return false
  }
}

export async function getSubagentCatalog(input: SubagentCatalogInput = {}): Promise<SubagentCatalog> {
  assertSubagentPreferencesRuntime()
  const database = getSqlite()
  const profileRoot = getRuntime().host.paths.profileRoot
  const credentials = getProviderCredentialService()
  const revision = credentials.revision
  const { providerLimit, modelLimit, engineHeadroom } = await import("../usage-limits/runtime")
  const { readProfileOverrides } = await import("./routing-store")
  const localRecords = await localToolCallRecords()
  const headroom = await withTimeout(engineHeadroom([...AGENT_PROVIDER_IDS]), 3_000, "usage limits timed out").catch(() => new Map())
  return createSubagentCatalog({
    limited: providerLimit,
    modelLimited: modelLimit,
    profileOverrides: () => readProfileOverrides(),
    usedPercent: id => headroom.get(id)?.usedPercent ?? null,
    toolCalls: providerId => {
      const records = localRecords.filter(record => record.providerId === providerId)
      if (records.length) return new Map(records.map(record => [record.alias, record.toolCalls]))
      // An API connection: what the capability probe found (a model that neither calls tools nor writes calls Gora can read is «only chat»).
      return providerId.startsWith("openai:") ? probedToolCalls(providerId) : null
    },
    availability: getProviderAvailability,
    // Stored agents only: local connections come from localAgents with their live models.
    customAgents: () => (input.provider && isCustomAcpProviderId(input.provider)
      ? [getCustomAcpAgent(input.provider)].filter((agent): agent is CustomAcpAgentPublic => agent !== null)
      : listCodingAcpAgents().custom).filter(agent => agent.template !== "local-coding" && agent.template !== "acp-spec"),
    secrets: () => getProviderCredentialService().getSecrets(),
    runtimeModels,
    localAgents,
    specModels: discoverSpecModels,
    specStatus: spec => { const s = specAvailability(spec, { openRouter: hasOpenRouter() }); return { available: s.available, configured: s.installed && s.auth !== "signed-out", detail: s.detail } },
    kimiModels: () => readKimiCliModels(),
    kimiDefaultModel: () => readKimiCliDefaultModel(),
    assertCurrentScope() {
      assertSubagentPreferencesRuntime()
      if (getSqlite() !== database || getRuntime().host.paths.profileRoot !== profileRoot || credentials.revision !== revision) {
        throw new Error("Execution profile or credential scope changed during model discovery. Refresh the catalog.")
      }
    },
  })(input)
}
