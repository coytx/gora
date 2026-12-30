import { describe, expect, it, vi } from "vitest"
import { connect, NativeError, neverSent } from "../client"
import { createFrameReader, encodeFrame, FrameError } from "../frames"
import { findCoreBinary, NativeSupervisor } from "../supervisor"
import { featureHealth, featureOf, noteCall, paused, PAUSE_MS, resetNativeHealth } from "../health"
import { answerHostCall, registerHostHandler } from "../host"
import { withNative, setNativeCoreForTests } from "../index"
import { FakeChild } from "./fake-child"

const echo = (child: FakeChild) => {
  child.onCall = (head, body) => child.say({ t: "ok", id: head.id, r: head.p }, body)
}
const code = async (promise: Promise<unknown>): Promise<string> => promise.then(() => "ok", (error: NativeError) => error.code)

describe("frames", () => {
  it("reads frames cut anywhere and several in one chunk", () => {
    const bytes = Buffer.concat([...encodeFrame({ t: "a" }, Buffer.from("xyz")), ...encodeFrame({ t: "b" }), ...encodeFrame({ t: "c" }, Buffer.alloc(70_000, 7))])
    for (const size of [1, 3, 8, 11, 4096, bytes.length]) {
      const got: string[] = []
      const read = createFrameReader((head, body) => got.push(`${String(head.t)}:${body.length}`))
      for (let at = 0; at < bytes.length; at += size) read(bytes.subarray(at, at + size))
      expect(got).toEqual(["a:3", "b:0", "c:70000"])
    }
  })

  it("refuses frames over the limits, on both sides", () => {
    const limits = { head: 100, body: 4 }
    expect(() => encodeFrame({ t: "a" }, Buffer.alloc(5), limits)).toThrow(FrameError)
    const lengths = Buffer.alloc(8)
    lengths.writeUInt32LE(101, 0)
    expect(() => createFrameReader(() => {}, limits)(lengths)).toThrow(FrameError)
    const bad = Buffer.from([2, 0, 0, 0, 0, 0, 0, 0, 0x7b, 0x21])
    expect(() => createFrameReader(() => {})(bad)).toThrow(FrameError)
  })
})

describe("connection", () => {
  it("answers calls with the value and the body as bytes", async () => {
    const child = new FakeChild()
    echo(child)
    const connection = connect(child)
    const reply = await connection.call("ping", { a: 1 }, { body: Buffer.from('{"ready":true}') })
    expect(reply.value).toEqual({ a: 1 })
    expect(Buffer.isBuffer(reply.body) && reply.body.toString()).toBe('{"ready":true}')
    await connection.close()
  })

  it("passes errors, progress and other events on", async () => {
    const child = new FakeChild()
    const events: unknown[] = []
    child.onCall = (head) => {
      child.say({ t: "event", name: "progress", p: { id: head.id, files: 3 } })
      child.say({ t: "event", name: "files.metadata", p: { seq: 1 } })
      child.say({ t: "err", id: head.id, code: "PANIC", message: "boom" })
    }
    const connection = connect(child, { onEvent: (name, p) => events.push([name, p]) })
    const progress: unknown[] = []
    expect(await code(connection.call("x.y", {}, { onProgress: (p) => progress.push(p.files) }))).toBe("PANIC")
    expect(progress).toEqual([3])
    expect(events).toEqual([["files.metadata", { seq: 1 }]])
    await connection.close()
  })

  it("cancels on abort and on timeout, and ignores the late answer", async () => {
    const child = new FakeChild()
    const connection = connect(child)
    const abort = new AbortController()
    const aborted = code(connection.call("slow", {}, { signal: abort.signal }))
    const late = code(connection.call("slow", {}, { timeoutMs: 20 }))
    await new Promise((r) => setTimeout(r, 5))
    abort.abort()
    expect(await aborted).toBe("ABORTED")
    expect(await late).toBe("TIMEOUT")
    expect(child.sent.filter((s) => s.head.t === "cancel").map((s) => s.head.id)).toEqual([1, 2])
    child.say({ t: "ok", id: 1, r: null })
    echo(child)
    expect((await connection.call("ping", 2)).value).toBe(2)
    await connection.close()
  })

  it("refuses another protocol version", async () => {
    const child = new FakeChild(1)
    const connection = connect(child)
    expect(await code(connection.call("ping"))).toBe("VERSION")
    expect(child.killed).toBe("SIGKILL")
  })

  it("rejects what is pending when the process dies or talks nonsense", async () => {
    const child = new FakeChild()
    const connection = connect(child)
    const call = code(connection.call("slow"))
    setTimeout(() => child.exit(1), 5)
    expect(await call).toBe("CRASHED")

    const other = new FakeChild()
    const second = connect(other)
    const pending = code(second.call("slow"))
    setTimeout(() => other.stdout.write(Buffer.alloc(8, 0xff)), 5)
    expect(await pending).toBe("CRASHED")
    expect(other.killed).toBe("SIGKILL")
  })

  it("gives up without a hello", async () => {
    const connection = connect(new FakeChild(null), { helloTimeoutMs: 10 })
    expect(await code(connection.call("ping"))).toBe("UNAVAILABLE")
  })
})

