import Database from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import * as schema from "../../db/schema"
import { calendarEvents } from "../../db/schema"
import { createReminderService, type ReminderService } from "../service"

let clock = Date.parse("2026-10-23T09:00:00Z")
let db: ReturnType<typeof drizzle<typeof schema>>
let service: ReminderService

beforeEach(() => {
  const sqlite = new Database(":memory:")
  sqlite.exec(`CREATE TABLE calendar_events (id text PRIMARY KEY NOT NULL, title text NOT NULL, description text, start_at integer NOT NULL,
    end_at integer, all_day integer DEFAULT 0 NOT NULL, recurrence text, color text, completed integer DEFAULT 0 NOT NULL, created_at integer, updated_at integer);`)
  for (const statement of readFileSync(resolve(process.cwd(), "drizzle/0046_reminders_device_actions.sql"), "utf8").split("--> statement-breakpoint"))
    if (statement.trim()) sqlite.exec(statement)
  sqlite.exec("ALTER TABLE reminders ADD liability_id text") // 0048
  sqlite.exec("ALTER TABLE reminders ADD agent_prompt text; ALTER TABLE reminders ADD agent_run_due_at integer") // 0055
  db = drizzle(sqlite, { schema })
  clock = Date.parse("2026-10-23T09:00:00Z")
  service = createReminderService(() => db as never, () => clock)
})

const at = (iso: string) => Date.parse(iso)

describe("reminders service", () => {
  it("creates, lists, updates, snoozes, completes and deletes", () => {
    const r = service.create({ title: "  Позвонить маме ", dueAt: at("2026-10-23T15:00:00Z"), timeZone: "Europe/Moscow", source: "agent", personId: "p1" })
    expect(r).toMatchObject({ title: "Позвонить маме", status: "open", rrule: null, source: "agent", personId: "p1" })
    expect(service.list({ from: at("2026-10-23T00:00:00Z"), to: at("2026-10-24T00:00:00Z") }).map((x) => x.id)).toEqual([r.id])
    expect(service.update({ id: r.id, title: "Позвонить маме вечером" }).title).toBe("Позвонить маме вечером")
    const snoozed = service.snooze({ id: r.id, minutes: 30 })
    expect(snoozed.snoozedUntil?.getTime()).toBe(clock + 30 * 60_000)
    expect(() => service.snooze({ id: r.id, until: clock - 1 })).toThrow()
    expect(service.complete(r.id).status).toBe("done")
    expect(service.list()).toEqual([])
    expect(service.list({ includeDone: true })).toHaveLength(1)
    expect(service.reopen(r.id).status).toBe("open")
    expect(service.delete(r.id)).toEqual({ deleted: true })
    expect(() => service.get(r.id)).toThrow("Напоминание не найдено")
    expect(() => service.create({ title: " ", dueAt: clock })).toThrow()
    expect(() => service.create({ title: "x", dueAt: clock, timeZone: "Mars/Olympus" })).toThrow()
  })

  it("advances a recurring reminder on completion and stops after COUNT", () => {
    const r = service.create({ title: "Таблетки", dueAt: at("2026-10-23T06:00:00Z"), timeZone: "Europe/Moscow", recurrence: "FREQ=DAILY;COUNT=2" })
    const next = service.complete(r.id)
    expect(next.status).toBe("open")
    expect(next.dueAt.toISOString()).toBe("2026-10-24T06:00:00.000Z")
    expect(service.complete(r.id).status).toBe("done")
    const weekly = service.create({ title: "Планёрка", dueAt: at("2026-10-23T07:00:00Z"), recurrence: "weekly", timeZone: "UTC" })
    expect(weekly.rrule).toBe("FREQ=WEEKLY;BYDAY=FR")
    expect(() => service.create({ title: "x", dueAt: clock, recurrence: "FREQ=HOURLY" })).toThrow()
  })

  it("keeps the day of the month after a short month, until the owner moves the date", () => {
    const rent = service.create({ title: "Аренда", dueAt: at("2027-01-31T10:00:00Z"), timeZone: "UTC", recurrence: "monthly" })
    expect(service.complete(rent.id).dueAt.toISOString()).toBe("2027-02-28T10:00:00.000Z")
    expect(service.complete(rent.id).dueAt.toISOString()).toBe("2027-03-31T10:00:00.000Z")
    service.update({ id: rent.id, dueAt: at("2027-04-15T10:00:00Z") })
    expect(service.complete(rent.id).dueAt.toISOString()).toBe("2027-05-15T10:00:00.000Z")
  })

  it("feeds upcoming notifications from reminders, snoozes and calendar alerts", () => {
    const once = service.create({ title: "Врач", dueAt: at("2026-10-23T12:00:00Z") })
    const daily = service.create({ title: "Вода", dueAt: at("2026-10-23T10:00:00Z"), recurrence: "daily", timeZone: "UTC" })
    const later = service.create({ title: "Позже", dueAt: at("2026-10-23T11:00:00Z") })
    service.snooze({ id: later.id, until: at("2026-10-23T13:30:00Z") })
    service.create({ title: "Прошло", dueAt: at("2026-10-23T08:00:00Z") })
    db.insert(calendarEvents).values({ id: "e1", title: "Встреча", startAt: new Date(at("2026-10-24T09:00:00Z")), alertMinutes: 15 }).run()
    db.insert(calendarEvents).values({ id: "e2", title: "Без напоминания", startAt: new Date(at("2026-10-24T09:00:00Z")) }).run()
    const feed = service.upcoming({ from: clock, to: at("2026-10-24T23:59:00Z") })
    expect(feed.map((i) => [i.kind, i.title, new Date(i.at).toISOString()])).toEqual([
      ["reminder", "Вода", "2026-10-23T10:00:00.000Z"],
      ["reminder", "Врач", "2026-10-23T12:00:00.000Z"],
      ["reminder", "Позже", "2026-10-23T13:30:00.000Z"],
      ["event", "Встреча", "2026-10-24T08:45:00.000Z"],
      ["reminder", "Вода", "2026-10-24T10:00:00.000Z"],
    ])
    expect(feed.find((i) => i.kind === "event")).toMatchObject({ alertMinutes: 15, startAt: at("2026-10-24T09:00:00Z") })
    void once; void daily
    expect(() => service.upcoming({ from: clock, to: clock + 90 * 86_400_000 })).toThrow()
  })

  it("records device action reports idempotently", () => {
    service.reportDeviceAction({ runId: "run1", toolCallId: "t1", ok: false, detail: "нет разрешения" })
    service.reportDeviceAction({ runId: "run1", toolCallId: "t1", ok: true, detail: "Будильник на 7:00" })
    expect(service.deviceActionReport("run1", "t1")).toMatchObject({ ok: true, detail: "Будильник на 7:00" })
  })
})
