/**
 * Reasoning effort on hosted OpenAI-compatible endpoints. Only where the provider takes a parameter for it:
 * OpenRouter (`reasoning.effort`, ignored by a model that has no reasoning) and OpenAI itself (`reasoning_effort`, for
 * its reasoning models: a request to gpt-4o with it fails). Everywhere else no level is offered, so none is sent.
 */
import type { ReasoningCapability, ReasoningLevel } from "./model-config"

export type HostedEffortHost = "openrouter" | "openai"

export const HOSTED_EFFORT_CAPABILITY: ReasoningCapability = { levels: ["low", "medium", "high"], defaultLevel: null, ultra: null }

export function hostedEffortHost(baseUrl: string): HostedEffortHost | null {
  let host: string
  try { host = new URL(baseUrl).hostname.toLowerCase() } catch { return null }
  if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) return "openrouter"
  if (host === "api.openai.com") return "openai"
  return null
}

/** Whether `model` of this host takes an effort level. */
export function modelTakesEffort(host: HostedEffortHost, model: string): boolean {
  if (host === "openrouter") return true
  const id = model.replace(/^openai\//i, "").toLowerCase()
  // The reasoning models only: o1-mini / o1-preview and the chat-tuned gpt-5 variants refuse the parameter.
  if (/^o1-(mini|preview)/.test(id) || /^gpt-5[^ ]*-chat/.test(id) || /^gpt-5-?(chat)/.test(id)) return false
  return /^(o[34](-|$)|gpt-5)/.test(id) || /^o1(-pro|-\d|$)/.test(id)
}

/** The level the request carries: the three the providers share (anything deeper is `high`, anything lighter `low`). */
export function effortValue(level: ReasoningLevel | null | undefined): "low" | "medium" | "high" | null {
  // `off` and `none` mean no reasoning asked for: nothing is sent (the provider's own default stays).
  if (!level || level === "off" || level === "none") return null
  if (level === "medium") return "medium"
  if (level === "high" || level === "xhigh" || level === "max" || level === "on") return "high"
  return "low"
}

/** The provider options (keyed by the connection) for a selected level; undefined = send nothing. */
export function hostedEffortOptions(connectionKey: string, baseUrl: string, model: string, level: ReasoningLevel | null | undefined): Record<string, Record<string, unknown>> | undefined {
  const host = hostedEffortHost(baseUrl)
  const value = effortValue(level)
  if (!host || !value || !modelTakesEffort(host, model)) return undefined
  return { [connectionKey]: host === "openrouter" ? { reasoning: { effort: value } } : { reasoning_effort: value } }
}
