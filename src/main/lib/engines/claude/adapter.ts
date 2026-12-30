/**
 * The Claude Code engine adapter on the shared run pipeline. A turn is five
 * named stages: environment/config (createClaudeLaunch + the isolated config
 * dir), session (resume / fork / handed-over history), MCP (mcp.ts), prompt
 * (prompt.ts) and stream (stream.ts); persistence is the pipeline's
 * `turn.saveAssistantMessage`. Subagent children reuse the launch and the
 * stream through `runChild`.
 */
import { isEngineAnswer } from "../../../../shared/service-jobs"
import { createSecretHooks } from "../../secrets/hooks"
import { eq } from "drizzle-orm"
import { existsSync } from "fs"
import { mkdtemp, rm } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { z } from "zod"
import { setConnectionMethod } from "../../analytics"
import { getRuntime } from "../../../runtime"
import type { Logger } from "../../log"
import { createTransformer, type UIMessageChunk } from "../../claude"
import { createClaudeLaunch, getClaudeQuery } from "../../claude/launch"
import { claudeModelReasoning } from "../../claude/models"
import { claudeEffortOptions } from "../../../../shared/model-config"
import { prepareClaudeSessionTurn } from "../../claude/session"
import { handoffSpillFor } from "../handoff"
import { isTaskEffort, TASK_EFFORT_MAX_LENGTH, taskEffortSelection } from "../../../../shared/task-effort"
import { taskChatReasoning } from "../../project-orchestrator/task-reasoning"
import { getDatabase, getSqlite, subChats } from "../../db"
import { isDemoMode, runDemoChild, runDemoEngineTurn } from "../../demo"
import { resolveProjectPathFromWorktree } from "../../claude-config"
import { isPrivateSession } from "../acp/codex-docker-mode"
import { isLockedTurn, LOCKED_PROMPT_BLOCK } from "../../life/locked-turn"
import { clearAcpTurnState, planAcpHubTurn, readAcpTurnState, unconfirmedTurnState, writeAcpTurnState } from "../../life/hub-acp-turn-state"
import { buildHubSystemPrompt } from "../../life/hub-prompt"
import { isHubChat } from "../../life/mcp-server"
import { homeDefaultReasoning } from "../../models/turn-routing"
import { HUB_HANDOFF_INLINE_CHARS } from "../../life/hub-session-rotation"
import type { DeviceContext } from "../../../../shared/device-context"
import { prepareClaudeMcpOptions } from "../../mcp-stdio-availability"
import { assertProviderAvailable, getProviderRuntimeSecrets } from "../../provider-availability"
import { engineTurnInputSchema, startEngineRun, type ChildTurn, type EngineAdapter, type EngineTurn, type HubTurnContext } from "../../runs/engine"
import { getRunRegistry, SubChatBusyError, type RunOutcome, type RunTarget } from "../../runs/registry"
import {
  createManagedClaudeMcpServer,
  claudeTurnDisallowedTools,
  MANAGED_SUBAGENT_GUIDE,
  MANAGED_SUBAGENT_MCP_SERVER_NAME,
  ULTRA_FANOUT_GUIDE,
  withUltraFanout,
} from "../../subagents/managed-tools"
import { previewGuideForChat } from "../../preview-tools/guide"
import { claudeSdkHooks, createHookSession, mergeSdkHooks } from "../../gora-plugins/hooks/session"
import { loadEnabledHooks } from "../../gora-plugins/hooks/load"
import { buildAgentsOptionWithBuiltins } from "../../trpc/routers/agent-utils"
import { isLessonSubChat } from "../../voice/english-lesson"
import { waitForAttempt } from "../../voice/pronunciation-log"
import { transcripts } from "../../transcripts/store"
import { childQuestionScope, clearPendingApprovals, createCanUseTool, createChildCanUseTool } from "./approvals"
import { createChildDesignMcpServer, getProjectToolRole, PROJECT_MCP_SERVER_NAME, taskReportedInRun, taskWaitsForBackgroundJob } from "../../project-orchestrator/tools"
import { awaitClaudeTailWake, backgroundFollowUpPrompt, hasAnyLiveClaudeTail, hasLiveClaudeTail, notifyBackgroundFollowUpStarted, noteBackgroundExit, taskTailWaitMs, watchClaudeTail, type BackgroundTaskNotice, type ClaudeStreamTail } from "./background-tail"
import { closeOpenBackground, forgetOpenBackground, noteOpenBackground, restartFollowUpPrompt, takeOpenBackgrounds } from "./background-open"
import { claudeThinkingOptions, prepareIsolatedConfigDir } from "./config"
import { hubHelperMcpServers, resolveClaudeTurnMcpServers } from "./mcp"
import { buildClaudePrompt } from "./prompt"
import { routingGuideForChat } from "../../subagents/policy-guide"
import { buildDockerGuide } from "../../server-runtime/docker-guide"
import { buildAgentToolsGuide } from "../../agent-tools/guide"
import { buildRunGuideForCwd } from "../../project-run-guide"
import { agentToolsetGuideFor } from "../../agent-toolsets"
import { buildStructureGuideForCwd } from "../../structure/guide"
import { pushBoundedLine } from "../../runs/run-memory"
import { createClaudeAccumulator, createLatencyMarks, emitTurnError, flushAccumulatedText, streamClaudeTurn } from "./stream"

export const CLAUDE_PROVIDER = "claude-code"

