/**
 * Root cause of the endless «Загружаю папки»: the main-process client sent every call made in the same tick as ONE
 * HTTP batch (httpBatchLink), and a batch answers only when its slowest call is done. A cheap
 * `projects.listServerDirectories` therefore waited for a multi-MB `chats.get` (or a hung call) in its batch, and
 * nothing ever timed out. This runs the real client against a real HTTP server with a slow and a hung procedure.
 */
import { initTRPC } from "@trpc/server"
import { createHTTPHandler } from "@trpc/server/adapters/standalone"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import superjson from "superjson"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { toForwardedError } from "../facade-router"
import { createServerClient, HEAVY_SERVER_PATHS, LONG_MUTATION_PATHS, ServerCallTimeoutError, type ServerClient } from "../client"

const t = initTRPC.create({ transformer: superjson })
const SLOW_MS = 1_500
const requests: string[] = []
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
let releaseHung: () => void = () => {}
const hung = new Promise<void>((resolve) => { releaseHung = resolve })
const appRouter = t.router({
  fast: t.procedure.query(() => ({ ok: true })),
  slow: t.procedure.query(async () => { await sleep(SLOW_MS); return { slow: true } }),
  hung: t.procedure.query(async () => { await hung; return null }),
  hungWrite: t.procedure.mutation(async () => { await hung; return null }),
  runs: t.router({ start: t.procedure.mutation(async () => { await sleep(SLOW_MS); return { runId: "held" } }) }),
  projects: t.router({ listServerDirectories: t.procedure.query(() => ({ items: [] })) }),
  chats: t.router({ mergePr: t.procedure.mutation(async () => { await sleep(SLOW_MS); return { merged: true } }), get: t.procedure.query(async () => { await sleep(SLOW_MS); return { big: "x".repeat(1024) } }) }),
})

let server: Server
let client: ServerClient

beforeAll(async () => {
  const handler = createHTTPHandler({ router: appRouter, basePath: "/trpc/" })
  server = createServer((req, res) => { requests.push(req.url ?? ""); handler(req, res) })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const { port } = server.address() as AddressInfo
  client = createServerClient({ baseUrl: `http://127.0.0.1:${port}`, getToken: () => "t", log: () => {}, callTimeoutMs: { query: 400, mutation: 400, heavy: 5_000 } })
})
afterAll(async () => {
  releaseHung()
  await client.close()
  server.closeAllConnections()
  server.close()
})
beforeEach(() => { requests.length = 0 })

describe("server calls never wait behind each other", () => {
  it("answers a cheap call as soon as it is ready while a slow call of the same tick is still running", async () => {
    const started = Date.now()
    const slow = client.query("slow")
    const fast = client.query("projects.listServerDirectories")
    await fast
    const fastMs = Date.now() - started
    expect(fastMs).toBeLessThan(SLOW_MS / 2)
    await expect(slow).rejects.toBeInstanceOf(ServerCallTimeoutError) // 400 ms default for ordinary queries
  })

  it("sends heavy procedures (transcripts) in a request of their own, never inside a shared batch", async () => {
    expect(HEAVY_SERVER_PATHS.has("chats.get")).toBe(true)
    const [heavy, cheap] = await Promise.all([client.query("chats.get"), client.query("fast")])
    expect(heavy).toEqual({ big: "x".repeat(1024) })
    expect(cheap).toEqual({ ok: true })
    expect(requests.length).toBe(2)
    expect(requests.every((url) => !url.includes(","))).toBe(true)
  })

  it("batches cheap calls of one tick into one request", async () => {
    await Promise.all([client.query("fast"), client.query("projects.listServerDirectories")])
    expect(requests.length).toBe(1)
  })

  it("turns a hung query into a timeout error instead of spinning forever, and the other calls of its batch still answer", async () => {
    const started = Date.now()
    const hungCall = client.query("hung")
    const cheap = client.query("fast")
    await expect(cheap).resolves.toEqual({ ok: true })
    await expect(hungCall).rejects.toMatchObject({ name: "ServerCallTimeoutError", path: "hung" })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(client.getState()).not.toBe("offline")
  })

  it("lets a known long mutation run past the ordinary mutation limit instead of timing out while the server still works", async () => {
    expect(LONG_MUTATION_PATHS.has("chats.mergePr")).toBe(true)
    await expect(client.mutation("chats.mergePr")).resolves.toEqual({ merged: true }) // 1.5 s > the 400 ms ordinary limit
  })

  it("waits for a held message as long as for heavy work, without taking it for a busy stream", async () => {
    expect(LONG_MUTATION_PATHS.has("runs.start")).toBe(true)
    const held = client.mutation("runs.start")
    await sleep(50)
    // A long call switches the dead-tunnel check off (connection.ts); a message that only waits for its turn must not.
    expect(client.activeLongCalls!()).toBe(0)
    await expect(held).resolves.toEqual({ runId: "held" })
  })

  it("times out a hung mutation too", async () => {
    await expect(client.mutation("hungWrite")).rejects.toBeInstanceOf(ServerCallTimeoutError)
  })

  it("a caller's own abort still wins and is not reported as a timeout", async () => {
    const controller = new AbortController()
    const call = client.query("hung", undefined, { signal: controller.signal })
    setTimeout(() => controller.abort(), 50)
    await expect(call).rejects.not.toBeInstanceOf(ServerCallTimeoutError)
  })
})

describe("what the renderer sees for a timed-out call", () => {
  it("is a TIMEOUT error, not «server unreachable»", async () => {
    const forwarded = toForwardedError(new ServerCallTimeoutError("projects.listServerDirectories", 45_000))
    expect(forwarded.code).toBe("TIMEOUT")
    expect(forwarded.message).toMatch(/did not answer projects\.listServerDirectories within 45 s/)
  })
})
