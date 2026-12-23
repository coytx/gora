/**
 * The parts of the agent connection a chat turn needs and
 * @mcpc-tech/acp-ai-provider (0.3.3) keeps to itself:
 *
 *  - permission requests. The library answers each with its first option. An
 *    agent also sends its questions to the owner this way (traced on Kimi
 *    2.5.2: AskUserQuestion and plan approval arrive as
 *    `session/request_permission` whose options are the answers), so every
 *    question was answered at once with the first answer. Ordinary tool
 *    permissions stay approved; a question goes to the owner through the same
 *    flow Claude's AskUserQuestion uses and waits for the real answer;
 *  - `session/cancel`. The library ignores the AbortSignal, so the agent kept
 *    working on a cancelled turn until its process was killed;
 *  - a failed tool's output. The library hands the AI SDK an Error, and the SDK
 *    serialises the error of a provider-executed tool with JSON.stringify:
 *    every failed tool of an ACP agent read "{}". The agent's own words are in
 *    the raw session update.
 *
 *  - updates outside a prompt. After a prompt the library's update handler
 *    still points at the finished stream, so what an agent reports on its own
 *    (Kimi starts a turn when a background job finishes, edits files, commits
 *    and writes a report) went nowhere: the owner never saw it. The updates are
 *    kept here until a run of the sub-chat takes them (`takeAgentTurn`).
 *
 * The client lives as long as the agent process, so the handlers are installed
 * once per provider and point at the turn that is running.
 */
import { acpToolDenyReason } from "../../secrets/acp-guard"
import type { AcpHookGate } from "../../gora-plugins/hooks/session"
import type { ACPProvider } from "@mcpc-tech/acp-ai-provider"
import type { UIMessageChunk } from "../../claude/types"
import { tm } from "../../i18n"
import { askOwnerQuestion, clearPendingApprovals } from "../claude/approvals"
import { decideToolPermission, type AcpPermissionPolicy } from "./permissions"
import { getAskUserWait } from "../../runs/ask-user-wait"
import { mergeAcpToolMeta, type AcpToolMeta } from "../../../../shared/acp-tool-unwrap"

export interface PermissionOption { optionId: string; name?: string; kind?: string }
export interface PermissionRequest {
  options?: PermissionOption[]
  toolCall?: { toolCallId?: string; title?: string | null; kind?: string | null; content?: unknown[] | null }
}
export type PermissionOutcome = { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }

/** The question format of the `ask-user-question` stream part (what the renderer shows and answers). */
export interface OwnerQuestion {
  question: string
  header: string
  options: Array<{ label: string; description: string }>
  multiSelect: boolean
}

export interface OwnerChoice {
  question: OwnerQuestion
  /** Answer label → the option the agent offered under that name; empty when the answers cannot be told apart. */
  optionIds: Map<string, string>
  /** The agent's own "skip" option, when it offers exactly one way to decline. */
  declineOptionId?: string
}

const CANCELLED: PermissionOutcome = { outcome: { outcome: "cancelled" } }
const selected = (optionId: string): PermissionOutcome => ({ outcome: { outcome: "selected", optionId } })

const isDecline = (option: PermissionOption) => (option.kind ?? "").startsWith("reject")
const OWNER_TOOL = /^(ask[\s_-]?user[\s_-]?question|exit[\s_-]?plan[\s_-]?mode)$/i

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ""
  return content
    .map((block) => (block as { content?: { type?: unknown; text?: unknown } } | null)?.content)
    .filter((inner): inner is { type: "text"; text: string } => inner?.type === "text" && typeof inner.text === "string" && inner.text.trim().length > 0)
    .map((inner) => inner.text.trim())
    .join("\n\n")
}

/**
 * A request that asks the owner to choose rather than to allow a tool, as the
 * question to show; null for an ordinary permission. A tool permission offers
 * one way to allow once and one to reject once (plus "always" variants: Qwen
 * offers two for an MCP tool); a question offers several answers of the same
 * one-time kind (Kimi: every answer is `allow_once`; its plan approval has two
 * `reject_once`). The question and plan tools are also known by name.
 * `toolInput` is the tool call's own arguments when the agent reported them:
 * the header and the option descriptions the permission request does not carry.
 */
