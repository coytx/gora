import type { AgentProviderId } from "../../../shared/provider-policy"
import { createHash, randomUUID } from "node:crypto"
import type { ManagedSubagentSelection, LegacySubagentSnapshot } from "../../../shared/subagent-selection"
import type { ManagedSubagentSelectionInput } from "../subagents/selection"
import type { TaskToolInput } from "../agent-mcp/builtin-servers"
import type { ManagedSubagentToolContext } from "../subagents/managed-tools"
import { getRunRegistry, hashRunRequest, type RunRegistry } from "../runs/registry"
import { MAX_CHILDREN_GLOBAL, MAX_CHILDREN_PER_PARENT } from "../subagents/limits"
import { childrenOnSlot, liveChildCount, tryAcquireChildSlot, whenChildSlotFreed } from "../subagents/child-slots"
import { engineSlotCap, loadEngineHeadroom, type EngineHeadroom } from "./concurrency"
import { slotKeyOf } from "./slot-key"
import { TASK_UPDATE_PREFIX } from "./brief"
import { ChildResultCollector, formatChildResult } from "./child-result"
import { getProjectChat } from "./repository"
import { isChildRun, isDraining, isServerStopping } from "./drain"
import { hubChatOfSubChat, hubNotices } from "./hub-link"
import { isEngineAccessRefusal } from "../usage-limits/errors"
import { parentWake, withParentWake } from "../subagents/parent-wake"
import { hubOwnerWaitingSignal, hubStopSignal, isHubStopPending, SUPERSEDED_REASON } from "../subagents/hub-helpers"

/** The run registry's reason for cancelling a run that the owner's next message replaced. */
import { createHeadlessContext } from "../trpc"

type SelectionResolver = (input: ManagedSubagentSelectionInput) => Promise<ManagedSubagentSelection>
const resolveSelection: SelectionResolver = async input =>
  (await import("../subagents/selection")).resolveManagedSubagentSelection(input)
let selectionResolver = resolveSelection
/** Fake catalogue boundary for temporary-profile integration tests only. */
export function setManagedSubagentResolverForTests(resolver: SelectionResolver | null) {
  selectionResolver = resolver ?? resolveSelection
}

const childGates = new Map<string, Promise<void>>()
/** Children of a parent that wait for a place right now (not merely in line behind a call that is starting). */
const waitingChildren = new Map<string, number>()

/** A child that cannot start now and whose caller cannot wait. `startWithinChildLimitOrQueue` turns it into a queued child. */
/** A Task whose `subagent_type` names a system agent: the agent and the selection it defaults (what the Task names wins). Refused when the parent chat may not use agents. */
export async function systemAgentSelection<T extends { provider?: string; model?: string; effort?: string }>(
  type: string,
  parentChatId: string,
  named: T,
  cwd?: string,
): Promise<{ agent: import("../../../shared/gora-agents").GoraAgentView | null; explicit: T }> {
  const { resolveSubagentAgent, applyAgentDefaults } = await import("../gora-agents/delegation")
  const found = resolveSubagentAgent(type, parentChatId)
  if (!found) return { agent: null, explicit: named }
  if ("error" in found) {
    // Agents are off here, but the owner's own file/plugin agent type may carry the same name: it keeps working as before.
    const fileTypes = cwd ? await import("../subagents/agent-types").then(({ configuredAgentTypes }) => configuredAgentTypes(cwd)).catch(() => []) : []
    if (fileTypes.some((fileType: { name: string }) => fileType.name.toLowerCase() === type.trim().toLowerCase())) return { agent: null, explicit: named }
    throw new Error(found.error)
  }
  return { agent: found.agent, explicit: applyAgentDefaults(named, found.agent) }
}

export class SubagentLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SubagentLimitError"
  }
}

/** How long a waiting Task looks at the engine and server counts again when nothing was released. */
const CHILD_WAIT_RECHECK_MS = 5_000

/** Child places of an engine now: its own cap (a local server: one; a subscription engine: cut by its usage window). */
async function childEngineCap(provider: string): Promise<number> {
  const headroom = await loadEngineHeadroom([provider]).catch(() => new Map<string, EngineHeadroom>())
  return engineSlotCap(provider, MAX_CHILDREN_GLOBAL, headroom.get(provider) ?? null).cap
}

/**
 * Start a child only while the parent has fewer than `max` live children and,
 * when `options.engine` is given, while the child's engine and the server as a
 * whole have a free child place (child-slots.ts: a local model's server runs
 * one request at a time; MAX_CHILDREN_GLOBAL bounds all parents together; an
 * engine near its usage limit gets fewer). A call that may wait (Claude's
 * blocking Task) queues for a free place, first come first served; one that
 * cannot (an ACP parent gets its answer at once) is refused with what to do.
 * Checking the counts and starting happen with no await between them, so
 * parallel calls cannot overshoot a limit.
 */
