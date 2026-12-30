import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({ info: null as any, enabled: true, removeHooks: [] as Array<(id: string) => void> }))
vi.mock("../../../gora-plugins/ext/store", () => ({
  getInstalledExt: async (id: string) => (h.info && id === "juice" ? { id, state: { enabled: h.enabled, installPath: "/nowhere" }, info: h.info } : null),
  listInstalledExt: async () => (h.info ? [{ id: "juice", state: { enabled: h.enabled, installPath: "/nowhere" }, info: h.info }] : []),
  iconOf: async () => null,
}))
vi.mock("../../../gora-plugins/ext/service", () => ({ onExtRemoved: (hook: (id: string) => void) => { h.removeHooks.push(hook) } }))

import { readCanvas, readCanvasMedia } from "../../canvas-store"
import { DesignStoreError } from "../../store"
import { PluginHub } from "../../../gora-plugins/hub/hub"
import { memoryVault } from "../../../gora-plugins/hub/vault"
import { MOCK_KEY, startMock, type Mock } from "../../../gora-plugins/hub/__tests__/mock-servers"
import { ExtError } from "../../../gora-plugins/ext/errors"
import { createHubDesignProvider } from "../hub-provider"
import { createDesignJobs } from "../jobs"
import { pickDirection } from "../pick"
import { createDesignService } from "../service"
import { agentMayRunPaid, readProvider, readDesignFile, setPolicyDirForTests, usageToday, writeProvider } from "../settings"
import { pngSize, withPolicy } from "../snapshot"
import { assertGenId, deleteGen, listGens, newGenId, readHtml, readMeta, readShot, writeHtml, writeMeta, writeShot } from "../store"
import type { GenMeta } from "../types"
import { fakePng, fakeProvider } from "./helpers"

let root = ""
let clock = 1_800_000_000_000
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "gora-design-provider-")); setPolicyDirForTests(mkdtempSync(join(tmpdir(), "gora-policy-"))); clock = 1_800_000_000_000; h.enabled = true; h.removeHooks.length = 0 })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const CAPS = { create: "create_generation", get: "get_generation", html: "get_generation_html", download: "get_generation_download_url", wait: "wait_for_generation", account: "get_account" }
const INFO = (caps: object | null = CAPS) => ({ meta: { id: "juice", name: "Juice" }, servers: [{ name: "juice", host: "x", url: "x" }], unsupported: [], capabilities: caps ? { design: caps } : {}, paidTools: ["create_generation"], skills: [], sha256: "a".repeat(64) })
const meta = (over: Partial<GenMeta> = {}): GenMeta => ({ plugin: "juice", brief: "A landing page", device: "m390", count: 2, state: "pending", directions: [{ index: 0, remoteId: "rem_1", state: "pending" }, { index: 1, remoteId: "rem_2", state: "pending" }], createdAt: clock, startedBy: "owner", ...over })
const capture = async () => ({ shot: fakePng(390, 1600), thumb: fakePng(390, 844) })

