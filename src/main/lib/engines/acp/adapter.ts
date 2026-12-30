/**
 * The ACP engine adapter: Cursor, Kimi, OpenCode, Qwen, Codex and custom
 * `acp:<id>` agents on the shared run pipeline. One runner; everything an
 * engine does differently is a hook of its definition (./definitions.ts).
 */
import { createAcpToolChunkUnwrapper } from "../../../../shared/acp-tool-unwrap"
import { isEngineAnswer } from "../../../../shared/service-jobs"
import { childFailureText } from "../../usage-limits/errors"
import { buildDockerGuide } from "../../server-runtime/docker-guide"
import { buildAgentToolsGuide } from "../../agent-tools/guide"
import { handoffSpillFor } from "../handoff"
import { buildRunGuideContext, buildRunGuideForCwd } from "../../project-run-guide"
import { buildStructureGuideForChat, buildStructureGuideForCwd } from "../../structure/guide"
import { applyCodexDockerMode, codexNeedsFullAccess, isPrivateSession } from "./codex-docker-mode"
import { createToolTiming } from "./tool-timing"
import { streamText } from "ai"
import { z } from "zod"
import type { UIMessageChunk } from "../../claude/types"
import { isDemoMode, runDemoChild, runDemoEngineTurn } from "../../demo"
import { acpErrorFinish, hasAcpAssistantOutput, isAcpOutputChunk } from "../../acp-output"
import { watchAcpAgentProcess } from "../../acp-process-watch"
import { tm } from "../../i18n"
import { createAcpHookGate, createHookSession } from "../../gora-plugins/hooks/session"
import { loadEnabledHooks } from "../../gora-plugins/hooks/load"
import { listSkillsForAgents, skillsFileGuide } from "../../agent-skills/api-skills"
import { resolveProjectPathFromWorktree } from "../../claude-config"
import { isLockedTurn } from "../../life/locked-turn"
import { buildSuperpowersGuide } from "../../agent-skills/superpowers"
import { planAcpHubTurn, readAcpTurnState, writeAcpTurnState, type AcpHubTurnState } from "../../life/hub-acp-turn-state"
import { HUB_HANDOFF_INLINE_CHARS } from "../../life/hub-session-rotation"
import { createLifeAcpTools, getAcpMcpToolTraceResolver } from "../../life/mcp-server"
import { prepareTurnPrompt } from "../../life/turn-context"
import { createChildDesignAcpTools, createProjectAcpTools } from "../../project-orchestrator/tools"
import { getProviderRuntimeSecrets } from "../../provider-availability"
import {
  engineTurnInputSchema,
  startEngineRun,
  type ChildTurn,
  type EngineAdapter,
  type EngineTurn,
  type ImageAttachment,
} from "../../runs/engine"
import { getRunRegistry, SubChatBusyError, type RunOutcome } from "../../runs/registry"
import { settleCancelledUiStream } from "../../runs/ui-stream"
import { limitErrorDebugInfo } from "../../usage-limits/errors"
import { refusedTurnChunk } from "./refused-turn"
import { recordRunLimitError } from "../../usage-limits/runtime"
import { HUB_SUBAGENT_GUIDE, MANAGED_SUBAGENT_GUIDE, prepareManagedAcpTools, ULTRA_FANOUT_GUIDE } from "../../subagents/managed-tools"
import { hubAiSdkTools } from "../../gora-plugins/hub/expose"
import { routingGuideForChat } from "../../subagents/policy-guide"
import { previewGuideForChat } from "../../preview-tools/guide"
import { isVoiceTurn } from "../../../../shared/device-context"
import { parseModelVariant } from "../../../../shared/model-config"
import {
  anyEngineSchema,
  assertAcpEngineAvailable,
  engineHooks,
  getAcpEngineDefinition,
  isAcpFamilyProvider,
  isSessionInUseError,
  isSessionNotFoundError,
  lastAnswerOfAnotherEngine,
  resolveAcpLaunch,
  resolveAcpModel,
  resumeSessionIdFor,
  type AnyAcpEngine,
  type EngineDefinition,
  type RuntimeSecrets,
} from "./definitions"
import { childQuestionScope, clearPendingApprovals } from "../claude/approvals"
import { applyAcpMode, hasOwnModes, PLAN_MODE_PROMPT, turnPolicy } from "./modes"
import { specForProvider } from "../../acp-agents/specs"
import { canTakeImages, readAcpCaps } from "../../acp-agents/capabilities"
import type { AcpCaps } from "../../../../shared/acp-agent-spec"
import { bindAcpTurnClient, hasUnsolicitedAgentUpdates, onUnsolicitedAgentTurn, type AcpTurnClient } from "./agent-client"
import { agentTurnStream, canFollowAgentTurns } from "./agent-turn-stream"
import { isMostlyCjk, languageRetryPrompt, lastOwnerText, ownerWritesNonCjk, recentOwnerText, ReplyLanguageGuard } from "./language-guard"
import {
  acpAgentLogTail,
  acpSessionIsFresh,
  cleanupSubChatProvider,
  createAcpProvider,
  getCachedSubChatProvider,
  getOrCreateSubChatProvider,
  scheduleIdleEviction,
  subChatProviderSessionId,
} from "./provider"
import { applyAcpThoughtLevel } from "./reasoning"
import { plainAcpModelId, reportedAcpSessionModel, syncAcpSessionModel } from "./session-model"
import {
  acpEngineGuide,
  engineSwitchDigest,
  planAcpContextTurn,
  readAcpContextState,
  writeAcpContextState,
  type AcpContextState,
} from "./turn-prompt"
import { buildProjectTurnContext } from "../../project-orchestrator/context"
import { taskEffortSelection } from "../../../../shared/task-effort"
import { taskChatReasoning } from "../../project-orchestrator/task-reasoning"
import { isRequestedCancel } from "../../runs/cancel-intent"
import { CODE_TOOL_NAME, withCodeTool, type CodeToolOptions } from "../../code-mode"

export const acpChatInputSchema = engineTurnInputSchema.extend({
  /** Per-turn id minted by the transport; becomes `runs.id`. */
  runId: z.string(),
  engine: anyEngineSchema,
  cwd: z.string(),
  /** A turn the agent started itself (a background job finished): no prompt is sent, the run follows what the agent reports. */
  agentInitiated: z.boolean().optional(),
})
export type AcpTurnInput = z.infer<typeof acpChatInputSchema>

export interface PreparedAcpTurn {
  secrets: RuntimeSecrets
  definition: EngineDefinition
  /** Model id after legacy/invalid-id normalisation (what the provider is created with). */
  resolvedModel: string
  /** The id the agent expects; also recorded in message metadata. */
  engineModelId: string
}

/** AI SDK model message content (text + optional image file parts). */
export function buildModelMessageContent(prompt: string, images: ImageAttachment[] | undefined, caps: AcpCaps | null = null): any[] {
  const content: any[] = [{ type: "text", text: prompt }]
  // An agent that takes no images is told how many were left out instead of being sent a block it would refuse.
  if (images?.length && !canTakeImages(caps)) {
    // i18n-ignore: model-facing note, not UI text
    content[0] = { type: "text", text: `${prompt}\n\n[${images.length} attached image(s) were not sent: this agent does not accept images.]` }
    return content
  }
  for (const image of images ?? []) {
    if (!image.base64Data || !image.mediaType) continue
    content.push({ type: "file", mediaType: image.mediaType, data: image.base64Data, ...(image.filename ? { filename: image.filename } : {}) })
  }
  return content
}

