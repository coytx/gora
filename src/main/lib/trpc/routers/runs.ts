/**
 * Durable runs API (server-runtime slices S11–S12, plan §5.2).
 *
 * `start` accepts a turn as a run owned by the runtime (user message + run row
 * persisted before any provider call; same clientMessageId + payload → the
 * same run, no second execution; same id + changed payload → CONFLICT).
 * `attach` is a viewer: snapshot, then the persisted events after the cursor,
 * then live events; unsubscribing only detaches. `cancel` is the one explicit
 * way to abort a run. Engines behind the `provider` discriminator: Claude
 * (`claude-code`), Codex (`codex`), the ACP engines (`cursor`, `kimi`,
 * `opencode`, `qwen`, custom `acp:<id>` agents), and configured OpenAI-compatible
 * endpoints (`openai:<id>`, with an exact opaque model id).
 */
import { TRPCError } from "@trpc/server"
import { observable } from "@trpc/server/observable"
import { z } from "zod"
import { getRunRegistry, type RunAttachment, type RunViewerEvent } from "../../runs/registry"
import { createHeadlessContext, publicProcedure, router, type CallerIdentity } from "../index"
import { assertLockedAssistantSubChat, lockedAssistantSubChat } from "../locked-assistant"
import { getDatabase, subChats } from "../../db"
import { eq } from "drizzle-orm"
import { isHubChat } from "../../life/mcp-server"
import { withoutHubChats } from "../device-hub-filter"
import { routeHubTurn, routeLimitedChatTurn, routeNoteFor, type TurnRoute, type TurnStart } from "../../models/turn-routing"
import { acpAdapter, acpChatInputSchema, acpEngineProviderSchema } from "./acp-engine"
import { claudeAdapter, claudeChatInputSchema } from "./claude"
import { codexChatInputSchema } from "./codex"
import { openAICompatibleIdSchema, isOpenAICompatibleProviderId } from "../../../../shared/openai-compatible"
import { openaiCompatibleAdapter, openaiCompatibleChatInputSchema } from "../../openai-compatible/chat"
import { startEngineRun } from "../../runs/engine"
import { stopClaudeBackgroundTask } from "../../engines/claude/stream"
import { tm } from "../../i18n"
import { isVoiceTurn, type DeviceContext } from "../../../../shared/device-context"
import { startVoiceTurn } from "../../voice/turn-timing"
import { assertDevicePath } from "../../device-file-scope"
import { ASK_USER_WAIT_MODES } from "../../../../shared/ask-user-wait"
import { getAskUserWaitMode, setAskUserWaitMode } from "../../runs/ask-user-wait"
import { leadRelayAdapter, planLeadRelay } from "../../project-orchestrator/lead-relay"
import { isProjectChat } from "../../project-orchestrator/repository"
import { releasePendingQuestions } from "../../engines/claude/approvals"
import { OwnerMessageQueue, type OwnerQueueBody } from "../../runs/owner-queue"
import { heldMessages, holdMessage, releaseMessage } from "../../runs/held-messages"
import { isHubTurnRun, ownerStopsRun, ownerWaitsForHub, ownerWroteToHub, SUPERSEDED_REASON } from "../../subagents/hub-helpers"
import { hubNotices } from "../../project-orchestrator/hub-link"
import { isServerStopping } from "../../project-orchestrator/drain"

/**
 * `providerSource: "user"`: the provider and model of this turn are the owner's own pick (desktop composer), so in the hub they win over the
 * chat's stored choice and replace it. Absent (older clients, the CLI) or with `provider: "auto"`: the stored rules decide, as before.
 */
const providerSourceSchema = z.literal("user").optional()

const startClaudeSchema = z.object({
  provider: z.literal("claude-code"),
  providerSource: providerSourceSchema,
  clientMessageId: z.string().min(1),
  input: claudeChatInputSchema,
})

const startCodexSchema = z.object({
  provider: z.literal("codex"),
  providerSource: providerSourceSchema,
  clientMessageId: z.string().min(1),
  input: codexChatInputSchema,
})

/** ACP engines: `provider` is the engine id; `input.engine` is derived from it. */
const startAcpSchema = z.object({
  provider: acpEngineProviderSchema,
  providerSource: providerSourceSchema,
  clientMessageId: z.string().min(1),
  input: acpChatInputSchema.omit({ engine: true }),
})