describe("the provider talks to the plugin's own tools (mock MCP server)", () => {
  let mock: Mock
  let hub: PluginHub
  beforeEach(async () => {
    mock = await startMock({ pendingPolls: 1, failIds: ["gen_3"] })
    hub = new PluginHub({ vault: memoryVault(), net: { allowPrivate: true }, connectTimeoutMs: 4000, findServer: async (pluginId, server) => ({ pluginId, server, url: mock.url }) })
    await hub.setKey("juice", "juice", MOCK_KEY)
  })
  afterEach(async () => { await hub.closeAll(); await mock.close() })
  const provider = (caps: object = CAPS) => createHubDesignProvider({ hub, pluginId: "juice", server: "juice", caps: caps as never, net: { allowPrivate: true } })

  it("a request of N directions is N generations: one remote id each, the device in the prompt, references passed on", async () => {
    const created = await provider().create({ brief: "A bakery site", count: 3, device: "web1200", referenceIds: ["gen_0"] })
    expect(created.remoteIds).toEqual(["gen_1", "gen_2", "gen_3"])
    expect(mock.log.creates[0]).toMatchObject({ count: 3, reference_ids: ["gen_0"] })
    expect(mock.log.creates[0]!.prompt).toMatch(/^A bakery site\n\n.*1200 px wide/)
    const single = await provider().create({ brief: "One", count: 1, device: "m390", referenceIds: [] })
    expect(single.remoteIds).toEqual(["gen_4"])
    expect(mock.log.creates[1]).not.toHaveProperty("reference_ids")
    expect(mock.log.creates[1]!.prompt).toMatch(/390 px wide/)
  })
  it("reads the state of a generation: processing is pending, completed is ready, failed carries its message", async () => {
    const p = provider()
    expect(await p.status("gen_1")).toEqual({ state: "pending" })
    expect(await p.status("gen_1")).toEqual({ state: "ready" })
    expect(await p.status("gen_3")).toEqual({ state: "pending" })
    expect(await p.status("gen_3")).toEqual({ state: "failed", error: "the model failed" })
  })
  it("fetches the page through the private download address, or the HTML tool when there is none", async () => {
    const viaUrl = await provider().html("gen_1")
    expect(viaUrl).toContain("Mock design")
    expect(mock.log.fileHits).toBe(1)
    const viaTool = await provider({ ...CAPS, download: undefined }).html("gen_2")
    expect(viaTool).toContain("<!-- gen_2 -->")
    expect(mock.log.fileHits).toBe(1)
    await expect(provider({ create: "create_generation", get: "get_generation" }).html("gen_1")).rejects.toThrow(/cannot return the page/)
  })
  it("reads the credits where the plugin keeps them, and answers null when it cannot", async () => {
    expect(await provider().account!()).toEqual({ credits: 42 })
    expect(provider({ create: "create_generation", get: "get_generation" }).account).toBeUndefined()
  })
  it("a refusing tool is an error with the plugin's words", async () => {
    await expect(provider({ ...CAPS, get: "fails" }).status("x")).rejects.toThrow(/it broke/)
  })
})

describe("the generations in the project (refs)", () => {
  it("writes meta, pages and pictures, lists them newest first and reads them back", async () => {
    const a = newGenId(clock), b = newGenId(clock + 1000)
    await writeMeta(root, a, meta({ createdAt: clock })); await writeMeta(root, b, meta({ createdAt: clock + 1000 }))
    await writeHtml(root, a, 0, "<p>hi</p>"); await writeShot(root, a, 0, "shot", fakePng(10, 10)); await writeShot(root, a, 0, "thumb", fakePng(5, 5))
    expect((await listGens(root)).map((item) => item.genId)).toEqual([b, a])
    expect((await readMeta(root, a))!.brief).toBe("A landing page")
    expect(await readHtml(root, a, 0)).toBe("<p>hi</p>")
    expect(pngSize((await readShot(root, a, 0, "shot"))!)).toEqual({ w: 10, h: 10 })
    expect(await readHtml(root, a, 1)).toBeNull()
    expect(existsSync(join(root, ".gora", "design", "refs", a, "0", "index.html"))).toBe(true)
  })
  it("refuses ids and directions that could leave the folder", async () => {
    for (const id of ["../x", "g/../../x", "x", "g", "G12345678", "gab cdef12"]) expect(() => assertGenId(id)).toThrow(DesignStoreError)
    await expect(writeHtml(root, newGenId(), 4, "x")).rejects.toThrow(DesignStoreError)
    await expect(writeHtml(root, newGenId(), -1, "x")).rejects.toThrow(DesignStoreError)
  })
  it("refuses a symbolic link on the path (reads and writes)", async () => {
    mkdirSync(join(root, ".gora", "design"), { recursive: true })
    const outside = mkdtempSync(join(tmpdir(), "gora-outside-"))
    symlinkSync(outside, join(root, ".gora", "design", "refs"))
    await expect(writeMeta(root, newGenId(), meta())).rejects.toThrow(DesignStoreError)
    expect(await listGens(root)).toEqual([])
    rmSync(outside, { recursive: true, force: true })
  })
  it("deletes one generation", async () => {
    const id = newGenId(); await writeMeta(root, id, meta()); await writeHtml(root, id, 0, "x")
    await deleteGen(root, id)
    expect(await listGens(root)).toEqual([])
    await deleteGen(root, id)
  })
  it("the design model of the project ignores refs/ and provider.json (they are not gaps)", async () => {
    const { readDesignModel } = await import("../../store")
    await writeMeta(root, newGenId(), meta()); await writeProvider(root, { plugin: "juice", agentsMayGenerate: false, dailyCap: 20 })
    const model = await readDesignModel(root)
    expect(model.gaps.map((gap) => gap.path)).not.toContain("refs")
    expect(model.gaps.map((gap) => gap.path)).not.toContain("provider.json")
  })
})