export function ownerChoiceOf(request: PermissionRequest, toolInput?: unknown): OwnerChoice | null {
  const options = (request.options ?? []).filter((option) => typeof option?.optionId === "string")
  const offered = (kind: string) => options.filter((option) => option.kind === kind).length
  const title = (request.toolCall?.title ?? "").trim()
  if (offered("allow_once") < 2 && offered("reject_once") < 2 && !OWNER_TOOL.test(title)) return null

  const declines = options.filter(isDecline)
  // One way to decline next to the answers is the dialog's own Skip, not an answer.
  const decline = declines.length === 1 && options.length > 1 ? declines[0] : undefined
  const answers = options.filter((option) => option !== decline)
  const text = contentText(request.toolCall?.content) || title
  const asked = ((toolInput as { questions?: unknown } | null)?.questions as Array<Record<string, any>> | undefined)
  const source = Array.isArray(asked) ? asked.find((entry) => entry?.question === text) ?? (asked.length === 1 ? asked[0] : undefined) : undefined
  const described: Array<Record<string, any>> = Array.isArray(source?.options) ? source.options : []

  const optionIds = new Map<string, string>()
  for (const option of answers) optionIds.set((option.name ?? "").trim() || option.optionId, option.optionId)
  // Two answers under one name cannot be told apart by the owner's answer: no answers, the agent is told to ask in text.
  if (optionIds.size !== answers.length) optionIds.clear()
  return {
    question: {
      question: text,
      header: typeof source?.header === "string" ? source.header : "",
      options: [...optionIds.keys()].map((label) => {
        const description = described.find((entry) => entry?.label === label)?.description
        return { label, description: typeof description === "string" ? description : "" }
      }),
      // One permission request selects one option: the agent cannot take several.
      multiSelect: false,
    },
    optionIds,
    ...(decline ? { declineOptionId: decline.optionId } : {}),
  }
}

/** The approval the library gave every request: the first option that allows (its first option otherwise). */
export function approvePermission(request: PermissionRequest): PermissionOutcome {
  const options = request.options ?? []
  return selected((options.find((option) => (option.kind ?? "").startsWith("allow")) ?? options[0])?.optionId || "allow")
}

interface TurnBinding {
  subChatId: string
  emit: (chunk: UIMessageChunk) => unknown
  cancelled: boolean
  /** The owner's plugin hooks for this turn: PreToolUse at permission requests, observers on the tool calls the agent reports. */
  hooks?: AcpHookGate
  /** Stop the turn in the agent (`session/cancel`); set by `bindAcpTurnClient`. */
  stop?: () => void
  /** A subagent child's binding: its questions go to the project's main agent (never the blocked parent) and it is never stopped for an unanswered one. */
  child?: { runId: string }
}

export type AgentUpdate = { sessionId?: string; update: Record<string, any> }

/** Updates an agent sends outside a prompt, kept at most this many. */
const MAX_UNSOLICITED_UPDATES = 2_000

/** What shows in the chat: text, thinking, and tool calls (not usage or command lists). */
function isVisibleUpdate(update: Record<string, any> | undefined): boolean {
  const kind = update?.sessionUpdate
  return kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "tool_call"
}

interface ClientState {
  turn: TurnBinding | null
  /** The permission policy of the turn or child this agent runs (permissions.ts); outlives `release`, so a child keeps its plan mode. */
  policy: AcpPermissionPolicy | null
  /** Set while a run of the sub-chat follows a turn the agent started itself: every update goes there. */
  feed: ((notification: AgentUpdate) => void) | null
  /** Asked once when the agent starts reporting outside a prompt; null: nobody takes such turns (children). */
  onUnsolicited: (() => boolean | Promise<boolean>) | null
  unsolicited: AgentUpdate[]
  unsolicitedNotified: boolean
  /** Arguments of the tool calls the agent announced (newest last), by toolCallId. */
  toolInputs: Map<string, unknown>
  /** What the agent reported for its failed tool calls (output, exit status), by toolCallId. */
  toolFailures: Map<string, string>
  /** The output of the commands the agent ran, streamed as chunks, by toolCallId. */
  commandOutputs: Map<string, CommandOutput>
  /** What the library drops of a tool call: its kind, locations and file diffs (acp-tool-unwrap.ts), by toolCallId. */
  toolMeta: Map<string, AcpToolMeta>
}

