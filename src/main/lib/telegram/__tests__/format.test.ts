/** The Telegram formatting layer: escaping, code-like tokens in prose, markdown, splitting, the plain fallback, localised bits. */
import { describe, expect, it, vi } from "vitest"
import { TelegramApiError } from "../api"
import { cleanName, collapseLongReport, highlightCode, htmlToPlain, localiseDefault, localiseRecommended, plainToHtml } from "../format"
import { markdownToTelegramHtml, renderCaption, renderForTelegram, splitMarkdown } from "../render"
import { Sender } from "../sender"
import { htmlError } from "./mock-bot-api"

const code = (token: string) => `<code>${token}</code>`

describe("escaping", () => {
  it("escapes & < > everywhere and nothing else", () => {
    expect(plainToHtml(`a < b && c > "d"`)).toBe(`a &lt; b &amp;&amp; c &gt; "d"`)
    expect(markdownToTelegramHtml("**<b>** & `x<y`")).toBe("<b>&lt;b&gt;</b> &amp; <code>x&lt;y</code>")
    expect(htmlToPlain("&lt;b&gt; &amp;amp; <b>x</b>")).toBe("<b> &amp; x")
  })
})

describe("code-like tokens in prose", () => {
  it("wraps shas, paths, branches, migration ids and NAME=value", () => {
    const html = highlightCode("Коммиты 5c5b3b66, fc390a5 и bd68a8c в feat/crm-city-promo-20261210, миграция 20261210120000_city_promo, файлы prisma/schema.prisma и src/lib/i18n/index.ts, NODE_ENV=production.")
    expect(html).toBe(`Коммиты ${code("5c5b3b66")}, ${code("fc390a5")} и ${code("bd68a8c")} в ${code("feat/crm-city-promo-20261210")}, миграция ${code("20261210120000_city_promo")}, файлы ${code("prisma/schema.prisma")} и ${code("src/lib/i18n/index.ts")}, ${code("NODE_ENV=production")}.`)
    expect(htmlError(html)).toBeNull()
  })

  it("takes the dot of the sentence out of a NAME=value and a path", () => {
    expect(highlightCode("Задай PORT=3001. Потом см. docs/a.md.")).toBe(`Задай ${code("PORT=3001")}. Потом см. ${code("docs/a.md")}.`)
  })

  it("never wraps ordinary words, numbers, dates, versions or word pairs", () => {
    const prose = [
      "deadbeef", "decade", "facade", "defaced", "1234567", "20261210", "20261210120000", "v1.2.3", "22:04Z", "2026-12-10",
      "and/or", "input/output", "client/server", "км/ч", "TCP/IP", "1.5/2.0", "i.e./e.g", "feat", "a/b", "http://example.com/a/b.html",
      "https://github.com/coytx/gora/blob/main/src/a.ts", "user@host.com/x.y", "ID=1", "Привет, мир", "Выкат денег на прод",
      "ABCDEF1", "ffffffffffffffffffffffffffffffffffffffffffff",
    ]
    for (const text of prose) expect(highlightCode(text), text).toBe(text.replace(/&/g, "&amp;"))
  })

  it("does not look inside inline code, links or already marked text, and works in headings and lists", () => {
    expect(markdownToTelegramHtml("`bd68a8c` и [src/a.ts](https://x.io/a/b.ts)")).toBe(`${code("bd68a8c")} и <a href="https://x.io/a/b.ts">src/a.ts</a>`)
    expect(markdownToTelegramHtml("## Коммит bd68a8c\n- файл src/a.ts\n**feat/x-1** готово")).toBe(`<b>Коммит ${code("bd68a8c")}</b>\n• файл ${code("src/a.ts")}\n<b>${code("feat/x-1")}</b> готово`)
  })
})

