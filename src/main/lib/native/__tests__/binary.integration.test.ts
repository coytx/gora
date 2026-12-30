/** The real `gora-core` (`GORA_CORE_BIN`) under the client and the supervisor. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ExtractResult } from "../../structure/extract/types"
import { NativeError } from "../client"
import { featureHealth, resetNativeHealth } from "../health"
import { registerHostHandler } from "../host"
import { nativeStatus, setNativeCoreForTests } from "../index"
import { scanProject } from "../project-scan"
import { NativeSupervisor, type SupervisorOptions } from "../supervisor"

const binary = process.env.GORA_CORE_BIN

const code = async (promise: Promise<unknown>): Promise<string> => promise.then(() => "ok", (error: NativeError) => error.code)
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe.skipIf(!binary || !existsSync(binary))("gora-core", () => {
  let supervisor: NativeSupervisor
  const lines: string[] = []
  const off: Array<() => void> = []
  const start = (options: SupervisorOptions = {}) => (supervisor = new NativeSupervisor({ log: (line) => lines.push(line), ...options }))
  const handle = (...args: Parameters<typeof registerHostHandler>) => off.push(registerHostHandler(...args))
  const host = <T = unknown>(m: string, p?: unknown, extra: Record<string, unknown> = {}, options = {}) =>
    supervisor.call<T>("ping.host", { m, p, ...extra }, options)

  beforeEach(() => { lines.length = 0; resetNativeHealth(); start() })
  afterEach(async () => {
    off.splice(0).forEach((f) => f())
    setNativeCoreForTests(null)
    await supervisor.stop()
  })

  it("answers ping with its parameters and body, half surrogate pairs and large bodies unchanged", async () => {
    const params = { text: "привет \ud83d", "key\udc00": ["\udfff\ud800", "😀", "\u{F0900}"] }
    const small = await supervisor.call("ping", params)
    expect(small.value).toEqual(params)
    expect(Object.keys(small.value as object)).toEqual(["text", "key\udc00"])
    const body = Buffer.alloc(96 * 1024 * 1024)
    for (let at = 0; at < body.length; at += 4096) body.writeUInt32LE(at, at)
    const reply = await supervisor.call("ping", { long: "я".repeat(3_000_000) }, { body })
    expect((reply.value as { long: string }).long.length).toBe(3_000_000)
    expect(reply.body.equals(body)).toBe(true)
    expect(await code(supervisor.call("no.such"))).toBe("NO_METHOD")
    expect(supervisor.available("no.such")).toBe(false)
  }, 60_000)

  it("calls back to Node, many at once, with bytes both ways and the handler's own refusal", async () => {
    handle("twice", ({ params, body }) => ({ value: (params as { n: number }).n * 2, body: Buffer.concat([body, body]) }))
    handle("refuse", () => { throw Object.assign(new Error("нет такого проекта \ud83d"), { code: "NOT_FOUND" }) })
    const big = Buffer.alloc(8 * 1024 * 1024, 7)
    const replies = await Promise.all(Array.from({ length: 200 }, (_, n) => supervisor.call("ping.host", { m: "twice", p: { n } }, { body: n === 0 ? big : Buffer.from(`${n};`) })))
    expect(replies.map((r) => r.value)).toEqual(Array.from({ length: 200 }, (_, n) => n * 2))
    expect(replies[0]!.body.length).toBe(2 * big.length)
    expect(replies[7]!.body.toString()).toBe("7;7;")
    await expect(host("refuse")).rejects.toMatchObject({ code: "NOT_FOUND", message: "нет такого проекта \ud83d" })
    expect(await code(host("nobody"))).toBe("NO_HANDLER")
  }, 60_000)

  it("lets handlers call back into the same lane and key while more requests wait than it has threads", async () => {
    handle("leaf", ({ params }) => ({ value: params }))
    handle("inner", async ({ params }) => ({ value: (await host("leaf", params, { key: "root" })).value }))
    handle("outer", async ({ params }) => ({ value: (await host("inner", params, { key: "root" })).value }))
    const keyed = await Promise.all(Array.from({ length: 40 }, (_, n) => host("outer", n, { key: "root" }, { timeoutMs: 20_000 })))
    expect(keyed.map((r) => r.value)).toEqual(Array.from({ length: 40 }, (_, n) => n))
    for (const lane of ["quick", "long", "heavy"]) {
      handle("again", async ({ params }) => ({ value: (await host("leaf", params, { lane })).value }))
      const many = await Promise.all(Array.from({ length: 60 }, (_, n) => host("again", n, { lane }, { timeoutMs: 20_000 })))
      expect(many.map((r) => r.value)).toEqual(Array.from({ length: 60 }, (_, n) => n))
    }
  }, 90_000)

  it("does not queue a call back behind a key held further up", async () => {
    handle("leaf", () => ({ value: 1 }))
    handle("second", async () => ({ value: (await host("leaf", null, { key: "a" }, { timeoutMs: 5000 })).value }))
    handle("first", async () => ({ value: (await host("second", null, { key: "b" }, { timeoutMs: 5000 })).value }))
    expect((await host("first", null, { key: "a" }, { timeoutMs: 5000 })).value).toBe(1)
  })

  it("tells the handler when the answer is not wanted: cancel, abort, its own time", async () => {
    const signals: AbortSignal[] = []
    handle("never", ({ signal }) => { signals.push(signal); return new Promise<void>(() => {}) })
    const abort = new AbortController()
    const aborted = code(host("never", null, {}, { signal: abort.signal }))
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    abort.abort()
    expect(await aborted).toBe("ABORTED")
    await vi.waitFor(() => expect(signals[0]!.aborted).toBe(true))
    expect(await code(host("never", null, { timeoutMs: 50 }))).toBe("TIMEOUT")
    await vi.waitFor(() => expect(signals[1]!.aborted).toBe(true))
    expect((await supervisor.call("ping", 1)).value).toBe(1)
  })

  it("survives kill -9 in the middle: the call fails, the handler is told, the next call starts another", async () => {
    let signal: AbortSignal | undefined
    handle("never", (call) => { signal = call.signal; return new Promise<void>(() => {}) })
    const started = vi.fn()
    supervisor.on("started", started)
    const call = code(host("never"))
    await vi.waitFor(() => expect(signal).toBeDefined())
    const first = supervisor.state().pid!
    process.kill(first, "SIGKILL")
    expect(await call).toBe("CRASHED")
    expect(signal!.aborted).toBe(true)
    expect((await supervisor.call("ping", 2)).value).toBe(2)
    expect(supervisor.state().pid).not.toBe(first)
    expect(supervisor.state()).toMatchObject({ running: true, restarts: 1, lastExit: "gora-core ended (SIGKILL)" })
    expect(lines).toEqual(["gora-core ended (SIGKILL); restart 1 at the next call"])
    expect(started).toHaveBeenCalledTimes(2)
    expect(featureHealth().ping).toMatchObject({ calls: 2, failures: 1 })
  })

  it("ends a process that stopped answering", async () => {
    start({ pingTimeoutMs: 200 })
    await supervisor.call("ping")
    const pid = supervisor.state().pid!
    process.kill(pid, "SIGSTOP")
    expect(await code(supervisor.call("ping", null, { timeoutMs: 100 }))).toBe("TIMEOUT")
    expect(await code(supervisor.call("scan.detect", { root: "/" }, { timeoutMs: 100 }))).toBe("TIMEOUT")
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 })
    expect((await supervisor.call("ping", 3)).value).toBe(3)
  }, 20_000)

  it("watches the memory of the process", async () => {
    start({ maxRssBytes: 1024, memoryCheckMs: 50 })
    await supervisor.call("ping")
    const pid = supervisor.state().pid!
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 })
    expect(supervisor.state().peakRssBytes).toBeGreaterThan(1024 * 1024)
    expect(lines.join("\n")).toContain("of memory and was ended")
  })

  describe("the project scan", () => {
    let root: string
    const write = (rel: string, text: string) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true })
      writeFileSync(join(root, rel), text)
    }
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "gora-scan-"))
      write("package.json", JSON.stringify({ name: "a", dependencies: { hono: "4" } }))
      write("src/index.ts", "import { Hono } from 'hono'\nconst app = new Hono()\napp.get('/a', (c) => c.text('x'))\napp.post('/пост', (c) => c.json({}))\nexport default app\n")
      setNativeCoreForTests(supervisor)
    })
    afterEach(() => rmSync(root, { recursive: true, force: true }))

    it("gives what TypeScript gives, over the real pipes", async () => {
      const log: string[] = []
      let done!: Promise<void>
      const mine = await scanProject({ root }, { mode: "shadow", log: (l) => log.push(l), onShadow: (d) => { done = d } })
      await done
      expect(log[0]).toMatch(/^scan shadow: same; ts \d+ ms, native \d+ ms, \d+ files$/)
      const theirs = await scanProject({ root }, { mode: "on", log: (l) => log.push(l) })
      expect(theirs.items).toEqual(mine.items)
      expect(log).toHaveLength(1)
      expect(nativeStatus().features.scan).toMatchObject({ calls: 2, failures: 0, fallbacks: 0 })
    }, 60_000)

    it("is TypeScript's when the process is killed in the middle of it, and when there is no binary", async () => {
      for (let i = 0; i < 1500; i++) write(`src/m${i}/r.ts`, `import { Hono } from 'hono'\nexport const r${i} = new Hono()\nr${i}.get('/m${i}', (c) => c.text('x'))\n`.repeat(3))
      const log: string[] = []
      await supervisor.call("ping")
      const typescript = vi.fn(async () => ({ items: [], stacks: [], filesScanned: -1, truncated: false, warnings: [], durationMs: 0 }) as unknown as ExtractResult)
      const running = scanProject({ root, budgetMs: 120_000 }, { mode: "on", typescript, log: (l) => log.push(l) })
      await pause(30)
      process.kill(supervisor.state().pid!, "SIGKILL")
      expect((await running).filesScanned).toBe(-1)
      expect(log[0]).toContain("gora-core ended (SIGKILL)")
      expect(nativeStatus().features.scan).toMatchObject({ failures: 1, fallbacks: 1 })

      await supervisor.stop()
      start({ findBinary: () => null })
      setNativeCoreForTests(supervisor)
      expect((await scanProject({ root }, { mode: "on", typescript, log: (l) => log.push(l) })).filesScanned).toBe(-1)
      expect(typescript).toHaveBeenCalledTimes(2)
    }, 60_000)
  })
})