const MAX_TOOL_CALLS = 256

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_TOOL_CALLS) map.delete(map.keys().next().value as string)
}

/** The tool kind of a permission request. Kimi 2.5.2 sends none there, only the tool's name as the title. */
function permissionKind(state: ClientState, request: PermissionRequest): string | undefined {
  const call = request.toolCall as { toolCallId?: string; kind?: string; title?: string } | undefined
  if (call?.kind) return call.kind
  const announced = call?.toolCallId ? state.toolMeta?.get(call.toolCallId)?.kind : undefined
  if (announced) return announced
  const title = (call?.title ?? "").trim()
  return /^(bash|terminal)$/i.test(title) ? "execute" : /^(write|edit)$/i.test(title) ? "edit" : undefined
}

export async function answerPermission(state: ClientState, request: PermissionRequest): Promise<PermissionOutcome> {
  const toolCallId = request.toolCall?.toolCallId
  // The permission request's own rawInput is the input of the call it is about; the stored one (from an earlier update) is the fallback.
  // One input, used by the owner-choice reader, the secret guard and the plugin hooks alike.
  const own = (request.toolCall as { rawInput?: unknown } | undefined)?.rawInput
  const toolInput = own && typeof own === "object" ? own : toolCallId ? state.toolInputs.get(toolCallId) : undefined
  const choice = ownerChoiceOf(request, toolInput)
  if (!choice) {
    // The mode's policy first: plan mode refuses the tools that change files (and commands when the agent has no read-only mode).
    const policy = decideToolPermission(state.policy, permissionKind(state, request))
    if (!policy.allow) {
      const reject = (request.options ?? []).find(isDecline)
      return reject ? selected(reject.optionId) : CANCELLED
    }
    // Ordinary tool permissions stay approved, except the ones that would read a secret (secrets/guard.ts).
    // A child's ordinary tool permissions stay approved as before (the guards below are a chat turn's).
    const turnForGuard = state.turn && !state.turn.child ? state.turn : null
    if (turnForGuard) {
      const denied = acpToolDenyReason(turnForGuard.subChatId, toolInput, request.toolCall?.title)
      if (denied) {
        const reject = (request.options ?? []).find(isDecline)
        return reject ? selected(reject.optionId) : CANCELLED
      }
    }
    // A plugin's PreToolUse hook gets to refuse a tool the agent asks permission for: the one point where Gora is in the path
    // of a tool an ACP agent runs itself. (A tool run without asking cannot be refused before it runs.)
    if (turnForGuard?.hooks) {
      const reason = await turnForGuard.hooks.askPermission({ title: request.toolCall?.title ?? undefined, kind: (request.toolCall as { kind?: string } | undefined)?.kind, rawInput: toolInput, toolCallId })
      if (reason) {
        const reject = (request.options ?? []).find(isDecline)
        return reject ? selected(reject.optionId) : CANCELLED
      }
    }
    return approvePermission(request)
  }
  const turn = state.turn
  // Nobody to ask (no running turn), or nothing to choose from: the agent is told so and asks in plain text.
  // An option is never picked for the owner.
  if (!turn || turn.cancelled || choice.optionIds.size === 0) return CANCELLED

  const toolUseId = toolCallId || crypto.randomUUID()
  const decision = await askOwnerQuestion({
    subChatId: turn.subChatId, toolUseId, questions: [choice.question], emit: turn.emit,
    source: turn.child ? "child" : "acp_permission", runId: turn.child?.runId ?? null, applyDefault: false,
  })
  // The agent forwards the first question of a multi-question call only; say so in the transcript.
  const asked = (toolCallId ? (state.toolInputs.get(toolCallId) as { questions?: unknown } | undefined)?.questions : undefined)
  const dropped = Array.isArray(asked) && asked.length > 1 ? asked.length : 0
  const note = dropped ? tm("srvMisc.acp.questionsDropped", { count: dropped }) : ""
  const report = (result: unknown) => turn.emit({ type: "ask-user-question-result", toolUseId, result } as unknown as UIMessageChunk)
  if (turn.cancelled) return CANCELLED
  if (decision.expired && !turn.child && (getAskUserWait().onTimeout === "stop" || (decision as { forceStop?: boolean }).forceStop)) {
    // The setting says the turn ends with the question left open: not a decline the agent may go on from.
    report(decision.message || "Timed out")
    turn.stop?.()
    return CANCELLED
  }
  // The question went to the owner as a card (project main chat): the agent is not told it was declined, and no option is picked for the owner.
  if ((decision as { detached?: boolean }).detached) {
    report(decision.message || "")
    return CANCELLED
  }
  if (!decision.approved) {
    report(note ? `${decision.message || "Skipped"}\n${note}` : decision.message || "Skipped")
    return choice.declineOptionId ? selected(choice.declineOptionId) : CANCELLED
  }
  const answers = ((decision.updatedInput as { answers?: unknown } | null)?.answers ?? {}) as Record<string, unknown>
  report(note ? { answers, note } : { answers })
  const answer = answers[choice.question.question]
  const optionId = typeof answer === "string" ? choice.optionIds.get(answer.trim()) : undefined
  // An answer in the owner's own words is not one of the agent's options: nothing is selected for them.
  return optionId ? selected(optionId) : CANCELLED
}