const startOpenAICompatibleSchema = z.object({
  provider: openAICompatibleIdSchema,
  providerSource: providerSourceSchema,
  clientMessageId: z.string().min(1),
  input: openaiCompatibleChatInputSchema.omit({ providerId: true, userMessageId: true }),
})

/**
 * `provider: "auto"`: the server picks the engine and model from the owner's
 * settings (Settings → Модели) for the turn's purpose; the client sends no
 * model. `purpose`: "hub" (text), "voice" (spoken) or "locked" (lock screen);
 * by default it follows `deviceContext`. Outside the hub, or with nothing set,
 * the turn runs on Claude Code.
 */
const startAutoSchema = z.object({
  provider: z.literal("auto"),
  clientMessageId: z.string().min(1),
  input: claudeChatInputSchema.omit({ model: true, maxThinkingTokens: true }).extend({
    purpose: z.enum(["hub", "voice", "locked"]).optional(),
  }),
})

const startExplicitSchema = z.union([startClaudeSchema, startCodexSchema, startAcpSchema, startOpenAICompatibleSchema])
export const runsStartInputSchema = z.union([startAutoSchema, startClaudeSchema, startCodexSchema, startAcpSchema, startOpenAICompatibleSchema])

/**
 * A locked-assistant token starts only locked hub turns in its own sub-chat,
 * on the engines that can be restricted to the lock-screen tools.
 */
export function assertLockedAssistantStart(identity: CallerIdentity, input: z.infer<typeof runsStartInputSchema>): void {
  const bound = lockedAssistantSubChat(identity)
  if (bound === null) return
  const forbid = (message: string) => new TRPCError({ code: "FORBIDDEN", message })
  if (input.provider !== "claude-code" && input.provider !== "auto" && !isOpenAICompatibleProviderId(input.provider)) {
    throw forbid(`LOCKED_UNSUPPORTED: ${tm("srvConnection.runs.unlockPhone")}`)
  }
  const turn = input.input as { subChatId?: string; chatId?: string; deviceContext?: { locked?: boolean } | null }
  if (turn.deviceContext?.locked !== true) throw forbid("Locked-assistant token requires deviceContext.locked: true")
  assertLockedAssistantSubChat(identity, turn.subChatId)
  const row = getDatabase().select({ chatId: subChats.chatId }).from(subChats).where(eq(subChats.id, bound)).get()
  if (!row || row.chatId !== turn.chatId || !isHubChat(row.chatId)) throw forbid("Locked-assistant token is limited to its lock-screen chat")
}

/** The working folder (and project folder) a client names for a turn must lie inside a restricted device's file scope. */
function assertTurnPaths(ctx: Parameters<typeof assertDevicePath>[0], turn: unknown): void {
  const { cwd, projectPath } = (turn ?? {}) as { cwd?: unknown; projectPath?: unknown }
  if (typeof cwd === "string") assertDevicePath(ctx, cwd)
  if (typeof projectPath === "string") assertDevicePath(ctx, projectPath)
}

/** Marks turns started by automation (CLI/agent tokens); the hub skills tool never treats them as the owner's typed message. */
export const AGENT_CLIENT_MESSAGE_PREFIX = "agent:"

/**
 * An agent token (the gora CLI, a prompt-injectable automation) must not
 * pass off its turn as the owner's: its clientMessageId always carries the
 * `agent:` prefix. Idempotent, so a retry with the same id still dedupes to
 * the same run. Locked-assistant tokens (the owner's own phone) and the
 * device / local-renderer identities keep the id they send.
 */
export function stampAgentClientMessageId(identity: CallerIdentity, clientMessageId: string): string {
  if (identity.kind !== "agent" || lockedAssistantSubChat(identity) !== null) return clientMessageId
  return clientMessageId.startsWith(AGENT_CLIENT_MESSAGE_PREFIX) ? clientMessageId : `${AGENT_CLIENT_MESSAGE_PREFIX}${clientMessageId}`
}

