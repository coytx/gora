/**
 * Scheduled agent runs: a reminder with `agentPrompt` is a scheduled task. At
 * its due time (snooze-aware) the server starts one Hub turn with that prompt
 * in the canonical Hub chat, then advances the reminder like `complete()` to
 * its first occurrence after now (a one-off becomes done). Occurrences missed
 * while the server was down run once, not once each. The turn's
 * clientMessageId (`reminder:<id>:<dueAt>`) makes a retry after a crash
 * reattach to the started run instead of running it again. Device
 * notifications come from the same reminder, unchanged.
 *
 * Started only by the headless server (src/server/main.ts), where the profile lives.
 */
import { TRPCError } from "@trpc/server"
import { and, eq, isNotNull, lte } from "drizzle-orm"
import { getDatabase } from "../db"
import { isDemoMode } from "../demo"
import { reminders, type Reminder } from "../db/schema"
import { nextOccurrence, pinMonthDay } from "./recurrence"

type Db = ReturnType<typeof getDatabase>

export interface ScheduledTurn {
  reminderId: string
  /** The occurrence: the reminder's due time (not its snooze). */
  dueAt: number
  title: string
  prompt: string
}

/** "busy": the Hub is in a turn a new one would supersede; the next tick tries again. */
export type StartScheduledTurn = (turn: ScheduledTurn) => Promise<"started" | "busy">

export interface ReminderAgentRunnerDeps {
  database?: () => Db
  now?: () => number
  startTurn?: StartScheduledTurn
}

const TICK_MS = 30_000

/** Start failures already logged, by `<id>:<dueAt>` (a persistent failure is not logged every tick). */
const reported = new Set<string>()

/** `complete()` repeated up to the first occurrence after `now`; a one-off or a finished rule is done. */
function advance(reminder: Reminder, now: number): { patch: Partial<typeof reminders.$inferInsert>; skipped: number } {
  const at = new Date(now)
  let dueAt = reminder.dueAt.getTime()
  let occurrence = reminder.occurrence
  let skipped = 0
  const rrule = reminder.rrule ? pinMonthDay(reminder.rrule, dueAt, reminder.timeZone ?? "UTC") : null
  while (rrule) {
    occurrence += 1
    const next = nextOccurrence(rrule, dueAt, reminder.timeZone ?? "UTC", occurrence)
    if (next === null || next <= dueAt) break
    dueAt = next
    if (dueAt > now) return { patch: { ...(rrule !== reminder.rrule ? { rrule } : {}), dueAt: new Date(dueAt), occurrence, snoozedUntil: null, completedAt: at }, skipped }
    skipped += 1
  }
  return { patch: { status: "done", completedAt: at, snoozedUntil: null }, skipped }
}

/** One pass: start the Hub turn of every due scheduled task and advance it. Returns how many started. */
export async function runDueReminderAgents(deps: ReminderAgentRunnerDeps = {}): Promise<number> {
  if (isDemoMode()) return 0
  const database = deps.database ?? getDatabase
  const now = (deps.now ?? Date.now)()
  const startTurn = deps.startTurn ?? startHubTurn
  const due = database().select().from(reminders)
    .where(and(eq(reminders.status, "open"), isNotNull(reminders.agentPrompt), lte(reminders.dueAt, new Date(now)))).all()
  let started = 0
  for (const reminder of due) {
    const dueAt = reminder.dueAt.getTime()
    // «Отложить» before the run postpones it; a snooze older than the due time is stale (as in `upcoming`).
    const snoozed = reminder.snoozedUntil?.getTime() ?? 0
    if (snoozed > dueAt && snoozed > now) continue
    // This occurrence already ran (a one-off reopened after its run).
    if (reminder.agentRunDueAt?.getTime() === dueAt) continue
    const key = `${reminder.id}:${dueAt}`
    try {
      const outcome = await startTurn({ reminderId: reminder.id, dueAt, title: reminder.title, prompt: reminder.agentPrompt ?? "" })
      if (outcome === "busy") continue
    } catch (error) {
      // Not started (provider unavailable, runtime shutting down…): the next tick tries again.
      if (!reported.has(key)) console.warn(`[reminder-agent] «${reminder.title}» did not start, retrying:`, error instanceof Error ? error.message : error)
      reported.add(key)
      continue
    }
    reported.delete(key)
    started += 1
    const { patch, skipped } = advance(reminder, now)
    // Unless the owner moved the reminder while the turn was starting.
    database().update(reminders).set({ ...patch, agentRunDueAt: reminder.dueAt, updatedAt: new Date(now) })
      .where(and(eq(reminders.id, reminder.id), eq(reminders.dueAt, reminder.dueAt), eq(reminders.status, "open"))).run()
    console.log(`[reminder-agent] started «${reminder.title}» (${reminder.dueAt.toISOString()})${skipped ? `; ${skipped} missed occurrence(s) skipped` : ""}`)
  }
  return started
}