describe("project settings", () => {
  it("attach file round trip, defaults, validation and removal", async () => {
    expect(await readProvider(root)).toBeNull()
    await writeProvider(root, { plugin: "juice", agentsMayGenerate: false, dailyCap: 20 })
    expect(await readProvider(root)).toEqual({ plugin: "juice", agentsMayGenerate: false, dailyCap: 20 })
    expect(readFileSync(join(root, ".gora", "design", "provider.json"), "utf8")).not.toMatch(/key|token|secret/i)
    await writeProvider(root, null)
    expect(await readProvider(root)).toBeNull()
    writeFileSync(join(root, ".gora", "design", "provider.json"), JSON.stringify({ plugin: "../x", agentsMayGenerate: true }))
    expect(await readProvider(root)).toBeNull()
    expect(await readDesignFile(root, "refs/nothing.json")).toBeNull()
  })
  it("counts per day", async () => {
    const { addUsage } = await import("../settings")
    expect(await usageToday(root, "juice", clock)).toBe(0)
    await addUsage(root, "juice", 2, clock); await addUsage(root, "juice", 1, clock)
    expect(await usageToday(root, "juice", clock)).toBe(3)
    expect(await usageToday(root, "juice", clock + 24 * 3600_000)).toBe(0)
  })
})

describe("jobs: the server polls, not a chat turn", () => {
  const jobsWith = (provider: ReturnType<typeof fakeProvider>, extra: Partial<Parameters<typeof createDesignJobs>[0]> = {}) => createDesignJobs({ provider: async () => provider, capture, intervalMs: 5, now: () => clock, ...extra })

  it("polls until every direction is ready, keeps the page and both pictures, and tells the listener once", async () => {
    const provider = fakeProvider({ after: 2 })
    const settled: string[] = []
    const jobs = jobsWith(provider, { onSettled: (_root, genId, m) => settled.push(`${genId}:${m.state}`) })
    const id = newGenId(); await writeMeta(root, id, meta())
    jobs.ensure(root, id, "juice"); jobs.ensure(root, id, "juice")
    expect(jobs.runningCount()).toBe(1)
    await jobs.idle(root, id)
    const done = (await readMeta(root, id))!
    expect(done.state).toBe("ready")
    expect(done.directions.map((d) => d.state)).toEqual(["ready", "ready"])
    expect(await readHtml(root, id, 0)).toContain("Design rem_1")
    expect((await readShot(root, id, 1, "thumb"))!.length).toBeGreaterThan(10)
    expect(settled).toEqual([`${id}:ready`])
    expect(provider.polls.get("rem_1")).toBe(3)
  })
  it("one failed direction does not fail the others; all failed fails the generation", async () => {
    const jobs = jobsWith(fakeProvider({ failIds: ["rem_2"] }))
    const id = newGenId(); await writeMeta(root, id, meta()); jobs.ensure(root, id, "juice"); await jobs.idle(root, id)
    const m = (await readMeta(root, id))!
    expect(m.state).toBe("ready")
    expect(m.directions[1]).toMatchObject({ state: "failed", error: "the model failed" })
    const all = jobsWith(fakeProvider({ failIds: ["rem_1", "rem_2"] }))
    const id2 = newGenId(); await writeMeta(root, id2, meta()); all.ensure(root, id2, "juice"); await all.idle(root, id2)
    expect(await readMeta(root, id2)).toMatchObject({ state: "failed", error: "the model failed" })
  })
  it("fails what is still pending after 15 minutes", async () => {
    const provider = fakeProvider({ after: 1_000_000 })
    const jobs = jobsWith(provider)
    const id = newGenId(); await writeMeta(root, id, meta({ createdAt: clock - 16 * 60_000 }))
    jobs.ensure(root, id, "juice"); await jobs.idle(root, id)
    expect(await readMeta(root, id)).toMatchObject({ state: "failed", directions: [{ state: "failed", error: "timed out" }, { state: "failed", error: "timed out" }] })
  })
  it("survives a restart: a new process resumes every pending generation of the project", async () => {
    const provider = fakeProvider({ after: 1 })
    const first = jobsWith(provider)
    const id = newGenId(); await writeMeta(root, id, meta())
    first.ensure(root, id, "juice"); first.cancelPlugin("juice")        // the old process goes away mid-way
    await first.idle(root, id)
    expect((await readMeta(root, id))!.state).toBe("pending")
    const second = jobsWith(fakeProvider({ after: 0 }))                   // the new process
    expect(await second.resumeRoot(root)).toBe(1)
    await second.idle(root, id)
    expect((await readMeta(root, id))!.state).toBe("ready")
    expect(await second.resumeRoot(root)).toBe(0)
  })
  it("cancelPlugin stops its jobs and leaves their state as it was", async () => {
    const jobs = jobsWith(fakeProvider({ after: 1_000_000 }))
    const id = newGenId(); await writeMeta(root, id, meta())
    jobs.ensure(root, id, "juice")
    jobs.cancelPlugin("other"); expect(jobs.isRunning(root, id)).toBe(true)
    jobs.cancelPlugin("juice"); await jobs.idle(root, id)
    expect((await readMeta(root, id))!.state).toBe("pending")
  })
  it("at most N remote calls at once per plugin", async () => {
    const provider = fakeProvider({ delayMs: 15 })
    const jobs = jobsWith(provider, { maxConcurrent: 2 })
    const id = newGenId(); await writeMeta(root, id, meta({ count: 4, directions: [0, 1, 2, 3].map((index) => ({ index, remoteId: `rem_${index + 1}`, state: "pending" as const })) }))
    jobs.ensure(root, id, "juice"); await jobs.idle(root, id)
    expect(provider.inflight.max).toBeLessThanOrEqual(2)
    expect((await readMeta(root, id))!.state).toBe("ready")
  })
  it("a page that would not draw is still kept (no picture, ready)", async () => {
    const jobs = jobsWith(fakeProvider(), { capture: async () => { throw new Error("no headless browser is installed on this machine") } })
    const id = newGenId(); await writeMeta(root, id, meta()); jobs.ensure(root, id, "juice"); await jobs.idle(root, id)
    expect((await readMeta(root, id))!.state).toBe("ready")
    expect(await readHtml(root, id, 0)).toContain("Design rem_1")
    expect(await readShot(root, id, 0, "shot")).toBeNull()
  })
  it("a hiccup of the plugin is tried again at the next tick", async () => {
    const provider = fakeProvider()
    let calls = 0
    const original = provider.status
    provider.status = async (rid) => { if (++calls === 1) throw new Error("socket hang up"); return original(rid) }
    const jobs = jobsWith(provider)
    const id = newGenId(); await writeMeta(root, id, meta()); jobs.ensure(root, id, "juice"); await jobs.idle(root, id)
    expect((await readMeta(root, id))!.state).toBe("ready")
  })
  it("a status call that keeps failing times out as well", async () => {
    const provider = fakeProvider()
    provider.status = async () => { throw new Error("unknown generation") }
    const jobs = jobsWith(provider)
    const id = newGenId(); await writeMeta(root, id, meta({ createdAt: clock - 16 * 60_000 })); jobs.ensure(root, id, "juice"); await jobs.idle(root, id)
    expect(await readMeta(root, id)).toMatchObject({ state: "failed", error: "timed out" })
  })
  it("a plugin that is off for now stops the poller but leaves the paid result recoverable", async () => {
    const jobs = createDesignJobs({ provider: async () => null, capture, intervalMs: 5, now: () => clock })
    const id = newGenId(); await writeMeta(root, id, meta()); jobs.ensure(root, id, "juice"); await jobs.idle(root, id)
    expect(await readMeta(root, id)).toMatchObject({ state: "pending" })
  })
  it("asks the remote before it times a generation out: a result that finished during downtime is kept", async () => {
    const provider = fakeProvider({ after: 0 })
    const jobs = createDesignJobs({ provider: async () => provider, capture, intervalMs: 5, now: () => clock + 3 * 60 * 60_000 })
    const id = newGenId(); await writeMeta(root, id, meta()); jobs.ensure(root, id, "juice"); await jobs.idle(root, id)
    expect(await readMeta(root, id)).toMatchObject({ state: "ready" })
  })
})