export const claudeChatInputSchema = engineTurnInputSchema.extend({
  cwd: z.string(),
  maxThinkingTokens: z.number().optional(), // Thinking budget: read only by models without adaptive thinking
  /** A project task's own level (`high`, `ultra`, `ultra:high`); it wins over `reasoning`. Absent = the chat's `reasoning`. */
  effort: z.string().max(TASK_EFFORT_MAX_LENGTH).refine(isTaskEffort, "Unknown effort").optional(),
  historyEnabled: z.boolean().optional(),
  enableTasks: z.boolean().optional(), // Enable task management tools (TodoWrite, Task agents)
  /**
   * Background tasks of an earlier turn that ended after it. Gora sets it on the follow-up turn it
   * starts for them (background-tail.ts): the turn opens with their `BackgroundTask` parts settled.
   */
  /** Durable mark on a turn Gora started from a background wake (not the owner or the main agent): `runs.input_json.input.backgroundWake`. */
  backgroundWake: z.boolean().optional(),
  backgroundTasks: z.array(z.object({
    taskId: z.string().min(1).max(200),
    status: z.enum(["completed", "failed", "stopped"]),
    summary: z.string().max(20_000),
    outputFile: z.string().max(4_000).optional(),
    description: z.string().max(2_000).optional(),
  })).max(50).optional(),
})
export type ClaudeTurnInput = z.infer<typeof claudeChatInputSchema>

export interface PreparedClaudeTurn {
  runtimeSecrets: Awaited<ReturnType<typeof getProviderRuntimeSecrets>>
}

/** An unanswered question ended the turn ("stop" mode): how long the CLI gets to end it by itself before its process is ended. */
const QUESTION_STOP_GRACE_MS = 10_000

export const claudeAdapter: EngineAdapter<ClaudeTurnInput, PreparedClaudeTurn> = {
  id: "claude",
  inputSchema: claudeChatInputSchema,
  providerOf: () => CLAUDE_PROVIDER,
  ownsProvider: (provider) => provider === CLAUDE_PROVIDER,
  cwdSource: "client",
  supportsLockedTurns: true,
  workspaceEngine: "claude",
  // A turn about background work of the session resumes it, and nothing is started over while such work still
  // runs. Nor on a lock-screen turn: it gets no tools to read the earlier conversation with.
  hubRotation: (input) => input.backgroundWake || input.backgroundTasks?.length || hasAnyLiveClaudeTail(input.subChatId)
    || isLockedTurn(input.deviceContext) ? null : "message",
  // Provider availability + runtime secrets are checked before the run is accepted.
  async prepare() {
    await assertProviderAvailable(CLAUDE_PROVIDER)
    return { runtimeSecrets: await getProviderRuntimeSecrets() }
  },
  run: runClaudeTurn,
  runChild: runClaudeChild,
}

/** Session resume is limited to sessions this runtime holds (chats may have moved between hosts). */
function sessionFileExists(cwd: string, owners: string[], sessionId: string): boolean {
  const sanitizedCwd = cwd.replace(/[/.]/g, "-")
  return owners.some((owner) => existsSync(path.join(getRuntime().host.paths.claudeSessions, owner, "projects", sanitizedCwd, `${sessionId}.jsonl`)))
}

/**
 * What this Home turn has to say in its message: the CLI sends the system prompt of the session's start on every
 * resume, so the digest, the recall, the personality, the phone rules and the lock rules go with the turn
 * (hub-acp-turn-state.ts). Null when it cannot be planned: the full system prompt is used then.
 */
function planHubTurnSafely(subChatId: string, hub: HubTurnContext, session: { resume?: string; resumeSessionAt?: string }, deviceContext: DeviceContext | undefined, log: Logger) {
  try {
    // A session cut back to an earlier message (rollback) no longer holds what was told after it.
    const prior = session.resume && !session.resumeSessionAt ? readAcpTurnState(subChatId) : null
    const plan = planAcpHubTurn({
      hub, sessionId: session.resume, fresh: !session.resume, deviceContext, prior, inMessage: true,
      lockedRules: isLockedTurn(deviceContext) ? LOCKED_PROMPT_BLOCK : null,
    })
    if (plan.block && prior && prior.sessionId === session.resume) writeAcpTurnState(subChatId, unconfirmedTurnState(prior, plan.next))
    return plan
  } catch (error) {
    log.warn("hub turn context unavailable:", error)
    return null
  }
}

/** The model answered, so its session holds what the turn told it. */
function rememberHubTurn(subChatId: string, plan: ReturnType<typeof planHubTurnSafely>, sessionId: string | undefined, parts: any[], log: Logger): void {
  if (!plan || !sessionId) return
  try {
    // A compaction summarised the earlier blocks away: the next turn says everything again.
    if (parts.some((part) => part.type === "tool-Compact")) clearAcpTurnState(subChatId)
    else writeAcpTurnState(subChatId, { ...plan.next, sessionId })
  } catch (error) {
    log.warn("failed to remember the hub turn context:", error)
  }
}

/** A part only the model produces (not Gora's note of a background task or of a compaction). */
const isModelPart = (part: { type?: string }) =>
  part.type === "text" || part.type === "reasoning" || (part.type?.startsWith("tool-") === true && part.type !== "tool-BackgroundTask" && part.type !== "tool-Compact")

