/**
 * Reminders + the "upcoming notifications" feed (reminders and calendar
 * events with alerts). Lives in the profile database, so on a server profile
 * everything the agent or a device creates syncs to every client.
 */
import { and, asc, eq, gte, isNotNull, lte, ne } from "drizzle-orm"
import { getDatabase } from "../db"
import { tm } from "../i18n"
import { calendarEvents, deviceActionReports, reminders, type Reminder } from "../db/schema"
import { moduleOn } from "../modules/config"
import { nextOccurrence, occurrencesBetween, pinMonthDay, recurrenceToRRule } from "./recurrence"

type Db = ReturnType<typeof getDatabase>

/** How long after its due time a scheduled one-off's run counts as starting (the runner ticks every 30 s). */
const SCHEDULED_RUN_START_MS = 10 * 60_000

export class ReminderError extends Error {
  constructor(readonly code: "NOT_FOUND" | "BAD_REQUEST", message: string) { super(message); this.name = "ReminderError" }
}

export interface ReminderInput {
  title: string
  notes?: string | null
  dueAt: number
  timeZone?: string | null
  /** RRULE or daily|weekdays|weekly|monthly|yearly|none */
  recurrence?: string | null
  personId?: string | null
  projectId?: string | null
  chatId?: string | null
  source?: "user" | "agent" | "device"
  /** Scheduled task: the server runs it as a Hub turn at each due time (./agent-runs). */
  agentPrompt?: string | null
}

export type UpcomingItem =
  | { kind: "reminder"; id: string; title: string; notes: string | null; at: number; dueAt: number; recurring: boolean }
  | { kind: "event"; id: string; title: string; notes: string | null; at: number; startAt: number; alertMinutes: number; allDay: boolean }

function validZone(zone: string | null | undefined): string | null {
  if (!zone) return null
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return zone } catch { throw new ReminderError("BAD_REQUEST", tm("srvMisc.reminders.unknownZone", { zone })) }
}

function rruleFor(recurrence: string | null | undefined, dueAt: number, zone: string | null): string | null {
  try {
    const weekday = new Date(new Date(dueAt).toLocaleString("en-US", { timeZone: zone ?? "UTC" })).getDay()
    return recurrenceToRRule(recurrence, weekday)
  } catch (error) {
    throw new ReminderError("BAD_REQUEST", error instanceof Error ? error.message : tm("srvMisc.reminders.badRepeat"))
  }
}

