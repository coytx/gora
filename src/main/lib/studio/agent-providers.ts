/**
 * Agents adding Студия providers: what the tools studio_provider_list / _add / _update / _test / _remove do. A provider is DATA
 * (the spec of src/shared/studio-custom-providers.ts); an agent can only PROPOSE one. The registry (custom-providers.ts) keeps the
 * proposal pending until the owner answers the «Подключить провайдера» card, and nothing is sent to the provider, no key is used
 * and no model is offered before that.
 *
 * The rules this file holds:
 *  - A first add always waits for the owner; an update waits only when the registry says it is material (host, auth, key slot,
 *    operations, model lists, test path, a higher rate limit). A minor update is applied at once and un-confirms changed prices.
 *  - Agents change and remove only providers an agent made; the owner's own providers are the owner's.
 *  - Agents never read keys (no tool returns one) and never set them: the owner types the key in Студия → Connections.
 *  - A paid test call (an operation and a model) needs an approved provider, the owner's key and CONFIRMED prices, goes through
 *    the agents' spend guard, and is booked in the ledger. A test without an operation checks only the key and is free.
 *  - The owner's answer reaches the agent as a line in its next turn (`addAgentContext`), like a paid request's.
 */
import { z } from "zod"
import type {
  StudioCustomApprovalSummary, StudioCustomCreator, StudioCustomIssue, StudioCustomOperation, StudioCustomPrice, StudioCustomProviderDetail,
  StudioCustomProviderSpec, StudioCustomProviderView,
} from "../../../shared/studio-custom-providers"
import { STUDIO_CUSTOM_OPERATIONS } from "../../../shared/studio-custom-providers"
import { addAgentContext, type AgentCtx, type AgentToolResult, type KvStringPort } from "./agent"
import type { CustomProviders } from "./custom-providers"

/** What one test call is assumed to cost, per unit of a declared price (a test sends the smallest request the recipe allows). */
const TEST_UNITS: Record<StudioCustomPrice["unit"], number> = { image: 1, request: 1, second: 10, minute: 1, kchars: 1 }
const MODELS_SHOWN = 30

export interface StudioProviderAgentDeps {
  registry: Pick<CustomProviders, "validate" | "propose" | "list" | "detail" | "removeByAgent" | "test" | "onEvent">
  chat: { info(chatId: string): { label: string | null; subChatId: string | null } | null }
  kv: KvStringPort
  /** The spend guard of the studio agent for one test call. */
  spend: { guardTest(estimateUsd: number | null, ledgerId: string): { ok: true } | { ok: false; code: string; error: string } }
  newId?: () => string
}

export const providerSpecShape = z.record(z.string(), z.unknown())

export const studioProviderListShape = {
  id: z.string().max(60).optional().describe("A provider id (acme-media): returns its spec too. Without it: every provider with its state"),
}
export const studioProviderAddShape = {
  spec: providerSpecShape.describe("The provider spec (see the tool description)"),
  dryRun: z.boolean().optional().describe("true: only check the spec (schema, templates, the host's DNS) and show what the owner would be asked; nothing is created. Do this first while you fix the spec"),
}
export const studioProviderTestShape = {
  id: z.string().min(1).max(60).describe("The provider id (acme-media, not custom:acme-media)"),
  operation: z.enum(STUDIO_CUSTOM_OPERATIONS).optional().describe("Run one minimal real request for this operation (it costs money, at the declared price). Left out: only the key is checked, for free"),
  model: z.string().min(1).max(200).optional().describe("The model id for the operation; default: the first model the spec lists for it"),
}
export const studioProviderRemoveShape = {
  id: z.string().min(1).max(60).describe("The provider id of a provider an agent added"),
}

