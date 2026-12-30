import Database from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { deviceContextSchema, formatDeviceContextBlock, formatTurnContextBlock } from "../../../../shared/device-context"
import * as schema from "../../db/schema"
import { createReminderService } from "../../reminders/service"
import { createDeviceActionToolHandler, createRemindersToolHandler, createWeatherToolHandler, describeWeatherCode } from "../hub-device-tools"
import { buildHubSystemPrompt } from "../hub-prompt"

const phone = deviceContextSchema.parse({
  location: { lat: 55.7558, lon: 37.6173, accuracyM: 35, city: "Москва", country: "Россия" },
  localTime: "2026-10-23T09:41:00+03:00", timeZone: "Europe/Moscow", locale: "ru-RU", platform: "android",
})
const parse = (r: { content: { text: string }[] }) => JSON.parse(r.content[0]!.text)

describe("device context", () => {
  it("adds a per-turn block that tells the agent where and when the user is", () => {
    const turn = formatTurnContextBlock({ deviceContext: phone, now: new Date("2026-10-23T06:41:30Z") })
    expect(turn).toContain("Москва, Россия; координаты 55.7558, 37.6173 (±35 м)")
    expect(turn).toContain("2026-10-23T09:41:00+03:00 (совпадает с сервером)")
    expect(turn).toContain("Сейчас (часы сервера, синхронизированы): 2026-10-23T09:41:30+03:00, пятница, часовой пояс Europe/Moscow")
    const block = formatDeviceContextBlock(phone)
    expect(block).not.toContain("09:41")
    expect(block).toContain("не спрашивай город")
    expect(block).toContain("device_action")
    expect(formatDeviceContextBlock(undefined)).toBe("")
    const prompt = buildHubSystemPrompt({ deviceContext: phone })
    expect(prompt).toContain("## Телефон пользователя")
    expect(buildHubSystemPrompt({})).not.toContain("Телефон пользователя")
    // Long work is handed on, so the chat stays free for the owner.
    expect(prompt).toContain("## Stay reachable")
    expect(prompt).toContain("this section does not apply")
    expect(() => deviceContextSchema.parse({ location: { lat: 200, lon: 0 } })).toThrow()
    expect(() => deviceContextSchema.parse({ secret: "x" })).toThrow()
  })
})

describe("weather tool", () => {
  it("uses the phone's location by default and summarises Open-Meteo", async () => {
    const urls: string[] = []
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(url)
      return { ok: true, status: 200, json: async () => ({
        timezone: "Europe/Moscow",
        current: { time: "2026-10-23T09:45", temperature_2m: 6.4, apparent_temperature: 3.1, relative_humidity_2m: 80, precipitation: 0, weather_code: 61, wind_speed_10m: 4.2, wind_gusts_10m: 9 },
        daily: { time: ["2026-10-23"], weather_code: [3], temperature_2m_max: [8], temperature_2m_min: [2], precipitation_probability_max: [60], precipitation_sum: [1.2], sunrise: ["2026-10-23T07:31"], sunset: ["2026-10-23T17:12"] },
      }) }
    })
    const out = parse(await createWeatherToolHandler(phone, fetchImpl)({ days: 1 }))
    expect(urls[0]).toContain("latitude=55.7558&longitude=37.6173")
    expect(out).toMatchObject({ place: "Москва, Россия", current: { temperatureC: 6.4, conditions: "небольшой дождь" }, daily: [{ conditions: "пасмурно", minC: 2, maxC: 8 }] })
    expect(describeWeatherCode(95)).toBe("гроза")
  })

  it("geocodes a place name and fails clearly without any location", async () => {
    const fetchImpl = vi.fn(async (url: string) => ({ ok: true, status: 200, json: async () =>
      url.includes("geocoding") ? { results: [{ latitude: 59.94, longitude: 30.31, name: "Санкт-Петербург", country: "Россия" }] } : { current: null, daily: { time: [] } } }))
    const out = parse(await createWeatherToolHandler(undefined, fetchImpl)({ place: "Питер" }))
    expect(out.place).toBe("Санкт-Петербург, Россия")
    expect(fetchImpl.mock.calls[1]![0]).toContain("latitude=59.94&longitude=30.31")
    const missing = await createWeatherToolHandler(undefined, fetchImpl)({})
    expect(missing.isError).toBe(true)
  })
})

