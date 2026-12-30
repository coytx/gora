/**
 * One answer from a local (OpenAI-compatible) connection for `oneShotLlm`
 * (life/hub-llm.ts): one non-streaming chat completion, system + user, no
 * tools, no retries, a hard timeout. Errors are Russian and never carry the key.
 */
import { generateText } from "ai"
import { demoBlocked, isDemoMode } from "../demo"
import { getOpenAICompatibleProvider } from "./config"
import { compatibleError, compatibleLanguageModel } from "./runtime"

export type CompatibleOneShotInput = {
  providerId: string
  /** Exact model id; null = the connection's default model. */
  model: string | null
  system: string
  prompt: string
  timeoutMs: number
  /** The caller left: stop. */
  signal?: AbortSignal
  temperature?: number
  maxOutputTokens?: number
  /** The server's own token counts, when it sends them. */
  onUsage?: (usage: { promptTokens: number; completionTokens: number }) => void
}

/** Reasoning models served raw may put their thinking into the text. */
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^[\s\S]*?<\/think>/i, "").trim()
}

export async function compatibleOneShot(input: CompatibleOneShotInput, deps: { generate?: typeof generateText } = {}): Promise<string> {
  if (isDemoMode()) demoBlocked("OpenAI-compatible endpoints")
  let provider: Awaited<ReturnType<typeof getOpenAICompatibleProvider>>
  try {
    provider = await getOpenAICompatibleProvider(input.providerId)
  } catch {
    throw new Error("подключение выключено или удалено") // i18n-ignore: failure reason for logs and the fallback chain
  }
  const model = input.model || provider.defaultModel || provider.models[0]
  if (!model) throw new Error("у подключения не выбрана модель") // i18n-ignore: failure reason for logs and the fallback chain
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), input.timeoutMs)
  timer.unref?.()
  try {
    const result = await (deps.generate ?? generateText)({
      model: compatibleLanguageModel(provider, model),
      system: input.system,
      prompt: input.prompt,
      maxRetries: 0,
      abortSignal: input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal,
      ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
      ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }),
    })
    const { inputTokens, outputTokens } = result.usage ?? {}
    if (typeof inputTokens === "number" && typeof outputTokens === "number") input.onUsage?.({ promptTokens: inputTokens, completionTokens: outputTokens })
    const text = stripThinking(result.text ?? "")
    if (!text) throw new Error("пустой ответ") // i18n-ignore: failure reason for logs and the fallback chain
    return text
  } catch (error) {
    if (controller.signal.aborted) throw new Error("модель не ответила вовремя") // i18n-ignore: failure reason for logs and the fallback chain
    if (error instanceof Error && error.message === "пустой ответ") throw error // i18n-ignore: compares the reason thrown above
    throw new Error(compatibleError(error, provider.apiKey))
  } finally {
    clearTimeout(timer)
  }
}
