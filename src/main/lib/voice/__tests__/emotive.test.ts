import { describe, expect, it, vi } from "vitest"
import { resetEmotiveHealth, synthesizeWith } from "../engines"
import { emotiveGender, normalizeEmotion, parseSaySegments, splitSentences, stripSayTags } from "../emotive"
import { splitVoiceReply, stripSayTagsForDisplay } from "../../../../shared/device-context"

describe("emotive helpers", () => {
  it("parses <say emotion> segments, defaults untagged to neutral", () => {
    const segs = parseSaySegments('Привет. <say emotion="happy">Рад тебя слышать!</say> Как дела?')
    expect(segs).toEqual([
      { text: "Привет.", emotion: "neutral" },
      { text: "Рад тебя слышать!", emotion: "happy" },
      { text: "Как дела?", emotion: "neutral" },
    ])
  })

  it("maps unknown emotions to neutral and is case-insensitive", () => {
    expect(normalizeEmotion("WARM")).toBe("warm")
    expect(normalizeEmotion("ecstatic")).toBe("neutral")
    expect(parseSaySegments('<say emotion="bogus">Текст</say>')[0]!.emotion).toBe("neutral")
  })

  it("strips tags for display but plain text is unchanged", () => {
    expect(stripSayTags('<say emotion="sad">Мне жаль.</say>')).toBe("Мне жаль.")
    expect(stripSayTags("Обычный текст")).toBe("Обычный текст")
  })

  it("derives gender from the voice id", () => {
    expect(emotiveGender("emotive-male")).toBe("male")
    expect(emotiveGender("emotive-female")).toBe("female")
    expect(emotiveGender(null)).toBe("female")
  })

  it("splits sentences keeping punctuation", () => {
    expect(splitSentences("Раз. Два! Три?")).toEqual(["Раз.", "Два!", "Три?"])
  })

  it("splitVoiceReply keeps say tags in speak but removes them from display", () => {
    const short = splitVoiceReply('<say emotion="warm">Готово, напомню в семь.</say>')
    expect(short.speak).toContain("<say")
    expect(short.display).toBe("Готово, напомню в семь.")
    // no tags → display stays null (unchanged behaviour)
    expect(splitVoiceReply("Готово, напомню в семь.").display).toBeNull()
  })

  it("stripSayTagsForDisplay removes only the tags", () => {
    expect(stripSayTagsForDisplay('A <say emotion="happy">B</say> C')).toBe("A B C")
  })
})

describe("emotive guard", () => {
  it("finishes a stuck sentence in Piper and skips the engine for a while", async () => {
    vi.useFakeTimers()
    resetEmotiveHealth()
    const urls: string[] = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      urls.push(String(url))
      if (!String(url).includes("omni")) return new Response(new Uint8Array(4))
      // 200 at once, then no audio until aborted: what the stuck sidecar did.
      return new Response(new ReadableStream({ start: (c) => init.signal!.addEventListener("abort", () => c.error(init.signal!.reason)) }))
    }) as never
    const settings = { emotiveUrl: "http://omni", localUrl: "http://speech" } as never
    const speak = async () => {
      const out = await synthesizeWith("emotive", {}, settings, { text: "Готово.", format: "pcm", speed: 1 }, fetchImpl)
      let bytes = 0
      for await (const chunk of out.chunks) bytes += chunk.length
      return { engine: out.engine, bytes }
    }
    const first = speak()
    await vi.advanceTimersByTimeAsync(6_100)
    expect(await first).toEqual({ engine: "emotive", bytes: 4 })
    expect(await speak()).toEqual({ engine: "local", bytes: 4 })
    expect(urls.filter((u) => u.includes("omni"))).toHaveLength(1)
    resetEmotiveHealth()
    vi.useRealTimers()
  })
})
