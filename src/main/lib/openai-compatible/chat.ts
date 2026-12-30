import { inContext } from "../../../shared/chat-context"
import { isVoiceTurn } from "../../../shared/device-context"
/**
 * OpenAI-compatible endpoints (`openai:<id>`) as an engine adapter: the shared
 * pipeline (lib/runs/engine.ts) admits, persists and publishes the turn; this
 * module only streams it. The credential remains solely in the engine closure;
 * compatible endpoints are never registered as private ephemeral engines.
 */
import { z } from "zod"
import { normalizeAcpMcpAssistantMessage, normalizeAcpMcpStreamChunk } from "../../../shared/acp-mcp-tool-normalizer"
import { isOpenAICompatibleProviderId } from "../../../shared/openai-compatible"
import type { UIMessageChunk } from "../claude/types"
import { isDatabaseOpen } from "../db"
import { isDemoMode, runDemoEngineTurn } from "../demo"
import { buildAgentPersonaBlock, chatAgentId, isAgentChat } from "../gora-agents/prompt"
import { findAgentRow, toView } from "../gora-agents/store"
import { prepareMentionedPrompt, type MentionContext } from "../mentions"
import { isLockedTurn } from "../life/locked-turn"
import { createLifeAcpTools } from "../life/mcp-server"
import { turnMessageWrap } from "../life/turn-context"
import { createProjectAcpTools } from "../project-orchestrator/tools"
import {
  abortEngineRuns,
  engineTurnInputSchema,
  imageAttachmentSchema,
  startEngineRun,
  storedUserMessageText,
  type EngineAdapter,
  type EngineTurn,
} from "../runs/engine"
import { redactPrivateDisclosureMessages } from "../runs/private-tool-results"
import { noteLocalCompatibleProvider } from "../runs/first-output"
import { getRunRegistry, type RunOutcome, type StartRunResult } from "../runs/registry"
import { settleCancelledUiStream } from "../runs/ui-stream"
import { resolveProjectPathFromWorktree } from "../claude-config"
import { createHookSession, wrapToolsWithHooks } from "../gora-plugins/hooks/session"
import { emptyEffect } from "../gora-plugins/hooks/types"
import { loadEnabledHooks } from "../gora-plugins/hooks/load"
import { quietNoticeChunks, withPromptContext } from "../gora-plugins/hooks/turn"
import { tm } from "../i18n"
import { createManagedAcpTools, HUB_SUBAGENT_GUIDE, MANAGED_SUBAGENT_GUIDE } from "../subagents/managed-tools"
import { routingGuideForChat } from "../subagents/policy-guide"
import { isPrivateSession } from "../engines/acp/codex-docker-mode"
import { previewGuideForChat } from "../preview-tools/guide"
import { agentKitEnabled, agentMaxSteps } from "../agent-kit/flag"
import { addGuardedCodeTool, guardTools, readFilterFor } from "../agent-kit/guard"
import { kitSystemGuides } from "../agent-kit/prompt"
import { createAskUserQuestionTool, createExitPlanModeTool } from "../agent-kit/session-tools"
import { backgroundShellsNote } from "../agent-kit/background-bash"
import { loadPluginTools, mcpFailureNote, type PluginTools } from "../agent-kit/toolbox"
import { closeMcpPool } from "../agent-kit/mcp-pool"
import { LEAN_MAX_STEPS } from "../agent-kit/profile"
import { leanSystemPrompt, trimToolsForLean } from "../agent-kit/lean"
import { planTurnModel, turnLanguageModel } from "../agent-kit/turn-model"
import { pickFallback } from "../agent-kit/fallback"
import { LONG_ANSWER_TOKENS, MAX_NUDGES, nudgeText, unfinishedReason, type PassEnd } from "../agent-kit/unfinished"
import { hostedWindow, rememberLimit, type ModelWindow } from "../agent-kit/window"
import { parseLimitError, withLimitTag } from "../../../shared/usage-limits-parse"
import { getOpenAICompatibleProvider } from "./config"
import { compatibleError, compatibleHistory, compatibleReasoningOptions, contextOverflow, estimateMessageTokens, historyTokenBudget, promptReserveTokens, windowCompatibleHistory, withTurnContext } from "./runtime"
import { isLocalBaseUrl, probeModelContextSize, probeOpenAICompatibleContextSize } from "./context-size"
import { rawProviderErrorText, runOpenAICompatibleChild } from "./child"
import { streamCompatibleTurn } from "./stream"
import { createWorkspaceTools, readTrackerFor, workspaceAccess, workspaceGuide } from "./workspace-tools"