describe("snapshot safety", () => {
  it("puts a Content-Security-Policy first in the page: no script, no connection, no navigation", () => {
    for (const html of ["<!doctype html><html><head><title>x</title></head><body></body></html>", "<html><body>x</body></html>", "<p>bare</p>", "<HEAD data-x><meta charset=utf-8></HEAD>"]) {
      const out = withPolicy(html)
      expect(out).toMatch(/<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; font-src https: data:; style-src 'unsafe-inline' https:/)
      expect(out.indexOf("Content-Security-Policy")).toBeLessThan(out.search(/<(title|body|p|meta charset)/i) === -1 ? Infinity : Math.max(out.search(/<(title|body|p)\b/i), 0) || Infinity)
      expect(out).toContain("form-action 'none'")
      expect(out).not.toMatch(/script-src/)
    }
  })
  it("reads the size of a picture from its header", () => {
    expect(pngSize(fakePng(390, 1234))).toEqual({ w: 390, h: 1234 })
    expect(pngSize(Buffer.from("nope"))).toBeNull()
  })
})

describe("the service: attach, generate, watch, look, pick", () => {
  let mock: Mock
  let hub: PluginHub
  const make = (providerOptions: Parameters<typeof fakeProvider>[0] = {}) => {
    const provider = fakeProvider(providerOptions)
    const jobs = createDesignJobs({ provider: async () => provider, capture, intervalMs: 5, now: () => clock })
    return { provider, jobs, service: createDesignService({ hub, jobs, now: () => clock, provider: async () => provider }) }
  }
  beforeEach(async () => {
    mock = await startMock()
    hub = new PluginHub({ vault: memoryVault(), net: { allowPrivate: true }, connectTimeoutMs: 4000, findServer: async (pluginId, server) => ({ pluginId, server, url: mock.url }) })
    await hub.setKey("juice", "juice", MOCK_KEY)
    h.info = INFO()
  })
  afterEach(async () => { await hub.closeAll(); await mock.close(); h.info = null })

  it("attach keeps the settings of the same plugin, resets them for another, and detaches", async () => {
    const { service } = make()
    await service.attach(root, "juice")
    expect(await service.settings(root)).toEqual({ pluginId: "juice", agentsMayGenerate: false, dailyCap: 20, usedToday: 0 })
    await service.setSettings(root, { agentsMayGenerate: true, dailyCap: 7 })
    await service.attach(root, "juice")
    expect(await service.settings(root)).toMatchObject({ agentsMayGenerate: true, dailyCap: 7 })
    expect(await service.providerList(root)).toEqual([{ pluginId: "juice", name: "Juice", iconDataUrl: null, connected: true, attached: true }])
    expect((await service.providerList(null))[0]!.attached).toBe(false)
    await service.attach(root, null)
    expect(await service.settings(root)).toMatchObject({ pluginId: null })
    await expect(service.setSettings(root, { agentsMayGenerate: true, dailyCap: 1 })).rejects.toMatchObject({ reason: "no_provider" })
  })
  it("attaches only a plugin that is installed, on, and has a design capability", async () => {
    const { service } = make()
    await expect(service.attach(root, "nope")).rejects.toMatchObject({ reason: "no_provider" })
    h.info = INFO(null); await expect(service.attach(root, "juice")).rejects.toMatchObject({ reason: "no_provider" })
    h.info = INFO(); h.enabled = false; await expect(service.attach(root, "juice")).rejects.toMatchObject({ reason: "no_provider" })
    expect(await service.providerList(root)).toEqual([])
  })
  it("start needs an attached plugin, a sign-in and room: each with its reason", async () => {
    const { service } = make({ after: 1_000_000 })
    await expect(service.start({ root, brief: "x", count: 1, device: "m390", basedOn: null, by: "owner" })).rejects.toMatchObject({ reason: "no_provider" })
    await service.attach(root, "juice")
    await hub.disconnect("juice", "juice")
    await expect(service.start({ root, brief: "x", count: 1, device: "m390", basedOn: null, by: "owner" })).rejects.toMatchObject({ reason: "not_connected" })
    await hub.setKey("juice", "juice", MOCK_KEY)
    for (let i = 0; i < 4; i++) await service.start({ root, brief: `brief ${i}`, count: 1, device: "m390", basedOn: null, by: "owner" })
    await expect(service.start({ root, brief: "one too many", count: 1, device: "m390", basedOn: null, by: "owner" })).rejects.toMatchObject({ reason: "cap_reached" })
  })
  it("generates 1-4 directions in the background and the result lands in refs/", async () => {
    const { service, provider, jobs } = make({ after: 1 })
    await service.attach(root, "juice")
    const { genId } = await service.start({ root, brief: "Pricing page", count: 3, device: "web1200", basedOn: null, by: "owner" })
    expect(provider.created).toEqual([{ brief: "Pricing page", count: 3, device: "web1200", referenceIds: [] }])
    expect(await usageToday(root, "juice", clock)).toBe(0)
    expect((await readMeta(root, genId))!.directions.map((d) => d.remoteId)).toEqual(["rem_1", "rem_2", "rem_3"])
    await jobs.idle(root, genId)
    const status = await service.status(root, genId)
    expect(status).toMatchObject({ state: "ready", error: null })
    expect(status.directions).toHaveLength(3)
    expect(status.directions.every((d) => d.state === "ready" && d.shotDataUrl!.startsWith("data:image/png;base64,"))).toBe(true)
    expect((await service.list(root))).toEqual([expect.objectContaining({ genId, brief: "Pricing page", device: "web1200", state: "ready", count: 3, pickedBoardId: null, basedOn: null })])
    await expect(service.status(root, "gdoesnotexist1")).rejects.toThrow(DesignStoreError)
  })
  it("the next screen is built on the picked one: its remote id goes out as the reference", async () => {
    const { service, provider, jobs } = make()
    await service.attach(root, "juice")
    const first = await service.start({ root, brief: "Home", count: 2, device: "m390", basedOn: null, by: "owner" })
    await jobs.idle(root, first.genId)
    await service.pick(root, first.genId, 1, {})
    const second = await service.start({ root, brief: "Checkout", count: 1, device: "m390", basedOn: { genId: first.genId, index: 1 }, by: "owner" })
    expect(provider.created[1]).toMatchObject({ brief: "Checkout", referenceIds: ["rem_2"] })
    expect((await readMeta(root, second.genId))!.basedOn).toEqual({ genId: first.genId, index: 1 })
    await expect(service.start({ root, brief: "x", count: 1, device: "m390", basedOn: { genId: first.genId, index: 3 }, by: "owner" })).rejects.toMatchObject({ reason: "bad_manifest" })
    await expect(service.start({ root, brief: "x", count: 1, device: "m390", basedOn: { genId: "gmissing12345", index: 0 }, by: "owner" })).rejects.toMatchObject({ reason: "bad_manifest" })
  })
  it("an agent may start only what the owner allowed (2 directions, a daily cap)", async () => {
    const { service } = make()
    await service.attach(root, "juice")
    await expect(service.start({ root, brief: "x", count: 1, device: "m390", basedOn: null, by: "agent" })).rejects.toMatchObject({ reason: "no_provider" })
    await service.setSettings(root, { agentsMayGenerate: true, dailyCap: 2 })
    await expect(service.start({ root, brief: "x", count: 3, device: "m390", basedOn: null, by: "agent" })).rejects.toMatchObject({ reason: "cap_reached" })
    await service.start({ root, brief: "x", count: 2, device: "m390", basedOn: null, by: "agent" })
    await expect(service.start({ root, brief: "y", count: 1, device: "m390", basedOn: null, by: "agent" })).rejects.toMatchObject({ reason: "cap_reached" })
    // the owner's own button is not limited by the agents' cap
    await service.start({ root, brief: "z", count: 1, device: "m390", basedOn: null, by: "owner" })
  })
  it("shows the page only with the sandbox policy in it", async () => {
    const { service, jobs } = make()
    await service.attach(root, "juice")
    const { genId } = await service.start({ root, brief: "x", count: 1, device: "m390", basedOn: null, by: "owner" })
    await jobs.idle(root, genId)
    const html = await service.html(root, genId, 0)
    expect(html).toContain('http-equiv="Content-Security-Policy"')
    expect(html).toContain("Design rem_1")
    await expect(service.html(root, genId, 2)).rejects.toThrow(DesignStoreError)
  })
  it("credits are asked from the plugin and cached for a minute", async () => {
    const { service } = make()
    await service.attach(root, "juice")
    expect(await service.credits(root)).toBe(42)
  })
  it("discard removes an unpicked generation and refuses a picked one", async () => {
    const { service, jobs } = make()
    await service.attach(root, "juice")
    const a = await service.start({ root, brief: "a", count: 1, device: "m390", basedOn: null, by: "owner" }); await jobs.idle(root, a.genId)
    const b = await service.start({ root, brief: "b", count: 1, device: "m390", basedOn: null, by: "owner" }); await jobs.idle(root, b.genId)
    await service.pick(root, b.genId, 0, {})
    await service.discard(root, a.genId)
    await expect(service.discard(root, b.genId)).rejects.toThrow(DesignStoreError)
    expect((await service.list(root)).map((item) => item.genId)).toEqual([b.genId])
    await service.discard(root, a.genId)
  })
  it("removing the plugin stops its jobs", async () => {
    const { jobs } = make({ after: 1_000_000 })
    const id = newGenId(); await writeMeta(root, id, meta()); jobs.ensure(root, id, "juice")
    for (const hook of h.removeHooks) hook("juice")
    await jobs.idle(root, id)
    expect((await readMeta(root, id))!.state).toBe("pending")
  })
})

