/**
 * What a turn decides about its model before it starts, shared by the chat (`openai-compatible/chat.ts`) and the Task
 * child (`child.ts`): the capability profile (probed once, profile.ts), whether the turn is lean (lean.ts), how many
 * slots the server has, and the language model wrapped for the way this model calls tools: its own `tool_calls`
 * (with a reader for calls it writes as text anyway), calls described in the prompt and read from the text, or a
 * JSON schema the server turns into a grammar.
 */
import { wrapLanguageModel, type LanguageModel } from "ai"
import type { StoredOpenAICompatibleProvider } from "../provider-credentials"
import { compatibleLanguageModel } from "../openai-compatible/runtime"
import { isLocalBaseUrl, knownServerSlots, probeOpenAICompatibleContextSize } from "../openai-compatible/context-size"
import { cachedProfile, isLeanProfile, resolveCapabilities, type CapabilityProfile, type ToolMode } from "./profile"
import { withPromptedTools } from "./prompted-tools"
import { withTextToolCalls } from "./text-tool-calls"

export interface TurnModelPlan {
  profile: CapabilityProfile | null
  toolMode: ToolMode
  lean: boolean
  local: boolean
  /** Parallel requests the server takes, when it says (llama.cpp); only local servers are queued. */
  slots: number | null
  /** Said to the owner once, when the model was probed for the first time: a llama.cpp server that was not started with `--jinja`, or a model that cannot use tools at all. */
  hint: "no-jinja" | "no-tools" | null
}

type Endpoint = Pick<StoredOpenAICompatibleProvider, "id" | "baseUrl" | "apiKey">

/** Probe (or recall) the model and decide how the turn will run. Never throws: an unknown model is treated as a native tool caller. */
export async function planTurnModel(input: { provider: Endpoint; model: string; kit: boolean; signal?: AbortSignal }): Promise<TurnModelPlan> {
  const local = isLocalBaseUrl(input.provider.baseUrl)
  if (!input.kit) return { profile: null, toolMode: "native", lean: false, local, slots: null, hint: null }
  const fresh = cachedProfile(input.provider.id, input.model, input.provider.baseUrl) === null
  const profile = await resolveCapabilities(input.provider.id, { baseUrl: input.provider.baseUrl, apiKey: input.provider.apiKey || undefined }, input.model, { signal: input.signal }).catch(() => null)
  let slots: number | null = null
  if (local) {
    // The slots as the server says now (a restart with another -np), else what the probe found.
    await probeOpenAICompatibleContextSize(input.provider).catch(() => null)
    slots = knownServerSlots(input.provider.baseUrl) ?? profile?.slots ?? null
  }
  const mode = profile?.toolMode ?? "native"
  const hint = !fresh || !profile ? null : mode === "none" ? "no-tools" : profile.grammar && (mode === "text" || mode === "constrained") ? "no-jinja" : null
  return { profile, toolMode: mode, lean: isLeanProfile(profile, input.model, local), local, slots, hint }
}

export interface TurnModelEvents {
  /** The request waits for the server's slot; `ahead` in front of it. */
  onQueued?: (ahead: number) => void
  /** The wait is over. */
  onDequeued?: () => void
}

/** The language model of a turn for `plan`. Without the kit, the plain model of before. */
export function turnLanguageModel(provider: Endpoint, model: string, plan: TurnModelPlan, kit: boolean, events: TurnModelEvents = {}): LanguageModel {
  const base = compatibleLanguageModel(provider, model, fetch, {
    retry: kit, usage: kit,
    ...(kit && plan.slots ? { queue: { slots: plan.slots, onWait: events.onQueued, onStart: events.onDequeued } } : {}),
  })
  if (!kit) return base
  const providerKey = provider.id.split(".")[0]!.trim()
  if (plan.toolMode === "text" || plan.toolMode === "constrained") return withPromptedTools(base as any, { mode: plan.toolMode, providerKey }) as unknown as LanguageModel
  // A model the probe saw call tools natively is not read for printed calls: whatever it prints is an answer. One that was not probed may still slip a call into its text: the unambiguous markers are read.
  if (plan.profile?.toolMode === "native") return base
  return wrapLanguageModel({ model: base as any, middleware: withTextToolCalls({ mode: "marker" }) }) as unknown as LanguageModel
}