export const acpAdapter: EngineAdapter<AcpTurnInput, PreparedAcpTurn> = {
  id: "acp",
  inputSchema: acpChatInputSchema,
  providerOf: (input) => input.engine,
  ownsProvider: isAcpFamilyProvider,
  cwdSource: "client",
  // External agents bring their own shell/file tools, so they cannot honour the lock-screen allowlist.
  supportsLockedTurns: false,
  hubRotation: () => "system-prompt",
  workspaceEngine: (input) => getAcpEngineDefinition(input.engine).workspaceEngine,
  async prepare(input) {
    await assertAcpEngineAvailable(input.engine)
    const secrets = await getProviderRuntimeSecrets()
    const definition = getAcpEngineDefinition(input.engine)
    if (definition.usesOpenRouter && !definition.openRouterOptional && !secrets.openRouterApiKey) throw new Error("OpenRouter is not configured for this engine.")
    if (definition.usesApiKey && !secrets.cursorApiKey) throw new Error("Cursor API key is not set for this engine.")
    const { resolvedModel, engineModelId } = resolveAcpModel(input.engine, input.model, secrets)
    return { secrets, definition, resolvedModel, engineModelId }
  },
  acceptedModel: (_input, prepared) => prepared.engineModelId,
  describeError: (error) => (error instanceof Error ? error.message : String(error)),
  run: runAcpTurn,
  runChild: runAcpChild,
}

/** Sub-chats whose agent has a prompt in flight, by the run that sent it. */
const promptsInFlight = new Map<string, string>()