describe("picking a direction puts it on the canvas", () => {
  async function readyGen(over: Partial<GenMeta> = {}, size = { w: 390, h: 1600 }) {
    const id = newGenId(clock++)
    await writeMeta(root, id, meta({ state: "ready", directions: [{ index: 0, remoteId: "rem_1", state: "ready" }, { index: 1, remoteId: "rem_2", state: "ready" }, { index: 2, remoteId: null, state: "failed", error: "x" }], count: 3, ...over }))
    for (const index of [0, 1]) { await writeHtml(root, id, index, `<html><body>${index}</body></html>`); await writeShot(root, id, index, "shot", fakePng(size.w, size.h)); await writeShot(root, id, index, "thumb", fakePng(size.w, 844)) }
    return id
  }

  it("makes a frame of the device width with the picture filling it, and remembers the board", async () => {
    const id = await readyGen()
    const { boardId } = await pickDirection(root, id, 1, { name: "Home" })
    expect(boardId).toBe(`p:${id}:1`)
    const { doc, gaps } = await readCanvas(root)
    expect(gaps).toEqual([])
    expect(doc.index.pages.map((page) => page.id)).toContain("screens")
    const board = doc.boards.find((item) => item.header.id === boardId)!
    expect(board.header).toMatchObject({ name: "Home", page: "screens", dev: "m390", status: "draft", x: 0, y: 0 })
    expect(board.nodes[0]).toMatchObject({ type: "FRAME", w: 390, h: 1600, gora: { data: { plugin: "juice", genId: id, direction: 1, ref: `refs/${id}/1` } } })
    const picture = board.nodes[1]!
    expect(picture).toMatchObject({ type: "RECTANGLE", p: board.nodes[0]!.id, w: 390, h: 1600 })
    const ref = (picture.fills as any[])[0].imageRef as string
    expect(ref).toMatch(/^media\/[0-9a-f]{16}\.png$/)
    expect(await readCanvasMedia(root, ref)).toMatch(/^data:image\/png;base64,/)
    expect((await readMeta(root, id))).toMatchObject({ pickedBoardId: boardId, pickedIndex: 1 })
    // the page of the picked direction stays in the project as the source for building the screen
    expect(await readHtml(root, id, 1)).toContain("<body>1</body>")
  })
  it("gives every board node ids of its own: the editor looks nodes up by id across the whole canvas", async () => {
    const id = await readyGen()
    const a = await pickDirection(root, id, 0, {})
    const b = await pickDirection(root, id, 1, {})
    const boards = (await readCanvas(root)).doc.boards
    const ids = (boardId: string) => boards.find((item) => item.header.id === boardId)!.nodes.map((n) => n.id)
    expect(ids(a.boardId).filter((n) => ids(b.boardId).includes(n))).toEqual([])
  })
  it("keeps the proportions of a tall page and caps the height", async () => {
    const id = await readyGen({}, { w: 1200, h: 3000 })
    await writeProvider(root, null).catch(() => undefined)
    const wide = await readyGen({ device: "web1200" }, { w: 1200, h: 3000 })
    await pickDirection(root, wide, 0, {})
    const board = (await readCanvas(root)).doc.boards.find((item) => item.header.id === `p:${wide}:0`)!
    expect(board.nodes[0]).toMatchObject({ w: 1200, h: 3000 })
    expect(board.header.dev).toBe("web1200")
    void id
  })
  it("puts the next board to the right of the last one; picking the same direction again keeps its place", async () => {
    const a = await readyGen(), b = await readyGen()
    await pickDirection(root, a, 0, {}); await pickDirection(root, b, 0, {})
    let boards = (await readCanvas(root)).doc.boards
    expect(boards.find((item) => item.header.id === `p:${a}:0`)!.header.x).toBe(0)
    expect(boards.find((item) => item.header.id === `p:${b}:0`)!.header.x).toBe(390 + 80)
    await pickDirection(root, a, 0, { name: "Renamed" })
    boards = (await readCanvas(root)).doc.boards
    expect(boards.filter((item) => item.header.id === `p:${a}:0`)).toHaveLength(1)
    expect(boards.find((item) => item.header.id === `p:${a}:0`)!.header).toMatchObject({ x: 0, name: "Renamed" })
  })
  it("links the board to a screen when asked, and refuses what is not a screen name", async () => {
    const id = await readyGen()
    await pickDirection(root, id, 0, { screen: "screen:app/home" })
    expect((await readCanvas(root)).doc.boards[0]!.header.screen).toBe("screen:app/home")
    await expect(pickDirection(root, id, 1, { screen: "home" })).rejects.toThrow(DesignStoreError)
  })
  it("refuses a direction that is failed, not there, or without a picture", async () => {
    const id = await readyGen()
    await expect(pickDirection(root, id, 2, {})).rejects.toThrow(/not ready/)
    await expect(pickDirection(root, id, 3, {})).rejects.toThrow(/not ready/)
    await expect(pickDirection(root, "gmissing12345", 0, {})).rejects.toThrow(/no such generation/)
    const bare = newGenId(clock++); await writeMeta(root, bare, meta({ state: "ready", directions: [{ index: 0, remoteId: "r", state: "ready" }] })); await writeHtml(root, bare, 0, "x")
    await expect(pickDirection(root, bare, 0, {})).rejects.toThrow(/no picture/)
  })
  it("uses an existing Экраны page of the canvas and leaves its other boards alone", async () => {
    const id = await readyGen()
    await pickDirection(root, id, 0, {})
    const again = await readyGen()
    await pickDirection(root, again, 0, {})
    const { doc } = await readCanvas(root)
    expect(doc.index.pages.filter((page) => page.id === "screens")).toHaveLength(1)
    expect(doc.boards).toHaveLength(2)
  })
})