describe("markdown of the agents", () => {
  it("converts code, fences, bold, italic, links, quotes and lists", () => {
    const html = markdownToTelegramHtml("Смотри `a < b`, **важно** и _тонко_ [тут](https://e.com/?a=1&b=2)\n- один\n* два\n> цитата\n\n```ts\nconst a = 1 < 2\n```")
    expect(html).toBe("Смотри <code>a &lt; b</code>, <b>важно</b> и <i>тонко</i> <a href=\"https://e.com/?a=1&amp;b=2\">тут</a>\n• один\n• два\n<blockquote>цитата</blockquote>\n\n<pre><code class=\"language-ts\">const a = 1 &lt; 2</code></pre>")
    expect(htmlError(html)).toBeNull()
  })

  it("closes everything it opens, whatever the input", () => {
    for (const source of ["**не закрыто bd68a8c", "```\nнет конца", "_a *b_ c*", "`", "<b>raw</b> src/a.ts", "> > a\n> b a/b.ts"]) expect(htmlError(markdownToTelegramHtml(source)), source).toBeNull()
  })
})

describe("long reports", () => {
  const long = `**Отчёт**\n${"Сделано то-то и то-то, всё проверено. ".repeat(40)}`
  it("puts the body after a bold title into a collapsed quote", () => {
    const [chunk] = renderForTelegram(long, { expandable: true })
    expect(chunk!.html.startsWith("<b>Отчёт</b>\n<blockquote expandable>")).toBe(true)
    expect(chunk!.html.endsWith("</blockquote>")).toBe(true)
    expect(htmlError(chunk!.html)).toBeNull()
  })

  it("leaves short text, code blocks and quotes alone", () => {
    expect(collapseLongReport("<b>T</b>\nкоротко")).toBe("<b>T</b>\nкоротко")
    expect(collapseLongReport(`<pre>${"x".repeat(900)}</pre>`)).toContain("<pre>")
    expect(collapseLongReport(`<pre>${"x".repeat(900)}</pre>`)).not.toContain("expandable")
    expect(renderForTelegram(long)[0]!.html).not.toContain("expandable")
  })
})