export async function startWithinChildLimit<T>(
  registry: Pick<RunRegistry, "listChildren" | "whenFinished">,
  parentRunId: string,
  options: {
    max?: number
    mayWait: boolean
    signal?: AbortSignal
    assertParent: () => void
    engine?: { provider: string; key: string }
    /** The run id of what `start` returned, so the engine place is released when that child ends. */
    childId?: (started: Awaited<T>) => string | undefined
    globalMax?: number
  },
  start: () => T,
): Promise<T> {
  const max = options.max ?? MAX_CHILDREN_PER_PARENT
  const globalMax = options.globalMax ?? MAX_CHILDREN_GLOBAL
  const previous = childGates.get(parentRunId) ?? Promise.resolve()
  let release!: () => void
  const mine = new Promise<void>(resolve => { release = resolve })
  const chain = previous.then(() => mine)
  childGates.set(parentRunId, chain)
  // One abort listener for the whole wait, removed when the wait ends.
  let onAbort: (() => void) | null = null
  const aborted = new Promise<never>((_, reject) => {
    if (options.signal?.aborted) { reject(new Error("Subagent cancelled")); return }
    onAbort = () => reject(new Error("Subagent cancelled"))
    options.signal?.addEventListener("abort", onAbort, { once: true })
  })
  aborted.catch(() => {})
  try {
    await previous
    for (;;) {
      options.assertParent()
      const engineCap = options.engine ? await childEngineCap(options.engine.provider) : Number.POSITIVE_INFINITY
      options.assertParent()
      if (options.engine && engineCap === 0) {
        throw new Error(`${options.engine.provider} takes no new subagents now (usage limit reached). Choose another provider for this Task (see subagent_catalog).`)
      }
      const live = registry.listChildren(parentRunId).filter(child => child.status === "accepted" || child.status === "running")
      let why: string | null = null
      if (live.length >= max) {
        why = `this execution already runs ${live.length} children and ${max} is the most at once`
      } else if (!options.engine) {
        return start()
      } else {
        const lease = tryAcquireChildSlot(options.engine.key, engineCap, globalMax)
        if (lease) {
          let started: T
          try {
            started = start()
          } catch (error) {
            lease()
            throw error
          }
          void Promise.resolve(started).then(
            value => {
              const id = options.childId?.(value as Awaited<T>)
              if (id) registry.whenFinished(id).then(lease, lease)
              else lease()
            },
            () => lease(),
          )
          return started
        }
        why = liveChildCount() >= globalMax
          ? `${liveChildCount()} subagents already run on this server and ${globalMax} is the most at once`
          : `${options.engine.provider} already runs ${childrenOnSlot(options.engine.key)} of its ${engineCap} subagent places`
      }
      if (!options.mayWait) {
        throw new SubagentLimitError(
          `Subagent limit: ${why}. ` +
          "Wait for some to finish (subagent_status), then start this one again with the same idempotencyKey; the others keep running.",
        )
      }
      waitingChildren.set(parentRunId, (waitingChildren.get(parentRunId) ?? 0) + 1)
      try {
        await Promise.race([...live.map(child => registry.whenFinished(child.id)), whenChildSlotFreed(CHILD_WAIT_RECHECK_MS), aborted])
      } finally {
        const left = (waitingChildren.get(parentRunId) ?? 1) - 1
        if (left > 0) waitingChildren.set(parentRunId, left)
        else waitingChildren.delete(parentRunId)
      }
    }
  } finally {
    if (onAbort) options.signal?.removeEventListener("abort", onAbort)
    release()
    if (childGates.get(parentRunId) === chain) childGates.delete(parentRunId)
  }
}

/**
 * `startWithinChildLimit` for a caller that gets its answer at once (the main chat, an ACP or
 * Codex parent: {runId, status} while the child keeps running). When the child
 * does not fit now it is queued instead of refused: it starts, in order, as
 * soon as a place frees, and the caller is told so. A queued child outlives
 * its parent's normal end; only a cancelled parent drops it.
 */
