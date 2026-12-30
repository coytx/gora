/**
 * The models behind the model API (`./model-api-http.ts`): the connected Claude and Codex agents and the
 * OpenAI-compatible connections, each answering with text only. The keys are the owner's own, for their own services.
 *
 * The prompt of an API caller is untrusted (it may quote a web page), so no engine here may act on it: Claude and Codex
 * run in the tool-free modes of private tasks (an empty folder, no tools, no history), and a connection is a plain
 * completion. Kimi's agent has no such mode (its reads need no permission, so refusing permissions is not enough); its
 * API key works as an ordinary connection.
 */
import { buildClaudeEnv, getBundledClaudeBinaryPath, getClaudeShellEnvironment } from "../main/lib/claude/env"
import { getModelCatalog } from "../main/lib/models/config"
import { createClaudePrivateAdapter, createCodexPrivateAdapter } from "../main/lib/private-execution/providers"
import { isOpenAICompatibleProviderId } from "../shared/openai-compatible"
import { claudeEffortOptions, REASONING_LEVELS, resolveModelChoice, type ModelCatalog, type ReasoningLevel } from "../shared/model-config"

export interface ModelApiUsage { promptTokens: number; completionTokens: number }
export interface ModelApiRun {
  provider: string
  /** Base model id of the catalog; null = the provider's own default. */
  model: string | null
  system: string
  prompt: string
  level: ReasoningLevel | null
  temperature?: number
  maxOutputTokens?: number
  timeoutMs: number
  signal: AbortSignal
}
export interface ModelApiAnswer { text: string; usage: ModelApiUsage | null }
export interface ModelApiEngines {
  catalog(): Promise<ModelCatalog>
  run(input: ModelApiRun): Promise<ModelApiAnswer>
}
export interface ModelApiModel { id: string; name: string; provider: string; available: boolean }

/** A provider's own default model, where the catalog names none. */
export const DEFAULT_MODEL = "default"
const TEXT_ONLY = "Answer with text only. Do not use tools, files or commands."

const serves = (providerId: string) => providerId === "claude-code" || providerId === "codex" || isOpenAICompatibleProviderId(providerId)

/** Every model the API can offer, as `<provider>/<model>`. */
export function listApiModels(catalog: ModelCatalog): ModelApiModel[] {
  return catalog.providers.filter((provider) => serves(provider.id)).flatMap((provider) => {
    const models = provider.models.length > 0 ? provider.models : [{ id: DEFAULT_MODEL, name: provider.label }]
    return models.map((model) => ({ id: `${provider.id}/${model.id}`, name: `${provider.label} · ${model.name}`, provider: provider.label, available: provider.available }))
  })
}

/** `<provider>/<model>`; the model part may hold slashes itself. */
export function splitModelId(id: string): { provider: string; model: string | null } | null {
  const at = id.indexOf("/")
  if (at <= 0 || at === id.length - 1) return null
  const model = id.slice(at + 1)
  return { provider: id.slice(0, at), model: model === DEFAULT_MODEL ? null : model }
}

export const isReasoningLevel = (value: unknown): value is ReasoningLevel => (REASONING_LEVELS as readonly unknown[]).includes(value)

type Adapter = ReturnType<typeof createCodexPrivateAdapter>

/** One turn of a tool-free agent, with its token counts and its own reason for a failure. */
async function agentAnswer(adapter: Adapter, input: ModelApiRun, modelId: string, prompt: string): Promise<ModelApiAnswer> {
  let usage: ModelApiUsage | null = null
  let reason = ""
  const timeout = AbortSignal.timeout(input.timeoutMs)
  try {
    const text = await adapter.execute({
      modelId, prompt,
      signal: AbortSignal.any([input.signal, timeout]),
      onUsage: (value) => { usage = value },
      onNativeError: (message) => { reason = message },
    })
    return { text, usage }
  } catch (error) {
    if (timeout.aborted) throw new Error("the model did not answer in time")
    throw new Error(reason || (error instanceof Error ? error.message : String(error)))
  }
}

async function claudeAnswer(input: ModelApiRun, modelId: string | null): Promise<ModelApiAnswer> {
  if (!modelId) throw new Error("Claude needs an exact model id")
  const [{ getProviderRuntimeSecrets }, { getClaudeOAuthToken }, { claudeModelReasoning }] = await Promise.all([
    import("../main/lib/provider-availability"), import("../main/lib/claude/credentials"), import("../main/lib/claude/models"),
  ])
  if ((await getProviderRuntimeSecrets()).customModel) throw new Error("Claude points at another endpoint; use that connection instead")
  const { effort, thinkingBudget } = claudeEffortOptions(input.level ? { level: input.level, ultra: false } : null, { capability: claudeModelReasoning(modelId) })
  const adapter = createClaudePrivateAdapter({
    binary: getBundledClaudeBinaryPath(),
    env: () => {
      const token = getClaudeOAuthToken()
      return { ...buildClaudeEnv({ enableTasks: false }), ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}) }
    },
    scope: () => "model-api",
    nativeLogRoots: [],
    extraOptions: {
      systemPrompt: `${input.system ? `${input.system}\n\n` : ""}${TEXT_ONLY}`,
      ...(effort ? { effort: effort === "ultracode" ? "xhigh" : effort } : {}),
      ...(thinkingBudget ? { maxThinkingTokens: thinkingBudget } : thinkingBudget === 0 ? { thinking: { type: "disabled" } } : {}),
    },
  })
  return agentAnswer(adapter, input, modelId, input.prompt)
}

async function codexAnswer(input: ModelApiRun, modelId: string | null): Promise<ModelApiAnswer> {
  if (!modelId) throw new Error("Codex needs an exact model id")
  const { getProviderRuntimeSecrets } = await import("../main/lib/provider-availability")
  const { resolveBundledCodexCliPath } = await import("../main/lib/trpc/routers/codex")
  const adapter = createCodexPrivateAdapter({
    binary: resolveBundledCodexCliPath(),
    env: async () => {
      const secrets = await getProviderRuntimeSecrets()
      return { ...process.env, ...getClaudeShellEnvironment(), ...(secrets.codexApiKey ? { CODEX_API_KEY: secrets.codexApiKey } : {}) }
    },
    scope: () => "model-api",
    nativeLogRoots: [],
    // The skill list names folders of this server, and a caller can ask for it.
    extraConfig: ["skills.include_instructions=false", "skills.bundled.enabled=false"],
  })
  return agentAnswer(adapter, input, modelId, `${input.system ? `${input.system}\n\n` : ""}${TEXT_ONLY}\n\n${input.prompt}`)
}

export const modelApiEngines: ModelApiEngines = {
  catalog: () => getModelCatalog(),
  async run(input) {
    const catalog = await getModelCatalog()
    const { modelId } = resolveModelChoice({ provider: input.provider, model: input.model, effort: "normal", level: input.level }, catalog)
    if (input.provider === "claude-code") return claudeAnswer(input, modelId)
    if (input.provider === "codex") return codexAnswer(input, modelId)
    const common = { model: modelId, system: input.system, prompt: input.prompt, timeoutMs: input.timeoutMs, signal: input.signal }
    if (isOpenAICompatibleProviderId(input.provider)) {
      const { compatibleOneShot } = await import("../main/lib/openai-compatible/oneshot")
      let usage: ModelApiUsage | null = null
      const text = await compatibleOneShot({
        ...common, providerId: input.provider, temperature: input.temperature, maxOutputTokens: input.maxOutputTokens,
        onUsage: (value) => { usage = value },
      })
      return { text, usage }
    }
    throw new Error(`${input.provider} has no text-only mode`)
  },
}
