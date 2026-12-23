import { describe, expect, it } from "vitest"
import { dayPartOfHour, deviceContextSchema, formatTurnContextBlock, isoInZone, isVoiceTurn, splitVoiceReply } from "../../../../shared/device-context"
import { toSpeakable } from "../../voice/speakable"
import { buildHubSystemPrompt } from "../hub-prompt"
import { withHubRuntimeIdentity } from "../hub-role"
import { withTurnContext } from "../../openai-compatible/runtime"

const phoneAt = (localTime: string) => deviceContextSchema.parse({
  localTime, timeZone: "Europe/Moscow", platform: "android",
  location: { lat: 55.7558, lon: 37.6173, city: "Москва", fixedAt: "2026-10-24T02:20:00+03:00" },
  battery: { level: 41, charging: false },
})

describe("per-turn time context", () => {
  it("a resumed session gets the new time 10h later, marked current; the old block reads as historical", () => {
    const first = new Date("2026-10-23T23:21:00Z") // 02:21 MSK
    const later = new Date(first.getTime() + 10 * 3_600_000 + 22 * 60_000) // 12:43 MSK
    const turn1 = withHubRuntimeIdentity("который час?", formatTurnContextBlock({ now: first, deviceContext: phoneAt("2026-10-24T02:21:00+03:00") }))
    const turn2 = withHubRuntimeIdentity("а теперь?", formatTurnContextBlock({ now: later, deviceContext: phoneAt("2026-10-24T12:43:00+03:00") }))
    // What the model sees on resume: the persisted first turn + its reply, then the new turn.
    const context = [turn1, "Сейчас 02:21.", turn2]
    expect(turn1).toContain("[Контекст хода — на момент ЭТОГО сообщения, 2026-10-24T02:21:00+03:00]")
    expect(turn2).toContain("Сейчас (часы сервера, синхронизированы): 2026-10-24T12:43:00+03:00, суббота, часовой пояс Europe/Moscow. Это текущее время.")
    expect(turn2).toContain("Время телефона при отправке этого сообщения: 2026-10-24T12:43:00+03:00 (совпадает с сервером)")
    expect(turn2).toContain("определено 10 ч 23 мин назад")
    expect(turn2).toContain("Батарея: 41%")
    expect(context.at(-1)!.indexOf("Это текущее время")).toBeLessThan(context.at(-1)!.indexOf("а теперь?"))
    const system = buildHubSystemPrompt({ deviceContext: phoneAt("2026-10-24T12:43:00+03:00") })
    expect(system).toContain("ПОСЛЕДНЕГО сообщения пользователя")
    expect(system).toContain("никогда не бери оттуда текущее время")
    expect(system).toContain("никогда не говори, что они неточны")
    // Volatile values never sit in the (cached) system prompt.
    expect(system).not.toContain("12:43")
    expect(system).not.toContain("55.7558")
    expect(system).not.toMatch(/Current date/)
  })

  it("without phone data the server time comes in the fallback zone, and the gap is explicit", () => {
    const block = formatTurnContextBlock({ now: new Date("2026-10-24T09:43:00Z"), fallbackTimeZone: "Europe/Moscow" })
    expect(block).toContain("2026-10-24T12:43:00+03:00, суббота")
    expect(formatTurnContextBlock({ now: new Date("2026-10-24T09:43:00Z"), deviceContext: { platform: "android" } }))
      .toContain("Телефон не прислал время и место")
    expect(formatTurnContextBlock({ now: new Date("2026-10-24T09:43:00Z"), fallbackTimeZone: "Not/AZone" })).toContain("часовой пояс UTC")
    expect(isoInZone(new Date("2026-07-01T12:00:00Z"), "America/New_York")).toBe("2026-07-01T08:00:00-04:00")
  })

  it("flags a phone clock that is off", () => {
    const block = formatTurnContextBlock({ now: new Date("2026-10-24T09:43:00Z"), deviceContext: phoneAt("2026-10-24T02:21:00+03:00") })
    expect(block).toContain("отправлено 10 ч 22 мин назад или часы телефона отстают")
  })

  it("OpenAI-compatible: only the latest user message carries the block", () => {
    const messages = withTurnContext([
      { role: "user", content: "первый" }, { role: "assistant", content: "ответ" }, { role: "user", content: "второй" },
    ], "[Контекст хода]")
    expect(messages[0]!.content).toBe("первый")
    expect(messages[2]!.content).toBe("[Контекст хода]\n\nвторой")
  })

  it("voice mode: the same question gets the voice rules only with the flag, in the turn block", () => {
    const now = new Date("2026-10-24T09:43:00Z")
    const question = "Какие у меня долги?"
    const text = withHubRuntimeIdentity(question, formatTurnContextBlock({ now, deviceContext: { timeZone: "Europe/Moscow" } }))
    const voice = withHubRuntimeIdentity(question, formatTurnContextBlock({ now, deviceContext: deviceContextSchema.parse({ timeZone: "Europe/Moscow", voiceMode: true }) }))
    expect(text).not.toContain("Голосовой режим")
    expect(voice).toContain("[Голосовой режим — ОБЯЗАТЕЛЬНЫЙ формат ответа")
    expect(voice).toContain("1–2 коротких предложения")
    expect(voice).toContain("<display>")
    expect(voice.indexOf("Голосовой режим")).toBeLessThan(voice.indexOf(question))
    expect(buildHubSystemPrompt({ deviceContext: { voiceMode: true } })).not.toContain("ОБЯЗАТЕЛЬНЫЙ формат")
    expect(isVoiceTurn({ outputMode: "voice" })).toBe(true)
    expect(isVoiceTurn({ voice: true })).toBe(true)
    expect(isVoiceTurn({ voice: true, outputMode: "text" })).toBe(false)
    expect(isVoiceTurn({ voiceMode: false })).toBe(false)
  })

  it("a voice reply splits into a short markdown-free speak part and a display part", () => {
    const reply = "Долгов три, всего сорок две тысячи рублей. Самый срочный: карта, платёж третьего ноября.\n<display>\n| Долг | Сумма |\n|---|---|\n| Карта | 30 000 ₽ |\n</display>"
    const split = splitVoiceReply(reply)
    expect(split.speakComplete).toBe(true)
    expect(split.speak.length).toBeLessThan(300)
    expect(split.speak).not.toMatch(/[|*#`]|<display>/)
    expect(toSpeakable(split.speak)).toBe(split.speak)
    expect(split.display).toContain("| Карта | 30 000 ₽ |")
    // Streaming: a half-received marker never reaches TTS.
    expect(splitVoiceReply("Готово, будильник на семь тридцать. <disp")).toEqual({ speak: "Готово, будильник на семь тридцать.", display: null, speakComplete: false })
    expect(splitVoiceReply("Готово.")).toEqual({ speak: "Готово.", display: null, speakComplete: false })
  })
})

describe("small talk, tact and the part of the day", () => {
  it("names the part of the day for a text turn, a voice turn and a turn without a phone (server zone)", () => {
    const night = new Date("2026-12-20T00:24:00Z") // 03:24 MSK
    const text = formatTurnContextBlock({ now: night, deviceContext: { timeZone: "Europe/Moscow" } })
    expect(text).toContain("Часть суток у владельца: ночь (03:24, воскресенье)")
    const voice = formatTurnContextBlock({ now: night, deviceContext: deviceContextSchema.parse({ timeZone: "Europe/Moscow", voiceMode: true }) })
    expect(voice).toContain("Часть суток у владельца: ночь (03:24")
    expect(voice).toContain("Приветствие и small talk")
    // No phone data at all: the fallback (server) zone still gives the clock and the part of the day.
    expect(formatTurnContextBlock({ now: night, fallbackTimeZone: "Europe/Moscow" })).toContain("ночь (03:24, воскресенье)")
    expect(formatTurnContextBlock({ now: night, fallbackTimeZone: "America/New_York" })).toContain("вечер (19:24, суббота)")
  })

  it("day part boundaries", () => {
    expect([0, 4, 5, 11, 12, 16, 17, 22, 23].map(dayPartOfHour)).toEqual(["ночь", "ночь", "утро", "утро", "день", "день", "вечер", "вечер", "ночь"])
  })

  it("the system prompt keeps small talk short, memory as background, tone by time, no battery chatter", () => {
    const system = buildHubSystemPrompt({})
    expect(system).toContain("## Tact and small talk")
    expect(system).toContain("one or two short, natural sentences")
    expect(system).toContain("background for understanding, not a list of topics")
    expect(system).toContain("unless the owner brings it up in this conversation now")
    expect(system).toContain("at night be quiet and brief")
    expect(system).toContain("at most 10% and not charging")
    // The clock itself is still only in the per-turn block.
    expect(system).not.toContain("03:24")
  })
})