export async function startWithinChildLimitOrQueue<T>(
  registry: Parameters<typeof startWithinChildLimit>[0],
  parentRunId: string,
  /**
   * `queuedSignal`: what drops a queued child, when that is not the parent's own signal. `ownerWaiting`: the owner wrote
   * to the main chat, a call that may wait stops waiting and queues the child instead.
   */
  options: Parameters<typeof startWithinChildLimit<T>>[2] & { queuedSignal?: AbortSignal; ownerWaiting?: AbortSignal },
  start: () => T,
  /** What becomes of a queued child: it started later, or it never will. */
  onQueued: { started?(value: Awaited<T>): void; failed?(error: unknown): void } = {},
): Promise<{ started: Awaited<T> } | { queued: true; reason: string }> {
  const queue = (reason: string) => {
    const signal = options.queuedSignal ?? options.signal
    const queuedOptions = { ...options, signal, mayWait: true, assertParent: () => { if (signal?.aborted) throw new Error("Subagent cancelled") } }
    void startWithinChildLimit<T>(registry, parentRunId, queuedOptions, start).then((value) => onQueued.started?.(value as Awaited<T>), (error) => {
      console.warn("[subagents] queued child did not start:", error instanceof Error ? error.message : error)
      onQueued.failed?.(error)
    })
    return { queued: true as const, reason }
  }
  // Children of this parent already wait for a place: this one takes its turn behind them, and the caller is told at once.
  if (!options.mayWait && (waitingChildren.get(parentRunId) ?? 0) > 0) return queue("other children of this execution are already waiting for a place")
  const signal = options.ownerWaiting ? AbortSignal.any([options.ownerWaiting, ...(options.signal ? [options.signal] : [])]) : options.signal
  try {
    return { started: await startWithinChildLimit<T>(registry, parentRunId, { ...options, signal }, start) as Awaited<T> }
  } catch (error) {
    if (options.mayWait && options.ownerWaiting?.aborted && !options.signal?.aborted) return queue("the owner wrote meanwhile")
    if (!(error instanceof SubagentLimitError) || options.mayWait) throw error
    return queue(error.message.replace(/^Subagent limit: /, "").replace(/\. Wait for some.*$/, ""))
  }
}

/**
 * The parent turn is ending because the owner sent a newer message to the project's main chat or to the Hub (the run
 * registry's supersede), not because they pressed stop: its children are not killed with it. Only those two chats:
 * a task's redirect continues in one session and its children belong to it. A Stop in the Hub that may still prove to
 * be «прервать и отправить» leaves them too; a real Stop stops them itself (subagents/hub-helpers.ts).
 */
export function detachesFromParent(
  registry: Pick<ReturnType<typeof getRunRegistry>, "cancelReasonOf">,
  context: Pick<ManagedSubagentToolContext, "parent">,
  isProjectChat: (chatId: string) => boolean = (chatId) => Boolean(getProjectChat(chatId)),
): boolean {
  try {
    const reason = registry.cancelReasonOf(context.parent.runId)
    if (reason !== SUPERSEDED_REASON) return reason !== null && isHubStopPending(context.parent.subChatId)
    return isProjectChat(context.parent.chatId) || Boolean(hubChatOfSubChat(context.parent.subChatId))
  } catch {
    return false
  }
}

/** The `explore` type reads files already on disk. A task that must fetch a remote repository needs a type that can run commands. */
const REMOTE_REPO_RE = /\bgit\s+clone\b|\b(?:https?:\/\/|ssh:\/\/git@|git@)(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org|sr\.ht)[/:][\w.-]+\/[\w.-]+|https?:\/\/\S+\.git\b/i

/** An instant, actionable error for an `explore` Task whose prompt names a remote repository (it cannot clone or download); null otherwise. */
export function exploreNeedsCommandsError(task: Pick<TaskToolInput, "subagent_type" | "prompt" | "description">): string | null {
  if (task.subagent_type.trim().toLowerCase() !== "explore") return null
  if (!REMOTE_REPO_RE.test(`${task.description}\n${task.prompt}`)) return null
  // i18n-ignore: text for the parent model
  return 'The "explore" subagent is read-only over files already on disk: it cannot git clone, download or run commands, so a task that names a remote repository (a GitHub URL) cannot work there. ' +
    'Nothing was started. Start this Task again with subagent_type "bash" to clone/download and inspect it with commands, or with a type that can run commands and write files (a configured agent type, or "general-purpose"); keep "explore" for code that is already in the working directory.'
}

/** What a finished child says to the Hub: how it ended and its last words. */
async function hubReportOf(record: { id: string; status: string; errorText?: string | null }, description: string | undefined, note?: string): Promise<string> {
  const title = description ?? "subagent"
  const prefix = note ? `${note} ` : ""
  if (record.status === "completed") {
    let last = ""
    try {
      const { subagentActivityRegistry } = await import("../subagents/activity-registry")
      last = subagentActivityRegistry.get(record.id)?.events.findLast((event) => event.type === "text-delta")?.text ?? ""
    } catch { /* the answer stays in subagent_status */ }
    // i18n-ignore: text for the Hub model
    return `${prefix}Subagent "${title}" (${record.id}) finished.${last.trim() ? ` Its closing words: ${last.trim().slice(-1500)}` : ""} Details: subagent_status {runId: "${record.id}"}.`
  }
  // i18n-ignore: text for the Hub model
  return `${prefix}Subagent "${title}" (${record.id}) FAILED: ${record.errorText?.trim().slice(0, 600) || record.status}. Tell the owner now and offer the next step.`
}