export const openaiCompatibleChatInputSchema = engineTurnInputSchema.extend({
  chatId: z.string().min(1),
  subChatId: z.string().min(1),
  runId: z.string().min(1),
  userMessageId: z.string().min(1),
  providerId: z.string().refine(isOpenAICompatibleProviderId),
  model: z.string().trim().min(1).max(500),
  prompt: z.string().max(2_000_000),
  images: z.array(imageAttachmentSchema.extend({
    base64Data: z.string().max(28_000_000),
    mediaType: z.string().regex(/^image\//),
  })).max(20).optional(),
})
export type OpenAICompatibleTurnInput = z.infer<typeof openaiCompatibleChatInputSchema>

type CompatibleProvider = Awaited<ReturnType<typeof getOpenAICompatibleProvider>>

// i18n-ignore: instructions for the model
const DEFAULT_SYSTEM_PROMPT =
  "You are the Gora project assistant working in the project folder. Use your tools to inspect and change the project and to coordinate work. Never claim to execute tools that are unavailable."

// i18n-ignore: instructions for the model
const FALLBACK_CONTINUE = "The previous model stopped at its usage limit. Go on from where it stopped and finish the work."

// i18n-ignore: instructions for the model
const CHAT_ONLY_NOTE = "This model has no tools in this chat: it cannot read or change files or run commands. Answer from what the owner tells you and say plainly that you cannot do the work yourself."

export const openaiCompatibleAdapter: EngineAdapter<OpenAICompatibleTurnInput, CompatibleProvider> = {
  id: "openai-compatible",
  inputSchema: openaiCompatibleChatInputSchema,
  providerOf: (input) => input.providerId,
  ownsProvider: isOpenAICompatibleProviderId,
  // The renderer's cwd is untrusted here: the turn runs in the chat's own folder.
  cwdSource: "chat",
  supportsLockedTurns: true,
  workspaceEngine: null,
  prepare: async (input) => {
    const provider = await getOpenAICompatibleProvider(input.providerId)
    // A model on this machine or network may need minutes to read its prompt: the first-output watchdog allows for it.
    if (isLocalBaseUrl(provider.baseUrl)) noteLocalCompatibleProvider(provider.id)
    return provider
  },
  describeError: (error) => compatibleError(error),
  run: runOpenAICompatibleTurn,
  runChild: runOpenAICompatibleChild,
}

/** One ordinary chat run on a compatible endpoint. */
export function startOpenAICompatibleRun(
  input: OpenAICompatibleTurnInput,
  options: { clientMessageId?: string; signal?: AbortSignal } = {},
): Promise<StartRunResult> {
  return startEngineRun(openaiCompatibleAdapter, input, {
    clientMessageId: options.clientMessageId ?? input.userMessageId,
    signal: options.signal,
  })
}

/** A stream the provider failed carries its message into the run row (`error_text`), not only into the event log. */
export function failureOutcome(failed: boolean, aborted: boolean, streamErrorText: string | undefined): { errorText?: string } {
  return failed && !aborted ? { errorText: streamErrorText || "Provider request failed" } : {}
}

/** A lean or tool-less model cannot coordinate anything: of the workspace context it gets only who it is. */
function personaOf(chatId: string): string {
  try {
    const agentId = chatAgentId(chatId)
    const row = agentId ? findAgentRow(agentId) : null
    return row ? buildAgentPersonaBlock(toView(row), { direct: isAgentChat(chatId) }) : ""
  } catch {
    return ""
  }
}

/**
 * The transcript keeps the owner's mention tokens and hidden file parts, and this engine replays the transcript. His
 * messages are read as the other engines get them; the one being answered is the turn's prompt (with the job results).
 */
function readOwnerMessages(messages: any[], current: { id: string | undefined; prompt: string }, context: MentionContext): any[] {
  return messages.map((message) => {
    if (message?.role !== "user" || !Array.isArray(message.parts)) return message
    const stored = storedUserMessageText(message)
    const text = message.id === current.id ? current.prompt : prepareMentionedPrompt(stored, context)
    if (text === stored && !message.parts.some((part: any) => part?.type === "file-content")) return message
    const others = message.parts.filter((part: any) => part?.type !== "text" && part?.type !== "file-content")
    return { ...message, parts: [{ type: "text", text }, ...others] }
  })
}

async function runOpenAICompatibleTurn(turn: EngineTurn<OpenAICompatibleTurnInput, CompatibleProvider>): Promise<RunOutcome> {
  if (isDemoMode()) return runDemoEngineTurn(turn)
  const { input, prepared: provider, run, scope, documentPrompt, hub } = turn
  // Fresh per turn, on the latest user message only (history keeps none).
  const turnWrap = documentPrompt ? null : turnMessageWrap({ deviceContext: input.deviceContext, subChatId: input.subChatId, hub: Boolean(hub) })
  const abort = run.abortController
  let reader: ReadableStreamDefaultReader<any> | undefined
  let failed = false
  // The provider message of the stream error, kept so the run row carries it (error_text) and not only the event log.
  let streamErrorText: string | undefined
  let pendingFinish: UIMessageChunk | null = null
  let plugins: PluginTools | undefined
  // The agent kit (agent-kit/): guard on every tool, plan card, owner questions, retries, step limit. Off: the plain loop.
  const kit = agentKitEnabled()
  // A tool asked the turn to end after its step (the plan card, an unanswered question).
  const stopRequest = { stop: false }
  const send = (chunk: any) => run.sink.emit(normalizeAcpMcpStreamChunk(chunk) as UIMessageChunk)
  try {
    turn.requireActive()
    const originalMessages = turn.transcript().messages
    // Hub, document and locked-phone turns have no project folder; plan mode only looks; a private project gets no shell.
    const access = workspaceAccess({
      cwd: scope.cwd, mode: input.mode, noProject: Boolean(documentPrompt || hub || scope.document || scope.hub || isLockedTurn(input.deviceContext)),
      privateProject: isPrivateSession(scope.cwd, input.chatId), kit,
    })
    // The owner's plugin hooks, run by Gora in front of this engine. A turn that may not run code (plan mode,
    // a private project, hub, document, locked phone: access is not "full") runs none.
    const hooks = createHookSession({
      engine: "openai-compatible", sessionId: input.subChatId, cwd: scope.cwd, projectDir: resolveProjectPathFromWorktree(scope.cwd) || scope.cwd,
      enabled: access === "full", load: loadEnabledHooks, signal: abort.signal,
      report: (notice) => { for (const chunk of quietNoticeChunks(tm("srvMisc.hooks.notice", { text: notice }))) send(chunk) },
    })
    // What this model can do (probed once, then remembered) decides the way it calls tools and whether the turn is lean:
    // the trimmed tool set and the short prompt for a weak or local model.
    const workspaceTurn = access !== "none" && !documentPrompt && !hub && !scope.document && !scope.hub && !isLockedTurn(input.deviceContext)
    let plan = await planTurnModel({ provider, model: input.model, kit, signal: abort.signal })
    const chatOnly = kit && plan.toolMode === "none" && workspaceTurn
    let lean = kit && workspaceTurn && plan.lean && !chatOnly
    // First time this model is used: what the probe found about its server, said once.
    if (plan.hint) for (const chunk of quietNoticeChunks(tm(plan.hint === "no-jinja" ? "srvMisc.compat.noJinja" : "srvMisc.compat.noTools"))) send(chunk)
    const tools: Record<string, any> = {
      ...createWorkspaceTools({ cwd: scope.cwd, access, kit, shellOwner: input.chatId, shellRoot: input.chatId, privateProject: isPrivateSession(scope.cwd, input.chatId), reads: kit ? readTrackerFor(input.subChatId) : undefined, readFilter: kit ? readFilterFor({ chatId: input.chatId, cwd: scope.cwd ?? "" }) : undefined }),
      ...(scope.document || scope.hub
        ? createLifeAcpTools({
            sourceChatId: input.chatId, deviceContext: input.deviceContext, runId: run.runId,
            requestId: input.documentContext?.requestId ?? `${input.subChatId}:${run.runId}`,
            documentContext: input.documentContext, engine: "acp",
          })
        : createProjectAcpTools({ chatId: input.chatId, subChatId: input.subChatId, compactTools: true })),
      // Locked phone: the lock-screen allowlist only, no subagents.
      ...(isLockedTurn(input.deviceContext) ? {} : createManagedAcpTools({
        parent: { runId: run.runId, chatId: run.chatId, subChatId: run.subChatId },
        provider: input.providerId, model: input.model, cwd: scope.cwd, mode: input.mode, signal: run.signal,
        noPreview: Boolean(scope.document || scope.hub),
        spoken: isVoiceTurn(input.deviceContext),
      })),
    }
    // What the owner's plugins and skills bring, the same as for the other engines: the skills index with a
    // Skill tool, and the MCP servers of Gora's registry as tools. Hub, document and locked-phone turns have
    // neither; a read-only (plan) or private turn gets skills but no MCP (a server reaches the host).
    // Skills and MCP servers (the plugin registry, with the kit Gora's built-ins too: the browser, Blender), kept between the
    // turns of this chat. Hub, document and locked-phone turns have none; a read-only (plan) or private turn gets skills but no MCP.
    // A lean or chat-only turn has neither skills nor MCP servers: nothing to start.
    plugins = lean || chatOnly ? { tools: {}, skills: [], serverNames: [], failedServers: [], guide: "", close: async () => undefined } : await loadPluginTools({
      access, cwd: scope.cwd ?? "", signal: abort.signal, kit, poolScope: kit ? input.subChatId : undefined, sessionName: input.subChatId,
      hubTools: !(scope.document || scope.hub) && !isLockedTurn(input.deviceContext),
    })
    Object.assign(tools, plugins.tools)
    // A server that did not start is said in the chat and to the model, not only in the log.
    if (plugins.failedServers.length) for (const chunk of quietNoticeChunks(tm("srvMisc.mcp.notStarted", { servers: plugins.failedServers.join(", ") }))) send(chunk)
    if (kit) {
      // Talking to the owner, like Claude's: a question card (not on a locked phone) and, in plan mode, the plan card.
      if (!isLockedTurn(input.deviceContext)) {
        tools.AskUserQuestion = createAskUserQuestionTool({ subChatId: input.subChatId, runId: run.runId, emit: send, signal: abort.signal, stopTurn: () => { stopRequest.stop = true } })
      }
      if (input.mode === "plan" && access === "plan") {
        const exit: any = createExitPlanModeTool()
        const execute = exit.execute!
        exit.execute = async (args: any, options: any) => { const result = await execute(args, options); stopRequest.stop = true; return result }
        tools.ExitPlanMode = exit
      }
      // A lean turn keeps the core tools; a model that cannot call tools gets none (it answers as a chat).
      if (chatOnly) for (const name of Object.keys(tools)) delete tools[name]
      else if (lean) trimToolsForLean(tools)
      // The guard is innermost: plan-mode rules, secrets and private projects, the dev-server cap, redaction of results.
      guardTools(tools, { mode: input.mode, chatId: input.chatId, subChatId: input.subChatId, cwd: scope.cwd ?? "" })
    }
    // PreToolUse and PostToolUse: Gora executes every tool of this engine, so a hook can refuse one or change its input.
    wrapToolsWithHooks(tools, hooks)
    for (const tool of Object.values(tools)) {
      const execute = tool.execute
      if (execute) tool.execute = async (args: any, toolOptions: any) => {
        turn.requireActive()
        const result = await execute(args, { ...toolOptions, abortSignal: abort.signal })
        turn.requireActive()
        return result
      }
    }
    // Code Mode: one snippet calls the tools above (their guards and hooks included); not for lean, chat-only or plan turns.
    if (!lean && !chatOnly && input.mode !== "plan") addGuardedCodeTool(tools, { mode: input.mode, chatId: input.chatId, subChatId: input.subChatId, cwd: scope.cwd ?? "" }, abort.signal)
    // The Preview panel section: project chats only (no hub, no document turn, not on a locked phone), and only when its tools can work.
    const previewGuide = documentPrompt || hub || isLockedTurn(input.deviceContext) ? "" : previewGuideForChat(input.chatId, input.providerId)
    const previewSection = previewGuide ? `\n\n${previewGuide}` : ""
    const startedAt = Date.now()
    // SessionStart (the first turn of the chat) and UserPromptSubmit run before the prompt is sent: a block ends the turn with the
    // reason shown to the owner, added context goes to the model with the prompt.
    const firstTurn = inContext(originalMessages).filter((message: any) => message?.role === "user").length <= 1
    const [started, submitted] = await Promise.all([firstTurn ? hooks.sessionStart("startup") : Promise.resolve(emptyEffect()), hooks.userPromptSubmit(input.prompt)])
    const refusal = submitted.block ?? submitted.stopReason
    if (refusal) {
      const errorText = tm("srvMisc.hooks.blocked", { reason: refusal })
      send({ type: "error", errorText })
      return { status: "failed", errorText, providerSessionId: null }
    }
    const buildSystem = async (): Promise<string> => {
      const leanPrompt = lean ? leanSystemPrompt({ access, cwd: scope.cwd ?? "", plan: input.mode === "plan" && access === "plan", delegates: Boolean(tools.Task) }) : ""
      const guide = workspaceGuide(access, scope.cwd)
      const pluginGuide = [plugins!.guide, mcpFailureNote(plugins!.failedServers), kit ? backgroundShellsNote(input.chatId) : ""].filter(Boolean).join("\n\n")
      // What the Claude and ACP engines add too: the main chat's guide, providers and task ledger, a task's brief, an agent's persona, RUN.md.
      const workspace = lean || chatOnly ? personaOf(input.chatId) : await turn.workspaceContext()
      // The sections the other engines share (how Gora's agents work, Docker and agent tools, RUN.md, the structure map) and the kit's working rules.
      const kitGuide = kit && !lean && !chatOnly ? await kitSystemGuides({ cwd: scope.cwd ?? "", workspaceTurn: access !== "none" && !documentPrompt && !hub && !isLockedTurn(input.deviceContext), runGuide: !workspace.includes("# Project run guide") }) : ""
      const basePrompt = documentPrompt ?? hub?.systemPrompt ?? (lean ? leanPrompt : `${DEFAULT_SYSTEM_PROMPT}${guide && !chatOnly ? `\n\n${guide}` : ""}${pluginGuide && !chatOnly ? `\n\n${pluginGuide}` : ""}${kitGuide ? `\n\n${kitGuide}` : ""}${chatOnly ? `\n\n${CHAT_ONLY_NOTE}` : ""}`)
      return `${basePrompt}${workspace ? `\n\n${workspace}` : ""}${started.additionalContext.length ? `\n\n${started.additionalContext.join("\n\n")}` : ""}${lean || chatOnly ? "" : `\n\n${hub && !isVoiceTurn(input.deviceContext) ? HUB_SUBAGENT_GUIDE : MANAGED_SUBAGENT_GUIDE}${routingGuideForChat(input.chatId)}${previewSection}`}`
    }
    let system = await buildSystem()
    // What the model can take: the server's context size less the system prompt and tools; older messages and big tool outputs go first.
    const propsSize = await probeOpenAICompatibleContextSize(provider).catch(() => null)
    // A hosted endpoint may state its window in its model list (OpenRouter, vLLM); most routers do not, and Gora knows the model otherwise (window.ts).
    const hosted = kit && propsSize === null && !isLocalBaseUrl(provider.baseUrl)
    const windowOf = async (model: string): Promise<ModelWindow | null> => (hosted ? hostedWindow(provider.id, model, await probeModelContextSize(provider, model).catch(() => null)) : null)
    let window = await windowOf(input.model)
    let contextSize = propsSize ?? window?.size ?? null
    const budgetOf = (reserve: number): number => {
      const budget = historyTokenBudget(contextSize, reserve, { local: propsSize !== null || isLocalBaseUrl(provider.baseUrl), realContext: kit })
      // earlier messages leave the turn room to work before it is condensed for the first time
      return window ? Math.min(budget, Math.max(2_000, Math.floor(window.working * 0.55) - reserve)) : budget
    }
    let historyBudget = budgetOf(promptReserveTokens(system, tools))
    const currentId = run.userMessage?.id ?? originalMessages.findLast((message: any) => message?.role === "user")?.id
    const mentions = { adapterId: openaiCompatibleAdapter.id, chatId: input.chatId, chatKind: scope.chat.kind, subChatId: input.subChatId }
    const replay = (messages: any[]) => windowCompatibleHistory(compatibleHistory(readOwnerMessages(messages, { id: currentId, prompt: input.prompt }, mentions), { toolChars: Math.min(16_000, historyBudget), oldToolChars: 2_000, nativeTools: kit }), historyBudget).messages
    let reserveTokens = promptReserveTokens(system, tools)
    const history = withPromptContext(replay(originalMessages), submitted.additionalContext.join("\n\n"))
    let lastResponse: any = null
    // A local server with one slot: a request waits its turn in Gora, and the chat says so while it waits.
    const announce = (phase: "queued" | "request", ahead?: number) => send({ type: "message-metadata", messageMetadata: { phase, ...(phase === "queued" ? { queuedAhead: ahead } : {}) } })
    // The model of this turn; a usage limit may move the turn to the connection's fallback model (opt-in, once).
    let currentModel = input.model
    let limitSeen = false
    // What the model was sent last, how its pass ended, and whether the endpoint refused the request as too long.
    const last: { sent: any[]; end: (PassEnd & { messages: any[] }) | null; overflow: { prompt?: number; limit?: number } | null } = { sent: [], end: null, overflow: null }
    /** Requests refused as too long that were made again, condensed; the third refusal is told. */
    let condensedAgain = 0
    const canCondense = () => window !== null && condensedAgain < 2
    let longAnswers = false
    const open = (messages: any[], originals: any[]) => streamCompatibleTurn({
      ...(longAnswers ? { maxOutputTokens: LONG_ANSWER_TOKENS } : {}),
      model: turnLanguageModel(provider, currentModel, plan, kit, { onQueued: (ahead) => announce("queued", ahead), onDequeued: () => announce("request") }),
      system,
      messages,
      tools,
      kit: kit ? {
        maxSteps: lean ? Math.min(agentMaxSteps(), LEAN_MAX_STEPS) : agentMaxSteps(), shouldStop: () => stopRequest.stop,
        onSent: (sent) => { last.sent = sent },
        onEnd: (end) => { last.end = end },
        // A long turn is condensed before it reaches the window: the model's own size, else what the history budget implies;
        // on a local server the window the prefill time allows, not the whole of it.
        compaction: { windowTokens: contextSize ? (plan.local ? Math.min(contextSize, historyBudget + reserveTokens + 4_096) : window?.working ?? contextSize) : historyBudget + reserveTokens + 4_096, reserveTokens, hosted: !plan.local },
      } : undefined,
      // Вкл/Выкл in the composer → the template's enable_thinking (only offered where the template has it); a level → the endpoint's effort parameter where it has one.
      providerOptions: compatibleReasoningOptions(provider.id, input.reasoning, { baseUrl: provider.baseUrl, model: currentModel }).providerOptions,
      abortSignal: abort.signal,
      originalMessages: originals,
      modelId: currentModel,
      providerId: input.providerId,
      startedAt,
      isFailed: () => failed,
      onStreamError: () => { failed = true },
      // A provider limit is tagged, so the limits service marks the connection as limited (and the next turn is routed elsewhere).
      errorText: (error) => {
        // (the stream reports its error more than once, the later times without the endpoint's words)
        if (kit) last.overflow = contextOverflow(error) ?? last.overflow
        const limit = kit ? parseLimitError(rawProviderErrorText(error), { now: Date.now() }) : null
        if (limit) limitSeen = true
        streamErrorText = kit ? withLimitTag(compatibleError(error, provider.apiKey), limit) : compatibleError(error, provider.apiKey)
        return streamErrorText
      },
      onFinish: async ({ responseMessage }) => {
        if (!run.isAuthoritative() || getRunRegistry().isFenced() || !isDatabaseOpen()) return
        turn.requireScope()
        const response = redactPrivateDisclosureMessages(normalizeAcpMcpAssistantMessage(responseMessage, { normalizeState: true })) as typeof responseMessage
        if (!response.parts?.some((part: any) => (part.type === "text" && part.text) || part.type?.startsWith("tool-"))) return
        lastResponse = response
        // A provider switch must not replay a foreign session id: clear it.
        await turn.saveAssistantMessage(response as any, {
          sessionId: null, successful: !failed && !abort.signal.aborted, aborted: abort.signal.aborted,
        })
      },
    })
    const pump = async () => {
      while (true) {
        const { done, value } = await reader!.read()
        if (done) break
        if (abort.signal.aborted) { await settleCancelledUiStream(reader!); break }
        turn.requireActive()
        // a request that was too long is made again, condensed: it is an error only when that does not help
        if (value.type === "error" && last.overflow && canCondense()) continue
        if (value.type === "finish") pendingFinish = value as UIMessageChunk
        else send(value)
      }
    }
    reader = open(turnWrap ? withTurnContext(history, turnWrap.before, turnWrap.after) : history, originalMessages)
    await pump()
    /** The answer so far without the calls that never got a result: a further pass must not find half a call. */
    const settledAnswer = () => (lastResponse ? { ...lastResponse, parts: (lastResponse.parts ?? []).filter((part: any) => !(typeof part?.type === "string" && (part.type.startsWith("tool-") || part.type === "dynamic-tool") && part.state !== "output-available" && part.state !== "output-error")) } : null)
    const further = async (messages: any[], add: any[]) => {
      const settled = settledAnswer()
      const originals = [...originalMessages, ...(settled?.parts.length ? [settled] : []), ...add]
      // the end of this pass is not the end of the turn: what it says about its answer (tokens, condensings) is still told
      const said = (pendingFinish as { messageMetadata?: unknown } | null)?.messageMetadata
      if (said) send({ type: "message-metadata", messageMetadata: said })
      pendingFinish = null
      lastResponse = null
      last.end = null
      last.overflow = null
      reader!.releaseLock()
      reader = open(messages, originals)
      await pump()
    }
    // The endpoint refused the conversation as too long: its limit is remembered and the turn goes on, condensed to it.
    const condenseToLimit = async () => {
      while (failed && last.overflow && canCondense() && !abort.signal.aborted) {
        condensedAgain += 1
        const sent = last.sent.reduce((sum: number, message: any) => sum + estimateMessageTokens(message), 0) + reserveTokens
        rememberLimit(provider.id, currentModel, { ...last.overflow, estimated: sent }, window!.working)
        window = await windowOf(currentModel)
        contextSize = window?.size ?? null
        historyBudget = budgetOf(reserveTokens)
        failed = false
        streamErrorText = undefined
        await further(last.sent, [{ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: "" }] }])
      }
    }
    await condenseToLimit()
    // Opt-in: the model hit a usage limit and the owner named another model of this connection to go on with.
    let fallback = kit && failed && limitSeen && !abort.signal.aborted ? pickFallback(provider.id, currentModel) : null
    if (fallback) {
      // The other model is probed and planned like the first: its way of calling tools, its window, whether the turn is lean for it.
      const next = await planTurnModel({ provider, model: fallback, kit, signal: abort.signal })
      if (next.toolMode === "none" && workspaceTurn) fallback = null
      else {
        plan = next
        window = await windowOf(fallback)
        contextSize = propsSize ?? window?.size ?? null
        historyBudget = budgetOf(reserveTokens)
        if (workspaceTurn && next.lean && !lean && !chatOnly) {
          lean = true
          trimToolsForLean(tools)
          system = await buildSystem()
          reserveTokens = promptReserveTokens(system, tools)
          historyBudget = budgetOf(reserveTokens)
        }
      }
    }
    if (fallback) {
      currentModel = fallback
      failed = false
      limitSeen = false
      streamErrorText = undefined
      for (const chunk of quietNoticeChunks(tm("srvMisc.compat.fellBack", { model: fallback }))) send(chunk)
      // What the first model already wrote is kept; the new one goes on from it.
      const goOn = { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: FALLBACK_CONTINUE }] }
      const settled = settledAnswer()
      const originals = settled?.parts.length ? [...originalMessages, settled, goOn] : originalMessages
      lastResponse = null
      reader.releaseLock()
      reader = open(replay(originals), originals)
      await pump()
    }
    // The model stopped although the work did not: its answer was cut, or it lost the thread when the conversation was condensed.
    for (let nudges = 0; kit && nudges < MAX_NUDGES && !failed && !abort.signal.aborted && !stopRequest.stop && lastResponse; nudges += 1) {
      const why = unfinishedReason(last.end)
      if (!why) break
      if (why === "cut") longAnswers = true
      const text = nudgeText(why)
      await further([...last.end!.messages, { role: "user", content: text }], [{ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] }])
      await condenseToLimit()
    }
    // Stop: Gora knows the turn is about to end. A hook that asks the agent to go on gets its reason sent as the next
    // message (a second pass in this run); the hook session caps how many times (the loop guard).
    while (!failed && !abort.signal.aborted && lastResponse) {
      const stop = await hooks.stop()
      if (!stop.block) break
      const reasonMessage = { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: stop.block }] }
      const originals = [...originalMessages, lastResponse, reasonMessage]
      lastResponse = null
      stopRequest.stop = false
      reader.releaseLock()
      reader = open(replay(originals), originals)
      await pump()
    }
    return { status: abort.signal.aborted ? "cancelled" : failed ? "failed" : "completed", ...failureOutcome(failed, abort.signal.aborted, streamErrorText), providerSessionId: null, finishChunk: pendingFinish }
  } catch (error) {
    failed = true
    const cancelled = abort.signal.aborted
    // Scope/tool failures must stop the owned network and children too,
    // while preserving failed (rather than user-cancelled) outcome semantics.
    if (!cancelled) abort.abort()
    if (reader) await settleCancelledUiStream(reader)
    const errorText = compatibleError(error, provider.apiKey)
    if (!cancelled) send({ type: "error", errorText })
    return { status: cancelled ? "cancelled" : "failed", errorText, providerSessionId: null }
  } finally {
    try { reader?.releaseLock() } catch { /* Timed-out cancellation may still own a pending read. */ }
    await plugins?.close()
  }
}

/** Shutdown: seal admission, then cancel every compatible run (their drains still persist partial output). */
export async function abortAllOpenAICompatibleRuns(): Promise<void> {
  await abortEngineRuns(isOpenAICompatibleProviderId, { seal: true })
  // The MCP servers kept between turns go with the server.
  await closeMcpPool().catch(() => undefined)
}
