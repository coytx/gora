/**
 * An OpenAI-compatible endpoint (`openai:<connectionId>`) as a Task child: Gora's own agent loop on
 * the endpoint's model, in the task's folder, with the same workspace tools as an API-agent chat
 * (Bash, Read, Write, Edit, Glob) under the same limits (plan mode reads only, a private project has
 * no shell). Its steps stream into the child's events like any other engine's; the final text is
 * what the parent's Task call returns. A child cannot start Task children of its own.
 */
import { tool as aiTool } from "ai"
import { z } from "zod"
import { askOwnerQuestion, childQuestionScope } from "../engines/claude/approvals"
import { describeChildMessages, takeChildMessages } from "../subagents/child-mailbox"
import { normalizeAcpMcpStreamChunk } from "../../../shared/acp-mcp-tool-normalizer"
import { parseLimitError, withLimitTag } from "../../../shared/usage-limits-parse"
import type { UIMessageChunk } from "../claude/types"
import { isPrivateSession } from "../engines/acp/codex-docker-mode"
import { isDocumentChat } from "../life/document-chat"
import { isHubChat } from "../life/mcp-server"
import type { ChildTurn } from "../runs/engine"
import { settleCancelledUiStream } from "../runs/ui-stream"
import { resolveProjectPathFromWorktree } from "../claude-config"
import { loadEnabledHooks } from "../gora-plugins/hooks/load"
import { createHookSession, wrapToolsWithHooks } from "../gora-plugins/hooks/session"
import { quietNoticeChunks } from "../gora-plugins/hooks/turn"
import { tm } from "../i18n"
import { agentKitEnabled } from "../agent-kit/flag"
import { addGuardedCodeTool, guardTools, readFilterFor } from "../agent-kit/guard"
import { kitSystemGuides } from "../agent-kit/prompt"
import { killShellsOf } from "../agent-kit/background-bash"
import { childManagedTools, limitToolsToAgent, loadPluginTools, mcpFailureNote, type PluginTools } from "../agent-kit/toolbox"
import { agentDefinition } from "../subagents/agent-types"
import { LEAN_MAX_STEPS } from "../agent-kit/profile"
import { leanSystemPrompt, trimToolsForLean } from "../agent-kit/lean"
import { planTurnModel, turnLanguageModel } from "../agent-kit/turn-model"
import { isReasoningLevel, type ReasoningSelection } from "../../../shared/model-config"
import { getOpenAICompatibleProvider } from "./config"
import { isLocalBaseUrl, probeModelContextSize, probeOpenAICompatibleContextSize } from "./context-size"
import { compatibleError, compatibleReasoningOptions, historyTokenBudget, promptReserveTokens } from "./runtime"
import { hostedWindow } from "../agent-kit/window"
import { streamCompatibleTurn } from "./stream"
import { createWorkspaceTools, workspaceAccess, workspaceGuide } from "./workspace-tools"
import { serviceJobAcpTools, serviceJobGuide } from "../service-jobs/tools"

/** Tool steps a child may take: a coding task needs more than a chat answer. */
export const CHILD_MAX_STEPS = 60

// i18n-ignore: instructions for the model
function childSystemPrompt(agentName: string | undefined, guide: string, canAsk: boolean): string {
  return [
    `You are the "${agentName ?? "worker"}" subagent of a Gora agent. Do the task you are given in your working folder with your tools, then stop.`,
    canAsk
      ? "When something blocks you and a wrong guess is costly, call ask_main with ONE concrete question (and the options, if there are any): it goes to the project's main agent, who answers or asks the owner. Otherwise make the most reasonable choice and say so in your report."
      : "You cannot ask the owner questions: when something is unclear, make the most reasonable choice and say so in your report.",
    "Finish with a short report as plain text: what you did, the files you changed, and what is still open or failed. That text is returned to the agent that gave you the task.",
    guide,
  ].filter(Boolean).join("\n\n")
}

/** The Task's `effort` (a level, or `ultra` / `ultra:<level>`) as a reasoning selection; a value the model does not know is the default. */
export function childReasoningSelection(effort: string | undefined): ReasoningSelection | null {
  if (!effort) return null
  const level = effort.startsWith("ultra:") ? effort.slice(6) : effort
  return isReasoningLevel(level) ? { level, ultra: false } : null
}

/**
 * AskUserQuestion for a child, the name a model trained on Claude Code reaches for: it goes to the project's main agent
 * (and the owner) exactly like `ask_main`, one question per call.
 */