/** The text of a failed tool call as the agent reported it: its output string, else its content blocks. */
function failureText(update: { rawOutput?: unknown; content?: unknown }): string {
  if (typeof update.rawOutput === "string" && update.rawOutput.trim()) return update.rawOutput.trim()
  const raw = update.rawOutput as { stdout?: unknown; stderr?: unknown } | null | undefined
  if (raw && typeof raw === "object" && typeof raw.stdout === "string" && raw.stdout.trim()) return raw.stdout.trim()
  const text = contentText(update.content)
  if (text) return text
  return update.rawOutput && typeof update.rawOutput === "object" ? JSON.stringify(update.rawOutput) : ""
}

/** The output of a command the agent ran, collected from the chunks it streamed. */
export interface CommandOutput {
  text: string
  truncated: boolean
  exitCode?: number
}

/** More output than this is not kept (the chat shows it in a scroll area; a build log can be megabytes). */
const MAX_COMMAND_OUTPUT = 200_000

/**
 * Add what a `tool_call` / `tool_call_update` carries of a command's output to what the call has so far.
 * The ACP library keeps `_meta` to itself and takes only `rawOutput` (or `content`) as the tool's result: a
 * command that streams its output (`_meta.terminal_output_delta` / `terminal_output`, codex-acp) and ends with
 * `{ exit_code }` or nothing would be saved without any output. Undefined: this update carries none.
 */
export function collectCommandOutput(acc: CommandOutput | undefined, update: Record<string, any> | undefined): CommandOutput | undefined {
  const meta = update?._meta
  if (!meta || typeof meta !== "object") return acc
  const chunk = meta.terminal_output_delta?.data ?? meta.terminal_output?.data
  const exitCode = meta.terminal_exit?.exit_code
  if (typeof chunk !== "string" && typeof exitCode !== "number") return acc
  const next: CommandOutput = acc ?? { text: "", truncated: false }
  if (typeof chunk === "string" && chunk.length > 0) {
    const room = MAX_COMMAND_OUTPUT - next.text.length
    if (room > 0) next.text += chunk.length > room ? chunk.slice(0, room) : chunk
    if (chunk.length > room) next.truncated = true
  }
  if (typeof exitCode === "number") next.exitCode = exitCode
  return next
}

/**
 * A finished tool call whose result carries the command's output: `rawOutput` becomes `{ stdout, exit_code }` when
 * the agent sent the output only as chunks. A result the agent did put in `rawOutput` (a string, an object with
 * its own stdout, content blocks) is left as it is.
 */
export function withCommandOutput<U extends Record<string, any>>(update: U, output: CommandOutput | undefined): U {
  if (!output || (update.status !== "completed" && update.status !== "failed")) return update
  if (!output.text && output.exitCode === undefined) return update
  const raw = update.rawOutput
  if (typeof raw === "string" && raw.trim()) return update
  if (Array.isArray(raw) && raw.length > 0) return update
  if (raw && typeof raw === "object" && !Array.isArray(raw) && (typeof (raw as any).stdout === "string" || typeof (raw as any).output === "string")) return update
  const exitCode = output.exitCode ?? (raw && typeof raw === "object" ? (raw as any).exit_code : undefined)
  return {
    ...update,
    rawOutput: {
      ...(output.text ? { stdout: output.truncated ? `${output.text}\n…` : output.text } : {}),
      ...(typeof exitCode === "number" ? { exit_code: exitCode } : {}),
    },
  }
}