/** How long a retry waits for the previous agent process to let go of the session. */
export const SESSION_LOCK_RETRY_MS = 1_500
/** How long a cancelled turn's partial answer may take to reach the transcript once its stream ended. */
const CANCELLED_SAVE_WAIT_MS = 2_000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function runAcpTurn(turn: EngineTurn<AcpTurnInput, PreparedAcpTurn>): Promise<RunOutcome> {
  if (isDemoMode()) return runDemoEngineTurn(turn)
  const { input, run, scope, documentPrompt, hub } = turn
  const { secrets, definition, resolvedModel, engineModelId } = turn.prepared
  const abortController = run.abortController
  const abortSignal = abortController.signal
  const registry = getRunRegistry()
  const log = turn.log
  /** The model id the session is switched to on the wire; "" when the launch already started it on that model. */
  const wireModelId = engineHooks.wireModelId(definition, engineModelId)
  /** The agent is still being opened (process, handshake, session): nothing a cancel could reach yet. */
  let opening = true
  let stopProcessWatch: () => void = () => {}
  let agent = null as AcpTurnClient | null
  /** A turn the agent started itself: nothing is prompted, the run follows what the agent reports. */
  const adopting = input.agentInitiated === true
  /** The model the session reported it runs on (what the run and the message record). */
  let reportedModel: string | null = null
  /** The id of the answer the first try streamed: a retry in the owner's language continues that message. */
  let firstMessageId: string | null = null
  /** The turn ended on the agent's own terms (answered, or stopped on session/cancel): the agent can take the next one. */
  let turnSettled = false

  // Hub tool traces (personal data) are scoped to this run and only merged into
  // Hub streams of engines that normalise MCP names; other streams get name normalisation only.
  const hubChat = scope.hub || scope.document
  const traceScope = `${input.subChatId}:${run.runId}`
  const tracesEnabled = hubChat && definition.workspaceEngine === "acp"
  const streamTraces = tracesEnabled ? getAcpMcpToolTraceResolver(traceScope, "peek") : undefined
  const persistTraces = tracesEnabled ? getAcpMcpToolTraceResolver(traceScope, "consume") : undefined

  // Tools whose result already went out on the stream, and the parts of the partial answer saved at the end.
  const resolvedToolCalls = new Set<string>()
  let savedParts: any[] = []
  // The duration of a step on the chat: its first chunk and its result are stamped (tool-timing.ts).
  const withToolTiming = createToolTiming()
  // The library reports every tool the agent runs as one dynamic tool: unwrapped here into Bash/Read/Edit/..., each call once.
  // Engines with their own chunk normaliser (Codex) keep what they do.
  const unwrapAcpTool = definition.normalizeChunk ? null : createAcpToolChunkUnwrapper({ meta: (toolCallId) => agent?.toolMeta?.(toolCallId) })
  const safeEmit = (chunk: any) => {
    if ((chunk?.type === "tool-output-available" || chunk?.type === "tool-output-error") && typeof chunk.toolCallId === "string") resolvedToolCalls.add(chunk.toolCallId)
    const unwrapped = unwrapAcpTool ? unwrapAcpTool(chunk) : chunk
    if (unwrapped === null) return
    run.sink.emit(withToolTiming(engineHooks.normalizeChunk(definition, unwrapped, streamTraces)) as UIMessageChunk)
  }
  const describe = (error: unknown) => engineHooks.describeError(definition, error)
  const authError = (error: { message: string; code?: string }) => engineHooks.isAuthError(definition, error)

  // The owner's plugin hooks, run by Gora in front of this engine. Not where code may not run (hub and document chats,
  // plan mode, a private project, a locked phone) and not for a turn the agent started itself.
  const hooks = createHookSession({
    engine: input.engine, sessionId: input.subChatId, cwd: scope.cwd, projectDir: resolveProjectPathFromWorktree(scope.cwd) || scope.cwd,
    enabled: !adopting && !hubChat && input.mode !== "plan" && !isLockedTurn(input.deviceContext) && !isPrivateSession(scope.cwd, input.chatId),
    load: loadEnabledHooks, signal: abortSignal, report: (notice) => log.info(`plugin hook: ${notice}`),
  })
  const hookGate = createAcpHookGate(hooks)
  let latestSessionId: string | undefined
  try {
    // The agent that started the turn is gone (closed while idle, restarted): nothing left to follow.
    if (adopting && !getCachedSubChatProvider(input.subChatId)) {
      log.info("the agent that started a background turn is no longer running")
      return { status: "completed", providerSessionId: null }
    }
    const messagesForStream = turn.transcript().messages
    const engineSessionId = adopting ? undefined : resumeSessionIdFor(
      input.engine, messagesForStream, input.sessionId, secrets, registry.providerSessions(input.subChatId, input.engine),
    )

    // The client asked for a session this turn does not resume: say why in the log (a quiet fresh session is lost context).
    if (!adopting && !input.forceNewSession && input.sessionId && input.sessionId !== engineSessionId) {
      log.warn(engineSessionId
        ? `the client asked to resume agent session ${input.sessionId.slice(-8)}, the transcript names ${engineSessionId.slice(-8)}: resuming that one`
        : `the client asked to resume agent session ${input.sessionId.slice(-8)}, but the transcript has no session of ${input.engine} since the last answer of another engine: a fresh session starts`)
    }

    // The sub-chat's agent is kept between turns. It is restarted when the turn
    // must not continue what it holds: forceNewSession; a session other than the
    // one this turn resumes (a newer one is recorded, or another engine answered
    // since and the turn starts fresh); a prompt of an earlier turn that never
    // settled. The interrupted turn itself has stopped by now (runs/engine.ts).
    const heldSessionId = subChatProviderSessionId(input.subChatId)
    const lastAnswer = lastAnswerIndex(messagesForStream)
    const otherEngineAnsweredLast = lastAnswer !== -1 && lastAnswerOfAnotherEngine(input.engine, messagesForStream) === lastAnswer
    const staleSession = !!heldSessionId && heldSessionId !== engineSessionId && (engineSessionId !== undefined || otherEngineAnsweredLast)
    if (!adopting && (input.forceNewSession || staleSession || promptsInFlight.has(input.subChatId))) {
      promptsInFlight.delete(input.subChatId)
      await cleanupSubChatProvider(input.subChatId)
    }

    const workspaceContext = await turn.workspaceContext()
    const hubPrompt = documentPrompt ?? hub?.systemPrompt ?? null
    const startedAt = Date.now()

    const cleanAssistantMessageForPersistence = (message: any) => {
      if (!message || message.role !== "assistant" || !Array.isArray(message.parts)) return message
      const cleanedParts = message.parts
        .filter((part: any) => part?.state !== "input-streaming")
        // A failed tool says what failed (the SDK serialises its error to "{}").
        .map((part: any) => (part?.state === "output-error" && agent ? { ...part, errorText: agent.toolFailure(part.toolCallId, part.errorText) } : part))
      if (!hasAcpAssistantOutput({ parts: cleanedParts })) return null
      // Normalise tool parts: "tool-MCP: tool" / "tool-notes" → "tool-mcp__gora-life__notes" (ACP),
      // Codex verb titles → canonical tool types; merge side-channel args/results.
      return engineHooks.normalizeMessage(definition, { ...message, parts: cleanedParts }, persistTraces)
    }

    // Build (and, on stale-session failure, rebuild) the streaming turn.
    // `retry`: the turn runs again with `prompt` on the session that just answered in the wrong
    // language; `carried` is the answer so far (its text in the wrong language removed), continued by the retry.
    type Retry = { prompt: string; carried: any | null }
    const openStream = async (resumeSessionId: string | undefined, retry?: Retry) => {
      const provider = adopting
        ? getCachedSubChatProvider(input.subChatId)!
        : await getOrCreateSubChatProvider(input.subChatId, {
            engine: input.engine, cwd: scope.cwd, projectPath: input.projectPath, model: resolvedModel, secrets, sessionName: input.subChatId, hub: hubChat,
          }, resumeSessionId)
      latestSessionId = provider.getSessionId() || resumeSessionId
      let planAdvisory: string | null = null
      // What the agent says on stderr, for the first-output watchdog's message.
      run.recordDiagnostics?.(() => acpAgentLogTail(provider))
      /** Set when the stream is stopped to run the turn again: its answer is carried on, not saved. */
      const control = { holdForRetry: false, carried: null as any }
      const retryMessageId: string | null = retry?.carried?.id ?? firstMessageId
      let answerSaved!: () => void
      const whenSaved = new Promise<void>((resolve) => { answerSaved = resolve })
      let usagePromise: Promise<Record<string, unknown> | null> | null = null
      const resolveUsageOnce = () => {
        if (!definition.usage) return Promise.resolve(null)
        if (usagePromise) return usagePromise
        const sessionId = latestSessionId || provider.getSessionId()
        if (!sessionId) return Promise.resolve(null)
        usagePromise = definition.usage(sessionId, startedAt)
        return usagePromise
      }

      const managedTools = adopting ? {} : await prepareManagedAcpTools(provider, {
        parent: { runId: run.runId, subChatId: input.subChatId, chatId: input.chatId },
        provider: input.engine,
        model: resolvedModel,
        cwd: scope.cwd,
        mode: input.mode,
        noPreview: hubChat,
        signal: abortController.signal,
      }, addCodeTool(provider, {
        // The tools of the plugins' remote servers (the hub is their only client; nothing of a credential reaches this engine).
        ...(!hubChat && input.mode !== "plan" && !isLockedTurn(input.deviceContext) && !isPrivateSession(scope.cwd, input.chatId)
          ? await hubAiSdkTools({ projectPath: resolveProjectPathFromWorktree(scope.cwd) || scope.cwd, signal: abortController.signal }) : {}),
        ...(!hubChat && !scope.agent ? createProjectAcpTools({ chatId: input.chatId, subChatId: input.subChatId, runId: run.runId }) : {}),
        ...(hubChat
          ? createLifeAcpTools({
              sourceChatId: input.chatId,
              deviceContext: input.deviceContext,
              runId: run.runId,
              requestId: `${input.subChatId}:${run.runId}`,
              documentContext: input.documentContext,
              engine: definition.workspaceEngine,
            }, tracesEnabled ? { traceScope } : undefined)
          : {}),
      }, { cwd: scope.cwd, signal: abortController.signal },
      input.mode === "plan"
        ? "`code` is not available in plan mode: it is not held to read-only. Call the tools directly."
        : input.engine === "codex" && (hubChat || isPrivateSession(scope.cwd, input.chatId))
          ? "`code` is not available in this chat: it would run outside the sandbox. Call the tools directly."
          : null), wireModelId)

      // The session exists from here (initSession ran above). It is recorded now,
      // not with the outcome: a turn that ends without an answer still tells the
      // next one which session to continue.
      const sessionId = provider.getSessionId() || undefined
      if (sessionId) {
        latestSessionId = sessionId
        run.recordProviderSessionId?.(sessionId)
      }
      // Questions of the agent go to the owner of this turn; a cancel reaches the agent.
      agent?.release()
      agent = bindAcpTurnClient(provider, { subChatId: input.subChatId, emit: safeEmit, ...(hookGate ? { hooks: hookGate } : {}) }, { adopt: adopting })
      // Gora's plan / agent mode onto the agent's own modes; what no mode of the agent can hold is held by the permission policy.
      // Before the Docker step: leaving plan mode puts Codex back in its own mode, full access comes after.
      if (!adopting) {
        const spec = specForProvider(input.engine)
        const appliedMode = await applyAcpMode(provider, { engine: input.engine, mode: input.mode, spec, log })
        agent.setPolicy(turnPolicy(input.engine, spec, input.mode, appliedMode.readOnly))
        // The read-only mode could not be set: only the instruction and the refused permission requests hold it, and the chat says so.
        planAdvisory = input.mode === "plan" && hasOwnModes(input.engine) && !appliedMode.readOnly ? tm("srvMisc.acp.planAdvisory") : null
      }
      // Codex in the Docker runtime needs the adapter's full-access mode (its default sandbox blocks the socket and the network).
      // Not for hub and document chats (no project tools, kept restricted) and not in plan mode.
      if (!adopting && !hubChat && input.mode !== "plan") await applyCodexDockerMode(provider, input.engine, log, codexNeedsFullAccess(input.engine) && !isPrivateSession(scope.cwd, input.chatId))
      // A turn the agent starts on its own later (a background job finished) gets a run of this sub-chat.
      if (!hubChat && !adopting && canFollowAgentTurns(provider)) {
        const base = { chatId: input.chatId, subChatId: input.subChatId, engine: input.engine, cwd: scope.cwd, projectPath: input.projectPath, model: input.model }
        onUnsolicitedAgentTurn(provider, () => followAgentTurn(base, provider))
      }

      // The session runs the model the chat is configured for (a changed default reaches cached sessions);
      // what the agent reports is what the run and the message record.
      if (adopting) reportedModel = plainAcpModelId(reportedAcpSessionModel(provider)) ?? reportedModel
      else if (!retry && input.engine !== "codex") {
        reportedModel = plainAcpModelId(await syncAcpSessionModel(provider, { engine: input.engine, model: wireModelId, log })) ?? reportedModel
      }
      if (reportedModel) run.recordResolvedModel?.(reportedModel)

      // The chat's reasoning level → the agent's thought-level option (Kimi `thinking`), on the
      // levels of the model this turn runs. Codex carries its level in the exact model id (`[high]`, `[ultra]`).
      // A turn typed into a task chat with no selection of its own runs at the task's stored effort.
      const reasoning = input.reasoning ?? taskChatReasoning(input.chatId, input.subChatId, input.engine)
      if (input.engine !== "codex" && !adopting && !retry) await applyAcpThoughtLevel(provider, input.engine, reasoning, log, engineModelId)

      // The session is known only now (initSession ran above). The agent reads the
      // system prompt on a fresh session only: a running or resumed one gets the
      // personality and the hub context it has not been told in the turn itself.
      const hubTurn = hub && !documentPrompt && !adopting && !retry
        ? planAcpHubTurnSafely(input.subChatId, hub, provider.getSessionId(), acpSessionIsFresh(provider), input.deviceContext, log)
        : null

      // Workspace: Superpowers bootstrap on the first turn of a new session (model context only).
      // Codex and Kimi read the shared skills folder themselves; any other ACP agent gets the index with paths.
      const skillsIndex = hubChat || scope.agent || resumeSessionId || adopting || input.engine === "codex" || input.engine === "kimi" ? "" : skillsFileGuide(await listSkillsForAgents({ cwd: scope.cwd }).catch(() => []))
      // SessionStart (a new session) and UserPromptSubmit run before the prompt is sent: a block ends the turn with the reason
      // shown to the owner, added context goes with the prompt. A retry sends the prompt again and does not ask the hooks again.
      const [startHook, promptHook] = retry ? [null, null] : await Promise.all([resumeSessionId ? null : hooks.sessionStart("startup"), hooks.userPromptSubmit(input.prompt)])
      const refusal = promptHook?.block ?? promptHook?.stopReason
      if (refusal) throw new Error(tm("srvMisc.hooks.blocked", { reason: refusal }))
      const hookContext = [...(startHook?.additionalContext ?? []), ...(promptHook?.additionalContext ?? [])].join("\n\n")
      const withHookContext = hookContext ? `${input.prompt}\n\n${hookContext}` : input.prompt
      const workspacePrompt = hubChat || resumeSessionId || adopting ? withHookContext : `${buildSuperpowersGuide()}${skillsIndex ? `\n\n${skillsIndex}` : ""}\n\n---\n\n${withHookContext}`
      // «Ультракод» without the provider's own mode (Codex `[ultra]`): Gora's fan-out guide, every turn it is on
      // (a running ACP session no longer reads system messages). Spoken turns stay quick.
      const fanout = reasoning?.ultra === true && parseModelVariant(engineModelId).effort !== "ultra" && !isVoiceTurn(input.deviceContext ?? null)
      // Project, task and plain chats: what the session was not told since it started (the system messages
      // reach a new session only), and after an engine switch what the other engine did meanwhile.
      const chatTurn = !hubChat && !adopting && !retry
        ? await planAcpChatTurn({ chatId: input.chatId, subChatId: input.subChatId, engine: input.engine, provider, history: turn.transcript().history, note: turn.transcript().historyNote, log, agentChat: scope.agent })
        : null
      // The Home chat has no chat block, but its fresh session (the earlier one was lost, or the owner switched engines)
      // knows nothing of the conversation either. A session started over on purpose (`forceNewSession`: a rotation
      // carries the last exchanges in the system prompt) is left as it is.
      const hubDigest = hubChat && !documentPrompt && !adopting && !retry && !input.forceNewSession
        ? safeEngineSwitchDigest(input.engine, turn.transcript().history, { fresh: acpSessionIsFresh(provider), spill: handoffSpillFor(input.subChatId), inlineChars: HUB_HANDOFF_INLINE_CHARS, note: turn.transcript().historyNote }, log)
        : null
      const prefix = [chatTurn?.block, chatTurn?.digest].filter(Boolean).join("\n\n")
      const guidedPrompt = prefix ? `${prefix}\n\n---\n\n${workspacePrompt}` : workspacePrompt
      const fannedPrompt = fanout ? `${ULTRA_FANOUT_GUIDE}\n\n---\n\n${guidedPrompt}` : guidedPrompt
      // An agent with modes of its own hears nothing of Gora's plan mode from them: it is told in the turn.
      const basePrompt = input.mode === "plan" && hasOwnModes(input.engine) && !adopting ? `${PLAN_MODE_PROMPT}\n\n---\n\n${fannedPrompt}` : fannedPrompt
      const modelPrompt = retry
        ? retry.prompt
        : documentPrompt
          ? basePrompt
          : prepareTurnPrompt(basePrompt, { deviceContext: input.deviceContext, subChatId: input.subChatId, hub: hubChat, extra: [hubTurn?.block, hubDigest].filter(Boolean).join("\n\n") || undefined })

      // Cancelled while the agent was starting: no prompt is sent.
      abortSignal.throwIfAborted()
      // No abortSignal: the provider ignores it, and the AI SDK would only cut
      // the stream at the next chunk, dropping what the agent reports while it
      // stops. A cancel goes to the agent (`agent.cancel()` → session/cancel);
      // the stream then ends when the agent has answered the prompt, which is
      // exactly when the agent is free for the next turn.
      // A turn the agent started itself has no prompt: its stream is built from what the agent reports.
      const languageModel = provider.languageModel(wireModelId)
      const result = streamText({
        model: adopting ? Object.create(languageModel, { doStream: { value: async () => ({ stream: agentTurnStream(provider, agent!, abortSignal) }) } }) : languageModel,
        messages: [
          ...(workspaceContext ? [{ role: "system" as const, content: workspaceContext }] : []),
          { role: "system" as const, content: `${scope.hub && !scope.document ? HUB_SUBAGENT_GUIDE : MANAGED_SUBAGENT_GUIDE}${routingGuideForChat(input.chatId)}` },
          { role: "system" as const, content: acpEngineGuide(hubChat || scope.agent ? undefined : previewGuideForChat(input.chatId, input.engine), hubChat ? "" : undefined, hubChat || scope.agent ? undefined : buildStructureGuideForChat(input.chatId)) },
          ...(hubPrompt ? [{ role: "system" as const, content: hubPrompt }] : []),
          { role: "user" as const, content: buildModelMessageContent(modelPrompt, input.images, readAcpCaps(input.engine)) },
        ],
        tools: { ...(provider.tools ?? {}), ...managedTools },
      })
      promptsInFlight.set(input.subChatId, run.runId)
      // A dead agent process never settles the pending prompt: fail the run as
      // soon as it exits so the turn (and its sub-chat) cannot hang `running`.
      stopProcessWatch = watchAcpAgentProcess(provider, ({ code, signal }) => {
        if (abortController.signal.aborted) return
        // The agent was stopped on purpose (redirect, cancel, interrupt) and the exit is all that is seen of it: a cancel, not a crash.
        if (isRequestedCancel({ aborted: false, subChatId: input.subChatId, exit: { code, signal } })) {
          registry.cancel(run.runId, "Cancelled")
          return
        }
        registry.fail(run.runId, `${input.engine} engine process exited (${signal ?? `code ${code ?? "unknown"}`})`)
      })

      const uiStream = result.toUIMessageStream({
        // A retry continues the answer so far (same message id, its parts kept).
        originalMessages: retry?.carried ? [...messagesForStream, retry.carried] : messagesForStream,
        generateMessageId: () => retryMessageId ?? crypto.randomUUID(),
        // The SDK asks for every part and sends a `message-metadata` chunk for each
        // answer: thousands of events per run, each one also breaking the sink's
        // delta coalescing. The message is labelled when it starts (model, engine,
        // session) and completed when it finishes; nothing changes in between.
        messageMetadata: ({ part }) => {
          const sessionId = provider.getSessionId() || undefined
          if (sessionId) latestSessionId = sessionId
          const model = reportedModel || engineModelId
          if (part.type === "finish") {
            return {
              model, provider: input.engine, sessionId,
              durationMs: Date.now() - startedAt,
              resultSubtype: part.finishReason === "error" ? "error" : "success",
              ...(adopting ? { agentInitiated: true } : {}),
            }
          }
          if (part.type === "start") return { model, provider: input.engine, ...(sessionId ? { sessionId } : {}), ...(adopting ? { agentInitiated: true } : {}) }
          return undefined
        },
        onFinish: async ({ responseMessage, finishReason }) => {
          try {
            // Stopped to run the turn again: what it did stays (tool calls), its text in the wrong language goes.
            if (control.holdForRetry) {
              const parts = Array.isArray((responseMessage as any)?.parts) ? (responseMessage as any).parts.filter((part: any) => !(part?.type === "text" && isMostlyCjk(String(part.text ?? "")))) : []
              control.carried = parts.some((part: any) => part?.state !== "input-streaming") ? { ...responseMessage, parts } : null
              return
            }
            const usage = await resolveUsageOnce()
            const withUsage = usage ? { ...responseMessage, metadata: { ...((responseMessage as any)?.metadata || {}), ...usage } } : responseMessage
            const answer = cleanAssistantMessageForPersistence(withUsage)
            if (!answer) return
            const cleaned = planAdvisory ? { ...answer, parts: [{ type: "text", text: planAdvisory }, ...(answer.parts ?? [])] } : answer
            savedParts = Array.isArray(cleaned.parts) ? cleaned.parts : []
            const successful = finishReason !== "error" && !abortController.signal.aborted
            const saved = await turn.saveAssistantMessage(cleaned, {
              successful,
              aborted: abortController.signal.aborted,
            })
            // Only an answered turn counts as told; a failed one re-sends next turn.
            if (hubTurn && successful && saved?.persisted) {
              rememberAcpHubTurn(input.subChatId, { ...hubTurn.next, sessionId: provider.getSessionId() || hubTurn.next.sessionId || latestSessionId || null }, log)
            }
            if (chatTurn && successful && saved?.persisted) {
              rememberAcpChatTurn(input.subChatId, { ...chatTurn.next, sessionId: provider.getSessionId() || chatTurn.next.sessionId || latestSessionId || null }, log)
            }
          } catch (error) {
            log.error("failed to persist messages:", error)
          } finally {
            answerSaved()
          }
        },
        onError: (error) => describe(error),
      })
      return { reader: uiStream.getReader(), resolveUsageOnce, whenSaved, control, planAdvisory }
    }

    // Drop this turn's agent (its exit is awaited: the session lock goes with the process) and open again.
    const reopen = async (resume: string | undefined, waitMs = 0, retry?: Retry) => {
      stopProcessWatch()
      promptsInFlight.delete(input.subChatId)
      await cleanupSubChatProvider(input.subChatId)
      if (waitMs > 0) await sleep(waitMs)
      return openStream(resume, retry)
    }
    // "Session is in use": a previous agent process still holds the session lock while it exits. Once more, later.
    const openUnlocked = async (resume: string | undefined) => {
      try {
        return await openStream(resume)
      } catch (error) {
        if (abortSignal.aborted) throw error
        // The agent no longer has the session it was asked to load: a fresh one, as when its first prompt says so.
        if (resume && !retriedFresh && isSessionNotFoundError(error)) {
          log.warn(`the agent could not load session ${resume.slice(-8)} (${describe(error)}): a fresh session starts`)
          retriedFresh = true
          resumeSessionId = undefined
          return reopen(undefined)
        }
        if (!isSessionInUseError(error)) throw error
        log.warn("the agent session is still held by a previous process; retrying once")
        return reopen(resume, SESSION_LOCK_RETRY_MS)
      }
    }

    // Aborted while the agent is still opening (the first-output watchdog, a cancel): the library's
    // startup does not look at the signal, so closing the agent process is what ends it.
    const onAbortWhileOpening = () => { if (opening && !adopting) void cleanupSubChatProvider(input.subChatId) }
    abortSignal.addEventListener("abort", onAbortWhileOpening, { once: true })
    let retriedFresh = false
    let resumeSessionId = input.forceNewSession ? undefined : engineSessionId
    let stream = await openUnlocked(resumeSessionId)
    opening = false
    abortSignal.removeEventListener("abort", onAbortWhileOpening)
    let pendingFinishChunk: any | null = null
    let hasEmittedContent = false
    let hadStreamError = false
    let retriedLocked = false
    // The owner's language: a reply in Chinese to an owner who writes Cyrillic or Latin is held back
    // before it reaches the chat and the turn runs once more with a reminder (language-guard.ts).
    const ownerRecent = adopting ? "" : recentOwnerText(messagesForStream)
    let guard = new ReplyLanguageGuard(!adopting && ownerWritesNonCjk(ownerRecent, lastOwnerText(messagesForStream)))
    let retriedLanguage = false
    const retryInOwnerLanguage = async () => {
      retriedLanguage = true
      log.warn(`${input.engine} replied in Chinese to an owner who does not write it; the turn is repeated once with a reminder`)
      turnSettled = false
      stream.control.holdForRetry = true
      agent?.cancel()
      const settled = await settleCancelledUiStream(stream.reader)
      await Promise.race([stream.whenSaved, sleep(CANCELLED_SAVE_WAIT_MS)])
      const retry: Retry = { prompt: languageRetryPrompt(ownerRecent, lastOwnerText(messagesForStream)), carried: stream.control.carried }
      const resume = latestSessionId ?? resumeSessionId
      pendingFinishChunk = null
      guard = new ReplyLanguageGuard(false)
      stream = settled ? await openStream(resume, retry) : await reopen(resume, 0, retry)
    }
    const emitReleased = (chunks: any[]) => {
      for (const chunk of chunks) {
        if (isAcpOutputChunk(chunk)) hasEmittedContent = true
        safeEmit(chunk?.type === "tool-output-error" && agent ? { ...chunk, errorText: agent.toolFailure(chunk.toolCallId, chunk.errorText) } : chunk)
        // The advisory line opens the answer on screen too (the saved answer gets it in onFinish).
        if (chunk?.type === "start" && stream.planAdvisory) {
          safeEmit({ type: "text-start", id: "plan-advisory" })
          safeEmit({ type: "text-delta", id: "plan-advisory", delta: stream.planAdvisory })
          safeEmit({ type: "text-end", id: "plan-advisory" })
        }
      }
    }
    // After a Stop the AI SDK closes a running tool in the saved partial answer ("Interrupted by user")
    // without a chunk on the stream. Live viewers and a replay would keep it running: send the result.
    const emitSavedToolResults = () => {
      for (const part of savedParts) {
        const type = String(part?.type ?? "")
        if ((!type.startsWith("tool-") && type !== "dynamic-tool") || typeof part.toolCallId !== "string" || resolvedToolCalls.has(part.toolCallId)) continue
        if (part.state === "output-error") safeEmit({ type: "tool-output-error", toolCallId: part.toolCallId, errorText: String(part.errorText ?? ""), providerExecuted: true })
        else if (part.state === "output-available") safeEmit({ type: "tool-output-available", toolCallId: part.toolCallId, output: part.output ?? null, providerExecuted: true })
      }
    }
    const aborted = new Promise<"aborted">((resolve) => {
      if (abortSignal.aborted) resolve("aborted")
      else abortSignal.addEventListener("abort", () => resolve("aborted"), { once: true })
    })

    while (true) {
      // A cancel must not wait for the agent's next chunk (a long tool call sends none).
      const next = await Promise.race([stream.reader.read(), aborted])
      if (next === "aborted") {
        // What the guard still holds is part of the partial answer.
        const rest = guard.flush()
        if (rest !== "wrong") emitReleased(rest)
        break
      }
      const { done, value } = next
      if (done) {
        const rest = guard.flush()
        if (rest === "wrong" && !retriedLanguage) { await retryInOwnerLanguage(); continue }
        if (rest !== "wrong") emitReleased(rest)
        turnSettled = true
        break
      }

      if (value?.type === "error") {
        // A resumed session that no longer exists (agent restarted, or a
        // stale/foreign id) → transparently recreate a fresh session and
        // retry once, as long as nothing was streamed yet.
        if (!retriedFresh && resumeSessionId && !hasEmittedContent && isSessionNotFoundError(value.errorText)) {
          log.warn(`the agent no longer has session ${resumeSessionId.slice(-8)}: a fresh session starts`)
          retriedFresh = true
          resumeSessionId = undefined
          try { await stream.reader.cancel() } catch { /* ignore */ }
          stream = await reopen(undefined)
          pendingFinishChunk = null
          continue
        }
        if (!retriedLocked && !hasEmittedContent && isSessionInUseError(value.errorText)) {
          retriedLocked = true
          try { await stream.reader.cancel() } catch { /* ignore */ }
          stream = await reopen(resumeSessionId, SESSION_LOCK_RETRY_MS)
          pendingFinishChunk = null
          continue
        }
        hadStreamError = true
        const message = value.errorText || "Engine error"
        const code = (value as { code?: unknown }).code
        const limit = limitErrorDebugInfo(message, input.engine === "codex" ? "codex" : input.engine === "kimi" ? "kimi" : undefined)
        if (limit.limit) recordRunLimitError(input.engine, limit.limit)
        safeEmit({
          ...value,
          type: authError({ message, code: typeof code === "string" ? code : undefined }) ? "auth-error" : "error",
          errorText: message,
          ...(limit.limit ? { debugInfo: { ...((value as { debugInfo?: Record<string, unknown> }).debugInfo ?? {}), category: "USAGE_LIMIT", ...limit } } : {}),
        })
        continue
      }
      if (value?.type === "finish") {
        pendingFinishChunk = value
        continue
      }
      if (value?.type === "start") {
        // The answer of a retry goes on in the message the first try started.
        if (retriedLanguage) continue
        firstMessageId = typeof (value as { messageId?: unknown }).messageId === "string" ? (value as { messageId: string }).messageId : null
      }
      const released = guard.push(value as any)
      if (released === "wrong") {
        if (!retriedLanguage) { await retryInOwnerLanguage(); continue }
        continue
      }
      emitReleased(released)
    }

    if (abortSignal.aborted) {
      if (!turnSettled) {
        // Stop the turn in the agent. It reports what it has (a running tool
        // ends as interrupted), answers the prompt as cancelled, and the stream
        // ends: the partial answer is whole and onFinish saves it.
        agent?.cancel()
        turnSettled = await settleCancelledUiStream(stream.reader)
      }
      // An agent that did not stop in time: the reader was cancelled, which hands
      // onFinish the partial answer. Either way it is saved before the run ends.
      await Promise.race([stream.whenSaved, sleep(CANCELLED_SAVE_WAIT_MS)])
      emitSavedToolResults()
    }

    if (!adopting && !hasEmittedContent && !hadStreamError && !abortSignal.aborted) {
      pendingFinishChunk = acpErrorFinish(pendingFinishChunk)
      // Kimi ends a refused prompt without an error of its own (a quota, an auth failure): its session log has the real reason.
      const refused = refusedTurnChunk(input.engine, latestSessionId, startedAt - 5_000)
      if (refused) safeEmit(refused)
      else safeEmit({ type: "error", errorText: engineHooks.emptyResponseMessage(definition) })
    }
    if (pendingFinishChunk && definition.usage) {
      const usage = await stream.resolveUsageOnce()
      if (usage) safeEmit({ type: "message-metadata", messageMetadata: usage })
    }

    // The protocol finish chunk becomes the run's terminal event: the registry
    // writes it right after the transcript save and the terminal status.
    // Stop: the turn is over. An ACP session cannot be sent a follow-up from here, so the hook runs as an observer
    // (a notice says when it wanted the agent to go on).
    if (!abortController.signal.aborted && !adopting) {
      const stop = await hooks.stop()
      if (stop.block) log.info(`plugin Stop hook asked to continue, which an ACP agent cannot be sent from here: ${stop.block}`)
    }
    return {
      status: abortController.signal.aborted ? "cancelled" : "completed",
      providerSessionId: latestSessionId ?? null,
      finishChunk: pendingFinishChunk ?? null,
    }
  } catch (error) {
    // Cancelled before the agent answered (while it was starting): not an engine error.
    if (abortSignal.aborted) return { status: "cancelled", providerSessionId: latestSessionId ?? null }
    const message = describe(error)
    log.error("stream error:", error)
    const limit = limitErrorDebugInfo(message, input.engine === "codex" ? "codex" : input.engine === "kimi" ? "kimi" : undefined)
    if (limit.limit) recordRunLimitError(input.engine, limit.limit)
    safeEmit({ type: authError({ message, code: (error as { code?: string })?.code }) ? "auth-error" : "error", errorText: message, ...(limit.limit ? { debugInfo: { category: "USAGE_LIMIT", ...limit } } : {}) } as UIMessageChunk)
    return { status: "failed", errorText: message, providerSessionId: latestSessionId ?? null }
  } finally {
    stopProcessWatch()
    agent?.release()
    // The agent stays for the next message when the turn ended on its own terms.
    // Otherwise (no answer to the cancel, an error mid-turn, a cancel while it
    // was starting) its state is unknown: drop it and wait for its exit, so the
    // next turn can take the session. Never a newer run's agent.
    const owner = promptsInFlight.get(input.subChatId)
    if (owner === run.runId) promptsInFlight.delete(input.subChatId)
    if (!turnSettled && (owner === undefined || owner === run.runId)) await cleanupSubChatProvider(input.subChatId)
    // A kept agent is closed after a while without a run (its background jobs end with it); the next turn resumes the session.
    else if (owner === undefined || owner === run.runId) {
      scheduleIdleEviction(input.subChatId, () => typeof registry.isActive === "function" && registry.isActive(input.subChatId), () => log.info?.("closing the idle agent"))
    }
  }
}