async function runClaudeTurn(turn: EngineTurn<ClaudeTurnInput, PreparedClaudeTurn>): Promise<RunOutcome> {
  if (isDemoMode()) return runDemoEngineTurn(turn)
  const { input, run, scope, documentPrompt, hub, log } = turn
  const abortController = run.abortController
  const startedAt = Date.now()
  const state = createClaudeAccumulator()
  const mark = createLatencyMarks(log, startedAt)
  // The sink only refuses chunks once the run is closed, which cannot happen while the engine runs.
  // Where the first seconds of a turn go, in one line (spoken turns only: there every second is heard as silence).
  const stage = { voice: false, query: 0, ready: 0, word: 0 }
  // Home's MCP servers that its helpers hold: still listed for the chat, so `@` can name one.
  let helperServers: string[] = []
  const emit = (chunk: UIMessageChunk) => {
    if (chunk.type === "session-init" && helperServers.length) {
      chunk = { ...chunk, mcpServers: [...chunk.mcpServers, ...helperServers.map((name) => ({ name, status: "connected" as const }))] }
    }
    mark(chunk)
    if (stage.voice && !stage.word) {
      const type = (chunk as { type?: string }).type
      if (type === "start" && !stage.ready) stage.ready = Date.now()
      else if (type === "text-delta") {
        stage.word = Date.now()
        console.log(`[voice] claude sub=${input.subChatId.slice(-8)} prepare=${stage.query - startedAt}ms engine-ready=${(stage.ready || stage.word) - stage.query}ms first-word=${stage.word - (stage.ready || stage.query)}ms`)
      }
    }
    return run.sink.emit(chunk)
  }
  const failed = (errorText: string): RunOutcome => ({ status: "failed", errorText })
  const hubChat = scope.hub || scope.document
  const homeChat = scope.hub && !scope.document
  const historyEnabled = input.historyEnabled === true
  log.debug(`start mode=${input.mode} hub=${hubChat} document=${scope.document}`)
  // The CLI process has its own switch: cancelling the run ends it, and so can the turn itself
  // (a question nobody answered) or the tail of a turn that ended with background work running.
  const cliProcess = new AbortController()
  const endProcess = () => cliProcess.abort()
  if (abortController.signal.aborted) endProcess()
  else abortController.signal.addEventListener("abort", endProcess, { once: true })
  let stoppedForQuestion = false
  let questionStopTimer: ReturnType<typeof setTimeout> | null = null
  /** The still-open stream of this turn's process, until a watcher takes it over. */
  let tail: ClaudeStreamTail | null = null
  const target = getRunRegistry().get(run.runId)?.target ?? scope.target

  try {
    // ── Session: what to resume, fork or hand over as history ──────────────
    const transcript = turn.transcript()
    const existingSessionId = input.forceNewSession ? null : transcript.sessionId
    const sessionTurn = prepareClaudeSessionTurn({
      messages: transcript.history,
      prompt: input.prompt,
      requestedSessionId: input.sessionId,
      storedSessionId: existingSessionId,
      forceNewSession: input.forceNewSession,
      spill: handoffSpillFor(input.subChatId),
      note: transcript.historyNote,
      ...(homeChat && { inlineChars: HUB_HANDOFF_INLINE_CHARS }),
      isSessionAvailable: (sessionId) => {
        const available = sessionFileExists(scope.cwd, [input.subChatId, input.chatId], sessionId)
        if (!available) log.info(`session ${sessionId} is not on this runtime; starting a new session with the chat history`)
        return available
      },
    })
    if (input.forceNewSession && transcript.sessionId) {
      getDatabase().update(subChats).set({ sessionId: null }).where(eq(subChats.id, input.subChatId)).run()
    }
    // An earlier turn's CLI process is still alive with a background job and will write to this
    // session file when the job ends: continue on a fork, so neither process cuts the other's branch off.
    if (sessionTurn.sessionOptions.resume && hasLiveClaudeTail(input.subChatId, sessionTurn.sessionOptions.resume)) {
      log.info(`session ${sessionTurn.sessionOptions.resume} is still held by a background job of an earlier turn; continuing on a fork`)
      sessionTurn.sessionOptions.forkSession = true
    }
    // shouldForkResume is consumed once: clear it and write the transcript back (it already holds this turn's user message).
    const lastAssistant = [...transcript.history].reverse().find(isEngineAnswer)
    if (lastAssistant?.metadata?.shouldForkResume === true) {
      for (const message of transcript.history) {
        if (message.metadata?.shouldForkResume) delete message.metadata.shouldForkResume
      }
      await transcripts().replaceCas({ subChatId: input.subChatId, expectedRevision: transcript.revision, messages: transcript.messages })
    }

    // ── Environment / config ───────────────────────────────────────────────
    const configDir = await prepareIsolatedConfigDir(input.subChatId)
    if (!hasAnyLiveClaudeTail(input.subChatId)) forgetOpenBackground(input.subChatId)
    const launch = createClaudeLaunch({
      cwd: scope.cwd,
      mode: input.mode,
      model: input.model,
      customModel: turn.prepared.runtimeSecrets.customModel,
      enableTasks: input.enableTasks ?? true,
      configDir,
      abortController: cliProcess,
    })
    setConnectionMethod(launch.connectionMethod)
    log.debug(`session resume=${sessionTurn.sessionOptions.resume ?? "none"} at=${sessionTurn.sessionOptions.resumeSessionAt ?? "none"} fork=${sessionTurn.sessionOptions.forkSession === true} stored=${existingSessionId ?? "none"}`)

    let claudeQuery: Awaited<ReturnType<typeof getClaudeQuery>>
    try {
      claudeQuery = await getClaudeQuery()
    } catch (sdkError) {
      return failed(emitTurnError(emit, log, sdkError, "Failed to load Claude SDK", { cwd: scope.cwd, mode: input.mode }))
    }

    // ── MCP ────────────────────────────────────────────────────────────────
    const mcp = await resolveClaudeTurnMcpServers(turn, launch.model)
    helperServers = mcp.helperServers

    // ── Prompt ─────────────────────────────────────────────────────────────
    const hubTurn = hub && !documentPrompt ? planHubTurnSafely(input.subChatId, hub, sessionTurn.sessionOptions, input.deviceContext, log) : null
    const prompt = await buildClaudePrompt({
      prompt: input.prompt,
      cwd: scope.cwd,
      images: input.images,
      deviceContext: input.deviceContext,
      subChatId: input.subChatId,
      // A session started over carries only the last exchanges (`forceNewSession` hands over no history).
      history: sessionTurn.history || hub?.carryOver || "",
      hubChat,
      hubSystemPrompt: documentPrompt ?? (hubTurn ? buildHubSystemPrompt({ partsInTurn: true }) : hub?.systemPrompt ?? null),
      hubTurnBlock: hubTurn?.block,
      documentPrompt,
      workspaceContext: await turn.workspaceContext(),
      blenderEnabled: "blender" in mcp.mcpServers,
      agentToolsetGuide: hubChat ? "" : agentToolsetGuideFor({ chatId: input.chatId, subChatId: input.subChatId }),
      previewGuide: scope.agent ? "" : previewGuideForChat(input.chatId, "claude-code"),
      routingGuide: routingGuideForChat(input.chatId),
      helpers: input.enableTasks !== false,
    })
    // The chat's level → the CLI's --effort, on the levels of the model this turn runs. «Ультракод» →
    // the CLI's ultracode where it really runs for that model (workflows on + xhigh), else the level
    // (or the deepest) + Gora's fan-out guide. A budget-only model: «Выкл» turns thinking off, else 32K.
    // Spoken and lock-screen turns stay quick: no fan-out there.
    // A custom endpoint behind Claude Code (OpenRouter, a proxy) has no known levels: send none.
    // One path: a project task's own effort wins, else the chat's selection — one `--effort` at most.
    // A turn typed into a task chat with no selection of its own runs at the task's stored effort too.
    const custom = Boolean(turn.prepared.runtimeSecrets.customModel)
    const capability = custom ? null : claudeModelReasoning(input.model)
    // A typed Home turn nobody chose a level for starts lighter than the model's own default (turn-routing.ts).
    const typedHome = homeChat && !isLockedTurn(input.deviceContext) && !prompt.voiceHubTurn
    const selection = taskEffortSelection(input.effort) ?? input.reasoning ?? taskChatReasoning(input.chatId, input.subChatId, CLAUDE_PROVIDER)
      ?? (typedHome && input.maxThinkingTokens === undefined ? homeDefaultReasoning(capability) : undefined)
    const effort = claudeEffortOptions(custom ? null : selection, {
      capability,
      quick: prompt.voiceHubTurn || isLockedTurn(input.deviceContext),
    })
    // The fan-out guide asks for helpers, so it goes with them.
    const fanout = input.enableTasks === false ? false : effort.fanout
    // A spoken turn keeps thinking off unless the client asked for a budget itself.
    const thinkingBudget = input.maxThinkingTokens ?? (prompt.voiceHubTurn ? undefined : effort.thinkingBudget)
    log.debug(`effort=${effort.effort ?? "default"}${effort.ultracodeAtLevel ? "+ultracode" : ""}${fanout ? " fanout" : ""}${thinkingBudget !== undefined ? ` thinking=${thinkingBudget || "off"}` : ""}`)
    if (prompt.voiceHubTurn) log.debug(`voice turn model=${launch.model ?? "default"} thinking=${thinkingBudget ? "on" : "off"}`)
    // An async-scored utterance: give its analysis time to land in this turn — in a lesson up to 3 s
    // (coaching needs the score), elsewhere 1 s; a later one reaches the next turn.
    if (hubChat && input.deviceContext?.pronunciation?.id) {
      await waitForAttempt(input.deviceContext.pronunciation.id, isLessonSubChat(getSqlite(), input.subChatId) ? 3000 : 1000)
    }

    // Native Task/Agent are always off: helpers are Gora's own server, so «Помощники» off takes it out of the turn.
    if (input.enableTasks === false) delete mcp.mcpServers[MANAGED_SUBAGENT_MCP_SERVER_NAME]

    const stderrLines: string[] = []
    const queryOptions = {
      prompt: prompt.prompt,
      options: {
        ...launch.options,
        systemPrompt: fanout ? withUltraFanout(prompt.systemPrompt) : prompt.systemPrompt,
        // The SDK wrapper types low|medium|high|max but forwards any `--effort` string; CLI 2.1.301 takes xhigh and ultracode too.
        ...(effort.effort && { effort: effort.effort }),
        // Ultracode at the chosen level: the session-scoped `ultracode` settings key (the SDK has no option for it).
        ...(effort.ultracodeAtLevel && { extraArgs: { settings: JSON.stringify({ ultracode: true }) } }),
        disallowedTools: claudeTurnDisallowedTools(getProjectToolRole(input.chatId)),
        ...(Object.keys(prompt.agents).length > 0 && { agents: prompt.agents }),
        // Final query cwd/env, after approved project > global > plugin and builtin/SDK merges.
        // Strict mode prevents CLI settings auto-reload.
        ...prepareClaudeMcpOptions(mcp.mcpServers, { cwd: scope.cwd, env: launch.env }),
        env: {
          ...launch.env,
          ...(prompt.voiceHubTurn && { ENABLE_TOOL_SEARCH: "false" }),
          // The CLI names every new session by sending its first message to the chat's model once more; Gora never reads it.
          ...(homeChat && { CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1" }),
        },
        // Load skills from project and user directories
        settingSources: ["project" as const, "user" as const],
        // Deny the naive secret reads of built-in tools, redact MCP tool output (secrets/hooks.ts).
        // The secret guards first, then the owner's plugin hooks, run by Gora's own runner (Claude Code's plugin loader stays off for them).
        hooks: mergeSdkHooks(createSecretHooks({ chatId: input.chatId, cwd: scope.cwd, subChatId: input.subChatId }), claudeSdkHooks(createHookSession({
          engine: "claude", sessionId: input.subChatId, cwd: scope.cwd, projectDir: resolveProjectPathFromWorktree(scope.cwd) || scope.cwd,
          // No hooks where code may not run: a locked phone, a private project, plan mode, or a chat without a project folder.
          enabled: !isLockedTurn(input.deviceContext) && !scope.hub && !scope.document && input.mode !== "plan" && !isPrivateSession(scope.cwd, input.chatId),
          load: loadEnabledHooks, signal: abortController.signal, report: (notice) => log.info(`plugin hook: ${notice}`),
        }))),
        canUseTool: createCanUseTool({
          mode: input.mode, subChatId: input.subChatId, emit, parts: state.parts, signal: abortController.signal,
          stopTurn: () => {
            stoppedForQuestion = true
            // The interrupting refusal makes the CLI end the turn; a process that goes on regardless is ended.
            questionStopTimer = setTimeout(endProcess, QUESTION_STOP_GRACE_MS)
            questionStopTimer.unref?.()
          },
        }),
        stderr: (data: string) => {
          pushBoundedLine(stderrLines, data)
          log.error("stderr:", data)
        },
        // A foreign/missing session starts with bounded stored history; never implicitly continue another provider's older Claude run.
        ...sessionTurn.sessionOptions,
        ...claudeThinkingOptions(thinkingBudget, prompt.voiceHubTurn),
      } as Record<string, unknown>,
    }
    // Locked phone: hard tool allowlist — no built-in tools, no user/plugin MCP, no subagents or skills; only the lock-screen gora-life server.
    if (isLockedTurn(input.deviceContext)) {
      Object.assign(queryOptions.options, { tools: [], mcpServers: { "gora-life": mcp.lifeMcp }, strictMcpConfig: true, settingSources: [], agents: undefined })
    }
    // Spoken hub turn: only what a voice answer uses — the life tools and the web.
    if (prompt.voiceHubTurn) {
      const mcpServers = { ...((queryOptions.options as { mcpServers?: Record<string, unknown> }).mcpServers ?? {}) }
      delete mcpServers[MANAGED_SUBAGENT_MCP_SERVER_NAME]
      Object.assign(queryOptions.options, { tools: ["WebSearch", "WebFetch"], mcpServers, settingSources: [], agents: undefined })
    }

    // ── Stream ─────────────────────────────────────────────────────────────
    stage.voice = prompt.voiceHubTurn
    stage.query = Date.now()
    const streamed = await streamClaudeTurn({
      query: claudeQuery,
      queryOptions,
      transform: createTransformer({ emitSdkMessageUuid: historyEnabled }),
      run,
      emit,
      state,
      input: { subChatId: input.subChatId, chatId: input.chatId, cwd: scope.cwd, mode: input.mode },
      historyEnabled,
      stderrLines,
      isApiKeyAuthMode: Boolean(turn.prepared.runtimeSecrets.customModel || launch.hasExistingApiConfig),
      onSessionNotFound: () => getDatabase().update(subChats).set({ sessionId: null }).where(eq(subChats.id, input.subChatId)).run(),
      log,
      preludeMessages: (input.backgroundTasks ?? []).map((task) => ({
        type: "system", subtype: "task_notification", task_id: task.taskId, status: task.status, summary: task.summary, output_file: task.outputFile ?? "",
      })),
      turnStopped: () => stoppedForQuestion,
    })
    if (questionStopTimer) clearTimeout(questionStopTimer)
    if (streamed.kind === "completed") tail = streamed.tail
    // A project task whose background job still runs is not finished: its run stays open (silent,
    // which both stall watchdogs allow for a live background task) until the job reports back. Any
    // other chat gets its answer, its slot and its queued task updates now (below).
    let reported: BackgroundTaskNotice[] | null = null
    let waitExpired = false
    // A task that reported `waiting` for its own background job keeps the process alive and ends its run: the job's end
    // starts a follow-up turn (as in any chat) and wakes the parked task; it is not held open here, and nothing is stopped.
    if (tail && !abortController.signal.aborted && getProjectToolRole(input.chatId) === "task" && !taskWaitsForBackgroundJob(input.chatId, run.runId)) {
      const held = tail
      tail = null
      const jobs = [...held.liveTasks].map(([id, job]) => job.description ?? id)
      // A task that has already reported in this run has nothing left to wait for; any other waits a
      // bounded time, then the process is stopped and the turn is judged as it stands.
      const maxWaitMs = taskReportedInRun(input.chatId, run.runId) ? 0 : taskTailWaitMs()
      reported = await awaitClaudeTailWake({
        ...held, subChatId: input.subChatId, sessionId: state.metadata.sessionId ?? null, stop: endProcess, log,
        maxWaitMs, onWaitExpired: () => { waitExpired = true },
      })
      // The run is still open: its own BackgroundTask parts get the ends the process reported.
      for (const notice of reported ?? []) {
        const part = state.parts.find((candidate) => candidate.type === "tool-BackgroundTask" && candidate.toolCallId === `bgtask-${notice.taskId}`)
        if (!part) continue
        const output = { status: notice.status, summary: notice.summary, outputFile: notice.outputFile ?? "", finishedAt: Date.now() }
        Object.assign(part, { result: output, output, state: "result" })
        emit({ type: "tool-output-available", toolCallId: part.toolCallId, output } as UIMessageChunk)
      }
      // Out of time: the stopped jobs are not news for a follow-up turn; the run ends and finishTask judges it.
      if (waitExpired) reported = null
      // Jobs were running when the turn ended and it brought no report: the runner reads this as a wait, not «done without a report».
      if (!taskReportedInRun(input.chatId, run.runId) && (waitExpired || reported)) {
        noteBackgroundExit(input.subChatId, { jobs: jobs.length ? jobs : (reported ?? []).map((notice) => notice.description ?? notice.taskId), expired: waitExpired, followUp: Boolean(reported) })
      }
    }

    // ── Persistence ────────────────────────────────────────────────────────
    const aborted = abortController.signal.aborted
    const checkpoint = historyEnabled && state.metadata.sdkMessageUuid ? String(state.metadata.sdkMessageUuid) : null
    // Read before an error text is appended: it is not the model's.
    const answered = state.currentText.trim() !== "" || state.parts.some(isModelPart)
    const savePartial = async (successful: boolean) => {
      flushAccumulatedText(state)
      if (state.parts.length === 0) return { persisted: false, interrupted: false }
      const saved = await turn.saveAssistantMessage(
        { id: crypto.randomUUID(), role: "assistant", parts: state.parts, metadata: state.metadata },
        { sessionId: state.metadata.sessionId ?? null, successful, aborted, checkpoint },
      )
      if (saved.persisted && (answered || successful)) rememberHubTurn(input.subChatId, hubTurn, state.metadata.sessionId, state.parts, log)
      return saved
    }
    if (streamed.kind === "sdk-error") {
      flushAccumulatedText(state)
      // Nothing was done: the run keeps the error in the chat by itself.
      if (state.parts.length === 0) return failed(streamed.errorText)
      // A usage limit or server error in the middle of a turn keeps the work and its session; the error follows the work.
      state.parts.push({ type: "text", text: streamed.errorText })
      state.metadata.resultSubtype = "error"
      const saved = await savePartial(false)
      if (saved.interrupted) return { status: "interrupted", errorText: "Database closed before the partial response could be saved" }
      return { status: "failed", errorText: streamed.errorText, providerSessionId: state.metadata.sessionId ?? null }
    }
    if (streamed.kind === "stream-error") {
      // ALWAYS save accumulated parts (even on abort/error).
      const saved = await savePartial(false)
      if (saved.interrupted) return { status: "interrupted", errorText: "Database closed before the partial response could be saved" }
      if (aborted || streamed.category === "CANCELLED") return { status: "cancelled", providerSessionId: state.metadata.sessionId ?? null }
      return { status: "failed", errorText: streamed.errorText, providerSessionId: state.metadata.sessionId ?? null }
    }
    if (streamed.messageCount === 0 && !aborted) {
      return failed(emitTurnError(emit, log, new Error("No response received from Claude"), "Empty response", { cwd: scope.cwd, mode: input.mode }))
    }
    const saved = await savePartial(streamed.completedSuccessfully && !aborted)
    if (saved.interrupted) return { status: "interrupted", errorText: "Database closed before the response could be saved" }
    if (state.parts.length === 0) {
      // No assistant response: still record the session id of the turn.
      getDatabase().update(subChats).set({ sessionId: state.metadata.sessionId ?? null, updatedAt: new Date() }).where(eq(subChats.id, input.subChatId)).run()
      if (streamed.completedSuccessfully && !aborted) rememberHubTurn(input.subChatId, hubTurn, state.metadata.sessionId, state.parts, log)
    }
    log.debug(`end reason=ok n=${state.chunkCount} last=${state.lastChunkType} t=${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
    if (tail && !aborted) {
      // The turn is over; its process lives on for the background work. Whatever it reports becomes a follow-up turn.
      const tasks = [...tail.liveTasks].map(([id, task]) => ({ id, ...(task.description ? { description: task.description } : {}) }))
      if (tasks.length > 0) {
        noteOpenBackground({ runId: run.runId, subChatId: input.subChatId, chatId: input.chatId, cwd: scope.cwd, target, input: followUpOptions(input), tasks, at: Date.now() })
      }
      void watchClaudeTail({
        ...tail,
        onClosed: (reason) => { if (reason === "over") closeOpenBackground(input.subChatId, run.runId) },
        subChatId: input.subChatId,
        sessionId: state.metadata.sessionId ?? null,
        stop: endProcess,
        onWake: (notices) => startBackgroundFollowUp({ input, cwd: scope.cwd, log }, target, notices),
        log,
      })
      tail = null
    }
    if (reported && !aborted) startBackgroundFollowUp({ input, cwd: scope.cwd, log }, target, reported)
    return {
      status: aborted ? "cancelled" : "completed",
      providerSessionId: state.metadata.sessionId ?? null,
      finishChunk: streamed.pendingFinishChunk,
    }
  } catch (error) {
    log.debug(`end reason=unexpected_error n=${state.chunkCount} t=${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
    return failed(emitTurnError(emit, log, error, "Unexpected error", { cwd: scope.cwd, mode: input.mode }))
  } finally {
    log.debug(`cleanup session=${state.metadata.sessionId ?? "none"}`)
    if (questionStopTimer) clearTimeout(questionStopTimer)
    // A process nobody watches is ended with its turn (cancelled, failed or interrupted before the hand-over).
    if (tail) endProcess()
    abortController.signal.removeEventListener("abort", endProcess)
    // A superseding run owns any approvals registered for this sub-chat.
    if (run.isAuthoritative()) clearPendingApprovals("Session ended.", input.subChatId)
  }
}

type FollowUpInput = Pick<ClaudeTurnInput, "subChatId" | "chatId" | "mode"> & Partial<ClaudeTurnInput>

/** The engine options a follow-up turn takes over from the turn it follows. */
function followUpOptions(input: FollowUpInput): Partial<ClaudeTurnInput> {
  return {
    mode: input.mode,
    ...(input.projectPath && { projectPath: input.projectPath }),
    ...(input.model && { model: input.model }),
    ...(input.effort && { effort: input.effort }),
    ...(input.reasoning && { reasoning: input.reasoning }),
    ...(input.maxThinkingTokens !== undefined && { maxThinkingTokens: input.maxThinkingTokens }),
    ...(input.historyEnabled !== undefined && { historyEnabled: input.historyEnabled }),
    ...(input.enableTasks !== undefined && { enableTasks: input.enableTasks }),
    ...(input.documentContext && { documentContext: input.documentContext }),
  }
}

/**
 * At the start of the server: chats whose background work the restart cut get one turn that says so and goes on
 * (background-open.ts). Project tasks are left to their own recovery. Returns how many chats were woken.
 */
export function resumeCutBackgroundWork(log: Logger): number {
  let woken = 0
  for (const open of takeOpenBackgrounds()) {
    try {
      const row = getSqlite()
        .prepare("SELECT c.archived_at AS archivedAt, c.deleted_at AS deletedAt FROM sub_chats s JOIN chats c ON c.id = s.chat_id WHERE s.id = ? AND c.id = ?")
        .get(open.subChatId, open.chatId) as { archivedAt: number | null; deletedAt: number | null } | undefined
      if (!row || row.archivedAt !== null || row.deletedAt !== null || open.target === "project-task") continue
      startBackgroundFollowUp(
        { input: { ...(open.input as Partial<ClaudeTurnInput>), subChatId: open.subChatId, chatId: open.chatId, mode: open.input.mode as ClaudeTurnInput["mode"] }, cwd: open.cwd, log, prompt: restartFollowUpPrompt(open) },
        // The CLI itself settles the cut tasks in the resumed session: no notices of ours beside them
        open.target, [],
      )
      woken += 1
    } catch (error) {
      log.warn("cut background work was not resumed:", error instanceof Error ? error.message : error)
    }
  }
  if (woken) log.info(`background work cut by the restart: ${woken} chat(s) go on`)
  return woken
}

/**
 * Background work of an ended turn reported back (background-tail.ts): start an ordinary turn of the
 * same chat that tells the model. It waits for the chat to be free — it never interrupts a turn the
 * owner or the orchestrator started meanwhile — and runs as the ended turn did (engine options, target).
 */
function startBackgroundFollowUp(
  turn: { input: FollowUpInput; cwd: string; log: Logger; prompt?: string }, target: RunTarget, notices: BackgroundTaskNotice[],
): void {
  const { input, cwd, log } = turn
  const registry = getRunRegistry()
  void (async () => {
    // Another run may take the chat between the check and the start (the owner's message): the start
    // itself refuses a busy chat (`onlyIfIdle`), and the follow-up waits for that run too.
    let started: Awaited<ReturnType<typeof startEngineRun>> | null = null
    for (let attempt = 0; !started && attempt < 50; attempt += 1) {
      for (let active = registry.activeForSubChat(input.subChatId); active; active = registry.activeForSubChat(input.subChatId)) {
        await registry.whenFinished(active.id)
      }
      try {
        started = await startEngineRun(claudeAdapter, {
          subChatId: input.subChatId,
          chatId: input.chatId,
          prompt: turn.prompt ?? backgroundFollowUpPrompt(notices),
          cwd,
          ...followUpOptions(input),
          backgroundWake: true,
          ...(notices.length > 0 && { backgroundTasks: notices }),
        }, { target, onlyIfIdle: true })
      } catch (error) {
        if (!(error instanceof SubChatBusyError)) throw error
      }
    }
    if (!started) throw new Error("the chat stayed busy")
    log.info(`background follow-up turn started run=${started.runId.slice(-8)}`)
    notifyBackgroundFollowUpStarted({ chatId: input.chatId, subChatId: input.subChatId, runId: started.runId })
  })().catch((error) => log.warn("background follow-up turn was not started:", error instanceof Error ? error.message : error))
}

/** A subagent child: the named agent (+ built-ins) in a throwaway config dir, managed delegation only. */
async function runClaudeChild(turn: ChildTurn): Promise<void> {
  if (isDemoMode()) return runDemoChild(turn)
  const { input, signal } = turn
  await assertProviderAvailable(CLAUDE_PROVIDER)
  const [query, agents, secrets] = await Promise.all([
    getClaudeQuery(),
    buildAgentsOptionWithBuiltins(input.agentName ? [input.agentName] : [], input.cwd),
    getProviderRuntimeSecrets(),
  ])
  const configDir = await mkdtemp(path.join(tmpdir(), "gora-managed-claude-"))
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal.aborted) onAbort()
  else signal.addEventListener("abort", onAbort, { once: true })
  try {
    const launch = createClaudeLaunch({
      cwd: input.cwd, mode: input.mode, model: input.model, customModel: secrets.customModel, enableTasks: true, configDir, abortController: controller,
    })
    // The child's own Task effort (checked against its model at admission): the same CLI options as a
    // chat turn. None given = the model's default, as before. A custom endpoint has no known levels.
    const selection = secrets.customModel ? null : taskEffortSelection(input.effort)
    const effort = selection ? claudeEffortOptions(selection, { capability: claudeModelReasoning(input.model) }) : null
    // A fanned-out «Ультракод» needs the managed Task tool, which only a managed child has.
    const fanout = Boolean(effort?.fanout && input.managedParent)
    if (effort) turn.log.debug(`child effort=${effort.effort ?? "default"}${effort.ultracodeAtLevel ? "+ultracode" : ""}${fanout ? " fanout" : ""}${effort.thinkingBudget !== undefined ? ` thinking=${effort.thinkingBudget || "off"}` : ""}`)
    const designMcp = input.managedParent && input.mode !== "plan"
      ? await createChildDesignMcpServer({ chatId: input.managedParent.chatId, subChatId: input.managedParent.subChatId, runId: input.runId })
      : null
    // Home does not load external MCP servers itself (mcp.ts): its helpers do.
    const homeServers = input.managedParent && isHubChat(input.managedParent.chatId)
      ? await hubHelperMcpServers(input.cwd, input.runId, input.managedParent.chatId)
      : {}
    const queryOptions = {
      prompt: input.prompt,
      options: {
        ...launch.options,
        systemPrompt: { type: "preset" as const, preset: "claude_code" as const, append: [buildDockerGuide(), buildAgentToolsGuide(), await buildRunGuideForCwd(input.cwd), await buildStructureGuideForCwd(input.cwd), fanout ? `${MANAGED_SUBAGENT_GUIDE}\n\n${ULTRA_FANOUT_GUIDE}` : MANAGED_SUBAGENT_GUIDE, routingGuideForChat(input.managedParent?.chatId).trim()].filter(Boolean).join("\n\n") },
        ...(effort?.effort && { effort: effort.effort }),
        ...(effort?.ultracodeAtLevel && { extraArgs: { settings: JSON.stringify({ ultracode: true }) } }),
        ...claudeThinkingOptions(effort?.thinkingBudget, false),
        agents,
        disallowedTools: claudeTurnDisallowedTools(input.managedParent ? getProjectToolRole(input.managedParent.chatId) : null),
        ...(input.managedParent && {
          mcpServers: {
            ...prepareClaudeMcpOptions(homeServers, { cwd: input.cwd, env: launch.env }).mcpServers,
            [MANAGED_SUBAGENT_MCP_SERVER_NAME]: await createManagedClaudeMcpServer({
              parent: input.managedParent, provider: input.provider, model: input.model, cwd: input.cwd, mode: input.mode, signal,
            }),
            ...(designMcp ? { [PROJECT_MCP_SERVER_NAME]: designMcp } : {}),
          },
        }),
        settingSources: [],
        strictMcpConfig: true,
        persistSession: false,
        // A child is no way around a refusal: it gets the same secret guards and plugin hooks as a chat turn, with its own
        // session and folder and the turn's abort signal; its own end is SubagentStop.
        hooks: mergeSdkHooks(createSecretHooks({ chatId: input.managedParent?.chatId ?? input.runId, cwd: input.cwd }), claudeSdkHooks(createHookSession({
          engine: "claude", sessionId: input.runId, cwd: input.cwd, projectDir: resolveProjectPathFromWorktree(input.cwd) || input.cwd,
          enabled: input.mode !== "plan" && !isPrivateSession(input.cwd, input.managedParent?.chatId),
          load: loadEnabledHooks, signal: controller.signal, report: (notice) => turn.log.info(`plugin hook: ${notice}`),
        }), { child: true })),
        // Every tool is allowed; its AskUserQuestion goes to the project's main agent (engines/claude/approvals.ts).
        canUseTool: createChildCanUseTool({ runId: input.runId, emit: (chunk) => turn.emit(chunk), signal: controller.signal }),
      },
    }
    if (signal.aborted) throw new Error("Subagent cancelled")
    const transform = createTransformer({})
    let failure: string | undefined
    for await (const msg of query(queryOptions as any)) {
      if (signal.aborted) break
      const ran = msg.type === "system" && msg.subtype === "init" ? msg.model : msg.type === "assistant" && !msg.parent_tool_use_id ? msg.message?.model : undefined
      if (typeof ran === "string" && ran !== "<synthetic>") turn.reportModel?.(ran)
      if (msg.type === "result" && msg.is_error) failure = ("errors" in msg ? msg.errors?.join("; ") : undefined) || "Claude child execution failed"
      for (const chunk of transform(msg as any)) {
        turn.emit(chunk)
        if (chunk.type === "error" || chunk.type === "auth-error") failure = chunk.errorText
      }
    }
    if (failure) throw new Error(failure)
  } finally {
    signal.removeEventListener("abort", onAbort)
    clearPendingApprovals("Subagent ended", childQuestionScope(input.runId))
    await rm(configDir, { recursive: true, force: true })
  }
}