/**
 * Tells the Hub how a child ended (a stopped one stays silent), for what parent-wake.ts does not follow: a child of a
 * child, and a retry that could not start.
 */
async function notifyHubOfChild(context: ManagedSubagentToolContext, record: { id: string; status: string; errorText?: string | null }, description: string | undefined, note?: string): Promise<boolean> {
  if (record.status === "cancelled" || !hubChatOfSubChat(context.parent.subChatId)) return false
  const failed = record.status !== "completed"
  hubNotices.notify({
    text: await hubReportOf(record, description, note), from: description ?? "subagent", status: failed ? "failed" : "done",
    subChatId: context.parent.subChatId, dedupeKey: `subagent:${record.id}`, ...telegramOf(context),
  })
  return true
}

const ENGINE_RETRY_SUFFIX = ":engine-retry"

/**
 * A child whose engine refused the owner's account (no subscription access, not logged in) is retried once on the next
 * usable engine: the engine is marked unavailable first, so the selection moves on. Only for a Task that named no engine
 * of its own and is not itself a retry. Null: not retryable.
 */
export function engineRetryOf(task: TaskToolInput, record: { provider: string; status: string; errorText?: string | null }): { task: TaskToolInput; note: string } | null {
  if (record.status !== "failed" || !isEngineAccessRefusal(record.errorText)) return null
  if (task.provider !== undefined || task.model !== undefined || task.idempotencyKey?.endsWith(ENGINE_RETRY_SUFFIX)) return null
  const key = task.idempotencyKey ?? ""
  const reason = (record.errorText ?? "").replace(/\s+/g, " ").trim().slice(0, 160)
  return {
    task: { ...task, idempotencyKey: `${key.slice(0, 200 - ENGINE_RETRY_SUFFIX.length)}${ENGINE_RETRY_SUFFIX}` },
    // i18n-ignore: text for the parent model
    note: `${record.provider} refused access (${reason}); it is left out of automatic selection for a while and this Task was retried once on the next usable engine.`,
  }
}

async function markEngineRefused(provider: string): Promise<void> {
  try { (await import("../usage-limits/runtime")).recordEngineAccessRefusal(provider) } catch { /* the run row's own failure hook records it */ }
}

/** Whether the caller is a turn of the chat itself. A helper that starts helpers has to wait for them: nobody continues it. */
function reportsToChat(registry: Pick<RunRegistry, "get">, context: Pick<ManagedSubagentToolContext, "parent">): boolean {
  const caller = registry.get(context.parent.runId)
  return !(caller && isChildRun(caller))
}

const openChildOf = (task: TaskToolInput, context: ManagedSubagentToolContext, id: string) =>
  ({ id, chatId: context.parent.chatId, subChatId: context.parent.subChatId, description: task.description, ...telegramOf(context) })

/**
 * The Telegram chat (and topic) a turn was asked in, or that the report turn it is answers: the key is in the run's
 * client id (`tg:<chat key>:<message>`, `hub-notice:tg:<chat key>/...`). Empty for anything else.
 */
function telegramOf(context: ManagedSubagentToolContext): { telegram?: string } {
  const [, asked, reported] = /^(?:tg:(.+):\d+$|hub-notice:tg:([^/]+)\/)/.exec(getRunRegistry().get(context.parent.runId)?.clientMessageId ?? "") ?? []
  const telegram = asked ?? reported
  return telegram ? { telegram } : {}
}

/**
 * A background (wait:false) child: when it ends it is retried once on another engine if its engine refused the account,
 * and the parent hears how it ended even when its turn is over by then (parent-wake.ts: a chat through a turn of its
 * own, the Hub through its notices). It stops with a stopped parent, as a waited-for child does; a parent that was only replaced
 * by the owner's next message does not take it along.
 */
function followBackgroundChild(registry: ReturnType<typeof getRunRegistry>, task: TaskToolInput, context: ManagedSubagentToolContext, childId: string, note?: string, wasOver = false): void {
  const signal = context.signal
  if (signal) {
    const onAbort = () => {
      if (!detachesFromParent(registry, context)) registry.cancel(childId, "Parent Task cancelled")
    }
    signal.addEventListener("abort", onAbort, { once: true })
    registry.whenFinished(childId).then(() => signal.removeEventListener("abort", onAbort), () => {})
  }
  const hub = Boolean(hubChatOfSubChat(context.parent.subChatId))
  // A repeated call for a helper that was over by then is no news.
  const followed = reportsToChat(registry, context)
  if (!wasOver && followed) withParentWake((wake) => wake.follow({ ...openChildOf(task, context, childId), ...(hub && note ? { note } : {}) }))
  void registry.whenFinished(childId).then(async (record) => {
    const retry = engineRetryOf(task, record)
    if (retry) {
      // The Hub hears of a helper within a second: the refused attempt is struck before the retry, not after it.
      if (hub) withParentWake((wake) => wake.seen(context.parent.subChatId, [childId]))
      await markEngineRefused(record.provider)
      try {
        // The parent turn is usually over: the retry starts detached from it, without its abort signal.
        await runManagedSubagentToText({ ...retry.task, wait: false }, { ...context, signal: undefined }, { detached: true, retryNote: retry.note })
        // The retry is followed instead. One that could not start leaves the note of this child, so its failure is told.
        if (!hub) withParentWake((wake) => wake.seen(context.parent.subChatId, [childId]))
        return
      } catch (error) {
        await notifyHubOfChild(context, record, task.description, `${retry.note} The retry could not start: ${error instanceof Error ? error.message : String(error)}.`)
        return
      }
    }
    if (!followed && !wasOver) await notifyHubOfChild(context, record, task.description, note)
  }).catch((error) => console.warn("[subagents] background child follow-up failed:", error instanceof Error ? error.message : error))
}