// i18n-ignore: stored in the transcript for the model
/** The user message of a run that follows a turn the agent started itself (unique, so a repeat is not taken for a resend). */
const agentTurnNote = () => `[Background activity ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC] The agent kept working after its last answer (for example a background job finished). What it did and said is below.`

let agentTurnStarter: typeof startEngineRun = startEngineRun
/** Test hook: how the run that follows an agent's own turn is started. */
export function setAgentTurnStarterForTests(starter: typeof startEngineRun | null): void {
  agentTurnStarter = starter ?? startEngineRun
}

/** The least time between two runs that follow an agent's own turns in one sub-chat (GORA_ACP_AGENT_TURN_MIN_MS; default 5 min). */
function agentTurnMinIntervalMs(): number {
  const raw = process.env.GORA_ACP_AGENT_TURN_MIN_MS
  const value = raw?.trim() ? Number(raw) : NaN
  return Number.isFinite(value) && value >= 0 ? value : 5 * 60_000
}
const lastAgentTurnAt = new Map<string, number>()

/**
 * The agent started a turn on its own: a run of the sub-chat follows it, so
 * what it does reaches the chat. Not while a run is active (that run owns the
 * agent), and never at the cost of one that starts at the same moment
 * (`onlyIfIdle`). An agent that reports again and again (a monitor, a loop) gets
 * one run per interval: what it reports meanwhile is kept and arrives together.
 * Returns whether a run was started.
 */