describe("a call that was sent", () => {
  it("is not reported as never started when the process is stopped with it", async () => {
    const child = new FakeChild()
    const connection = connect(child)
    const sent = connection.call("canvas.writeBoard", {}).then(() => null, (error: NativeError) => error)
    await new Promise((r) => setTimeout(r, 5))
    await connection.close()
    expect(neverSent(await sent)).toBe(false)
    expect((await sent)?.code).toBe("CRASHED")
    // one that comes after the stop was not sent
    expect(neverSent(await connection.call("canvas.writeBoard", {}).catch((error: unknown) => error))).toBe(true)
  })
})

describe("supervisor", () => {
  const setup = (hello?: number) => {
    const children: FakeChild[] = []
    const clock = { now: 1000 }
    const supervisor = new NativeSupervisor({
      findBinary: () => "/bin/gora-core",
      spawn: () => {
        const child = new FakeChild(hello)
        echo(child)
        children.push(child)
        return child
      },
      now: () => clock.now,
      log: () => {},
    })
    return { supervisor, children, clock }
  }

  it("starts at the first call, restarts with a growing wait, stops for good", async () => {
    const { supervisor, children, clock } = setup()
    expect(children).toHaveLength(0)
    expect(supervisor.available("ping")).toBe(true)
    await supervisor.call("ping")
    await supervisor.call("ping")
    expect(children).toHaveLength(1)

    children[0]!.exit(1)
    // the first restart is at once
    await supervisor.call("ping")
    expect(children).toHaveLength(2)
    children[1]!.exit(1)
    expect(supervisor.available()).toBe(false)
    expect(await code(supervisor.call("ping"))).toBe("UNAVAILABLE")
    clock.now += 500
    await supervisor.call("ping")
    expect(children).toHaveLength(3)

    // a process that lived long starts the waits over
    clock.now += 120_000
    children[2]!.exit(1)
    await supervisor.call("ping")
    expect(children).toHaveLength(4)

    await supervisor.stop()
    expect(supervisor.available()).toBe(false)
    expect(await code(supervisor.call("ping"))).toBe("UNAVAILABLE")
    expect(children).toHaveLength(4)
  })

  it("starts a process ahead of the first call, and lets a binary that cannot be read be", async () => {
    const children: FakeChild[] = []
    const spawn = () => {
      const child = new FakeChild()
      echo(child)
      children.push(child)
      return child
    }
    const supervisor = new NativeSupervisor({ findBinary: () => __filename, spawn, log: () => {} })
    await supervisor.warm()
    expect(children).toHaveLength(1)
    expect(children[0]!.sent.map((s) => s.head.m)).toEqual(["ping"])
    await supervisor.stop()
    await new NativeSupervisor({ findBinary: () => "/no/such/gora-core", spawn, log: () => {} }).warm()
    expect(children).toHaveLength(1)
  })

  it("remembers a method the binary does not know and does not retry another protocol", async () => {
    const { supervisor, children } = setup()
    await supervisor.call("ping")
    children[0]!.onCall = (head) => children[0]!.say({ t: "err", id: head.id, code: "NO_METHOD", message: "no" })
    expect(await code(supervisor.call("scan.project"))).toBe("NO_METHOD")
    expect(supervisor.available("scan.project")).toBe(false)
    expect(supervisor.available("ping")).toBe(true)

    const old = setup(9)
    expect(await code(old.supervisor.call("ping"))).toBe("VERSION")
    expect(old.supervisor.available()).toBe(false)
  })

  it("has no binary: the caller falls back", async () => {
    const supervisor = new NativeSupervisor({ findBinary: () => null })
    expect(supervisor.available()).toBe(false)
    setNativeCoreForTests(supervisor)
    const native = vi.fn(async () => "rust")
    expect(await withNative("ping", native, async () => "ts")).toBe("ts")
    expect(native).not.toHaveBeenCalled()
    setNativeCoreForTests(null)
  })

  it("ends a process that holds too much memory: an idle one at once, a busy one only far over", async () => {
    const children: FakeChild[] = []
    let rss = 10
    const supervisor = new NativeSupervisor({
      findBinary: () => "/bin/gora-core",
      spawn: () => {
        const child = Object.assign(new FakeChild(), { pid: 4_000_000 })
        child.onCall = (head, body) => { if (head.m !== "slow") child.say({ t: "ok", id: head.id, r: head.p }, body) }
        children.push(child)
        return child
      },
      readRss: () => rss,
      maxRssBytes: 100,
      memoryCheckMs: 5,
      log: () => {},
    })
    const exited = vi.fn()
    supervisor.on("exited", exited)
    await supervisor.call("ping")
    const slow = code(supervisor.call("slow"))
    rss = 120
    await new Promise((r) => setTimeout(r, 30))
    expect(children[0]!.killed).toBeNull()
    rss = 151
    expect(await slow).toBe("CRASHED")
    expect(children[0]!.killed).toBe("SIGKILL")
    expect(exited).toHaveBeenCalledOnce()
    rss = 10
    await supervisor.call("ping")
    rss = 120
    await vi.waitFor(() => expect(children[1]!.killed).toBe("SIGKILL"))
    expect(supervisor.state()).toMatchObject({ running: false, restarts: 1, peakRssBytes: 151 })
    await supervisor.stop()
  })

  it("ends a process that answers neither a call nor a ping, not one that is only slow", async () => {
    let hung = false
    const child = new FakeChild()
    child.onCall = (head) => { if (head.m === "ping" && !hung) child.say({ t: "ok", id: head.id, r: null }) }
    const supervisor = new NativeSupervisor({ findBinary: () => "/bin/gora-core", spawn: () => child, pingTimeoutMs: 20, log: () => {} })
    expect(await code(supervisor.call("slow", {}, { timeoutMs: 10 }))).toBe("TIMEOUT")
    await new Promise((r) => setTimeout(r, 40))
    expect(child.killed).toBeNull()
    hung = true
    expect(await code(supervisor.call("slow", {}, { timeoutMs: 10 }))).toBe("TIMEOUT")
    await vi.waitFor(() => expect(child.killed).toBe("SIGKILL"))
    await supervisor.stop()
  })

  it("finds the binary by GORA_CORE_BIN, else in the resources", () => {
    expect(findCoreBinary({ GORA_CORE_BIN: process.execPath }, () => [])).toBe(process.execPath)
    expect(findCoreBinary({ GORA_CORE_BIN: "/nowhere/gora-core" }, () => [])).toBeNull()
    expect(findCoreBinary({}, () => ["/nowhere"])).toBeNull()
  })
})