/** An error text that says nothing: empty, or the "{}" a serialised Error turns into. */
const saysNothing = (errorText: unknown) => typeof errorText !== "string" || !errorText.trim() || errorText.trim() === "{}"

type LibraryClient = {
  setPermissionRequestHandler?: (handler: (request: PermissionRequest) => Promise<PermissionOutcome>) => void
  sessionUpdate?: (params: { update?: Record<string, unknown> }) => unknown
}
type LibraryModel = {
  client?: LibraryClient | null
  connection?: { cancel?: (params: { sessionId: string }) => Promise<unknown> } | null
}

const clients = new WeakMap<object, ClientState>()

function install(model: LibraryModel): ClientState | null {
  const client = model.client
  if (!client || typeof client.setPermissionRequestHandler !== "function") return null
  const existing = clients.get(client)
  if (existing) return existing
  const state: ClientState = { turn: null, policy: null, feed: null, onUnsolicited: null, unsolicited: [], unsolicitedNotified: false, toolInputs: new Map(), toolFailures: new Map(), commandOutputs: new Map(), toolMeta: new Map() }
  clients.set(client, state)
  client.setPermissionRequestHandler((request) => answerPermission(state, request))
  if (typeof client.sessionUpdate === "function") {
    const forward = client.sessionUpdate.bind(client)
    client.sessionUpdate = (incoming) => {
      let params = incoming
      let update = params?.update
      const toolCallId = update?.toolCallId
      if ((update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update") && typeof toolCallId === "string") {
        // The output of a command comes as chunks the library does not read: collect it and hand it over as the result.
        const before = state.commandOutputs.get(toolCallId)
        const collected = collectCommandOutput(before, update)
        if (collected && !before) remember(state.commandOutputs, toolCallId, collected)
        if (collected) {
          const enriched = withCommandOutput(update, collected)
          if (enriched !== update) {
            update = enriched
            params = { ...params, update: enriched }
          }
        }
        remember(state.toolMeta, toolCallId, mergeAcpToolMeta(state.toolMeta.get(toolCallId), update))
        if (update.rawInput && typeof update.rawInput === "object") remember(state.toolInputs, toolCallId, update.rawInput)
        state.turn?.hooks?.observe(update)
        if (update.status === "failed") remember(state.toolFailures, toolCallId, failureText(update))
      }
      if (state.feed) {
        state.feed(params as AgentUpdate)
        return Promise.resolve()
      }
      if (!state.turn && state.onUnsolicited) {
        // No prompt is running: the library's handler would drop it into a closed stream.
        // A tool call's progress belongs to a burst that is already waiting: without it a call that finished
        // while the burst waits would stay open for ever when the turn is replayed.
        if (isVisibleUpdate(update) || (update?.sessionUpdate === "tool_call_update" && state.unsolicited.length > 0)) {
          state.unsolicited.push(params as AgentUpdate)
          if (state.unsolicited.length > MAX_UNSOLICITED_UPDATES) state.unsolicited.shift()
          if (!state.unsolicitedNotified) {
            state.unsolicitedNotified = true
            const notify = state.onUnsolicited
            // Not taken up (a run is active, the start failed): what came in belongs to no turn.
            void Promise.resolve().then(notify).catch(() => false).then((started) => {
              if (started === true) return
              state.unsolicited = []
              state.unsolicitedNotified = false
            })
          }
        }
        return Promise.resolve()
      }
      return forward(params)
    }
  }
  return state
}

export interface AcpTurnClient {
  /**
   * The error text of a failed tool call: `errorText` when it says something,
   * else what the agent reported for the call (its output, the exit status),
   * else a plain "the tool failed".
   */
  toolFailure(toolCallId: unknown, errorText: unknown): string
  /** The kind, locations and file diffs the agent reported for a tool call: the library keeps none of them. */
  toolMeta?(toolCallId: string): AcpToolMeta | undefined
  /**
   * Stop the running turn in the agent: the open questions are answered
   * `cancelled` (the protocol requires it) and `session/cancel` is sent. The
   * agent then reports what it has and answers the prompt, which ends the stream.
   */
  cancel(): void
  /**
   * The turn is one the agent started itself: hand it what the agent reported
   * so far, then everything it reports, in order. The returned function stops
   * the delivery. Only for a client bound with `adopt`.
   */
  takeAgentTurn(onUpdate: (notification: AgentUpdate) => void): () => void
  /** The permission policy for what this agent does from now on (a turn's mode); null lifts it. */
  setPolicy(policy: AcpPermissionPolicy | null): void
  /** The turn is over: later requests of this agent have nobody to ask. */
  release(): void
}

/**
 * Ask `callback` (once per burst) when the provider's agent starts reporting
 * outside a prompt; it answers true when a run takes the turn up (`takeAgentTurn`),
 * else the updates are dropped. Call after the session exists; null stops it.
 * A prompt of the sub-chat discards what is waiting.
 */
export function onUnsolicitedAgentTurn(provider: ACPProvider, callback: (() => boolean | Promise<boolean>) | null): void {
  const model = (provider as unknown as { model?: LibraryModel | null }).model ?? null
  const state = model ? install(model) : null
  if (!state) return
  state.onUnsolicited = callback
  if (!callback) { state.unsolicited = []; state.unsolicitedNotified = false }
}

/** Whether the agent reported something outside a prompt that no run has taken yet. */
export function hasUnsolicitedAgentUpdates(provider: ACPProvider): boolean {
  const model = (provider as unknown as { model?: LibraryModel | null }).model ?? null
  const state = model?.client ? clients.get(model.client) : undefined
  return !!state && state.unsolicited.length > 0
}

/**
 * Point the provider's agent connection at this turn. Call after the session exists (`initSession`).
 * `adopt`: the turn is one the agent started itself (no prompt); what it reported so far is kept.
 */
export function bindAcpTurnClient(provider: ACPProvider, turn: { subChatId: string; emit: (chunk: UIMessageChunk) => unknown; hooks?: AcpHookGate; child?: { runId: string } }, options: { adopt?: boolean } = {}): AcpTurnClient {
  const model = (provider as unknown as { model?: LibraryModel | null }).model ?? null
  const state = model ? install(model) : null
  const binding: TurnBinding = { ...turn, cancelled: false, stop: () => handle.cancel() }
  if (state) {
    state.turn = binding
    if (!options.adopt) {
      state.toolInputs.clear()
      state.toolFailures.clear()
      state.commandOutputs.clear()
      state.toolMeta.clear()
      // A prompt takes the agent's reports itself: what came in between belongs to no turn.
      state.unsolicited = []
      state.unsolicitedNotified = false
    }
  }
  const connection = model?.connection
  let ownFeed: ((notification: AgentUpdate) => void) | null = null
  const handle: AcpTurnClient = {
    toolFailure(toolCallId, errorText) {
      if (!saysNothing(errorText)) return errorText as string
      const reported = typeof toolCallId === "string" ? state?.toolFailures.get(toolCallId) : undefined
      return reported || tm("srvMisc.acp.toolFailed")
    },
    toolMeta(toolCallId) {
      return state?.toolMeta.get(toolCallId)
    },
    cancel() {
      binding.cancelled = true
      clearPendingApprovals("Turn cancelled", turn.subChatId)
      const sessionId = provider.getSessionId()
      if (!sessionId || typeof connection?.cancel !== "function") return
      void Promise.resolve().then(() => connection.cancel!({ sessionId })).catch(() => { /* the agent is gone */ })
    },
    takeAgentTurn(onUpdate) {
      if (!state) return () => undefined
      const backlog = state.unsolicited
      state.unsolicited = []
      state.feed = onUpdate
      ownFeed = onUpdate
      for (const notification of backlog) onUpdate(notification)
      return () => {
        if (state.feed === onUpdate) state.feed = null
        state.unsolicitedNotified = false
      }
    },
    setPolicy(policy) {
      if (state) state.policy = policy
    },
    release() {
      if (state?.turn === binding) state.turn = null
      if (state && ownFeed && state.feed === ownFeed) state.feed = null
    },
  }
  return handle
}