async function followAgentTurn(
  base: { chatId: string; subChatId: string; engine: AnyAcpEngine; cwd: string; projectPath?: string; model?: string },
  provider: Parameters<typeof hasUnsolicitedAgentUpdates>[0],
): Promise<boolean> {
  if (getRunRegistry().isActive(base.subChatId)) return false
  const wait = (lastAgentTurnAt.get(base.subChatId) ?? -Infinity) + agentTurnMinIntervalMs() - Date.now()
  if (wait > 0) {
    console.info(`[acp] the agent reports again too soon: its next turn is shown in ${Math.ceil(wait / 1000)} s`)
    await new Promise((resolve) => setTimeout(resolve, wait))
    // The owner wrote meanwhile (their run took what the agent reported), or the chat is busy.
    if (!hasUnsolicitedAgentUpdates(provider) || getRunRegistry().isActive(base.subChatId)) return false
  }
  try {
    const { projectPath, model, ...rest } = base
    await agentTurnStarter(acpAdapter, {
      ...rest, ...(projectPath ? { projectPath } : {}), ...(model ? { model } : {}),
      prompt: agentTurnNote(), mode: "agent", agentInitiated: true, runId: crypto.randomUUID(),
    }, { clientMessageId: crypto.randomUUID(), onlyIfIdle: true })
    lastAgentTurnAt.set(base.subChatId, Date.now())
    return true
  } catch (error) {
    if (!(error instanceof SubChatBusyError)) console.warn("[acp] could not follow a turn the agent started:", error)
    return false
  }
}

