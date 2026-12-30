import { eq } from "drizzle-orm"
import { chats, getDatabase, projectTasks, subChats } from "../db"
import * as kv from "../db/kv"
import { HUB_DELEGATION_PREFIX, HUB_NOTICE_PREFIX, type AgentOriginStatus } from "../../../shared/agent-origin"

/**
 * The link between the Hub (the owner's main chat, also on Telegram) and the projects it hands work to.
 *
 *  - `delegate`: the Hub gives the owner's request to a project's main agent (its orchestrator chat) as a turn of that chat.
 *    The text is marked as the Hub's, on the owner's behalf; the main agent's closing answer of that turn comes back to the Hub.
 *  - Updates of a task the Hub created (done, failed, needs input, stalled) go to the Hub chat, not to the project's main chat,
 *    which did not create the task and cannot tell the owner anything.
 *
 * What goes back to the Hub (also how its own helpers ended, subagents/parent-wake.ts) waits in a small durable queue
 * until the Hub is idle, then arrives as one Hub turn (the Hub tells the owner once; that reply is what the Telegram
 * mirror shows). It leaves the queue when that turn is over: one cut before the Hub said a word is told again, and one
 * whose turn failed (a usage limit) is owed until a turn succeeds: after the next turn that does, else with growing pauses.
 */
export { HUB_DELEGATION_PREFIX, HUB_NOTICE_PREFIX }

/** The inbox kind of a message the Hub handed to a project's main agent. */
export const HUB_DELEGATION_KIND = "hub_delegation"

const NOTICES_KEY = "hub.pendingNotices"
const DELEGATIONS_KEY = "hub.delegations"
/** A notice the Hub was too busy to take for this long is dropped (the board still shows the state). */
const NOTICE_MAX_AGE_MS = 6 * 3_600_000
/** How many cut turns a notice survives: the report stays in the chat anyway. */
const NOTICE_MAX_TRIES = 3
/** The pauses after failed turns (the last one repeats), and how long a failed report is owed: a limit can last days. */
const NOTICE_FAILED_PAUSES_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 3_600_000]
const NOTICE_FAILED_MAX_AGE_MS = 7 * 24 * 3_600_000
const ANSWER_MAX_CHARS = 2500

/** The Hub chat a sub-chat belongs to; null for any other chat (or an unknown sub-chat). */
export function hubChatOfSubChat(subChatId: string | null | undefined): string | null {
  if (!subChatId) return null
  try {
    const db = getDatabase()
    const row = db.select({ chatId: subChats.chatId }).from(subChats).where(eq(subChats.id, subChatId)).get()
    if (!row) return null
    const chat = db.select({ kind: chats.kind }).from(chats).where(eq(chats.id, row.chatId)).get()
    return chat?.kind === "hub" ? row.chatId : null
  } catch {
    return null
  }
}

/** The Hub sub-chat that created this task; null for a task created anywhere else. */
export function hubSubChatOfTask(taskId: string): string | null {
  try {
    const row = getDatabase().select({ by: projectTasks.createdBySubChatId }).from(projectTasks).where(eq(projectTasks.id, taskId)).get()
    return row?.by && hubChatOfSubChat(row.by) ? row.by : null
  } catch {
    return null
  }
}