/** A locked-assistant caller may only see and stop runs of its own sub-chat. */
function assertRunVisible(identity: CallerIdentity, runId: string): void {
  if (lockedAssistantSubChat(identity) === null) return
  const run = getRunRegistry().get(runId)
  if (!run) throw new TRPCError({ code: "NOT_FOUND", message: `Run not found: ${runId}` })
  assertLockedAssistantSubChat(identity, run.subChatId)
}

type RunsStartBody = z.infer<typeof runsStartInputSchema>

const ownerQueue = new OwnerMessageQueue<RunsStartBody & OwnerQueueBody>({
  isActive: (subChatId) => getRunRegistry().isActive(subChatId),
  isAgent: (body) => body.clientMessageId.startsWith(AGENT_CLIENT_MESSAGE_PREFIX),
  waitIdle: async (subChatId, wake) => {
    const registry = getRunRegistry()
    const active = registry.activeForSubChat(subChatId)
    const ended = active
      ? registry.whenFinished(active.id).then(() => undefined, () => undefined)
      : new Promise<void>((resolve) => setTimeout(resolve, 250))
    await Promise.race([ended, wake])
  },
})

/**
 * A message the owner typed into the Hub (desktop, web, phone). Not: Telegram (it has its own queue), a voice or
 * locked-phone turn, an automation or a notice.
 */
function isTypedHubMessage(body: RunsStartBody): boolean {
  if (body.clientMessageId.startsWith(AGENT_CLIENT_MESSAGE_PREFIX) || body.clientMessageId.startsWith("tg:") || !isHubChat(body.input.chatId)) return false
  const { origin, deviceContext, purpose } = body.input as { origin?: unknown; deviceContext?: DeviceContext | null; purpose?: string }
  return !origin && purpose !== "voice" && !isVoiceTurn(deviceContext ?? null) && !deviceContext?.locked
}

/**
 * The owner's own typed message to a busy project main chat or to the busy Hub waits for the turn in flight:
 * automation and a lead's relay never do.
 */
function waitsForTurn(body: RunsStartBody): boolean {
  if (body.clientMessageId.startsWith(AGENT_CLIENT_MESSAGE_PREFIX)) return false
  const { chatId, subChatId, prompt } = body.input
  if (isProjectChat(chatId)) return planLeadRelay(chatId, prompt) === null && ownerQueue.shouldHold(subChatId)
  // Telegram waits in its own queue; one that meets a message already waiting here joins it instead of cancelling it.
  if (body.clientMessageId.startsWith("tg:")) return isHubChat(chatId) && ownerQueue.waiting(subChatId)
  // A retry of a message that already runs gets that run, not a place behind it.
  return isTypedHubMessage(body) && ownerQueue.shouldHold(subChatId) && !getRunRegistry().findByClientMessageId(subChatId, body.clientMessageId)
}

/** A message of the owner waits, or is on its way, behind a turn of the sub-chat. */
export function ownerMessageWaiting(subChatId: string): boolean {
  return ownerQueue.waiting(subChatId)
}

/**
 * Accept a turn (`runs.start`), or with `asQueued` (`runs.queue`) queue it behind a turn in flight of the sub-chat.
 * `input.subChatId` / `input.chatId` identify the sub-chat; `clientMessageId` is the renderer's stable user-message id.
 */
export type QueuedOutcome =
  | { state: "waiting" }
  | { state: "started"; runId: string | null }
  | { state: "failed"; error: string }
  | { state: "unknown" }

/**
 * What became of each message queued through `runs.queue`, so the sender can follow it (`runs.queuedStatus`): the
 * run it started, or why it did not start. In memory and bounded; a restarted server answers "unknown".
 */
const QUEUED_OUTCOME_LIMIT = 500
const queuedOutcomes = new Map<string, QueuedOutcome>()
const queuedOutcomeKey = (subChatId: string, clientMessageId: string) => `${subChatId}\u0000${clientMessageId}`

/** Watches a voice turn's run for the first words of its answer (the per-turn timing line). */
function timeVoiceTurn(runId: string, label: string): void {
  const timing = startVoiceTurn(label)
  let attachment: RunAttachment | null = null
  let seen = false
  try {
    attachment = getRunRegistry().attach(runId, 0, {
      next: (event) => {
        if (seen || event.type !== "event" || event.event.type !== "text-delta") return
        seen = true
        timing.token()
        attachment?.detach()
      },
      complete: () => timing.end(),
    })
    if (seen) attachment.detach()
  } catch {
    timing.end() // no such run: nothing to time
  }
}