// i18n-ignore: tool descriptions are sent to the AI model
export const STUDIO_PROVIDER_LIST_DESCRIPTION = "List the Студия providers the owner has connected as data (the ones agents or the owner added) with their state (awaiting-approval, needs-key, ready, error, disabled), host, kinds and whether the owner confirmed the prices; with id, also the spec. Built-in providers (OpenRouter, fal, Replicate, OpenAI, local engines) are not listed here: studio_models shows every usable model."
// i18n-ignore: tool descriptions are sent to the AI model
export const STUDIO_PROVIDER_ADD_DESCRIPTION = [
  // i18n-ignore: text sent to the AI model
  "Propose a NEW image, video, audio or transcription provider for the owner's Студия, as a declarative spec (data only, never code). Nothing works until the owner allows it with a card in this chat and enters the API key himself: you cannot read or set keys. Check the spec with dryRun:true first, then call without it; the result says the owner must answer: say so in your reply and wait, never repeat the call.",
  "Spec: {id:'acme-media' (3-40 chars a-z0-9-; provider id becomes custom:acme-media), label, homepage?, keyUrl? (where the owner gets a key), keyHint?, baseUrl:'https://api.acme.example/v1' (https host name only: no IP, port or query), auth:{scheme:'bearer'} | {scheme:'header',name,prefix?} | {scheme:'query',name}, keySlot:'api_key', operations:{image?,video?,speech?,music?,sfx?,transcript?}, models:[{id,operation,label?,price?:{unit,usd},...abilities}], modelLists?:[{operation,path,itemsPath,idPath,labelPath?,defaults?}], test?:{path} (a cheap GET that proves the key), rateLimitPerMinute?}.",
  "Each operation is {shape:'openai-compatible'} (image, speech or transcript on a service that speaks OpenAI's /images/generations, /audio/speech, /audio/transcriptions: Together, DeepInfra, Fireworks, Groq...) or {shape:'http-recipe', recipe:{submit:{method,path,query?,headers?,body?}, ref?:{name:JSONPath}, poll?:{request,statusPath,doneValues[],failedValues[],progressPath?,intervalMs?,timeoutMs?}, cancel?, result:{responseType:'json'|'bytes', urlsPath?, base64Path?, transcript?, errorPath?}}}. body is {type:'json',json:<template>} or {type:'multipart',fields:{name:template},file?:{field,from:'input_audio'|'input_image'}}.",
  "Templates are data: a JSON string that is exactly one placeholder takes the value's own type and a missing value drops the key. Placeholders: {{prompt}} {{model}} {{aspect_ratio}} {{resolution}} {{width}} {{height}} {{duration}} {{count}} {{seed}} {{audio}} {{voice}} {{language}} {{speed}} {{instructions}} {{lyrics}} {{instrumental}} {{format}} {{timestamps}} {{diarize}} {{input_image}} {{input_images}} {{input_audio}}, and {{ref.name}} in poll and cancel; filters |default:5 |int |b64 |data_url. JSONPath subset only: $ .key ['key'] [n] [-1] [*] .* [?(@.k == \"v\")]. Paths and static headers take no secrets; the key is injected by Gora from auth.",
  "Prices: declare per model {unit:'image'|'second'|'minute'|'kchars'|'request', usd} from the provider's pricing page. They are marked as declared by an agent and unverified until the owner confirms them: until then every paid call through this provider asks the owner. Do not guess prices: leave price out when you do not know it.",
].join("\n")
// i18n-ignore: tool descriptions are sent to the AI model
export const STUDIO_PROVIDER_UPDATE_DESCRIPTION = "Change a provider an agent added: send the whole new spec with the same id. A minor change (label, models, prices) applies at once, and changed prices become unconfirmed; a change of host, auth, key slot, operations, model lists, test path or a higher rate limit waits for the owner's card again (the old version stays in force meanwhile), and a changed host or key slot makes the owner enter the key again. Use dryRun:true to check first. Providers the owner added himself cannot be changed by agents."
// i18n-ignore: tool descriptions are sent to the AI model
export const STUDIO_PROVIDER_TEST_DESCRIPTION = "Test a provider after the owner allowed it and entered its key. Without operation it only checks the key (free). With operation (and model) it sends ONE minimal real request: it costs the declared price, needs the owner to have confirmed the prices, goes through the agents' spend guard, and is refused when the price is unknown or above the amount agents may spend without asking. Transcription is never test-run. The result is the provider's answer in short (what kind of file came back, or the error with secrets removed): use it to fix the spec with studio_provider_update."
// i18n-ignore: tool descriptions are sent to the AI model
export const STUDIO_PROVIDER_REMOVE_DESCRIPTION = "Remove a provider an agent added (an unanswered proposal is withdrawn; an approved one is deleted with its key, and its running jobs stop). Providers the owner added cannot be removed by agents."