describe("device_action tool", () => {
  it("waits for the phone and returns its result so the agent can chain (contacts → call)", async () => {
    const { createDeviceRequestBroker } = await import("../../device/device-requests")
    const broker = createDeviceRequestBroker()
    const handler = createDeviceActionToolHandler({ deviceContext: phone, runId: "run-1", broker })
    const pending = handler({ action: "contacts.search", query: "мама" }, { toolCallId: "t1" })
    broker.report({ runId: "run-1", toolCallId: "t1", action: "contacts.search", ok: true, result: { contacts: [{ id: "c1", name: "Мама", numbers: [{ number: "+79990000000", label: "mobile" }] }] } })
    expect(parse(await pending)).toMatchObject({ status: "done", ok: true, result: { contacts: [{ name: "Мама" }] } })
    const call = handler({ action: "phone.call", number: "+79990000000" }, { toolCallId: "t2" })
    broker.report({ runId: "run-1", toolCallId: "t2", action: "phone.call", ok: false, detail: "нет разрешения CALL_PHONE" })
    expect(parse(await call)).toMatchObject({ status: "failed", detail: "нет разрешения CALL_PHONE" })
  })

  it("reports no_response after the action's timeout instead of inventing a result", async () => {
    const handler = createDeviceActionToolHandler({ deviceContext: phone, runId: "run-1", timeoutMs: () => 20 })
    expect(parse(await handler({ action: "alarms.list" }, { toolCallId: "t3" }))).toMatchObject({ status: "no_response", action: "alarms.list" })
  })

  it("returns at once for fire-and-forget actions and accepts the old action names", async () => {
    const handler = createDeviceActionToolHandler({ deviceContext: phone, runId: "run-1", timeoutMs: () => 20 })
    expect(parse(await handler({ action: "navigation.start", destination: "Красная площадь" }))).toMatchObject({ status: "sent_to_device" })
    expect(parse(await handler({ action: "email.compose", to: "a@b.c" }))).toMatchObject({ status: "sent_to_device", needsUserConfirmation: true })
    // set_alarm is an alias of alarms.set (waits; times out here).
    expect(parse(await handler({ action: "set_alarm", hour: 7, minute: 30 }))).toMatchObject({ status: "no_response", action: "alarms.set" })
  })

  it("validates parameters and refuses non-phone turns", async () => {
    const handler = createDeviceActionToolHandler({ deviceContext: phone, runId: "run-1", timeoutMs: () => 20 })
    expect((await handler({ action: "alarms.set", hour: 7 })).isError).toBe(true)
    expect((await handler({ action: "phone.call" })).isError).toBe(true)
    expect((await handler({ action: "open_url", url: "javascript:alert(1)" })).isError).toBe(true)
    expect((await handler({ action: "calendar.device.create", title: "x", start: "завтра" })).isError).toBe(true)
    expect((await createDeviceActionToolHandler({})({ action: "contacts.search", query: "мама" })).isError).toBe(true)
  })

  it("describes every action with what the phone returns and which need confirmation", async () => {
    const { DEVICE_ACTION_TOOL_DESCRIPTION, DEVICE_ACTIONS } = await import("../hub-device-tools")
    for (const name of Object.keys(DEVICE_ACTIONS)) expect(DEVICE_ACTION_TOOL_DESCRIPTION).toContain(`- ${name}`)
    expect(DEVICE_ACTION_TOOL_DESCRIPTION).toMatch(/sms\.send ⚠/)
    expect(DEVICE_ACTION_TOOL_DESCRIPTION).toContain("contacts.search")
  })

  it("asks for a voice-friendly reply on voice turns", () => {
    expect(formatTurnContextBlock({ deviceContext: { ...phone, voice: true } })).toContain("[Голосовой режим")
    expect(formatTurnContextBlock({ deviceContext: phone })).not.toContain("Голосовой режим")
    expect(formatDeviceContextBlock({ ...phone, voice: true })).not.toContain("Голосовой")
    expect(formatDeviceContextBlock(phone)).toContain("Никогда не говори, что контакта")
  })
})

describe("reminders tool", () => {
  it("creates agent reminders in the phone's time zone and completes them", async () => {
    const sqlite = new Database(":memory:")
    sqlite.exec("CREATE TABLE calendar_events (id text PRIMARY KEY, title text, description text, start_at integer, end_at integer, all_day integer DEFAULT 0, recurrence text, color text, completed integer DEFAULT 0, created_at integer, updated_at integer);")
    for (const s of readFileSync(resolve(process.cwd(), "drizzle/0046_reminders_device_actions.sql"), "utf8").split("--> statement-breakpoint")) if (s.trim()) sqlite.exec(s)
    sqlite.exec("ALTER TABLE reminders ADD liability_id text") // 0048
    sqlite.exec("ALTER TABLE reminders ADD agent_prompt text; ALTER TABLE reminders ADD agent_run_due_at integer") // 0055
    const service = createReminderService(() => drizzle(sqlite, { schema }) as never)
    const handler = createRemindersToolHandler({ sourceChatId: "hub", deviceContext: phone }, () => service)
    const created = parse(await handler({ action: "create", title: "Позвонить маме", dueAtLocal: "2026-10-23T19:00:00+03:00", recurrence: "daily" }))
    expect(created).toMatchObject({ status: "created", reminder: { title: "Позвонить маме", dueAt: "2026-10-23T16:00:00.000Z", timeZone: "Europe/Moscow", recurrence: "FREQ=DAILY" } })
    expect(service.get(created.reminder.id)).toMatchObject({ source: "agent", chatId: "hub" })
    const done = parse(await handler({ action: "complete", id: created.reminder.id }))
    expect(done.reminder.dueAt).toBe("2026-10-24T16:00:00.000Z")
    expect((await handler({ action: "create", title: "x" })).isError).toBe(true)
    // A recurring scheduled task stays on its schedule, and the tool says so.
    const task = parse(await handler({ action: "create", title: "Сводка дня", dueAtLocal: "2026-10-24T08:00:00+03:00", recurrence: "daily", agentPrompt: "Сделай сводку дня" }))
    expect(task.reminder).toMatchObject({ scheduledTask: true })
    expect(parse(await handler({ action: "complete", id: task.reminder.id }))).toMatchObject({ status: "scheduled_task_kept", reminder: { dueAt: "2026-10-24T05:00:00.000Z" } })
  })
})

describe("people tool schema", () => {
  it("keeps every argument entity_link_create reads (regression: targetId was stripped)", async () => {
    const { peopleToolShape } = await import("../mcp-handlers")
    const { z } = await import("zod")
    const args = { action: "entity_link_create", personId: "p1", kind: "project", targetId: "mvioy85xv2t5046h", targetName: "Gora Mobile", note: "ведущий", linkId: "l1" }
    expect(z.object(peopleToolShape).parse(args)).toEqual(args)
  })
})