function rememberQueuedOutcome(key: string, outcome: QueuedOutcome): void {
  queuedOutcomes.delete(key)
  queuedOutcomes.set(key, outcome)
  while (queuedOutcomes.size > QUEUED_OUTCOME_LIMIT) queuedOutcomes.delete(queuedOutcomes.keys().next().value as string)
}

export interface QueuedTurn { queued: true; status: "queued"; subChatId: string; activeRunId: string | null; position: number }

async function startTurn<Q = never>(
  ownerBody: RunsStartBody & OwnerQueueBody,
  ctx: Parameters<typeof assertDevicePath>[0] & { identity: CallerIdentity },
  /** Given (runs.queue): a busy sub-chat queues the message and this builds the answer. */
  asQueued?: (info: QueuedTurn) => Q,
  /** A written down message of the last process: it goes through the queue, so those of one chat stay one turn, in order. */
  replay = false,
) {
    assertLockedAssistantStart(ctx.identity, ownerBody)
    assertTurnPaths(ctx, ownerBody.input)
    // The owner's message to a busy project main chat waits for the turn in flight instead of cancelling it.
    const startNow = async (body: typeof ownerBody) => {
    const raw = { ...body, clientMessageId: stampAgentClientMessageId(ctx.identity, body.clientMessageId) }
    // "auto": the turn is Claude Code unless the settings say otherwise.
    const purpose = raw.provider === "auto" ? raw.input.purpose : undefined
    const requested: z.infer<typeof startExplicitSchema> = raw.provider === "auto"
      ? (() => { const { purpose: _purpose, ...turn } = raw.input; return { provider: "claude-code" as const, clientMessageId: raw.clientMessageId, input: turn } })()
      : raw
    // Hub turns run on the owner's model settings (Settings → Модели), not on what the client remembers.
    let input = requested
    let route: TurnRoute | null = null
    if (isHubChat(requested.input.chatId)) {
      const routed = await routeHubTurn(requested as TurnStart, { purpose, auto: raw.provider === "auto", explicit: raw.provider !== "auto" && (raw as { providerSource?: string }).providerSource === "user" })
      route = routed.route
      if (routed.route.applied) {
        const parsed = startExplicitSchema.safeParse(routed.start)
        if (parsed.success) input = parsed.data
        else {
          route = { ...routed.route, applied: false, reason: parsed.error.issues[0]?.message ?? "invalid" }
          console.log(`[models] routed turn rejected (${route.reason}); kept ${requested.provider}`)
        }
      }
    }
    // A main chat or workspace chat on an engine stopped on its usage limit: the next usable engine takes the turn (never silent: `resolved` says so).
    if (!route && input === requested && !isOpenAICompatibleProviderId(requested.provider)) {
      const limited = await routeLimitedChatTurn(requested as TurnStart)
      if (limited.movedFrom) {
        const parsed = startExplicitSchema.safeParse(limited.start)
        if (parsed.success) {
          input = parsed.data
          route = {
            purpose: "tasks", source: "legacy", applied: true, choice: null, movedFrom: limited.movedFrom, note: limited.note,
            asked: { provider: limited.movedFrom, model: typeof requested.input.model === "string" ? requested.input.model : null },
            ran: { provider: input.provider, model: (input.input as { model?: string }).model ?? null },
          }
        }
      }
    }
    // Routing may rewrite the turn; what actually runs is confined too.
    if (input !== requested) assertTurnPaths(ctx, input.input)
    // A turn the server moved off what the client asked for says so in the chat (stored on the user message; clients format it).
    const routeNote = routeNoteFor(route)
    const noteOption = routeNote ? { routeNote: routeNote as unknown as Record<string, unknown> } : {}
    // The acknowledgement says what actually runs (the phone's model chip).
    const resolved = {
      provider: input.provider,
      model: (input.input as { model?: string }).model ?? null,
      source: route?.source ?? "request",
      applied: route?.applied ?? false,
      reason: route?.reason ?? null,
      movedFrom: route?.movedFrom ?? null,
      note: route?.note ?? null,
      routeNote,
    }
    // A lead's «pass this on to that task» message is delivered in code: no model turn, an answer in the chat at once.
    const relay = planLeadRelay(input.input.chatId, input.input.prompt)
    const via = <A,>(adapter: A): A => (relay ? leadRelayAdapter(adapter as never, relay) as unknown as A : adapter)
    const started = await (async () => {
      if (isOpenAICompatibleProviderId(input.provider)) {
        const compatible = startOpenAICompatibleSchema.parse(input)
        // A managed local model that was stopped (idle) starts now; the turn waits for it.
        await (await import("../../local-models/idle")).ensureLocalModelForProvider(compatible.provider)
        return startEngineRun(via(openaiCompatibleAdapter),
          { ...compatible.input, providerId: compatible.provider, userMessageId: compatible.clientMessageId },
          { clientMessageId: compatible.clientMessageId, ...noteOption })
      }
      switch (input.provider) {
        case "claude-code":
          return startEngineRun(via(claudeAdapter), startClaudeSchema.parse(input).input, { clientMessageId: input.clientMessageId, ...noteOption })
        case "codex":
          return startEngineRun(via(acpAdapter), { ...startCodexSchema.parse(input).input, engine: "codex" }, { clientMessageId: input.clientMessageId, ...noteOption })
        default: {
          const acp = startAcpSchema.parse(input)
          return startEngineRun(via(acpAdapter), { ...acp.input, engine: acp.provider }, { clientMessageId: input.clientMessageId, ...noteOption })
        }
      }
    })()
    // The model answered the owner: a report it refused earlier (a usage limit) follows.
    if (isHubChat(input.input.chatId) && !(input.input as { origin?: unknown }).origin) {
      void getRunRegistry().whenFinished(started.runId).then((run) => { if (run.status === "completed") hubNotices.nudge() }, () => {})
    }
    const device = (input.input as { deviceContext?: DeviceContext | null }).deviceContext ?? null
    if (route?.purpose === "voice" || isVoiceTurn(device)) timeVoiceTurn(started.runId, `sub=${input.input.subChatId.slice(-8)} model=${resolved.provider}/${resolved.model ?? "default"}`)
    return { ...started, resolved }
    }
    const subChatId = ownerBody.input.subChatId
    // Before anything is awaited: a Stop just before this message was «прервать и отправить» (subagents/hub-helpers.ts).
    if (!ownerBody.clientMessageId.startsWith(AGENT_CLIENT_MESSAGE_PREFIX) && !(ownerBody.input as { origin?: unknown }).origin) ownerWroteToHub(subChatId)
    // The id the message will run under: the queue tells an agent's from the owner's by it, so the two never share a turn.
    const queued = { ...ownerBody, clientMessageId: stampAgentClientMessageId(ctx.identity, ownerBody.clientMessageId) }
    // A retry of a message that went into a queued turn gets that turn: it is not in `runs` under its own id.
    const sent = ownerQueue.sentWith<Awaited<ReturnType<typeof startNow>>>(subChatId, queued.clientMessageId)
    if (sent) return sent
    // A message that has to wait for the turn in flight must not wait for an unanswered question of that turn for hours:
    // the question's wait ends (the turn stops, the question stays open and answerable) and the message starts the next turn.
    // Likewise a turn of the main chat that waits for a helper (Task wait: true) lets go of it.
    const releaseQuestionWait = () => {
      if (ownerBody.clientMessageId.startsWith(AGENT_CLIENT_MESSAGE_PREFIX)) return
      ownerWaitsForHub(subChatId)
      if (releasePendingQuestions(subChatId) > 0) console.log(`[runs] ${subChatId}: a new owner message ended the wait for a question`)
    }
    if (asQueued && ownerQueue.shouldHold(subChatId)) {
      releaseQuestionWait()
      // `runs.queue` (the CLI, scripts): the message waits for the turn in flight and starts the next one, like the owner's
      // own messages; the caller gets the acknowledgement at once, not after the whole turn.
      const activeRunId = getRunRegistry().activeForSubChat(subChatId)?.id ?? null
      const outcomeKey = queuedOutcomeKey(subChatId, ownerBody.clientMessageId)
      rememberQueuedOutcome(outcomeKey, { state: "waiting" })
      ownerQueue.submit(queued, startNow).then(
        (started) => rememberQueuedOutcome(outcomeKey, { state: "started", runId: (started as { runId?: string }).runId ?? null }),
        (error) => {
          const message = error instanceof Error ? error.message : String(error)
          console.warn("[runs] queued message was not started:", message)
          rememberQueuedOutcome(outcomeKey, { state: "failed", error: message })
        },
      )
      return asQueued({ queued: true, status: "queued", subChatId, activeRunId, position: ownerQueue.list(subChatId).length })
    }
    if (replay || waitsForTurn(ownerBody)) {
      releaseQuestionWait()
      const waited = ownerQueue.submit(queued, startNow)
      // The Hub's waiting messages are written down until their turn starts; a server that is going keeps them.
      if (isHubChat(ownerBody.input.chatId)) {
        holdMessage(queued)
        const release = () => releaseMessage(subChatId, queued.clientMessageId)
        waited.then(release, () => { if (!isServerStopping()) release() })
      }
      return waited
    }
    return startNow(ownerBody)
}