interface AcpChatTurn { block: string | null; digest: string | null; next: AcpContextState }

/** The context block and the engine-switch digest of this turn (null: none could be built). */
async function planAcpChatTurn(input: {
  chatId: string
  subChatId: string
  engine: AnyAcpEngine
  provider: Parameters<typeof acpSessionIsFresh>[0]
  history: any[]
  /** Why the history is shorter than the owner remembers (chat-history/note.ts). */
  note?: string | null
  log: EngineTurn["log"]
  /** A system agent's own chat: no preview or structure guide (those belong to a project). */
  agentChat?: boolean
}): Promise<AcpChatTurn | null> {
  try {
    const project = await buildProjectTurnContext(input.chatId)
    // The run guide is in the hash: a RUN.md change refreshes a resumed session's instructions.
    const runGuide = await buildRunGuideContext(input.chatId)
    const plan = planAcpContextTurn({
      context: [input.agentChat ? acpEngineGuide(undefined, undefined, undefined) : acpEngineGuide(previewGuideForChat(input.chatId, input.engine), undefined, buildStructureGuideForChat(input.chatId)), project, runGuide].filter(Boolean).join("\n\n"),
      sessionId: input.provider.getSessionId(),
      fresh: acpSessionIsFresh(input.provider),
      prior: readAcpContextState(input.subChatId),
    })
    return { ...plan, digest: engineSwitchDigest(input.engine, input.history, { fresh: acpSessionIsFresh(input.provider), spill: handoffSpillFor(input.subChatId), note: input.note }) }
  } catch (error) {
    input.log.warn("chat turn context unavailable:", error)
    return null
  }
}

