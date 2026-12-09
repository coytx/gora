/**
 * Local (OpenAI-compatible) connections from «Подключения» → Local as chat
 * providers of Settings → Модели. The model list is the one the composer and
 * «Подключения» show (`openaiCompatible.models`: the server's /models, else
 * the saved ids). A disabled connection is listed as unavailable (never
 * asked), so a choice that points at it says «выключено», not «не
 * установлен». Credentials stay here.
 */
import type { ModelUnavailableCode } from "../../../shared/model-config"
import { hostedEffortHost, type HostedEffortHost } from "../../../shared/hosted-effort"
import { discoverOpenAICompatibleModels, probeOpenAICompatibleThinkingToggle } from "../openai-compatible/config"
import { getProviderCredentialService, type StoredOpenAICompatibleProvider } from "../provider-credentials"
import { modelReasonText } from "./reasons"

export type LocalChatProvider = {
  id: string
  name: string
  /** The connection's default model, else its first one (what the composer picks). */
  defaultModel: string | null
  models: string[]
  /** How many models the server lists when a model filter hides some of them (so `models` is shorter). */
  total?: number
  /** False when the server is down, the model list could not be read and nothing is saved, or the connection is off. */
  ok: boolean
  /** Switched off in «Подключения»: not asked, and no reason to ask again soon. */
  disabled?: boolean
  /** Why it can't be used, in the interface language (only when `ok` is false). */
  reason?: string
  /** The same as a stable code (only when `ok` is false). */
  reasonCode?: Extract<ModelUnavailableCode, "disabled" | "server-down" | "not-responding">
  warning?: string
  /** The server's template switches thinking per request (enable_thinking): the composer offers Вкл/Выкл. */
  thinkingToggle?: boolean
  /** A hosted endpoint whose models take an effort level (OpenRouter, OpenAI): the composer offers Низкий / Средний / Высокий. */
  effortHost?: HostedEffortHost
}

export const LOCAL_REASONS = {
  get disabled(): string { return modelReasonText("disabled") },
  get down(): string { return modelReasonText("server-down") },
  get noModels(): string { return modelReasonText("not-responding") },
}

export type LocalProviderDeps = {
  connections?: () => Promise<StoredOpenAICompatibleProvider[]>
  discover?: (provider: StoredOpenAICompatibleProvider, timeoutMs?: number) => ReturnType<typeof discoverOpenAICompatibleModels>
  /** How long to wait for one server's /models (default: discovery's own 10 s). */
  timeoutMs?: number
  /** Whether the server's template takes enable_thinking (default: llama.cpp /props). */
  thinkingToggle?: (provider: StoredOpenAICompatibleProvider) => Promise<boolean>
}

export async function listLocalChatProviders(deps: LocalProviderDeps = {}): Promise<LocalChatProvider[]> {
  const connections = await (deps.connections ?? (async () => (await getProviderCredentialService().getSecrets()).openaiCompatible ?? []))()
  const discover = deps.discover ?? ((provider, timeoutMs) => discoverOpenAICompatibleModels(provider, fetch, { timeoutMs }))
  // An injected discovery (tests, previews) asks no other endpoint unless told to.
  const thinkingToggle = deps.thinkingToggle ?? (deps.discover ? async () => false : (provider: StoredOpenAICompatibleProvider) => probeOpenAICompatibleThinkingToggle(provider))
  return Promise.all(connections.map(async (c): Promise<LocalChatProvider> => {
    if (!c.enabled) {
      const defaultModel = c.defaultModel || c.models[0] || null
      return { id: c.id, name: c.name, defaultModel, models: [...c.models], ok: false, disabled: true, reason: LOCAL_REASONS.disabled, reasonCode: "disabled" }
    }
    try {
      const [found, toggle] = await Promise.all([discover(c, deps.timeoutMs), thinkingToggle(c).catch(() => false)])
      const ids = found.models.map((m) => m.id)
      const defaultModel = c.defaultModel || c.models[0] || ids[0] || null
      const models = defaultModel && !ids.includes(defaultModel) ? [defaultModel, ...ids] : ids
      // Saved ids alone do not make a server that did not answer at all usable.
      const reasonCode = found.unreachable ? "server-down" as const : !models.length ? "not-responding" as const : undefined
      return { id: c.id, name: c.name, defaultModel, models, ok: !reasonCode, ...(reasonCode ? { reason: modelReasonText(reasonCode), reasonCode } : {}), ...(found.warning ? { warning: found.warning } : {}), ...(found.total ? { total: found.total } : {}), ...(toggle ? { thinkingToggle: true } : {}), ...(hostedEffortHost(c.baseUrl) ? { effortHost: hostedEffortHost(c.baseUrl)! } : {}) }
    } catch {
      const defaultModel = c.defaultModel || null
      return { id: c.id, name: c.name, defaultModel, models: defaultModel ? [defaultModel] : [], ok: false, reason: LOCAL_REASONS.noModels, reasonCode: "not-responding" }
    }
  }))
}