/** At the start of the server: the owner's messages that still waited when it went down. Returns how many. */
export function resumeHeldHubMessages(): number {
  let resumed = 0
  for (const body of heldMessages<RunsStartBody & OwnerQueueBody>()) {
    const { subChatId } = body.input
    if (getRunRegistry().findByClientMessageId(subChatId, body.clientMessageId)) {
      releaseMessage(subChatId, body.clientMessageId)
      continue
    }
    resumed += 1
    void startTurn(body, createHeadlessContext("held-message"), undefined, true)
      .catch((error) => console.warn("[runs] a waiting message was not started after the restart:", error instanceof Error ? error.message : error))
  }
  return resumed
}

export const runsRouter = router({
  /**
   * Accept a turn. `input.subChatId` / `input.chatId` identify the sub-chat;
   * `clientMessageId` is the renderer's stable user-message id (UIMessage.id).
   */
  start: publicProcedure.input(runsStartInputSchema).mutation(({ input, ctx }) => startTurn(input, ctx)),

  /**
   * Like start, but a sub-chat with a turn in flight does not get that turn replaced: the message queues behind it (merged
   * with others waiting from the same kind of sender, owner or agent, in order) and `{queued: true, position}` comes back at
   * once. An idle sub-chat starts it as start does.
   */
  queue: publicProcedure.input(runsStartInputSchema).mutation(({ input, ctx }) => startTurn(input, ctx, (info) => info)),

  /**
   * What became of a message sent with `runs.queue`: still waiting, the run it started (`runId`, the run of the merged
   * batch it joined), failed to start (`error`), or unknown (the server restarted, or it never queued).
   */
  queuedStatus: publicProcedure
    .input(z.object({ subChatId: z.string(), clientMessageId: z.string() }))
    .query(({ input, ctx }): QueuedOutcome => {
      assertLockedAssistantSubChat(ctx.identity, input.subChatId)
      return queuedOutcomes.get(queuedOutcomeKey(input.subChatId, input.clientMessageId)) ?? { state: "unknown" }
    }),

  /** The owner's messages waiting behind the turn in flight of a project main chat. */
  ownerQueue: publicProcedure
    .input(z.object({ subChatId: z.string() }))
    .query(({ input, ctx }) => {
      assertLockedAssistantSubChat(ctx.identity, input.subChatId)
      return ownerQueue.list(input.subChatId)
    }),

  /** «Прервать и отправить сейчас»: the waiting messages replace the turn in flight at once (its subagents keep running). */
  sendQueuedNow: publicProcedure
    .input(z.object({ subChatId: z.string() }))
    .mutation(({ input, ctx }) => {
      assertLockedAssistantSubChat(ctx.identity, input.subChatId)
      return { sent: ownerQueue.sendNow(input.subChatId) }
    }),

  /**
   * View a run from `afterSeq` (0 = from the beginning). Emits
   * `{type:"snapshot", run, messageRevision}` first, then `{type:"event", seq, event}`
   * for every event after the cursor (persisted, then live), and completes after
   * the terminal `finish` event. Unsubscribing never aborts the run.
   */
  attach: publicProcedure
    .input(z.object({ runId: z.string(), afterSeq: z.number().int().min(0).default(0) }))
    .subscription(({ input, ctx }) =>
      observable<RunViewerEvent>((emit) => {
        let attachment: RunAttachment | null = null
        try {
          assertRunVisible(ctx.identity, input.runId)
          attachment = getRunRegistry().attach(input.runId, input.afterSeq, {
            next: (event) => emit.next(event),
            complete: () => emit.complete(),
            error: (error) =>
              emit.error(new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: String(error), cause: error })),
          })
        } catch (error) {
          emit.error(
            error instanceof TRPCError
              ? error
              : new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: String(error), cause: error }),
          )
        }
        return () => {
          attachment?.detach()
        }
      }),
    ),

  /**
   * Explicitly abort a run; its engine saves the partial response. In the main chat `keepHelpers` says what the owner
   * did: true, a message takes the turn's place, its helpers go on however late that message arrives; false, Stop, the
   * helpers stop with it at once. Absent (older clients): a moment's wait shows which it was.
   */
  cancel: publicProcedure
    .input(z.object({ runId: z.string(), keepHelpers: z.boolean().optional() }))
    .mutation(({ input, ctx }) => {
      assertRunVisible(ctx.identity, input.runId)
      // The owner's Stop of a Hub turn stops its helpers too; an automation's cancel is only the turn.
      const owner = ctx.identity.kind !== "agent" || lockedAssistantSubChat(ctx.identity) !== null
      // Replaced by a message that is still to come: the same as being superseded by it.
      const replaced = input.keepHelpers === true && isHubTurnRun(input.runId)
      const cancel = () => getRunRegistry().cancel(input.runId, replaced ? SUPERSEDED_REASON : "Cancelled by user")
      return { cancelled: owner && !replaced ? ownerStopsRun(input.runId, cancel, input.keepHelpers === false ? 0 : undefined) : cancel() }
    }),

  /**
   * Stop a background shell or Monitor of a Claude turn (SDK `stopTask`); the
   * turn then streams the task's "stopped" notification. Only while that turn runs.
   */
  stopBackgroundTask: publicProcedure
    .input(z.object({ runId: z.string(), taskId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      assertRunVisible(ctx.identity, input.runId)
      if (await stopClaudeBackgroundTask(input.runId, input.taskId)) return { stopped: true as const }
      return { stopped: false as const, reason: "turn-finished" as const }
    }),

  get: publicProcedure
    .input(z.object({ runId: z.string() }))
    .query(({ input, ctx }) => {
      assertRunVisible(ctx.identity, input.runId)
      return getRunRegistry().get(input.runId)
    }),

  /**
   * The newest run of a sub-chat (subagent children excluded), active or not.
   * A reconnecting viewer uses it to tell "finished — the transcript has the
   * answer" from "interrupted/uncertain after a restart" (S13).
   */
  latestForSubChat: publicProcedure
    .input(z.object({ subChatId: z.string() }))
    .query(({ input, ctx }) => {
      assertLockedAssistantSubChat(ctx.identity, input.subChatId)
      return getRunRegistry().latestForSubChat(input.subChatId)
    }),

  /**
   * Active (accepted/running) runs, optionally for one sub-chat, provider or
   * parent run (`parentRunId`: the subagent children a turn has in flight).
   */
  listActive: publicProcedure
    .input(
      z
        .object({
          subChatId: z.string().optional(),
          provider: z.string().optional(),
          parentRunId: z.string().optional(),
        })
        .optional(),
    )
    // A restricted device without the hub never sees the Hub's runs.
    .query(({ input, ctx }) => withoutHubChats(ctx, getRunRegistry().listActive(input ?? {}), (run) => run.chatId)),

  /** How long an agent's question waits for the owner and what happens then (Settings → Preferences). */
  askUserWait: publicProcedure.query(() => ({ mode: getAskUserWaitMode() })),

  /** The owner's choice of that wait; it applies to the next question of every engine. */
  setAskUserWait: publicProcedure
    .input(z.object({ mode: z.enum(ASK_USER_WAIT_MODES) }))
    .mutation(({ input, ctx }) => {
      // An agent must not decide for itself how long the owner gets to answer it.
      if (ctx.identity.kind === "internal" || ctx.identity.kind === "agent") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner's Settings action may change how long questions wait." })
      }
      return { mode: setAskUserWaitMode(input.mode) }
    }),
})