function safeEngineSwitchDigest(engine: string, history: any[], options: Parameters<typeof engineSwitchDigest>[2], log: EngineTurn["log"]): string | null {
  try {
    return engineSwitchDigest(engine, history, options)
  } catch (error) {
    log.warn("conversation handoff unavailable:", error)
    return null
  }
}

function rememberAcpChatTurn(subChatId: string, state: AcpContextState, log: EngineTurn["log"]): void {
  try {
    writeAcpContextState(subChatId, state)
  } catch (error) {
    log.warn("failed to remember the chat turn context:", error)
  }
}

/** Index of the newest answer in the transcript; -1 without one. */
function lastAnswerIndex(messages: any[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (isEngineAnswer(messages[i])) return i
  return -1
}

function planAcpHubTurnSafely(
  subChatId: string,
  hub: NonNullable<EngineTurn["hub"]>,
  sessionId: string | null | undefined,
  fresh: boolean | undefined,
  deviceContext: AcpTurnInput["deviceContext"],
  log: EngineTurn["log"],
): ReturnType<typeof planAcpHubTurn> | null {
  try {
    return planAcpHubTurn({ hub, sessionId, fresh, deviceContext, prior: readAcpTurnState(subChatId) })
  } catch (error) {
    log.warn("hub turn context unavailable:", error)
    return null
  }
}

function rememberAcpHubTurn(subChatId: string, state: AcpHubTurnState, log: EngineTurn["log"]): void {
  try {
    writeAcpTurnState(subChatId, state)
  } catch (error) {
    log.warn("failed to remember the hub turn context:", error)
  }
}

/** Why the current turn of an agent gets no `code`. The agent keeps the functions of its first turn, so each call looks here. */
const codeRefusals = new WeakMap<object, string>()

/**
 * Adds `code` to a turn's tools. It is a Node process with the server's own rights, outside the agent's sandbox and
 * read-only mode: a turn that is held in either has it refused.
 */
function addCodeTool(provider: object, record: Record<string, any>, options: CodeToolOptions, refusal: string | null): Record<string, any> {
  if (refusal) codeRefusals.set(provider, refusal)
  else codeRefusals.delete(provider)
  const tools = withCodeTool(record, options)
  const code = tools[CODE_TOOL_NAME]
  if (!code?.execute) return tools
  const run = code.execute
  tools[CODE_TOOL_NAME] = {
    ...code,
    execute: async (args: unknown, callOptions: unknown) => {
      const refused = codeRefusals.get(provider)
      return refused ? { content: [{ type: "text", text: refused }], isError: true } : run(args, callOptions)
    },
  }
  return tools
}

/** A subagent child on any ACP engine: a fresh, non-persisted session in the child's cwd. */
async function runAcpChild(turn: ChildTurn): Promise<void> {
  if (isDemoMode()) return runDemoChild(turn)
  const engine = turn.input.provider as AnyAcpEngine
  await assertAcpEngineAvailable(engine)
  const secrets = await getProviderRuntimeSecrets()
  const definition = getAcpEngineDefinition(engine)
  if (definition.usesOpenRouter && !definition.openRouterOptional && !secrets.openRouterApiKey) throw new Error("OpenRouter is not configured for this engine.")
  if (definition.usesApiKey && !secrets.cursorApiKey) throw new Error("Cursor API key is not set for this engine.")
  // Admission already resolved the model. An unnamed current-model choice must
  // remain unnamed, and explicit IDs such as "default" are opaque.
  const engineModelId = engineHooks.childModelId(definition, turn.input.model)
  const wireModelId = engineHooks.wireModelId(definition, engineModelId)
  const launch = await resolveAcpLaunch({
    engine, cwd: turn.input.cwd, model: turn.input.model ?? "", secrets, sessionName: turn.input.runId,
  })
  const provider = createAcpProvider(launch, turn.input.cwd, { persistSession: false, engine })
  let childClient: ReturnType<typeof bindAcpTurnClient> | null = null
  // What ends the wait for the agent's next chunk, undone when the child ends.
  let stopWaiting = () => {}
  try {
    const managedParent = turn.input.managedParent
    const managedTools = managedParent
      ? await prepareManagedAcpTools(provider, {
          parent: managedParent, provider: turn.input.provider, model: turn.input.model, cwd: turn.input.cwd, mode: turn.input.mode, signal: turn.signal,
        }, {
          ...(turn.input.mode !== "plan" && !isPrivateSession(turn.input.cwd, managedParent.chatId)
            ? await hubAiSdkTools({ projectPath: resolveProjectPathFromWorktree(turn.input.cwd) || turn.input.cwd, signal: turn.signal }) : {}),
          ...(turn.input.mode !== "plan" ? createChildDesignAcpTools({ chatId: managedParent.chatId, subChatId: managedParent.subChatId, runId: turn.input.runId }) : {}),
        }, wireModelId)
      : {}
    // A child's tool permissions are approved. Its questions go to the project's main agent through the
    // QuestionBroker (by its root task, never the parent that waits for it), and to the owner when they are theirs.
    // The connection must exist for that; opening it here is what the first prompt would do.
    provider.languageModel(wireModelId)
    await provider.connect()
    childClient = bindAcpTurnClient(provider, { subChatId: childQuestionScope(turn.input.runId), emit: turn.emit, child: { runId: turn.input.runId } })
    const childMode = turn.input.mode === "plan" ? "plan" : "agent"
    const spec = specForProvider(engine)
    const appliedMode = await applyAcpMode(provider, { engine, mode: childMode, spec, log: turn.log })
    childClient.setPolicy(turnPolicy(engine, spec, childMode, appliedMode.readOnly))
    if (turn.input.mode !== "plan") await applyCodexDockerMode(provider, engine, turn.log, codexNeedsFullAccess(engine) && !isPrivateSession(turn.input.cwd, turn.input.managedParent?.chatId))
    // The Task's own level (checked against the model at admission) → the agent's thought-level option
    // (Kimi `thinking`) on the session prepareManagedAcpTools just opened. Codex has it in the model id.
    const selection = taskEffortSelection(turn.input.effort)
    if (selection && managedParent && engine !== "codex") await applyAcpThoughtLevel(provider, engine, selection, turn.log, engineModelId)
    // «Ультракод» without the provider's own mode (a Codex id without `[ultra]`, Kimi): the fan-out guide,
    // for a child that can delegate (the managed Task tool).
    const fanout = Boolean(selection?.ultra && managedParent && parseModelVariant(engineModelId ?? "").effort !== "ultra")
    // No abortSignal here: a stop is sent to the agent (below), which the SDK's own abort does not do.
    if (turn.signal.aborted) return
    const result = streamText({
      model: provider.languageModel(wireModelId),
      messages: [{ role: "user", content: buildModelMessageContent(childMode === "plan" && hasOwnModes(engine) ? `${PLAN_MODE_PROMPT}\n\n---\n\n${turn.input.prompt}` : turn.input.prompt, turn.input.images, readAcpCaps(engine)) }],
      tools: { ...(provider.tools ?? {}), ...managedTools },
      system: managedParent ? [buildDockerGuide(), buildAgentToolsGuide(), await buildRunGuideForCwd(turn.input.cwd), await buildStructureGuideForCwd(turn.input.cwd), fanout ? `${MANAGED_SUBAGENT_GUIDE}\n\n${ULTRA_FANOUT_GUIDE}` : MANAGED_SUBAGENT_GUIDE, routingGuideForChat(turn.input.managedParent?.chatId).trim()].filter(Boolean).join("\n\n") : undefined,
    })
    const reader = result.toUIMessageStream({
      generateMessageId: () => crypto.randomUUID(),
      onError: (error) => engineHooks.describeError(definition, error),
    }).getReader()
    let success = true
    // The provider's own message (a usage limit, a refused model): the first error chunk says it, a later one may only repeat the generic line.
    let providerError: string | undefined
    // A stop must not wait for the next chunk, and a dead agent process never settles the pending prompt.
    let onAbort = () => {}
    const aborted = new Promise<"aborted">((resolve) => {
      onAbort = () => resolve("aborted")
      if (turn.signal.aborted) onAbort()
      else turn.signal.addEventListener("abort", onAbort, { once: true })
    })
    let stopProcessWatch = () => {}
    const exited = new Promise<never>((_resolve, reject) => {
      stopProcessWatch = watchAcpAgentProcess(provider, ({ code, signal }) => {
        if (!turn.signal.aborted) reject(new Error(`${engine} engine process exited (${signal ?? `code ${code ?? "unknown"}`})`))
      })
    })
    stopWaiting = () => {
      turn.signal.removeEventListener("abort", onAbort)
      stopProcessWatch()
    }
    while (true) {
      const next = await Promise.race([reader.read(), aborted, exited])
      if (next === "aborted") {
        childClient.cancel()
        await settleCancelledUiStream(reader)
        return
      }
      const { done, value } = next
      if (done) break
      if (!value) continue
      const chunk = value as UIMessageChunk
      if (chunk.type === "error" || chunk.type === "auth-error") {
        success = false
        providerError ??= (chunk as { errorText?: string }).errorText
      }
      turn.emit(chunk)
    }
    // SubagentStop: the child's own end, with its own session and folder (also for a child the parent does not wait for).
    // An ACP session cannot be sent a follow-up from here, so this hook is an observer.
    const stopHooks = createHookSession({
      engine, sessionId: turn.input.runId, cwd: turn.input.cwd, projectDir: resolveProjectPathFromWorktree(turn.input.cwd) || turn.input.cwd,
      enabled: turn.input.mode !== "plan" && !isPrivateSession(turn.input.cwd, turn.input.managedParent?.chatId),
      load: loadEnabledHooks, signal: turn.signal, report: (notice) => turn.log.info(`plugin hook: ${notice}`),
    })
    if (success) await stopHooks.stop({ subagent: true })
    if (!success) throw new Error(childFailureText(providerError, "Subagent provider returned an execution error with no message."))
  } finally {
    stopWaiting()
    childClient?.release()
    clearPendingApprovals("Subagent ended", childQuestionScope(turn.input.runId))
    try { provider.cleanup() } catch { /* ignore */ }
  }
}