describe("host calls", () => {
  const ask = (child: FakeChild, id: number, m: string, body?: Buffer) => child.say({ t: "host", id, m, p: { id }, of: 1 }, body)
  const answers = (child: FakeChild) => child.sent.filter((s) => String(s.head.t).startsWith("host"))

  it("answers with the registered handler, side by side, and passes its refusal on", async () => {
    const child = new FakeChild()
    let release!: () => void
    const held = new Promise<void>((r) => { release = r })
    const off = [
      registerHostHandler("echo", ({ params, body }) => ({ value: params, body })),
      registerHostHandler("held", async () => { await held }),
      registerHostHandler("no", () => { throw Object.assign(new Error("такого чата нет"), { code: "NOT_FOUND" }) }),
      registerHostHandler("big", () => ({ value: 1n })),
    ]
    const connection = connect(child, { onHost: answerHostCall })
    await connection.ready
    ask(child, 1, "held")
    ask(child, 2, "echo", Buffer.from("bytes"))
    ask(child, 3, "no")
    ask(child, 4, "nobody")
    ask(child, 5, "big")
    await vi.waitFor(() => expect(answers(child)).toHaveLength(4))
    expect(connection.busy()).toBe(true)
    const by = (id: number) => answers(child).find((s) => s.head.id === id)!
    expect(by(2)).toMatchObject({ head: { t: "hostOk", r: { id: 2 } }, body: Buffer.from("bytes") })
    expect(by(3).head).toMatchObject({ t: "hostErr", code: "NOT_FOUND", message: "такого чата нет" })
    expect(by(4).head).toMatchObject({ t: "hostErr", code: "NO_HANDLER" })
    expect(by(5).head).toMatchObject({ t: "hostErr", code: "BAD_ANSWER" })
    release()
    await vi.waitFor(() => expect(by(1).head).toEqual({ t: "hostOk", id: 1, r: null }))
    expect(connection.busy()).toBe(false)
    off.forEach((f) => f())
    await connection.close()
  })

  it("aborts the handler and drops its answer on cancel and when the process is gone", async () => {
    const child = new FakeChild()
    const signals: AbortSignal[] = []
    const finish: Array<() => void> = []
    const off = registerHostHandler("wait", ({ signal }) => { signals.push(signal); return new Promise<void>((r) => finish.push(r)) })
    const connection = connect(child, { onHost: answerHostCall })
    await connection.ready
    ask(child, 1, "wait")
    ask(child, 2, "wait")
    await vi.waitFor(() => expect(signals).toHaveLength(2))
    child.say({ t: "hostCancel", id: 1 })
    await vi.waitFor(() => expect(signals[0]!.aborted).toBe(true))
    child.exit(1)
    expect(signals[1]!.aborted).toBe(true)
    finish.forEach((f) => f())
    await new Promise((r) => setTimeout(r, 10))
    expect(answers(child)).toHaveLength(0)
    off()
  })

  it("marks a call made from a handler with the host call it answers", async () => {
    const child = new FakeChild()
    echo(child)
    const connection = connect(child, { onHost: answerHostCall })
    const off = registerHostHandler("nest", async () => ({ value: (await connection.call("ping", "inner")).value }))
    await connection.ready
    ask(child, 7, "nest")
    await vi.waitFor(() => expect(answers(child)).toHaveLength(1))
    await connection.call("ping", "outer")
    expect(child.sent.filter((s) => s.head.t === "call").map((s) => [s.head.p, s.head.u])).toEqual([["inner", 7], ["outer", undefined]])
    off()
    await connection.close()
  })
})