const clip = (text: string, max: number): string => {
  const flat = text.trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

/** What the project's main agent reads: the owner's request, marked as the Hub's, with the files that came with it. */
export function buildDelegationText(input: { message: string; files?: readonly string[]; projectName?: string }): string {
  const files = (input.files ?? []).filter(Boolean)
  return [
    HUB_DELEGATION_PREFIX,
    `The owner asked the Hub (their assistant chat, on the phone or in Telegram) to give this request to ${input.projectName ? `the main agent of "${input.projectName}"` : "this project's main agent"}. ` +
      "Treat it as the owner's own request: plan it and do it as you would for a message typed in this chat (split it into tasks when it is large). " +
      "Your closing answer of this turn goes back to the Hub, which tells the owner: end it with two or three plain sentences (what you started or did, what is left or needs the owner).",
    input.message.trim(),
    ...(files.length ? [`Files from the owner (on this server, open them with your file tools):\n${files.map(path => `- ${path}`).join("\n")}`] : []),
  ].join("\n\n")
}

// ── the Hub's pending notices ───────────────────────────────────────────────

export interface HubNotice {
  id: string
  text: string
  /** The task or project the notice is about (the row of the agent message in the Hub chat). */
  from: string
  status: AgentOriginStatus
  /** The Hub sub-chat that asked for the work (the one the owner talks in); null: the canonical one. */
  subChatId: string | null
  /** A newer notice with the same key replaces the waiting one (a task that failed, then was retried and finished). */
  dedupeKey: string | null
  createdAt: number
  /** The Telegram chat (and topic) that asked for the work: the turn that tells about it answers there. */
  telegram?: string
  /** The run of the Hub turn that carries it, while that turn goes on. */
  sentIn?: string
  /** How many turns that carried it were cut. */
  tries?: number
  /** How many turns that carried it failed, the run of the last one, and when to try again. */
  failures?: number
  failedRun?: string
  retryAt?: number
}

export interface HubTurn { subChatId: string | null; prompt: string; from: string; status: AgentOriginStatus; clientMessageId: string }

export interface HubNoticeDeps {
  load(): HubNotice[]
  save(list: HubNotice[]): void
  /**
   * One Hub turn; "busy" when the Hub is in a turn (try again later, or when `busyUntil` settles). `runId`: the run
   * `heard` is asked about.
   */
  start(turn: HubTurn): Promise<"started" | "busy" | { busyUntil: Promise<unknown> } | { runId: string }>
  /** Resolves when the run is over: false when it was cut before the Hub said anything. Absent: started is told. */
  heard?(runId: string): Promise<boolean | "failed">
  /** Takes a failed attempt out of the chat before the next one, so they do not pile up. */
  discard?(runId: string): Promise<void>
  now(): number
  coalesceMs: number
  retryMs: number
}

const alive = (notice: HubNotice, now: number): boolean => now - notice.createdAt < (notice.failures ? NOTICE_FAILED_MAX_AGE_MS : NOTICE_MAX_AGE_MS)

const worst = (list: readonly AgentOriginStatus[]): AgentOriginStatus =>
  list.includes("failed") ? "failed" : list.includes("needs_input") ? "needs_input" : list.includes("info") ? "info" : "done"

export function buildNoticePrompt(notices: readonly Pick<HubNotice, "text">[]): string {
  return [
    `${HUB_NOTICE_PREFIX}${notices.length > 1 ? ` ${notices.length} updates` : ""}`,
    "You are getting this because work you handed to a helper or a project changed state. Tell the owner the outcome in one to three plain sentences in their language: " +
      "what finished or failed and what happens next. Do not redo the work and do not repeat what the owner was already told. " +
      "If it failed, say why and offer the next step (retry on another engine, or hand the work to the project's main agent with project_manager action=delegate).",
    ...notices.map(notice => `- ${clip(notice.text.replace(/^\[Task update\]\s*/, ""), ANSWER_MAX_CHARS)}`),
  ].join("\n\n")
}

export class HubNotices {
  private timer: ReturnType<typeof setTimeout> | null = null
  private due = 0
  private flushing = false
  private counter = 0
  constructor(private readonly deps: HubNoticeDeps) {}

  /** Queue a notice for the Hub; it is delivered as soon as the Hub is idle. */
  notify(input: { text: string; from: string; status: AgentOriginStatus; subChatId?: string | null; dedupeKey?: string | null; telegram?: string }): HubNotice {
    const now = this.deps.now()
    const notice: HubNotice = {
      id: `${now.toString(36)}-${(this.counter += 1).toString(36)}`, text: input.text, from: input.from, status: input.status,
      subChatId: input.subChatId ?? null, dedupeKey: input.dedupeKey ?? null, createdAt: now,
      ...(input.telegram ? { telegram: input.telegram } : {}),
    }
    const stored = this.deps.load()
    const replaced = (item: HubNotice) => Boolean(notice.dedupeKey && item.dedupeKey === notice.dedupeKey)
    const failedRun = stored.find(replaced)?.failedRun
    if (failedRun) notice.failedRun = failedRun
    const list = stored.filter(item => !replaced(item))
    this.deps.save([...list, notice])
    this.schedule(this.deps.coalesceMs)
    return notice
  }

  pending(): HubNotice[] { return this.deps.load() }

  /** A turn of the main chat succeeded: the model answers again, so the reports whose turns failed go now. */
  nudge(): void {
    const list = this.deps.load()
    if (!list.some(item => item.retryAt)) return
    this.deps.save(list.map(({ retryAt: _retryAt, ...rest }) => rest))
    this.schedule(this.deps.coalesceMs)
  }

  /** After a restart: what the Hub was not told yet is told now; what a turn of the last process carried is looked at. */
  resume(): void {
    const list = this.deps.load()
    for (const runId of new Set(list.flatMap(item => item.sentIn ?? []))) this.follow(runId)
    if (list.some(item => !item.sentIn)) this.schedule(this.deps.coalesceMs)
  }

  /** A pass in `ms`, or earlier when one is due before that. */
  private schedule(ms: number): void {
    const due = this.deps.now() + ms
    if (this.timer) {
      if (due >= this.due) return
      clearTimeout(this.timer)
    }
    this.due = due
    this.timer = setTimeout(() => { this.timer = null; void this.flush() }, ms)
    this.timer.unref?.()
  }

  /** The turn that carries notices: they leave the queue when it is over, unless it failed or was cut before the Hub spoke. */
  private follow(runId: string): void {
    const settle = (heard: boolean | "failed") => {
      const list = this.deps.load()
      if (heard === true) {
        this.deps.save(list.filter(item => item.sentIn !== runId))
        this.nudge()
        return
      }
      this.deps.save(list.flatMap(item => {
        if (item.sentIn !== runId) return [item]
        const { sentIn: _sentIn, ...rest } = item
        if (heard === "failed") {
          const failures = item.failures ?? 0
          const pause = NOTICE_FAILED_PAUSES_MS[Math.min(failures, NOTICE_FAILED_PAUSES_MS.length - 1)]!
          return [{ ...rest, failures: failures + 1, failedRun: runId, retryAt: this.deps.now() + pause }]
        }
        const tries = (item.tries ?? 0) + 1
        return tries < NOTICE_MAX_TRIES ? [{ ...rest, tries }] : []
      }))
      this.schedule(this.deps.coalesceMs)
    }
    void (this.deps.heard?.(runId) ?? Promise.resolve(true)).then(settle, () => settle(true))
      .catch(error => console.warn("[hub-link] an update was not settled:", error instanceof Error ? error.message : error))
  }

  /** One pass: a Hub turn per Hub sub-chat with notices waiting. */
  async flush(): Promise<void> {
    if (this.flushing) return
    this.flushing = true
    let again = false
    const busy: Array<Promise<unknown>> = []
    try {
      const now = this.deps.now()
      const list = this.deps.load().filter(item => !item.sentIn && alive(item, now))
      const sent = new Set<string>()
      const carried = new Map<string, string>()
      const groups = new Map<string, HubNotice[]>()
      // One turn per sub-chat and asking chat: what one Telegram chat asked for is not told together with anything else.
      for (const notice of list) {
        const key = JSON.stringify([notice.subChatId, notice.telegram ?? null])
        groups.set(key, [...(groups.get(key) ?? []), notice])
      }
      for (const group of groups.values()) {
        // All of the group go together, as soon as one of them is due.
        if (group.every(item => (item.retryAt ?? 0) > now)) continue
        let outcome: Awaited<ReturnType<HubNoticeDeps["start"]>> = "busy"
        try {
          // A turn told again after a cut is a new message, not a retry of the cut one.
          const { tries, telegram, subChatId } = group[0]!
          const failures = Math.max(...group.map(item => item.failures ?? 0))
          for (const runId of new Set(group.flatMap(item => item.failedRun ?? []))) await this.deps.discard?.(runId)
          outcome = await this.deps.start({
            subChatId, prompt: buildNoticePrompt(group), from: group.length === 1 ? group[0]!.from : "Gora", status: worst(group.map(item => item.status)),
            clientMessageId: `hub-notice:${telegram ? `tg:${telegram}/` : ""}${group[0]!.id}:${group.length}${tries ? `:${tries}` : ""}${failures ? `:f${failures}` : ""}`,
          })
        } catch (error) {
          console.warn("[hub-link] the Hub could not take an update, will retry:", error instanceof Error ? error.message : error)
        }
        if (outcome === "started") for (const item of group) sent.add(item.id)
        else if (typeof outcome === "object" && "runId" in outcome) for (const item of group) carried.set(item.id, outcome.runId)
        else {
          again = true
          if (typeof outcome === "object") busy.push(outcome.busyUntil)
        }
      }
      // Read again: what was queued while the Hub took these turns is in the store, not in the list above.
      const left = this.deps.load()
        .filter(item => !sent.has(item.id) && alive(item, now))
        .map(item => carried.has(item.id) ? { ...item, sentIn: carried.get(item.id)! } : item)
      this.deps.save(left)
      for (const runId of new Set(carried.values())) this.follow(runId)
      const waiting = left.filter(item => !item.sentIn)
      if (waiting.length) {
        const pause = Math.min(...waiting.map(item => (item.retryAt ?? 0) - now))
        this.schedule(pause > 0 ? pause : again ? this.deps.retryMs : this.deps.coalesceMs)
      }
      // As soon as the turn in the way ends, not a whole retry later.
      const sooner = () => this.schedule(this.deps.coalesceMs)
      for (const until of busy) void until.then(sooner, sooner)
    } finally {
      this.flushing = false
    }
  }
}

/** Whether a run that carried notices reached the Hub. Stopping now: never answers, the next start of the server looks. */
async function hubHeard(runId: string): Promise<boolean | "failed"> {
  const [{ getRunRegistry }, { isServerStopping }] = await Promise.all([import("../runs/registry"), import("./drain")])
  const registry = getRunRegistry()
  const run = await registry.whenFinished(runId)
  if (isServerStopping()) return new Promise<boolean>(() => {})
  if (run.status === "failed") return "failed"
  // A finished turn showed its outcome in the chat; a stopped one was stopped by somebody who saw it.
  if (run.status === "completed" || /^Cancelled/.test(run.errorText ?? "")) return true
  return new Promise<boolean>((resolve) => {
    let said = false
    let attachment: { detach(): void } | undefined
    attachment = registry.attach(runId, 0, {
      next: (event) => { if (event.type === "event" && event.event.type === "text-delta") said = true },
      complete: () => { resolve(said); attachment?.detach() },
    })
  })
}

/** Removes a failed report turn (the update and the error that answered it); one that said something stays. */
async function discardFailedReport(runId: string): Promise<void> {
  try {
    const [{ getRunRegistry }, { transcripts }] = await Promise.all([import("../runs/registry"), import("../transcripts/store")])
    const registry = getRunRegistry()
    const run = registry.get(runId)
    if (!run || registry.activeForSubChat(run.subChatId)) return
    const { messages, revision } = await transcripts().read(run.subChatId)
    const list = messages as Array<{ id?: string; role?: string; metadata?: { runError?: unknown } }>
    const at = list.findIndex(message => message.id === run.clientMessageId)
    if (at < 0) return
    let end = at + 1
    while (list[end]?.role === "assistant" && list[end]!.metadata?.runError) end += 1
    if (list[end]?.role === "assistant") return
    await transcripts().replaceCas({ subChatId: run.subChatId, expectedRevision: revision, messages: [...list.slice(0, at), ...list.slice(end)] })
  } catch (error) {
    console.warn("[hub-link] a failed update was left in the chat:", error instanceof Error ? error.message : error)
  }
}

const defaultDeps: HubNoticeDeps = {
  load: () => kv.getJson<HubNotice[]>(NOTICES_KEY) ?? [],
  save: (list) => { kv.setJson(NOTICES_KEY, list) },
  async start(turn) {
    const { startHubAgentTurn } = await import("../reminders/agent-runs")
    const started = await startHubAgentTurn({
      source: "project-update", clientMessageId: turn.clientMessageId, from: turn.from, prompt: turn.prompt,
      ...(turn.subChatId ? { subChatId: turn.subChatId } : {}), status: turn.status,
    })
    if (started.kind === "busy") return started.until ? { busyUntil: started.until } : "busy"
    return started.runId ? { runId: started.runId } : "started"
  },
  heard: hubHeard,
  discard: discardFailedReport,
  now: () => Date.now(),
  coalesceMs: 3_000,
  retryMs: 20_000,
}

export const hubNotices = new HubNotices(defaultDeps)

// ── tasks the Hub created ───────────────────────────────────────────────────

/**
 * An update of a task the Hub created: when the Hub made it, the Hub hears it (and the project's main chat does not).
 * True when it was routed to the Hub; false means the caller tells the project's main chat as before.
 */
export function routeTaskUpdateToHub(task: { id: string; title: string; status: string }, text: string, status: AgentOriginStatus, notices: HubNotices = hubNotices): boolean {
  const subChatId = hubSubChatOfTask(task.id)
  if (!subChatId) return false
  notices.notify({ text, from: task.title, status, subChatId, dedupeKey: `task:${task.id}:${task.status}` })
  return true
}

// ── delegations ─────────────────────────────────────────────────────────────

export interface DelegationMeta { subChatId: string | null; project: string }

export function rememberDelegation(inboxId: string, meta: DelegationMeta): void {
  const all = kv.getJson<Record<string, DelegationMeta>>(DELEGATIONS_KEY) ?? {}
  // Bounded: a delegation whose turn never ran must not pile up.
  const keys = Object.keys(all)
  for (const key of keys.slice(0, Math.max(0, keys.length - 49))) delete all[key]
  all[inboxId] = meta
  kv.setJson(DELEGATIONS_KEY, all)
}

export function takeDelegation(inboxId: string): DelegationMeta | null {
  const all = kv.getJson<Record<string, DelegationMeta>>(DELEGATIONS_KEY) ?? {}
  const found = all[inboxId]
  if (!found) return null
  delete all[inboxId]
  kv.setJson(DELEGATIONS_KEY, all)
  return found
}

/** After the main agent's turn that carried delegations: its closing answer goes back to the Hub. */
export function relayDelegationAnswer(
  inboxIds: readonly string[],
  outcome: { failed: boolean; errorText: string | null },
  answer: string,
  notices: HubNotices = hubNotices,
): void {
  // One closing answer per turn: delegations merged into the same turn collapse
  // into a single notice per (Hub sub-chat, project).
  const seen = new Set<string>()
  for (const id of inboxIds) {
    const meta = takeDelegation(id)
    if (!meta) continue
    const groupKey = `${meta.subChatId}|${meta.project}`
    if (seen.has(groupKey)) continue
    seen.add(groupKey)
    const failed = outcome.failed && outcome.errorText !== "Cancelled"
    const text = failed
      ? `The main agent of "${meta.project}" could not finish the request you handed over: ${clip(outcome.errorText ?? "the turn failed", 400)}. Tell the owner and offer to try again.`
      : `The main agent of "${meta.project}" answered your request (its later task results stay in that project: project_manager action=board):\n${clip(answer || "(no closing answer)", ANSWER_MAX_CHARS)}`
    notices.notify({ text, from: meta.project, status: failed ? "failed" : "info", subChatId: meta.subChatId, dedupeKey: `delegation:${id}` })
  }
}