/** A queued child of the Hub waits on through the owner's next message; only a Stop drops it. */
function hubQueuedSignal(registry: ReturnType<typeof getRunRegistry>, context: ManagedSubagentToolContext): AbortSignal {
  const parent = new AbortController()
  context.signal?.addEventListener("abort", () => { if (!detachesFromParent(registry, context)) parent.abort() }, { once: true })
  return AbortSignal.any([parent.signal, hubStopSignal(context.parent.subChatId)])
}

/** A child that outlived its parent turn tells the project's main agent how it ended (the parent's Task call is gone). */
function announceDetachedChild(registry: ReturnType<typeof getRunRegistry>, context: ManagedSubagentToolContext, childId: string, description: string | undefined): void {
  void registry.whenFinished(childId).then(async (record) => {
    const { projectTaskRunner } = await import("./runner")
    const how = record.status === "completed" ? "finished" : record.status === "cancelled" ? "was stopped" : "failed"
    // i18n-ignore: text for the main agent
    const text = `${TASK_UPDATE_PREFIX} [Subagent] "${description ?? "subagent"}" (${childId}) was started in a turn that the owner's next message replaced; it kept running and ${how}${record.errorText ? `: ${record.errorText}` : ""}. ` +
      "Its answer is in subagent_status {runId}; take it from there if the work still matters."
    projectTaskRunner.notifyOrchestrator(context.parent.chatId, text, { decision: true, kind: "task_update" })
  }).catch((error) => console.warn("[subagents] detached child report failed:", error instanceof Error ? error.message : error))
}