export interface HubAgentTurn {
  /** Who starts it, for the headless caller identity ("reminder-agent", "automation"). */
  source: string
  /** Stable per occurrence: a retry after a crash reattaches to the started run instead of running it again. */
  clientMessageId: string
  /** The name shown on the agent row of the chat. */
  from: string
  prompt: string
  /** A Hub sub-chat of the canonical Hub chat to run in (the one the owner talks in); the canonical sub-chat when absent or unknown. */
  subChatId?: string
  /** The status shown on the agent row (default info). */
  status?: "done" | "failed" | "needs_input" | "info"
}

export type HubAgentTurnResult =
  /** `until`: settles when what is in the way may be over. */
  | { kind: "busy"; until?: Promise<unknown> }
  /** `runId` is null when this occurrence already had a run (a retry after a restart). */
  | { kind: "started"; chatId: string; subChatId: string; runId: string | null; provider: string | null; model: string | null }

/**
 * One agent-started turn in the canonical Hub chat (the one `chats.ensureMain` gives every client), on the owner's
 * model settings (`provider: "auto"`). Shared by reminders' scheduled tasks and by automations (../automations).
 */
export async function startHubAgentTurn(turn: HubAgentTurn): Promise<HubAgentTurnResult> {
  // A server drain (a deploy) starts nothing: "busy", and the next tick tries again.
  if ((await import("../project-orchestrator/drain")).isDraining()) return { kind: "busy" }
  const [{ chatsRouter }, { runsRouter, ownerMessageWaiting }, { createHeadlessContext }, { getRunRegistry }] = await Promise.all([
    import("../trpc/routers/chats"), import("../trpc/routers/runs"), import("../trpc"), import("../runs/registry"),
  ])
  const context = createHeadlessContext(turn.source)
  const hub = await chatsRouter.createCaller(context).ensureMain()
  const subChatId = turn.subChatId && hub.subChats?.some((sub: { id: string }) => sub.id === turn.subChatId) ? turn.subChatId : hub.canonicalSubChatId
  if (!subChatId) throw new Error("Hub chat has no sub-chat")
  // A new turn would supersede (cancel) the owner's turn in progress.
  const active = getRunRegistry().activeForSubChat(subChatId)
  if (active) return { kind: "busy", until: getRunRegistry().whenFinished(active.id) }
  // The owner's message that waited for that turn goes first.
  if (ownerMessageWaiting(subChatId)) return { kind: "busy" }
  try {
    const started = await runsRouter.createCaller(context).start({
      provider: "auto",
      clientMessageId: turn.clientMessageId,
      input: {
        subChatId, chatId: hub.id, cwd: hub.worktreePath, mode: "agent", purpose: "hub",
        prompt: turn.prompt,
        origin: { kind: "agent", from: turn.from, status: turn.status ?? "info" },
      },
    })
    return { kind: "started", chatId: hub.id, subChatId, runId: started.runId, provider: started.resolved.provider, model: started.resolved.model }
  } catch (error) {
    // This occurrence already has a run (a retry after a restart, with other model settings).
    if (error instanceof TRPCError && error.code === "CONFLICT") return { kind: "started", chatId: hub.id, subChatId, runId: null, provider: null, model: null }
    throw error
  }
}

/** The scheduled turn of a reminder. */
async function startHubTurn(turn: ScheduledTurn): Promise<"started" | "busy"> {
  const result = await startHubAgentTurn({
    source: "reminder-agent",
    clientMessageId: `reminder:${turn.reminderId}:${turn.dueAt}`,
    from: turn.title,
    // i18n-ignore: prompt sent to the model
    prompt: `Запланированное задание «${turn.title}»: ${turn.prompt}`,
  })
  return result.kind
}

/**
 * Other work the same timer drives, after the reminders of each tick (automations register theirs here, so the
 * server has one scheduler). A job that throws is logged and does not stop the others.
 */
const jobs = new Map<string, () => Promise<void>>()

export function registerSchedulerJob(name: string, job: () => Promise<void>): () => void {
  jobs.set(name, job)
  return () => { if (jobs.get(name) === job) jobs.delete(name) }
}

/** One tick: reminders' scheduled tasks, then every registered job. */
export async function runSchedulerTick(): Promise<void> {
  await runDueReminderAgents().catch((error) => console.warn("[reminder-agent] tick failed:", error))
  for (const [name, job] of jobs) {
    await job().catch((error) => console.warn(`[scheduler] ${name} failed:`, error))
  }
}

let timer: ReturnType<typeof setInterval> | null = null
let ticking = false

export function startReminderAgentRunner(): void {
  // Demo mode: scheduled agent reminders never run.
  if (timer || isDemoMode()) return
  const tick = () => {
    if (ticking) return
    ticking = true
    void runSchedulerTick().finally(() => { ticking = false })
  }
  timer = setInterval(tick, TICK_MS)
  timer.unref?.()
}

export function stopReminderAgentRunner(): void {
  if (timer) clearInterval(timer)
  timer = null
}
