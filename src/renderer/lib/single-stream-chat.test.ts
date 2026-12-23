import { describe, expect, it } from "vitest"
import { SingleStreamChat } from "./single-stream-chat"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const tick = (ms = 1) => new Promise((r) => setTimeout(r, ms))
function source() {
  let c: Any
  let cancelled = false
  const stream = new ReadableStream({ start(x) { c = x }, cancel() { cancelled = true } })
  return { stream, say: (chunk: Any) => c.enqueue(chunk), end: () => { c.enqueue({ type: "finish" }); c.close() }, cancelled: () => cancelled }
}

describe("two responses of one chat at once", () => {
  it("do not add a copy of their message on every chunk", async () => {
    const sources: ReturnType<typeof source>[] = []
    const next = async () => { const s = source(); sources.push(s); return s.stream }
    const chat = new SingleStreamChat<Any>({ id: "c", messages: [], transport: { sendMessages: next, reconnectToStream: next } as Any })
    const turns = [chat.sendMessage({ text: "one" } as Any), chat.sendMessage({ text: "two" } as Any)]
    await tick(20)
    sources.forEach((s, i) => { s.say({ type: "start", messageId: `a${i}` }); s.say({ type: "text-start", id: "t" }) })
    for (let k = 0; k < 40; k++) { for (const s of sources) s.say({ type: "text-delta", id: "t", delta: "x" }); await tick() }
    for (const s of sources) s.end()
    await Promise.all(turns)
    const answers = chat.messages.filter((m) => m.role === "assistant")
    expect(answers.map((m) => m.id).sort()).toEqual(["a0", "a1"])
    for (const m of answers) expect((m.parts.find((p: Any) => p.type === "text") as Any).text).toBe("x".repeat(40))
  })

  it("a resume that connects after a send has started is dropped", async () => {
    const sent = source(), resumed = source()
    let connect: (s: ReadableStream) => void = () => {}
    const chat = new SingleStreamChat<Any>({ id: "c", messages: [], transport: { sendMessages: async () => sent.stream, reconnectToStream: () => new Promise((r) => { connect = r }) } as Any })
    const resume = chat.resumeStream()
    const send = chat.sendMessage({ text: "hi" } as Any)
    await tick(10)
    connect(resumed.stream)
    await resume
    expect(resumed.cancelled()).toBe(true)
    sent.say({ type: "start", messageId: "a" }); sent.say({ type: "text-start", id: "t" }); sent.say({ type: "text-delta", id: "t", delta: "ok" }); sent.end()
    await send
    expect(chat.messages.map((m) => m.id).filter((id) => id === "a")).toHaveLength(1)
    expect(chat.status).toBe("ready")
  })

  it("a resume with nothing else running works as before", async () => {
    const resumed = source()
    const chat = new SingleStreamChat<Any>({ id: "c", messages: [], transport: { sendMessages: async () => resumed.stream, reconnectToStream: async () => resumed.stream } as Any })
    const done = chat.resumeStream()
    resumed.say({ type: "start", messageId: "a" }); resumed.say({ type: "text-start", id: "t" }); resumed.say({ type: "text-delta", id: "t", delta: "ok" }); resumed.end()
    await done
    expect(chat.messages.map((m) => m.id)).toEqual(["a"])
  })

  it("keeps the transport it was given, so what the app reads from it (the engine, cleanup) is still there", () => {
    const transport = { provider: "codex", cleanup: () => "cleaned", sendMessages: async () => source().stream, reconnectToStream: async () => null } as Any
    const chat = new SingleStreamChat<Any>({ id: "c", messages: [], transport })
    expect((chat as Any).transport).toBe(transport)
    expect((chat as Any).transport.provider).toBe("codex")
    expect((chat as Any).transport.cleanup()).toBe("cleaned")
  })
})
