import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { openAICompatibleIdSchema, openAICompatibleSaveSchema, openAICompatibleTestSchema } from "../../../../shared/openai-compatible"
import { getProviderPreset, presetForBaseUrl } from "../../../../shared/provider-presets"
import { getProviderCredentialService } from "../../provider-credentials"
import {
  discoverOpenAICompatibleModels,
  getOpenAICompatibleProvider,
  testOpenAICompatibleEndpoint,
  publicOpenAICompatibleProvider,
} from "../../openai-compatible/config"
import { agentKitEnabled, agentKitEnvOverride, setAgentKitEnabled } from "../../agent-kit/flag"
import { searxngUrl } from "../../agent-kit/web-tools"
import { agentBadge, recordSuiteResult, SUITE_NAME } from "../../agent-kit/live-suite"
import { fallbackModelFor, setFallbackModel } from "../../agent-kit/fallback"
import { MAX_WINDOW, MIN_WINDOW, ownerWindow, setOwnerWindow } from "../../agent-kit/window"
import { forgetProfile, resolveCapabilities } from "../../agent-kit/profile"
import { forgetRefusedFields } from "../../agent-kit/retry-fetch"
import { publicProcedure, router } from "../index"

const providerInput = z.object({ id: openAICompatibleIdSchema })

/** The model Claude Code asks for when the owner names none (the slot needs one). */
export const CLAUDE_CODE_DEFAULT_MODEL = "claude-sonnet-4-6"
const sameUrl = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").replace(/\/+$/, "").toLowerCase() === (b ?? "").replace(/\/+$/, "").toLowerCase()