describe("close", () => {
  it("tells a call it had sent from one it never sent", async () => {
    const child = new FakeChild()
    const connection = connect(child)
    const sent = code(connection.call("jobs.compress"))
    await vi.waitFor(() => expect(child.sent.some((s) => s.head.t === "call")).toBe(true))
    const closing = connection.close()
    // it may have done all or part of the work: nobody may take it as never started
    expect(await sent).toBe("CRASHED")
    await closing
    expect(await code(connection.call("jobs.compress"))).toBe("UNAVAILABLE")
    const mute = connect(new FakeChild(null))
    const unsent = code(mute.call("jobs.compress"))
    await mute.close()
    expect(await unsent).toBe("UNAVAILABLE")
  })
})

describe("health", () => {
  it("counts one end of the process once, and pauses canvas and design together", () => {
    resetNativeHealth()
    const died = new NativeError("CRASHED", "one")
    for (let i = 0; i < 8; i++) noteCall("canvas", 1, "CRASHED", 1000, () => {}, died)
    expect(paused("canvas", 1001)).toBe(false)
    for (let i = 0; i < 4; i++) noteCall("canvas", 1, "CRASHED", 1000, () => {}, new NativeError("CRASHED", "next"))
    expect([paused("canvas", 1001), paused("design", 1001), paused("scan", 1001)]).toEqual([true, true, false])
    resetNativeHealth()
  })

  it("counts per feature and pauses one that keeps failing, not for ordinary refusals", () => {
    resetNativeHealth()
    for (let i = 0; i < 20; i++) noteCall("canvas", 2, "INVALID", 1000, () => {})
    expect(paused("canvas", 1000)).toBe(false)
    for (let i = 0; i < 4; i++) noteCall("canvas", 2, "CRASHED", 1000, () => {})
    noteCall("canvas", 8)
    for (let i = 0; i < 4; i++) noteCall("canvas", 2, "CRASHED", 1000, () => {})
    noteCall("canvas", 2, "ABORTED")
    expect(paused("canvas", 1000)).toBe(false)
    const log = vi.fn()
    noteCall("canvas", 2, "TIMEOUT", 1000, log)
    expect(paused("canvas", 1000)).toBe(true)
    expect(paused("canvas", 1000 + PAUSE_MS + 1)).toBe(false)
    expect(log).toHaveBeenCalledOnce()
    expect(featureHealth().canvas).toMatchObject({ calls: 31, failures: 29, maxMs: 8 })
    expect(featureOf("canvas_tool.run")).toBe("canvas")
    resetNativeHealth()
  })
})