export function createReminderService(database: () => Db = getDatabase, now: () => number = Date.now) {
  const get = (id: string): Reminder => {
    const row = database().select().from(reminders).where(eq(reminders.id, id)).get()
    if (!row) throw new ReminderError("NOT_FOUND", tm("srvMisc.reminders.notFound"))
    return row
  }

  return {
    get,

    create(input: ReminderInput): Reminder {
      const title = input.title.trim()
      if (!title) throw new ReminderError("BAD_REQUEST", tm("srvMisc.reminders.needText"))
      if (!Number.isFinite(input.dueAt)) throw new ReminderError("BAD_REQUEST", tm("srvMisc.reminders.needTime"))
      const timeZone = validZone(input.timeZone)
      return database().insert(reminders).values({
        title, notes: input.notes ?? null, dueAt: new Date(input.dueAt), timeZone,
        rrule: rruleFor(input.recurrence, input.dueAt, timeZone),
        personId: input.personId ?? null, projectId: input.projectId ?? null, chatId: input.chatId ?? null,
        source: input.source ?? "user", agentPrompt: input.agentPrompt?.trim() || null,
      }).returning().get()
    },

    /** Open reminders due in [from, to] (snooze-aware), plus done ones when asked. */
    list(input: { from?: number; to?: number; includeDone?: boolean } = {}): Reminder[] {
      const conditions = []
      if (!input.includeDone) conditions.push(eq(reminders.status, "open"))
      if (input.from !== undefined) conditions.push(gte(reminders.dueAt, new Date(input.from)))
      if (input.to !== undefined) conditions.push(lte(reminders.dueAt, new Date(input.to)))
      return database().select().from(reminders).where(conditions.length ? and(...conditions) : undefined).orderBy(asc(reminders.dueAt)).all()
    },

    update(input: { id: string } & Partial<ReminderInput>): Reminder {
      const current = get(input.id)
      const patch: Partial<typeof reminders.$inferInsert> = { updatedAt: new Date(now()) }
      if (input.title !== undefined) { const t = input.title.trim(); if (!t) throw new ReminderError("BAD_REQUEST", tm("srvMisc.reminders.needText")); patch.title = t }
      if (input.notes !== undefined) patch.notes = input.notes
      if (input.dueAt !== undefined) { patch.dueAt = new Date(input.dueAt); patch.snoozedUntil = null }
      if (input.timeZone !== undefined) patch.timeZone = validZone(input.timeZone)
      if (input.recurrence !== undefined) patch.rrule = rruleFor(input.recurrence, input.dueAt ?? current.dueAt.getTime(), patch.timeZone ?? current.timeZone)
      // The day of month that complete() wrote down belongs to the due time: a moved time drops it, the same repeat for the same time keeps it.
      if (current.rrule) {
        const unpinned = current.rrule.replace(/;BYMONTHDAY=\d+/, "")
        const moved = input.dueAt !== undefined && input.dueAt !== current.dueAt.getTime()
        if (moved && input.recurrence === undefined && unpinned !== current.rrule) patch.rrule = unpinned
        else if (!moved && patch.rrule === unpinned) patch.rrule = current.rrule
      }
      for (const key of ["personId", "projectId", "chatId"] as const) if (input[key] !== undefined) patch[key] = input[key]
      if (input.agentPrompt !== undefined) patch.agentPrompt = input.agentPrompt?.trim() || null
      return database().update(reminders).set(patch).where(eq(reminders.id, input.id)).returning().get()
    },

    /** Done. A recurring reminder moves to its next occurrence (or finishes when the rule ends). */
    complete(id: string): Reminder {
      const current = get(id)
      const at = new Date(now())
      // A scheduled task is advanced by its runs (./agent-runs). On a recurring
      // one «Готово» only records the confirmation, so it never skips the next
      // occurrence (deleting it ends the schedule). A one-off is done, which
      // cancels a run that has not started, except while that run is starting:
      // «Готово» on its notification must not cancel it. A later snooze moves
      // the run, as in the runner.
      const dueAt = current.dueAt.getTime()
      const runAt = Math.max(dueAt, current.snoozedUntil?.getTime() ?? 0)
      const runStarting = runAt <= at.getTime() && at.getTime() - runAt < SCHEDULED_RUN_START_MS && current.agentRunDueAt?.getTime() !== dueAt
      if (current.agentPrompt && current.status === "open" && (current.rrule || runStarting)) {
        return database().update(reminders).set({ completedAt: at, updatedAt: at }).where(eq(reminders.id, id)).returning().get()
      }
      if (current.rrule) {
        const done = current.occurrence + 1
        const rrule = pinMonthDay(current.rrule, dueAt, current.timeZone ?? "UTC")
        const next = nextOccurrence(rrule, dueAt, current.timeZone ?? "UTC", done)
        if (next !== null) {
          return database().update(reminders).set({ rrule, dueAt: new Date(next), occurrence: done, snoozedUntil: null, completedAt: at, updatedAt: at })
            .where(eq(reminders.id, id)).returning().get()
        }
      }
      return database().update(reminders).set({ status: "done", completedAt: at, snoozedUntil: null, updatedAt: at }).where(eq(reminders.id, id)).returning().get()
    },

    reopen(id: string): Reminder {
      get(id)
      return database().update(reminders).set({ status: "open", completedAt: null, updatedAt: new Date(now()) }).where(eq(reminders.id, id)).returning().get()
    },

    snooze(input: { id: string; minutes?: number; until?: number }): Reminder {
      get(input.id)
      const until = input.until ?? now() + (input.minutes ?? 10) * 60_000
      if (!Number.isFinite(until) || until <= now()) throw new ReminderError("BAD_REQUEST", tm("srvMisc.reminders.snoozeFuture"))
      return database().update(reminders).set({ snoozedUntil: new Date(until), updatedAt: new Date(now()) }).where(eq(reminders.id, input.id)).returning().get()
    },

    delete(id: string): { deleted: boolean } {
      const result = database().delete(reminders).where(eq(reminders.id, id)).run()
      return { deleted: result.changes > 0 }
    },

    /**
     * What should notify in [from, to]: open reminders at their due time (or
     * snooze time; recurring ones expanded) and calendar events with an alert
     * at `startAt - alertMinutes`. Overdue open reminders whose time passed
     * before `from` are not repeated here; `list` shows them.
     */
    upcoming(input: { from: number; to: number }): UpcomingItem[] {
      const { from, to } = input
      if (to < from || to - from > 62 * 86_400_000) throw new ReminderError("BAD_REQUEST", tm("srvMisc.reminders.windowTooLong"))
      const items: UpcomingItem[] = []
      // Reminders are core, but a module that is off stops notifying: finance payment reminders, calendar events.
      const financeOn = moduleOn("finance")
      const calendarOn = moduleOn("calendar")
      for (const r of database().select().from(reminders).where(and(eq(reminders.status, "open"), lte(reminders.dueAt, new Date(to)))).all()) {
        if (r.liabilityId && !financeOn) continue
        const snoozed = r.snoozedUntil?.getTime()
        if (snoozed && snoozed > r.dueAt.getTime()) {
          if (snoozed >= from && snoozed <= to) items.push({ kind: "reminder", id: r.id, title: r.title, notes: r.notes, at: snoozed, dueAt: r.dueAt.getTime(), recurring: Boolean(r.rrule) })
          continue
        }
        const times = r.rrule ? occurrencesBetween(r.rrule, r.dueAt.getTime(), from, to, r.timeZone ?? "UTC", 100) : (r.dueAt.getTime() >= from ? [r.dueAt.getTime()] : [])
        for (const at of times) items.push({ kind: "reminder", id: r.id, title: r.title, notes: r.notes, at, dueAt: at, recurring: Boolean(r.rrule) })
      }
      const events = !calendarOn ? [] : database().select().from(calendarEvents)
        .where(and(isNotNull(calendarEvents.alertMinutes), ne(calendarEvents.completed, 1), lte(calendarEvents.startAt, new Date(to + 7 * 86_400_000)))).all()
      for (const e of events) {
        const alert = e.alertMinutes ?? 0
        let rule: string | null = null
        try { rule = e.recurrence ? recurrenceToRRule(e.recurrence) : null } catch { rule = null }
        const starts = occurrencesBetween(rule, e.startAt.getTime(), from + alert * 60_000, to + alert * 60_000, "UTC", 100)
        for (const startAt of starts) items.push({ kind: "event", id: e.id, title: e.title, notes: e.description, at: startAt - alert * 60_000, startAt, alertMinutes: alert, allDay: e.allDay === 1 })
      }
      return items.sort((a, b) => a.at - b.at)
    },

    /** A phone reports how a `device_action` went (idempotent per tool call). */
    reportDeviceAction(input: { runId: string; toolCallId: string; ok: boolean; detail?: string | null; deviceId?: string | null }) {
      database().insert(deviceActionReports).values({ runId: input.runId, toolCallId: input.toolCallId, ok: input.ok, detail: input.detail?.slice(0, 2000) ?? null, deviceId: input.deviceId ?? null })
        .onConflictDoUpdate({ target: [deviceActionReports.runId, deviceActionReports.toolCallId], set: { ok: input.ok, detail: input.detail?.slice(0, 2000) ?? null } }).run()
      return { recorded: true as const }
    },

    deviceActionReport(runId: string, toolCallId: string) {
      return database().select().from(deviceActionReports).where(and(eq(deviceActionReports.runId, runId), eq(deviceActionReports.toolCallId, toolCallId))).get() ?? null
    },
  }
}

export type ReminderService = ReturnType<typeof createReminderService>
let shared: ReminderService | null = null
export const getReminderService = () => (shared ??= createReminderService())