function askUserQuestionTool(turn: ChildTurn) {
  return aiTool({
    description: "Ask the project's main agent (who answers, or asks the owner) ONE question that blocks you and where a wrong guess is costly. Only the first question of the list is asked; the answer comes back as the result.",
    inputSchema: z.object({ questions: z.array(z.object({
      question: z.string().min(1), header: z.string().max(40).optional(),
      options: z.array(z.object({ label: z.string().min(1), description: z.string().optional() })).max(8).optional(), multiSelect: z.boolean().optional(),
    })).min(1).max(4) }),
    execute: async ({ questions }, callOptions) => {
      const first = questions[0]!
      const toolUseId = (callOptions as { toolCallId?: string } | undefined)?.toolCallId ?? crypto.randomUUID()
      const response = await askOwnerQuestion({
        subChatId: childQuestionScope(turn.input.runId), toolUseId,
        questions: [{ question: first.question, header: first.header ?? "Question", options: (first.options ?? []).map((option) => ({ label: option.label, description: option.description ?? "" })), multiSelect: first.multiSelect ?? false }],
        emit: (chunk) => turn.emit(chunk), source: "api_agent", runId: turn.input.runId, signal: turn.signal,
      })
      if (!response.approved) return { answered: false, note: response.proceedDefault ? response.message ?? "No answer." : response.expired ? "No answer yet. Choose the safest reversible default, continue with it and say what you assumed." : response.message ?? "No answer." }
      return { answered: true, answers: (response.updatedInput as { answers?: unknown } | undefined)?.answers ?? null }
    },
  })
}

/** `ask_main`: the child's question, answered by the project's main agent (or the owner); no time cap on the tool. */
function askMainTool(turn: ChildTurn) {
  return aiTool({
    description: "Ask the project's main agent ONE concrete question that blocks you; it answers, or asks the owner. Returns the answer.",
    inputSchema: z.object({
      question: z.string().min(1).describe("One concrete question."),
      options: z.array(z.string()).max(8).optional().describe("The answers you can act on, if there are a few."),
    }),
    execute: async ({ question, options }, callOptions) => {
      const toolUseId = (callOptions as { toolCallId?: string } | undefined)?.toolCallId ?? crypto.randomUUID()
      const response = await askOwnerQuestion({
        subChatId: childQuestionScope(turn.input.runId), toolUseId,
        questions: [{ question, header: "Question", options: (options ?? []).map((label) => ({ label, description: "" })), multiSelect: false }],
        emit: (chunk) => turn.emit(chunk), source: "api_agent", runId: turn.input.runId, signal: turn.signal,
      })
      if (!response.approved) {
        return { answered: false, note: response.proceedDefault ? response.message ?? "No answer." : response.expired ? "No answer yet. Choose the safest reversible default, continue with it and say what you assumed." : response.message ?? "No answer." }
      }
      return { answered: true, answers: (response.updatedInput as { answers?: unknown } | undefined)?.answers ?? null }
    },
  })
}

/** What the provider said, as plain text a limit parser can read: status, body and `Retry-After` of an HTTP error. */
export function rawProviderErrorText(error: unknown): string {
  const e = error as { message?: unknown; statusCode?: unknown; responseBody?: unknown; responseHeaders?: Record<string, string> } | undefined
  const retryAfter = e?.responseHeaders?.["retry-after"] ?? e?.responseHeaders?.["Retry-After"]
  return [
    typeof e?.statusCode === "number" ? `HTTP ${e.statusCode}` : "",
    typeof e?.message === "string" ? e.message : "",
    typeof e?.responseBody === "string" ? e.responseBody.slice(0, 600) : "",
    retryAfter ? `Retry-After: ${retryAfter}` : "",
  ].filter(Boolean).join(" ")
}

/** The failure the run reports: the readable provider message, tagged with its usage limit when it is one. */
export function childErrorMessage(error: unknown, apiKey?: string, now = Date.now()): string {
  return withLimitTag(compatibleError(error, apiKey), parseLimitError(rawProviderErrorText(error), { now }))
}

export async function runOpenAICompatibleChild(turn: ChildTurn): Promise<void> {
  const holder: { plugins?: PluginTools } = {}
  try { await runChild(turn, holder) } finally {
    // The child leaves nothing behind: its MCP servers close and the background shells it started are stopped.
    await holder.plugins?.close().catch(() => undefined)
    killShellsOf(`child:${turn.input.runId}`)
  }
}