const fail = (code: string, error: string, extra: Record<string, unknown> = {}): AgentToolResult => ({ ok: false, code, error, ...extra })

const issueLines = (issues: StudioCustomIssue[]): string[] => issues.slice(0, 20).map((issue) => `${issue.path || "spec"}: ${issue.message}`)

/** The part of an approval summary an agent needs: no secrets are in it anyway. */
function compactSummary(summary: StudioCustomApprovalSummary): Record<string, unknown> {
  return {
    host: summary.host, kinds: summary.kinds, keySlot: summary.keySlot, auth: summary.authScheme === "bearer" ? "bearer" : `${summary.authScheme}:${summary.authName}`,
    operations: summary.operations.map((operation) => ({ operation: operation.operation, shape: operation.shape, request: operation.request, sends: operation.sends, async: operation.async })),
    models: summary.models.slice(0, MODELS_SHOWN).map((model) => ({ id: model.id, operation: model.operation, price: model.price })),
    ...(summary.models.length > MODELS_SHOWN ? { modelsTruncated: summary.models.length - MODELS_SHOWN } : {}),
    pricesDeclared: summary.pricesDeclared, rateLimitPerMinute: summary.rateLimitPerMinute,
  }
}

const specIdOf = (spec: unknown): string | null => {
  const id = spec && typeof spec === "object" ? (spec as { id?: unknown }).id : null
  return typeof id === "string" ? id.replace(/^custom:/, "") : null
}

/** The declared price of a test call's model, or null when the spec declares none for it. */
function declaredPrice(spec: StudioCustomProviderSpec, operation: StudioCustomOperation, model: string): StudioCustomPrice | null {
  const listed = spec.models.find((entry) => entry.operation === operation && entry.id === model)
  if (listed) return listed.price ?? null
  return spec.modelLists.find((list) => list.operation === operation)?.defaults.price ?? null
}