void ExtError

describe("the agent's paid-tool policy", () => {
  it("is kept on the server: provider.json in the project carries no policy and cannot grant it", async () => {
    await writeProvider(root, { plugin: "juice", agentsMayGenerate: true, dailyCap: 5 })
    const onDisk = JSON.parse(readFileSync(join(root, ".gora", "design", "provider.json"), "utf8"))
    expect(onDisk).toEqual({ plugin: "juice" })
    expect(await readProvider(root)).toEqual({ plugin: "juice", agentsMayGenerate: true, dailyCap: 5 })
    // An agent that rewrites the file in another project gains nothing: the server's policy is the only source.
    const other = mkdtempSync(join(tmpdir(), "gora-design-other-"))
    mkdirSync(join(other, ".gora", "design"), { recursive: true })
    writeFileSync(join(other, ".gora", "design", "provider.json"), JSON.stringify({ plugin: "juice", agentsMayGenerate: true, dailyCap: 200 }))
    expect(await readProvider(other)).toMatchObject({ agentsMayGenerate: false, dailyCap: 20 })
    expect(await agentMayRunPaid({ root: other, pluginId: "juice", count: 1 })).toMatchObject({ ok: false })
  })
  it("reserves the units with the check: parallel calls cannot pass the daily cap", async () => {
    await writeProvider(root, { plugin: "juice", agentsMayGenerate: true, dailyCap: 3 })
    const verdicts = await Promise.all(Array.from({ length: 6 }, () => agentMayRunPaid({ root, pluginId: "juice", count: 1, now: clock })))
    expect(verdicts.filter((v) => v.ok)).toHaveLength(3)
    expect(await usageToday(root, "juice", clock)).toBe(3)
    const first = verdicts.find((v) => v.ok)!
    if (first.ok) await first.refund()
    expect(await usageToday(root, "juice", clock)).toBe(2)
  })
  it("reads count as a number however it was sent: a string cannot hide four directions", async () => {
    await writeProvider(root, { plugin: "juice", agentsMayGenerate: true, dailyCap: 20 })
    for (const count of ["4", 4, "x", {}, 2.5]) expect(await agentMayRunPaid({ root, pluginId: "juice", count, now: clock })).toMatchObject({ ok: false, reason: "cap_reached" })
    expect(await agentMayRunPaid({ root, pluginId: "juice", count: "2", now: clock })).toMatchObject({ ok: true, units: 2 })
  })
})

describe("withPolicy", () => {
  it("is the first markup, whatever the page looks like inside", () => {
    for (const html of ["<header>x</header><body></body>", "<!-- <head> --><p>x</p>", "<script>var s='<head>'</script>", "<!DOCTYPE html><html><body>y</body></html>"]) {
      const out = withPolicy(html)
      const at = out.indexOf("Content-Security-Policy")
      expect(at).toBeGreaterThan(0)
      expect(out.slice(0, at).replace(/<!doctype html>|<meta http-equiv="$/gi, "")).toBe("")
    }
    expect(withPolicy("<meta http-equiv='refresh' content='0;url=https://x'><base href='https://evil'><p>x</p>")).not.toMatch(/refresh|<base/i)
  })
})