async function runChild(turn: ChildTurn, holder: { plugins?: PluginTools }): Promise<void> {
  const { input } = turn
  const provider = await getOpenAICompatibleProvider(input.provider)
  const model = input.model || provider.defaultModel || provider.models[0]
  if (!model) throw new Error("The connection has no model selected.") // i18n-ignore: failure reason read by the parent agent
  // The agent kit (agent-kit/): the guard on every tool, the stricter file tools, repair and the repeat stop.
  const kit = agentKitEnabled()
  const access = workspaceAccess({
    cwd: input.cwd, mode: input.mode, noProject: false,
    privateProject: isPrivateSession(input.cwd, input.managedParent?.chatId), kit,
  })
  if (access === "none") throw new Error(`The working folder ${input.cwd} does not exist on the machine that runs Gora's backend.`) // i18n-ignore: failure reason read by the parent agent
  // What the model can do decides the way it calls tools and whether the helper is lean (the core tools and a short prompt).
  const plan = await planTurnModel({ provider, model, kit, signal: turn.signal })
  const chatOnly = kit && plan.toolMode === "none"
  const lean = kit && plan.lean && !chatOnly
  // The helper of a service job also gets the project tools its feature registered (and their guide: a chat turn gets it from the engine).
  const shellOwner = `child:${input.runId}`
  const tools: Record<string, any> = {
    ...createWorkspaceTools({ cwd: input.cwd, access, kit, shellOwner, shellRoot: input.managedParent?.chatId ?? input.runId, privateProject: isPrivateSession(input.cwd, input.managedParent?.chatId), readFilter: kit ? readFilterFor({ chatId: input.managedParent?.chatId ?? input.runId, cwd: input.cwd }) : undefined }),
    // With the kit the managed tools below bring the service-job tools too.
    ...(kit ? {} : serviceJobAcpTools(input.managedParent)),
  }
  // The same parts as the main agent's (agent-kit/toolbox.ts): skills, MCP servers (built-ins too), Gora's managed tools; no nested Task.
  let plugins: PluginTools | undefined
  if (kit && !lean && !chatOnly) {
    plugins = await loadPluginTools({ access, cwd: input.cwd, signal: turn.signal, kit, sessionName: input.runId, hubTools: !(input.managedParent && (isHubChat(input.managedParent.chatId) || isDocumentChat(input.managedParent.chatId))) })
    holder.plugins = plugins
    Object.assign(tools, plugins.tools)
    if (plugins.failedServers.length) for (const chunk of quietNoticeChunks(tm("srvMisc.mcp.notStarted", { servers: plugins.failedServers.join(", ") }))) turn.emit(chunk as UIMessageChunk)
    if (input.managedParent) Object.assign(tools, childManagedTools({ parent: input.managedParent, provider: input.provider, model, cwd: input.cwd, mode: input.mode, signal: turn.signal }))
  }
  // The agent type's own limits (tools, disallowedTools, readonly) apply to everything the child has, MCP and managed tools too.
  if (kit && input.agentName) {
    const definition = await agentDefinition(input.agentName, input.cwd).catch(() => null)
    if (definition) limitToolsToAgent(tools, definition)
  }
  // The child's own plugin hooks: PreToolUse and PostToolUse on all its tools, SubagentStop when it ends (never Stop: it is not the main agent).
  const hooks = createHookSession({
    engine: "openai-compatible", sessionId: input.runId, cwd: input.cwd, projectDir: resolveProjectPathFromWorktree(input.cwd) || input.cwd,
    enabled: access === "full", load: loadEnabledHooks, signal: turn.signal,
    report: (notice) => { for (const chunk of quietNoticeChunks(tm("srvMisc.hooks.notice", { text: notice }))) turn.emit(chunk as UIMessageChunk) },
  })
  // A child of a project task can ask the project's main agent (the QuestionBroker routes it by the root task).
  if (input.managedParent && !input.managedParent.serviceJob) { tools.ask_main = askMainTool(turn); if (kit) tools.AskUserQuestion = askUserQuestionTool(turn) }
  // A lean helper keeps the core tools; one on a model that cannot call tools gets none and reports what it can say without them.
  if (chatOnly) for (const name of Object.keys(tools)) delete tools[name]
  else if (lean) trimToolsForLean(tools)
  // The same guard as the main agent's: plan-mode rules, secrets and private projects, the dev-server cap, redaction.
  if (kit) guardTools(tools, { mode: input.mode, chatId: input.managedParent?.chatId ?? input.runId, subChatId: input.managedParent?.subChatId ?? "", cwd: input.cwd })
  wrapToolsWithHooks(tools, hooks)
  for (const tool of Object.values(tools)) {
    const execute = tool.execute
    if (!execute) continue
    // A message the main agent sent (subagent_send) is read with the result of the next tool call.
    tool.execute = async (args: any, options: any) => {
      const result = await execute(args, { ...options, abortSignal: turn.signal })
      const mail = takeChildMessages(input.runId)
      if (!mail.length) return result
      const note = describeChildMessages(mail)
      return typeof result === "string" ? `${result}\n\n${note}` : { result, messageFromMainAgent: note }
    }
  }
  // Code Mode over the helper's tools (wrapped above); not for lean, chat-only or plan helpers.
  if (!lean && !chatOnly && input.mode !== "plan") addGuardedCodeTool(tools, { mode: input.mode, chatId: input.managedParent?.chatId ?? input.runId, subChatId: input.managedParent?.subChatId ?? "", cwd: input.cwd }, turn.signal)
  let failed = false
  let lastError: unknown
  let streamError: string | undefined
  let lastText = ""
  const kitGuide = kit && !lean && !chatOnly ? await kitSystemGuides({ cwd: input.cwd, workspaceTurn: true }) : ""
  const system = lean ? `${childSystemPrompt(input.agentName, "", Boolean(tools.ask_main))}\n\n${leanSystemPrompt({ access, cwd: input.cwd, plan: input.mode === "plan" && access === "plan", delegates: false })}` : childSystemPrompt(input.agentName, [workspaceGuide(access, input.cwd, { child: true }), plugins?.guide, mcpFailureNote(plugins?.failedServers ?? []), kitGuide, await serviceJobGuide(input.managedParent, input.cwd)].filter(Boolean).join("\n\n"), Boolean(tools.ask_main))
  // The window the child's long job must fit: the server's own size, else what a turn of this endpoint may replay.
  const propsSize = kit ? await probeOpenAICompatibleContextSize(provider).catch(() => null) : null
  const window = kit && propsSize === null && !isLocalBaseUrl(provider.baseUrl) ? hostedWindow(provider.id, model, await probeModelContextSize(provider, model).catch(() => null)) : null
  const contextSize = propsSize ?? window?.size ?? null
  const reserveTokens = kit ? promptReserveTokens(system, tools) : 0
  const historyBudget = kit ? historyTokenBudget(contextSize, reserveTokens, { local: isLocalBaseUrl(provider.baseUrl), realContext: true }) : 0
  const open = (messages: any[]) => streamCompatibleTurn({
    model: turnLanguageModel(provider, model, plan, kit, {
      onQueued: (ahead) => turn.emit({ type: "message-metadata", messageMetadata: { phase: "queued", queuedAhead: ahead } } as unknown as UIMessageChunk),
      onDequeued: () => turn.emit({ type: "message-metadata", messageMetadata: { phase: "request" } } as unknown as UIMessageChunk),
    }),
    system,
    messages,
    tools,
    // The Task's effort: where the endpoint takes a level it goes into the request.
    providerOptions: compatibleReasoningOptions(provider.id, childReasoningSelection(input.effort), { baseUrl: provider.baseUrl, model }).providerOptions,
    abortSignal: turn.signal,
    originalMessages: [],
    modelId: model,
    providerId: input.provider,
    startedAt: Date.now(),
    isFailed: () => failed,
    onStreamError: () => { failed = true },
    errorText: error => { lastError = error; streamError = childErrorMessage(error, provider.apiKey); return streamError },
    onFinish: async ({ responseMessage }) => {
      lastText = (Array.isArray(responseMessage?.parts) ? responseMessage.parts : []).filter((part: any) => part?.type === "text").map((part: any) => part.text).join("")
    },
    maxSteps: CHILD_MAX_STEPS,
    kit: kit ? { maxSteps: lean ? Math.min(CHILD_MAX_STEPS, LEAN_MAX_STEPS) : CHILD_MAX_STEPS, compaction: { windowTokens: contextSize ? (plan.local ? Math.min(contextSize, historyBudget + reserveTokens + 4_096) : window?.working ?? contextSize) : historyBudget + reserveTokens + 4_096, reserveTokens, hosted: !plan.local } } : undefined,
  })
  const pump = async (reader: ReturnType<typeof open>) => {
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (turn.signal.aborted) { await settleCancelledUiStream(reader); break }
        turn.emit(normalizeAcpMcpStreamChunk(value) as UIMessageChunk)
      }
    } finally {
      try { reader.releaseLock() } catch { /* a cancelled read may still hold the lock */ }
    }
  }
  const messages: any[] = [{ role: "user", content: input.prompt }]
  await pump(open(messages))
  // SubagentStop: the child is about to end. A hook that wants its work to go on has its reason sent as the next message
  // (a second pass; the hook session caps how many times). It runs for a child the parent does not wait for too.
  while (!failed && !turn.signal.aborted) {
    const stop = await hooks.stop({ subagent: true })
    if (!stop.block) break
    messages.push({ role: "assistant", content: lastText || "(no text)" }, { role: "user", content: stop.block })
    lastText = ""
    await pump(open(messages))
  }
  if (failed && !turn.signal.aborted) {
    throw new Error(lastError ? childErrorMessage(lastError, provider.apiKey) : streamError ?? "The model request failed.") // i18n-ignore: failure reason read by the parent agent
  }
}