export function createStudioProviderAgent(deps: StudioProviderAgentDeps) {
  const { registry, kv } = deps
  const newId = deps.newId ?? (() => crypto.randomUUID())

  const creatorOf = (ctx: AgentCtx): StudioCustomCreator => {
    const info = deps.chat.info(ctx.chatId)
    return { kind: "agent", chatId: ctx.chatId, subChatId: ctx.subChatId ?? info?.subChatId ?? "", label: info?.label ?? null }
  }

  const row = (view: StudioCustomProviderView, ctx: AgentCtx): Record<string, unknown> => ({
    id: view.id, providerId: view.providerId, label: view.label, host: view.host, kinds: view.kinds, state: view.state, enabled: view.enabled,
    addedBy: view.createdBy.kind === "owner" ? "owner" : view.createdBy.chatId === ctx.chatId ? "an agent (this chat)" : "an agent",
    keySet: view.keySet, pricesDeclared: view.pricesDeclared, pricesConfirmed: view.pricesConfirmed, modelCount: view.modelCount,
    ...(view.pending ? { pendingApproval: view.pending.kind } : {}),
    ...(view.lastError ? { lastError: `${view.lastError.code}: ${view.lastError.message}` } : {}),
  })

  async function list(ctx: AgentCtx, args: { id?: string | undefined }): Promise<AgentToolResult> {
    if (args.id) {
      const id = specIdOf({ id: args.id })!
      const detail = await registry.detail(id)
      if (!detail) return fail("not-found", `No provider ${id}.`)
      return { ok: true, provider: row(detail, ctx), spec: detail.spec, ...(detail.proposed ? { proposedSpec: detail.proposed } : {}) }
    }
    const views = await registry.list()
    return {
      ok: true, providers: views.map((view) => row(view, ctx)),
      // i18n-ignore: text sent to the AI model
      ...(views.length === 0 ? { note: "No provider was added as data yet. studio_provider_add proposes one." } : {}),
    }
  }

  async function submit(ctx: AgentCtx, spec: Record<string, unknown>, dryRun: boolean | undefined, mode: "add" | "update"): Promise<AgentToolResult> {
    const id = specIdOf(spec)
    const existing = id ? await registry.detail(id) : null
    if (mode === "add" && existing) return fail("exists", `A provider ${id} exists already (${existing.state}). Use studio_provider_update to change one an agent added, or choose another id.`)
    if (mode === "update") {
      if (!existing) return fail("not-found", `No provider ${id ?? "(no id in the spec)"}. Use studio_provider_add for a new one.`)
      // i18n-ignore: text sent to the AI model
      if (existing.createdBy.kind !== "agent") return fail("owner-provider", `${id} was added by the owner: only the owner changes it (Me → Студия → Connections). Propose a new provider under another id if you need a different setup.`)
    }
    if (dryRun) {
      const checked = await registry.validate(spec)
      if (!checked.ok) return fail("invalid-spec", "The spec is not valid.", { issues: issueLines(checked.issues) })
      return {
        ok: true, dryRun: true, valid: true, summary: compactSummary(checked.summary),
        // i18n-ignore: text sent to the AI model
        note: "The spec is valid and nothing was created. Call again without dryRun to ask the owner.",
      }
    }
    const result = await registry.propose(spec, creatorOf(ctx))
    if (!result.ok) return fail("invalid-spec", "The spec is not valid.", { issues: issueLines(result.issues) })
    if (result.outcome === "applied") {
      return {
        ok: true, applied: true, id: result.id, providerId: result.providerId, changes: result.changes, summary: compactSummary(result.summary),
        // i18n-ignore: text sent to the AI model
        note: "A minor change: applied at once. Changed prices are unconfirmed until the owner confirms them, so paid calls through this provider still ask him.",
      }
    }
    return {
      ok: true, pendingProvider: true, id: result.id, providerId: result.providerId, kind: result.kind, changes: result.changes, summary: compactSummary(result.summary),
      // i18n-ignore: text sent to the AI model
      note: `A card in this chat asks the owner to ${result.kind === "add" ? "connect" : "approve the change of"} this provider. Tell him so in your reply and wait: do not call this again. After he allows it he enters the key (slot ${result.summary.keySlot}) in Me → Студия → Connections; you are told on your next turn. Then check it with studio_provider_test.`,
    }
  }

  async function test(ctx: AgentCtx, args: { id: string; operation?: StudioCustomOperation | undefined; model?: string | undefined }): Promise<AgentToolResult> {
    const id = specIdOf({ id: args.id })!
    const detail = await registry.detail(id)
    if (!detail) return fail("not-found", `No provider ${id}.`)
    const refusal = testRefusal(detail)
    if (refusal) return refusal
    if (!args.operation) {
      const result = await registry.test(id)
      return { ok: result.ok, tested: "key", ...(result.error ? { error: `${result.error.code}: ${result.error.message}` } : {}), ...(result.modelCount !== null ? { modelCount: result.modelCount } : {}) }
    }
    const spec = detail.spec
    if (!spec || !spec.operations[args.operation]) return fail("bad-request", `${id} has no ${args.operation} operation.`)
    if (args.operation === "transcript") return fail("bad-request", "A transcription is not test-run: it needs a recording. Test the key alone; the first real transcription shows whether the recipe works.")
    const model = args.model ?? spec.models.find((entry) => entry.operation === args.operation)?.id
    if (!model) return fail("bad-request", `Name a model for ${args.operation}: the spec lists none (its models come from a list endpoint).`)
    const price = declaredPrice(spec, args.operation, model)
    if (!detail.pricesConfirmed) {
      // i18n-ignore: text sent to the AI model
      return fail("prices-unconfirmed", "The owner has not confirmed this provider's prices, so a paid test may not be run by an agent. Test the key alone (no operation), or ask the owner to confirm the prices in Me → Студия → Connections.")
    }
    const estimate = price ? price.usd * TEST_UNITS[price.unit] : null
    const guard = deps.spend.guardTest(estimate, `provider-test:${newId()}`)
    if (!guard.ok) return fail(guard.code, guard.error)
    const result = await registry.test(id, { operation: args.operation, model })
    return {
      ok: result.ok, tested: args.operation, model, ...(estimate !== null ? { estimatedCostUsd: estimate } : {}),
      ...(result.error ? { error: `${result.error.code}: ${result.error.message}` } : {}),
      ...(result.output ? { output: result.output } : {}),
    }
  }

  function testRefusal(detail: StudioCustomProviderDetail): AgentToolResult | null {
    if (detail.state === "awaiting-approval") return fail("not-approved", "The owner has not answered the card yet: nothing can be tested before he allows the provider.")
    if (detail.state === "disabled") return fail("disabled", "The owner switched this provider off.")
    // i18n-ignore: text sent to the AI model
    if (detail.state === "needs-key") return fail("no-key", `The owner has not entered the key yet (slot ${detail.keySlot}): he does it in Me → Студия → Connections. Ask him, then test again.`)
    return null
  }

  async function remove(_ctx: AgentCtx, args: { id: string }): Promise<AgentToolResult> {
    const id = specIdOf({ id: args.id })!
    const detail = await registry.detail(id)
    if (!detail) return fail("not-found", `No provider ${id}.`)
    if (detail.createdBy.kind !== "agent") return fail("owner-provider", `${id} was added by the owner: only the owner removes it.`)
    await registry.removeByAgent(id)
    return { ok: true, removed: id }
  }

  /** The owner's answers reach the agent that asked, on its next turn. Returns the unsubscribe. */
  function attach(): () => void {
    return registry.onEvent((event) => {
      if (event.createdBy.kind !== "agent") return
      const name = `"${event.id}"`
      // i18n-ignore: text sent to the AI model
      const line = event.type === "approved"
        ? event.kind === "add"
          // i18n-ignore: text sent to the AI model
          ? `- the owner allowed your Studio provider ${name}. It starts working once he enters the API key (Me → Студия → Connections); studio_provider_list shows the state, then check it with studio_provider_test.`
          : `- the owner approved the change of your Studio provider ${name}. If the host or key slot changed he has to enter the key again.`
        : event.type === "declined"
          ? event.kind === "add"
            ? `- the owner declined your Studio provider ${name}; it was discarded. Do not propose it again unless he asks.`
            : `- the owner declined the change of your Studio provider ${name}; the earlier version stays in force.`
          : `- the Studio provider ${name} was removed.`
      addAgentContext(kv, event.createdBy.chatId, line, newId())
    })
  }

  return {
    list, attach, test, remove,
    add: (ctx: AgentCtx, args: { spec: Record<string, unknown>; dryRun?: boolean | undefined }) => submit(ctx, args.spec, args.dryRun, "add"),
    update: (ctx: AgentCtx, args: { spec: Record<string, unknown>; dryRun?: boolean | undefined }) => submit(ctx, args.spec, args.dryRun, "update"),
  }
}

export type StudioProviderAgent = ReturnType<typeof createStudioProviderAgent>