/** Replays an accepted invocation before reading mutable policy or discovery. */
export async function runManagedSubagentToText(
  task: TaskToolInput,
  context: ManagedSubagentToolContext,
  /** `detached`: the parent turn is over (an automatic retry of a background child), so its being active is not checked. `retryNote`: why this is a retry, shown on the result. */
  options: { detached?: boolean; retryNote?: string } = {},
): Promise<string> {
  const key = task.idempotencyKey
  if (!key || !key.trim() || key.length > 200) throw new Error("Task requires a non-blank idempotencyKey (1–200 characters)")
  const exploreError = exploreNeedsCommandsError(task)
  if (exploreError) throw new Error(exploreError)
  const registry = getRunRegistry()
  const assertParent = () => {
    if (options.detached) return
    if (context.signal?.aborted) throw new Error("Subagent cancelled")
    const parent = registry.get(context.parent.runId)
    if (!parent || parent.chatId !== context.parent.chatId || parent.subChatId !== context.parent.subChatId) throw new Error("Task parent execution is unavailable")
    if (!["accepted", "running"].includes(parent.status)) throw new Error("Subagent cancelled: parent execution is no longer active")
  }
  assertParent()
  const clientMessageId = `task:${createHash("sha256").update(JSON.stringify([context.parent.runId, key])).digest("hex")}`
  // `wait` only decides how this call follows the child, so a retry that
  // changes it joins the same accepted child.
  const requested = {
    subagent_type: task.subagent_type, description: task.description, prompt: task.prompt,
    provider: task.provider ?? null, model: task.model ?? null,
    ...(task.effort !== undefined ? { effort: task.effort } : {}),
    ...(task.taskKind !== undefined ? { taskKind: task.taskKind } : {}),
    ...(task.requires?.length ? { requires: task.requires } : {}),
    cwd: context.cwd, mode: context.mode ?? "agent", parentRunId: context.parent.runId,
  }
  const requestHash = hashRunRequest(requested)
  const previous = registry.findByClientMessageId(context.parent.subChatId, clientMessageId)
  if (previous && previous.requestHash !== requestHash) throw new Error(`Task ${key} was already submitted with a different payload`)
  let runId = previous?.id
  // When the default provider could not take the child, the line that says what ran instead.
  let movedNote: string | undefined = options.retryNote
  // A turn of the main chat waits for a child only as long as the owner does not write.
  const ownerWaiting = hubChatOfSubChat(context.parent.subChatId) && reportsToChat(registry, context) ? hubOwnerWaitingSignal(context.parent.runId) : undefined
  if (!runId) {
    const acceptedParent = registry.getInput(context.parent.runId)
    const legacySubagentSelection = acceptedParent?.legacySubagentSelection as LegacySubagentSnapshot | undefined
    // A system agent named as the type: its engine, model and effort are the defaults, what the Task names itself wins.
    const named = {
      ...(task.provider !== undefined ? { provider: task.provider } : {}),
      ...(task.model !== undefined ? { model: task.model } : {}),
      ...(task.effort !== undefined ? { effort: task.effort } : {}),
    }
    // A file or plugin agent type (the owner's, a project's): its model is a soft preference and its read-only flag decides the child's mode.
    const { agent: systemAgent, explicit } = await systemAgentSelection(task.subagent_type, context.parent.chatId, named, context.cwd)
    const agentTypes = await import("../subagents/agent-types")
    const definition = systemAgent ? null : await agentTypes.agentDefinition(task.subagent_type, context.cwd).catch(() => null)
    const projectId = await import("../subagents/routing-store").then(({ projectIdOfChat }) => projectIdOfChat(context.parent.chatId)).catch(() => null)
    const readonly = Boolean(systemAgent?.tools.readonly || definition?.readonly)
    // A Task of the Hub's own turn: the Mac's remembered default (the legacy snapshot, Claude/Opus unless changed) is not a choice of
    // this turn. Settings → Модели → «Новые задачи» if the owner set one, else the engine the Hub runs on; the saved subagent
    // default (policy) still outranks both, and an engine at its usage limit is replaced by the gate below with a visible note.
    const hubParent = await hubTaskParent(context)
    const selection = await selectionResolver({
      taskKind: task.taskKind,
      requires: [...(task.requires ?? []), ...(readonly && !task.requires?.includes("readonly") ? ["readonly" as const] : [])],
      subagentType: task.subagent_type,
      preferredModel: definition?.model,
      projectId,
      explicit,
      legacySnapshot: hubParent ? undefined : legacySubagentSelection,
      // A helper follows the engine, model and level its parent runs on (the task's current engine when the owner or the
      // orchestrator switched it); the saved subagent default only applies when the parent has no usable engine.
      inheritParent: !hubParent,
      parent: hubParent ?? await parentEngineOf(context, acceptedParent?.effort),
      signal: context.signal,
    })
    assertParent()
    movedNote = [options.retryNote, selection.fallbackNote, selection.effortNote].filter(Boolean).join(" ") || undefined
    const instructions = systemAgent
      ? await import("../gora-agents/prompt").then(({ buildAgentBlock }) => buildAgentBlock(systemAgent, { cwd: context.cwd })).catch(() => null)
      : definition ? agentTypes.agentBrief(definition) : null
    const { startSubagentRun } = await import("../trpc/routers/subagents")
    assertParent()
    const queuedSignal = hubChatOfSubChat(context.parent.subChatId) && reportsToChat(registry, context) ? hubQueuedSignal(registry, context) : undefined
    const placed = await startWithinChildLimitOrQueue(registry, context.parent.runId, {
      mayWait: task.wait !== false, signal: context.signal, assertParent, queuedSignal, ownerWaiting,
      engine: { provider: selection.provider, key: slotKeyOf(selection.provider) },
      childId: value => ("runId" in value ? value.runId : value.id),
    }, () => registry.findByClientMessageId(context.parent.subChatId, clientMessageId) ?? startSubagentRun({
      runId: randomUUID(), clientMessageId, requestHash, requestedSelection: requested, selection, taskKey: key,
      legacySubagentSelection,
      provider: selection.provider, model: selection.model,
      ...(selection.effort ? { effort: selection.effort } : {}),
      // A configured agent type (the owner's, a project's or a plugin's) brings its own instructions to a child of any engine.
      prompt: `You are the "${task.subagent_type}" subagent.${instructions ? `\n\n${instructions}` : ""}\n\nTask: ${task.description}\n\n${task.prompt}`,
      // A read-only agent (a system agent, the built-in explore, an owner's reviewer) runs in plan mode: it cannot change files whatever its engine.
      cwd: context.cwd, mode: readonly ? "plan" : context.mode ?? "agent", agentName: task.subagent_type,
    }, { ...context.parent, parentRunId: context.parent.runId }), {
      started: (value) => {
        withParentWake((wake) => wake.unqueued(context.parent.subChatId, clientMessageId))
        followBackgroundChild(registry, task, context, "runId" in value ? value.runId : value.id, options.retryNote)
      },
      failed: (error) => {
        if (!reportsToChat(registry, context)) return
        // Somebody stopped the parent, or the server did, with the parent, for an update or a shutdown.
        const cut = isDraining() || isServerStopping()
        withParentWake((wake) => (queuedSignal ?? context.signal)?.aborted && !cut
          ? wake.unqueued(context.parent.subChatId, clientMessageId)
          : wake.notStarted(openChildOf(task, context, clientMessageId), key, cut ? "the server was updated or restarted" : error instanceof Error ? error.message : String(error)))
      },
    })
    if ("queued" in placed) {
      if (reportsToChat(registry, context)) withParentWake((wake) => wake.queued(openChildOf(task, context, clientMessageId), key))
      return JSON.stringify({
        status: "queued", idempotencyKey: key,
        reason: placed.reason,
        ...(movedNote ? { note: movedNote } : {}),
        hint: "No place is free now, so this child is queued and starts by itself, in order, when one frees. Do not resubmit it. It appears in subagent_status once it starts.",
      })
    }
    const started = placed.started
    runId = "runId" in started ? started.runId : started.id
  }
  if (task.wait === false) {
    // A background child outlives this call and its parent's normal end.
    const childId = runId
    followBackgroundChild(registry, task, context, childId, options.retryNote, Boolean(previous && previous.status !== "accepted" && previous.status !== "running"))
    const comesBack = reportsToChat(registry, context) && await parentWake().then((wake) => wake.handles(context.parent.chatId, context.parent.subChatId), () => false)
    // i18n-ignore: text for the parent model
    const hint = comesBack
      ? "It works in the background. If your turn is over when it ends, this chat gets a turn with its result: end your turn when there is nothing else to do, do not wait in a loop. subagent_status shows how it is doing."
      : "poll subagent_status"
    return JSON.stringify({ runId: childId, status: "running", hint, ...(movedNote ? { note: movedNote } : {}) })
  }
  return new Promise<string>((resolve, reject) => {
    const collected = new ChildResultCollector()
    let settled = false
    let attachment: { detach(): void } | undefined
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      context.signal?.removeEventListener("abort", onAbort)
      ownerWaiting?.removeEventListener("abort", onOwner)
      attachment?.detach()
      const text = formatChildResult(collected, runId!)
      if (error) reject(error); else resolve(movedNote ? `[${movedNote}]\n\n${text}` : text)
    }
    const onAbort = () => {
      // The owner's next message replaced the parent's turn: the child goes on and reports to the main agent when it ends.
      if (detachesFromParent(registry, context)) {
        if (hubChatOfSubChat(context.parent.subChatId)) {
          if (reportsToChat(registry, context)) withParentWake((wake) => wake.follow(openChildOf(task, context, runId!)))
        } else {
          withParentWake((wake) => wake.seen(context.parent.subChatId, [runId!]))
          announceDetachedChild(registry, context, runId!, task.description)
        }
      } else registry.cancel(runId!, "Parent Task cancelled")
      finish(new Error("Subagent cancelled"))
    }
    // The owner wrote: the child goes on in the background and reports like one started there, so the turn can end.
    const onOwner = () => {
      if (settled) return
      settled = true
      context.signal?.removeEventListener("abort", onAbort)
      attachment?.detach()
      followBackgroundChild(registry, task, context, runId!, options.retryNote)
      // i18n-ignore: text for the parent model
      const hint = "The owner wrote meanwhile: this child goes on in the background and its report will come separately, as a turn of its own. Do not wait for it: end your turn now."
      resolve(JSON.stringify({ runId, status: "running", hint, ...(movedNote ? { note: movedNote } : {}) }))
    }
    if (context.signal?.aborted) { onAbort(); return }
    context.signal?.addEventListener("abort", onAbort, { once: true })
    try {
      attachment = registry.attach(runId!, 0, {
        next: event => {
          if (event.type === "event") collected.push(event.event as { type?: string; delta?: string })
        },
        complete: () => {
          const record = registry.get(runId!)
          const retry = record && !settled ? engineRetryOf(task, record) : null
          // This call brings the answer of a child that may have been started in the background.
          if (!settled && reportsToChat(registry, context)) withParentWake((wake) => wake.seen(context.parent.subChatId, [runId!]))
          if (record && retry) {
            // The engine refused the account: it is marked unavailable and the same Task runs once on the next usable engine.
            settled = true
            context.signal?.removeEventListener("abort", onAbort)
            ownerWaiting?.removeEventListener("abort", onOwner)
            attachment?.detach()
            void markEngineRefused(record.provider)
              .then(() => runManagedSubagentToText(retry.task, context, { ...options, retryNote: retry.note }))
              .then(resolve, (error) => reject(new Error(`${retry.note} The retry failed too: ${error instanceof Error ? error.message : String(error)}`)))
            return
          }
          finish(record?.status === "completed" ? undefined : new Error(record?.errorText || `Subagent ${record?.status ?? "failed"}`))
        },
      })
      if (settled) attachment.detach()
      else if (ownerWaiting?.aborted) onOwner()
      else ownerWaiting?.addEventListener("abort", onOwner, { once: true })
    } catch (error) { finish(error instanceof Error ? error : new Error(String(error))) }
  })
}