describe("limits and splitting", () => {
  const line = (n: number) => `Строка ${n} с коммитом bd68a8c${n} и файлом src/lib/file${n}.ts`
  it("splits on line boundaries, each message within 4096, and never inside an entity", () => {
    const text = Array.from({ length: 400 }, (_, i) => line(i)).join("\n")
    const chunks = renderForTelegram(text, { expandable: true })
    expect(chunks.length).toBeGreaterThan(2)
    for (const chunk of chunks) { expect(chunk.html.length).toBeLessThanOrEqual(4096); expect(htmlError(chunk.html)).toBeNull() }
    const lines = chunks.flatMap((chunk) => htmlToPlain(chunk.html).split("\n")).filter((l) => l.startsWith("Строка "))
    expect(lines).toEqual(Array.from({ length: 400 }, (_, i) => line(i)))
  })

  it("does not cut one long line inside an inline code span", () => {
    const long = `${"слово ".repeat(500)}\`${"x ".repeat(300)}\` ${"слово ".repeat(500)}`
    for (const chunk of splitMarkdown(long)) expect((chunk.match(/`/g)?.length ?? 0) % 2).toBe(0)
  })

  it("keeps a caption within 1024 and ends it on a line boundary", () => {
    const text = Array.from({ length: 80 }, (_, i) => `Строка ${i} bd68a8c${i}`).join("\n")
    const caption = renderCaption(text)!
    expect(caption.html.length).toBeLessThanOrEqual(1024)
    expect(caption.plain.length).toBeLessThanOrEqual(1024)
    expect(htmlError(caption.html.replace(/…$/, ""))).toBeNull()
    expect(renderCaption("  ")).toBeNull()
  })
})

describe("fallback to plain text", () => {
  const parseError = () => new TelegramApiError(400, "Bad Request: can't parse entities: Can't find end tag")
  const sender = (fail: boolean) => {
    const calls: Array<{ text: string; parseMode?: string }> = []
    const api = {
      sendMessage: vi.fn(async (_chat: number, text: string, options: { parseMode?: string }) => {
        calls.push({ text, parseMode: options.parseMode })
        if (fail && options.parseMode === "HTML") throw parseError()
        return { message_id: calls.length }
      }),
      editMessageText: vi.fn(),
      sendDocument: vi.fn(async (_chat: number, _file: unknown, options: { caption?: string; parseMode?: string }) => {
        calls.push({ text: options.caption ?? "", parseMode: options.parseMode })
        if (fail && options.parseMode === "HTML") throw parseError()
        return { message_id: 1 }
      }),
    }
    return { calls, sender: new Sender(api as never, { gapMs: () => 0 }) }
  }

  it("sends markdown as HTML, and as readable plain text when Telegram rejects the entities", async () => {
    const { calls, sender: s } = sender(true)
    await s.sendMarkdown({ chatId: 1 }, "**Готово** в `bd68a8c`")
    expect(calls.map((call) => call.parseMode)).toEqual(["HTML", undefined])
    expect(calls[0]!.text).toBe("<b>Готово</b> в <code>bd68a8c</code>")
    expect(calls[1]!.text).toBe("**Готово** в `bd68a8c`")
  })

  it("sendPlain escapes and marks code, falls back to the original text, and leaves a plain notice as it is", async () => {
    const ok = sender(false)
    await ok.sender.sendPlain({ chatId: 1 }, "Ветка feat/x-1 & a < b")
    await ok.sender.sendPlain({ chatId: 1 }, "Просто текст")
    expect(ok.calls).toEqual([{ text: `Ветка ${code("feat/x-1")} &amp; a &lt; b`, parseMode: "HTML" }, { text: "Просто текст", parseMode: undefined }])
    const bad = sender(true)
    await bad.sender.sendPlain({ chatId: 1 }, "Ветка feat/x-1 & a < b")
    expect(bad.calls[1]).toEqual({ text: "Ветка feat/x-1 & a < b", parseMode: undefined })
  })

  it("sendHtml falls back to the displayed text, with the entities decoded", async () => {
    const { calls, sender: s } = sender(true)
    await s.sendHtml({ chatId: 1 }, "<b>a &lt; b</b> &amp; c")
    expect(calls[1]!.text).toBe("a < b & c")
  })

  it("sends a caption as HTML and falls back to plain", async () => {
    const { calls, sender: s } = sender(true)
    await s.sendDocument({ chatId: 1 }, { name: "a.txt", data: Buffer.from("x") }, "**Файл** `src/a.ts`")
    expect(calls[0]).toEqual({ text: `<b>Файл</b> ${code("src/a.ts")}`, parseMode: "HTML" })
    expect(calls[1]!.parseMode).toBeUndefined()
  })
})

describe("the owner's language", () => {
  const texts = { defaultLine: "Если ответа не будет", recommended: "рекомендую" }
  it("translates «Default if no answer» and «(Recommended)»", () => {
    expect(localiseDefault("Выкатить?\nDefault if no answer: объединить.", texts)).toBe("Выкатить?\nЕсли ответа не будет: объединить.")
    expect(localiseDefault("Нужно? Default if no answer: нет", texts)).toBe("Нужно? Если ответа не будет: нет")
    expect(localiseDefault("The default if no answer is yes", texts)).toBe("The default if no answer is yes")
    expect(localiseRecommended("Объединить и выложить (Recommended)", texts)).toBe("Объединить и выложить (рекомендую)")
  })

  it("does not take «-» or an empty name for a name", () => {
    expect(cleanName("-")).toBe("")
    expect(cleanName("  ")).toBe("")
    expect(cleanName(null)).toBe("")
    expect(cleanName("Роман")).toBe("Роман")
    expect(cleanName("R2")).toBe("R2")
  })
})