export const openaiCompatibleRouter = router({
  /** The agent kit switch (Settings → Providers): API models as full agents. `searchUrl` is the SearXNG WebSearch uses, when there is one. */
  agentKit: publicProcedure.query(() => ({ enabled: agentKitEnabled(), forcedByEnvironment: agentKitEnvOverride(), searchConfigured: searxngUrl() !== null })),
  setAgentKit: publicProcedure.input(z.object({ enabled: z.boolean() })).mutation(({ input, ctx }) => {
    if (ctx.identity.kind === "internal") throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner's Settings action may change the agent kit." })
    setAgentKitEnabled(input.enabled)
    return { enabled: agentKitEnabled() }
  }),
  /** The «агент» badge of each model of a connection: only what was measured (the capability probe and the live suite). A model nothing is known about has none. */
  agentBadges: publicProcedure.input(providerInput).query(async ({ input }) => {
    const provider = await getOpenAICompatibleProvider(input.id, { allowDisabled: true })
    const ids = [...new Set([provider.defaultModel, ...provider.models].filter((id): id is string => Boolean(id)))]
    const badges: Record<string, NonNullable<ReturnType<typeof agentBadge>>> = {}
    for (const model of ids) {
      const badge = agentBadge({ providerId: provider.id, model, baseUrl: provider.baseUrl })
      if (badge) badges[model] = badge
    }
    return badges
  }),
  /** «Проверить модель»: probes the model again (tool calls, JSON mode, window, slots) and returns what it found. */
  probeAgent: publicProcedure.input(z.object({ id: openAICompatibleIdSchema, model: z.string().trim().min(1).max(500) })).mutation(async ({ input, ctx }) => {
    if (ctx.identity.kind === "internal") throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner's Settings action may probe a model." })
    const provider = await getOpenAICompatibleProvider(input.id, { allowDisabled: true })
    forgetProfile(provider.id, input.model)
    // An owner's re-check also forgets the request fields this host refused (the server may have been upgraded).
    try { forgetRefusedFields(new URL(provider.baseUrl).origin) } catch { /* no origin */ }
    const profile = await resolveCapabilities(provider.id, { baseUrl: provider.baseUrl, apiKey: provider.apiKey }, input.model)
    return { profile, badge: agentBadge({ providerId: provider.id, model: input.model, baseUrl: provider.baseUrl }) }
  }),
  /** The result of a live-suite run on one model (the nightly run reports it here): the badge reads it. */
  recordSuite: publicProcedure.input(z.object({ id: openAICompatibleIdSchema, model: z.string().trim().min(1).max(500), passed: z.number().int().min(0), total: z.number().int().min(1).max(10_000), suite: z.string().trim().min(1).max(100) })).mutation(async ({ input, ctx }) => {
    if (ctx.identity.kind === "internal" || ctx.identity.kind === "agent") throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner may record a suite result." })
    if (!SUITE_NAME.test(input.suite)) throw new TRPCError({ code: "BAD_REQUEST", message: "Unknown suite name." })
    if (input.passed > input.total) throw new TRPCError({ code: "BAD_REQUEST", message: "More tasks passed than were run." })
    const provider = await getOpenAICompatibleProvider(input.id, { allowDisabled: true })
    return recordSuiteResult(provider.id, input.model, { passed: input.passed, total: input.total, suite: input.suite, baseUrl: provider.baseUrl })
  }),
  /** The model a turn continues with when its own model hits a usage limit (opt-in; none by default). */
  fallbackModel: publicProcedure.input(providerInput).query(({ input }) => ({ model: fallbackModelFor(input.id) })),
  setFallbackModel: publicProcedure.input(z.object({ id: openAICompatibleIdSchema, model: z.string().trim().max(500).nullable() })).mutation(({ input, ctx }) => {
    if (ctx.identity.kind === "internal") throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner's Settings action may change the fallback model." })
    setFallbackModel(input.id, input.model)
    return { model: fallbackModelFor(input.id) }
  }),
  /** The context window of the models of a connection as the owner says it; null: Gora decides (agent-kit/window.ts). */
  contextWindow: publicProcedure.input(providerInput).query(({ input }) => ({ tokens: ownerWindow(input.id) })),
  setContextWindow: publicProcedure.input(z.object({ id: openAICompatibleIdSchema, tokens: z.number().int().min(MIN_WINDOW).max(MAX_WINDOW).nullable() })).mutation(({ input, ctx }) => {
    if (ctx.identity.kind === "internal") throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner's Settings action may change the context window." })
    setOwnerWindow(input.id, input.tokens)
    return { tokens: ownerWindow(input.id) }
  }),
  list: publicProcedure.query(async () => {
    const secrets = await getProviderCredentialService().getSecrets()
    return (secrets.openaiCompatible ?? []).map(publicOpenAICompatibleProvider)
  }),
  save: publicProcedure.input(openAICompatibleSaveSchema).mutation(async ({ input }) => {
    const before = input.id ? await getOpenAICompatibleProvider(input.id, { allowDisabled: true }).catch(() => null) : null
    const provider = await getProviderCredentialService().saveOpenAICompatibleProvider(input)
    // Another server or key behind the connection: what the old one refused says nothing about the new one.
    if (before && (before.baseUrl !== provider.baseUrl || before.apiKey !== provider.apiKey)) {
      for (const url of [before.baseUrl, provider.baseUrl]) { try { forgetRefusedFields(new URL(url).origin) } catch { /* no origin */ } }
    }
    return publicOpenAICompatibleProvider(provider)
  }),
  remove: publicProcedure.input(providerInput).mutation(async ({ input }) => {
    await getProviderCredentialService().removeOpenAICompatibleProvider(input.id)
    return { success: true as const }
  }),
  /** «Проверить»: lists the endpoint's models without saving; with `id` and no key typed the stored key of the same server is used. */
  test: publicProcedure.input(openAICompatibleTestSchema).mutation(async ({ input }) => {
    const stored = input.id ? await getOpenAICompatibleProvider(input.id, { allowDisabled: true }).catch(() => null) : null
    return testOpenAICompatibleEndpoint(input, { stored })
  }),
  /**
   * «Использовать для Claude Code»: the preset's Anthropic endpoint and this
   * provider's stored key go into the Claude Code endpoint slot (customModel),
   * replacing whatever was there; off clears the slot only if it still points here.
   * The key never leaves the main process.
   */
  setClaudeCode: publicProcedure.input(z.object({ id: openAICompatibleIdSchema, enabled: z.boolean(), model: z.string().trim().max(500).optional() })).mutation(async ({ input, ctx }) => {
    if (ctx.identity.kind === "internal") throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner's Settings action may change the Claude Code endpoint." })
    const provider = await getOpenAICompatibleProvider(input.id, { allowDisabled: true })
    const preset = getProviderPreset(provider.presetId) ?? presetForBaseUrl(provider.baseUrl)
    if (!preset?.anthropicBaseUrl) throw new Error("This provider has no Anthropic endpoint")
    const credentials = getProviderCredentialService()
    if (input.enabled) {
      if (!provider.apiKey) throw new Error("API key is required to use this provider for Claude Code")
      await credentials.setCustomModel({ model: input.model || CLAUDE_CODE_DEFAULT_MODEL, baseUrl: preset.anthropicBaseUrl, token: provider.apiKey })
    } else if (sameUrl((await credentials.getSecrets()).customModel?.baseUrl, preset.anthropicBaseUrl)) {
      await credentials.clearCustomModel()
    }
    return { enabled: input.enabled, anthropicBaseUrl: preset.anthropicBaseUrl }
  }),
  models: publicProcedure.input(providerInput).query(async ({ input }) => {
    const provider = await getOpenAICompatibleProvider(input.id, { allowDisabled: true })
    return discoverOpenAICompatibleModels(provider)
  }),
})