/**
 * Run a subagent on any provider through the shared subagents orchestrator
 * (so it shows up in the subagent activity registry) and return its final
 * text. Used by the `Task` tool for cross-provider fan-out.
 *
 * With `parent` (the chat turn whose Task tool is spawning the subagent) the
 * attempt is a durable child run recorded under that turn (S12 lineage:
 * `runs.parent_run_id`); the bridge owns it, so aborting `signal` cancels it.
 */
export async function runSubagentToText(input: {
  provider: AgentProviderId
  model?: string
  prompt: string
  cwd: string
  agentName?: string
  mode?: "plan" | "agent"
  signal?: AbortSignal
  parent?: { runId: string; subChatId: string; chatId: string }
}): Promise<string> {
  const { subagentsRouter } = await import("../trpc/routers/subagents")
  const observable = (await subagentsRouter
    .createCaller(createHeadlessContext("subagent-bridge"))
    .run({
      runId: crypto.randomUUID(),
      provider: input.provider,
      ...(input.model ? { model: input.model } : {}),
      prompt: input.prompt,
      cwd: input.cwd,
      ...(input.agentName ? { agentName: input.agentName } : {}),
      mode: input.mode ?? "agent",
      ...(input.parent
        ? {
            subChatId: input.parent.subChatId,
            chatId: input.parent.chatId,
            parentRunId: input.parent.runId,
          }
        : {}),
    })) as unknown as {
    subscribe(observer: {
      next(chunk: any): void
      error(error: unknown): void
      complete(): void
    }): { unsubscribe(): void }
  }

  return new Promise<string>((resolve, reject) => {
    let text = ""
    let errorMessage: string | null = null
    const subscription = observable.subscribe({
      next: (chunk) => {
        if (chunk?.type === "text-delta" && typeof chunk.text === "string") text += chunk.text
        if (chunk?.type === "error") errorMessage = String(chunk.message ?? "Subagent failed")
      },
      error: (error) => reject(error instanceof Error ? error : new Error(String(error))),
      complete: () => {
        input.signal?.removeEventListener("abort", onAbort)
        if (errorMessage && !text) reject(new Error(errorMessage))
        else resolve(text)
      },
    })
    const onAbort = () => {
      subscription.unsubscribe()
      reject(new Error("Subagent cancelled"))
    }
    if (input.signal?.aborted) onAbort()
    else input.signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * The engine the parent of a Task runs on now: the task row's own engine when the parent is a project task (the owner or the
 * orchestrator can have switched it since the run started: helpers spawned after that follow it), else the run's own.
 */
export async function parentEngineOf(context: { parent: { chatId: string }; provider: string; model?: string | null }, runEffort?: unknown): Promise<{ provider: string; model?: string; effort?: string }> {
  const effortOf = (value: unknown) => (typeof value === "string" && value.trim() ? { effort: value.trim() } : {})
  try {
    const [{ eq }, db] = await Promise.all([import("drizzle-orm"), import("../db")])
    const row = db.getDatabase().select({ provider: db.projectTasks.provider, model: db.projectTasks.model, effort: db.projectTasks.effort })
      .from(db.projectTasks).where(eq(db.projectTasks.taskChatId, context.parent.chatId)).get()
    // The row's level when it has one; else the run's own, but only while the row's engine is the one that run is on.
    if (row?.provider) return { provider: row.provider, ...(row.model ? { model: row.model } : {}), ...(effortOf(row.effort).effort ? effortOf(row.effort) : row.provider === context.provider ? effortOf(runEffort) : {}) }
  } catch { /* not a task chat, or no database: the run's own engine */ }
  return { provider: context.provider, ...(context.model ? { model: context.model } : {}), ...effortOf(runEffort) }
}

/** The engine a Task started from the Hub's turn inherits (null: not a Hub turn, the usual order applies). */
export async function hubTaskParent(context: { parent: { chatId: string }; provider: string; model?: string | null }): Promise<{ provider: string; model?: string } | null> {
  try {
    const { isHubChat } = await import("../life/mcp-server")
    if (!isHubChat(context.parent.chatId)) return null
    const { readModelsConfig, resolvePurpose } = await import("../models/config")
    if (readModelsConfig().purposes.tasks) {
      const configured = await resolvePurpose("tasks")
      if (configured) return { provider: configured.provider, ...(configured.modelId ? { model: configured.modelId } : {}) }
    }
  } catch { /* the parent's own engine is the fallback */ }
  return { provider: context.provider, ...(context.model ? { model: context.model } : {}) }
}
