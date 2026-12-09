import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_AGENT_SPEND_GUARD, type AgentSpendGuard, type AgentStudioDefaults } from "../../../../shared/agent-toolsets"
import { readServiceJobNote } from "../../../../shared/service-jobs"
import { readStudioAgentNote } from "../../../../shared/studio-agent-note"
import { STUDIO_IMAGE_KIND, STUDIO_OWNER, STUDIO_VIDEO_KIND } from "../../assets/ids"
import { createChatFiles } from "../../chat-files/service"
import { createStudioAgent, AgentRequestError, REQUEST_TTL_MS, readAgentContext, type StudioAgentDeps } from "../agent"
import { createStudioCatalogs } from "../catalog"
import { createStudioService } from "../service"
import { adaptersWith, imageModel, keysWith, PNG, setup, videoModel } from "./harness"

let env: ReturnType<typeof setup>
afterEach(() => env?.cleanup())

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(40)])

interface RigOptions {
  guard?: Partial<AgentSpendGuard>
  defaults?: AgentStudioDefaults
  models?: ReturnType<typeof imageModel>[]
  /** Called each time the tool call sleeps while it waits: lets a test finish the job «meanwhile». */
  onSleep?: (rig: any) => void | Promise<void>
}

function makeRig(options: RigOptions = {}) {
  env = setup()
  const project = join(env.dir, "project")
  const profile = join(env.dir, "profile")
  mkdirSync(project, { recursive: true })
  mkdirSync(profile, { recursive: true })
  const models = options.models ?? [imageModel(), videoModel()]
  const adapters = adaptersWith({ openrouter: { listModels: (async (_key: string, kind: string) => models.filter((m) => m.kind === kind)) as never } })
  const keys = keysWith()
  const catalogs = createStudioCatalogs({ adapters, keys, now: env.now })
  const jobs = { enqueue: vi.fn(), cancel: vi.fn(async () => {}), start: vi.fn(), stop: vi.fn() }
  const studio = createStudioService({ store: env.store, adapters, keys, catalogs, jobs, assets: env.assets, now: env.now, timeZone: () => "UTC" })
  const files = createChatFiles({ store: () => env.assets as never, chatRoots: () => [project], profileRoot: () => profile, homes: () => [] })
  const memory = new Map<string, string>()
  const guard: AgentSpendGuard = { ...DEFAULT_AGENT_SPEND_GUARD, ...options.guard }
  const notes: Array<{ subChatId: string; message: any }> = []
  const wake = vi.fn()
  const changed = vi.fn()
  const state = { sleeps: 0 }
  const deps: StudioAgentDeps = {
    studio, assets: env.assets, settings: { guard: () => guard, defaults: () => options.defaults ?? { image: "openrouter:vendor/image-1", video: null, speech: null, music: null, sfx: null, transcribe: null } },
    kv: { get: (key) => memory.get(key) ?? null, set: (key, value) => { if (value === null) memory.delete(key); else memory.set(key, value) } },
    chat: {
      info: (chatId) => (chatId === "other" || chatId === "chat1" ? { hub: false, label: "Fox project", subChatId: `sub-${chatId}` } : null),
      locateInput: (chatId, path) => { const r = files.locate(chatId, path); return r.ok ? r : { ok: false, message: r.message } },
      locateOutput: (chatId, path) => files.locateOutput(chatId, path),
      base: (chatId) => files.defaultBase(chatId),
      importFile: (chatId, path) => files.importFile(chatId, path),
      readFile: (path) => readFile(path),
    },
    appendNote: (subChatId, message) => { notes.push({ subChatId, message }); return true },
    changed, wake, now: env.now, newId: (() => { let n = 0; return () => `id${++n}` })(),
    timeZone: () => "UTC", log: () => {},
    sleep: async (ms) => { env.advance(ms); state.sleeps += 1; await options.onSleep?.(rig) },
  }
  const agent = createStudioAgent(deps)
  const rig = { agent, studio, jobs, files, project, profile, memory, guard, notes, wake, changed, deps, state }

  /** What the job runner does when a generation succeeds: a stored output, the row «done», then the settle hook. */
  const finishOk = async (id: string, extra: { costUsd?: number; kind?: "image" | "video"; settle?: boolean } = {}) => {
    const kind = extra.kind ?? env.store.get(id)!.generation.kind
    const asset = await env.assets.createFromBuffer({ kind: kind === "image" ? STUDIO_IMAGE_KIND : STUDIO_VIDEO_KIND, ownerType: STUDIO_OWNER, ownerId: id, name: kind === "image" ? "o.png" : "o.mp4", mime: kind === "image" ? "image/png" : "video/mp4", data: kind === "image" ? PNG : MP4 })
    env.store.update(id, { status: "done", outputs: [{ assetId: asset.id, mime: asset.mime, bytes: asset.size, width: 640, height: 480, durationSec: null }], costUsd: extra.costUsd ?? 0.04, costEstimated: false, finishedAt: env.now() })
    if (extra.settle !== false) agent.onSettled(id)
  }
  const finishFailed = (id: string, costUsd: number | null = null) => {
    env.store.update(id, { status: "failed", error: { code: "download-failed", message: "HTTP 503" }, costUsd, costEstimated: false, finishedAt: env.now() })
    agent.onSettled(id)
  }
  const generationIds = () => env.store.list({ kind: "all", favorites: false, limit: 50 }).map((g) => g.id)
  return Object.assign(rig, { finishOk, finishFailed, generationIds })
}

const ctx = { chatId: "chat1" }
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
/** Delivery is async (file import, DB): wait for the n-th note instead of guessing a delay, then one more tick so a duplicate would show. */
async function notesPosted(r: { notes: unknown[] }, n: number, timeoutMs = 10_000): Promise<void> {
  const start = Date.now()
  while (r.notes.length < n) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${n} note(s); got ${r.notes.length}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await settle()
}

describe("agent image generation: the spend guard", () => {
  it("a cheap call runs at once, is waited for, and returns the saved file with markdown; no note is posted for it", async () => {
    const r = makeRig({ onSleep: async (rig) => { await rig.finishOk(rig.generationIds()[0]!) } })
    const result = await r.agent.generateImage(ctx, { prompt: "A red fox, cinematic!" })
    expect(result).toMatchObject({ ok: true, costUsd: 0.04 })
    const files = result.files as Array<{ path: string; markdown: string }>
    expect(files).toHaveLength(1)
    expect(files[0]!.path).toMatch(/project\/generated\/studio\/\d{8}-\d{4}-a-red-fox-cinematic-1\.png$/)
    expect(existsSync(files[0]!.path)).toBe(true)
    expect(files[0]!.markdown).toMatch(/^!\[.*\]\(gora-asset:\/\/.+\)$/)
    expect(r.notes).toHaveLength(0)
    expect(r.wake).not.toHaveBeenCalled()
    // The row is the agent's, with its chat.
    expect(env.store.get(r.generationIds()[0]!)!.generation.source).toEqual({ kind: "agent", chatId: "chat1", subChatId: "sub-chat1", label: "Fox project" })
  })

  it("saveTo is honoured (a file, or a folder), and never overwrites", async () => {
    const r = makeRig({ onSleep: async (rig) => { for (const id of rig.generationIds()) if (rig.studio.get(id)!.status === "queued") await rig.finishOk(id) } })
    const first = await r.agent.generateImage(ctx, { prompt: "one", saveTo: "art/fox.png" })
    expect((first.files as Array<{ path: string }>)[0]!.path).toBe(join(r.project, "art", "fox.png"))
    const second = await r.agent.generateImage(ctx, { prompt: "two", saveTo: "art/fox.png" })
    expect((second.files as Array<{ path: string }>)[0]!.path).toBe(join(r.project, "art", "fox-2.png"))
    const third = await r.agent.generateImage(ctx, { prompt: "three", saveTo: "pics/" })
    expect((third.files as Array<{ path: string }>)[0]!.path).toMatch(/project\/pics\/\d{8}-\d{4}-three-1\.png$/)
  })

  it("refuses a saveTo outside the chat's folders before anything is started", async () => {
    const r = makeRig()
    expect(await r.agent.generateImage(ctx, { prompt: "x", saveTo: "../../etc/evil.png" })).toMatchObject({ ok: false, code: "bad-request" })
    expect(await r.agent.generateImage(ctx, { prompt: "x", saveTo: join(r.profile, "x.png") })).toMatchObject({ ok: false })
    expect(r.jobs.enqueue).not.toHaveBeenCalled()
  })

  it("refuses at the monthly cap without making a job; cap 0 means agents may not spend at all", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 0.1 } })
    // 4 pictures at 0.04 = 0.16 > 0.1
    const refused = await r.agent.generateImage(ctx, { prompt: "x", count: 4 })
    expect(refused).toMatchObject({ ok: false, code: "cap" })
    expect(String(refused.error)).toMatch(/monthly generation limit/)
    expect(r.jobs.enqueue).not.toHaveBeenCalled()
    expect(r.generationIds()).toHaveLength(0)
    r.guard.monthlyCapUsd = 0
    expect(await r.agent.generateImage(ctx, { prompt: "x" })).toMatchObject({ ok: false, code: "cap" })
    expect(r.jobs.enqueue).not.toHaveBeenCalled()
  })

  it("counts what agents already spent (failed jobs included) but not the owner's own", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 0.1 }, onSleep: async (rig) => { await rig.finishOk(rig.generationIds()[0]!) } })
    // Owner's own spending is not the agents'.
    env.store.insert({ id: "ownerrow", kind: "image", provider: "openrouter", model: "vendor/image-1", modelLabel: "Image One", prompt: "mine", params: { aspectRatio: null, resolution: null, duration: null, count: 1, audio: null, seed: null }, inputAssetIds: [], createdAt: env.now() })
    env.store.update("ownerrow", { status: "done", costUsd: 50, costEstimated: false })
    expect(r.studio.agentSpend().usd).toBe(0)
    env.store.insert({ id: "agentfail", source: { kind: "agent", chatId: "chat1", subChatId: "s", label: null }, kind: "image", provider: "openrouter", model: "vendor/image-1", modelLabel: "Image One", prompt: "p", params: { aspectRatio: null, resolution: null, duration: null, count: 1, audio: null, seed: null }, inputAssetIds: [], createdAt: env.now() })
    env.store.update("agentfail", { status: "failed", costUsd: 0.08, costEstimated: false })
    expect(r.studio.agentSpend().usd).toBeCloseTo(0.08)
    // 0.08 + 0.04 > 0.1: refused.
    expect(await r.agent.generateImage(ctx, { prompt: "x" })).toMatchObject({ ok: false, code: "cap" })
  })

  it("the month is the owner's calendar month: last month's agent rows do not count", async () => {
    const r = makeRig()
    const lastMonth = Date.UTC(2026, 11, 15)
    env.store.insert({ id: "old", source: { kind: "agent", chatId: "c", subChatId: "s", label: null }, kind: "image", provider: "openrouter", model: "m", modelLabel: "M", prompt: "p", params: { aspectRatio: null, resolution: null, duration: null, count: 1, audio: null, seed: null }, inputAssetIds: [], createdAt: lastMonth })
    env.store.update("old", { status: "done", costUsd: 9, costEstimated: true })
    expect(r.studio.agentSpend()).toEqual({ usd: 0, includesEstimates: false })
  })
})

describe("agent generation: the approval request", () => {
  it("a call above the approve threshold becomes a request; an identical one reuses it; a different one is new", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 0.05, monthlyCapUsd: 20 } })
    const first = await r.agent.generateImage(ctx, { prompt: "fox", count: 2 })
    expect(first).toMatchObject({ ok: true, pendingApproval: true, requestId: expect.any(String) })
    expect(String(first.note)).toMatch(/approve/)
    expect(String(first.note)).toMatch(/Do not poll/)
    expect(r.jobs.enqueue).not.toHaveBeenCalled()
    const again = await r.agent.generateImage(ctx, { prompt: "fox", count: 2 })
    expect(again.requestId).toBe(first.requestId)
    const other = await r.agent.generateImage(ctx, { prompt: "fox", count: 3 })
    expect(other.requestId).not.toBe(first.requestId)
    expect(r.agent.request(first.requestId as string)).toMatchObject({ status: "awaiting", kind: "image", modelLabel: "Image One", estimateUsd: 0.08, generationId: null, chatId: "chat1" })
  })

  it("an unknown price always needs the owner: an unpriced model, and a video without a duration", async () => {
    const r = makeRig({ models: [imageModel({ price: null }), videoModel()], defaults: { image: "openrouter:vendor/image-1", video: null, speech: null, music: null, sfx: null, transcribe: null }, guard: { approveAboveUsd: 1000, monthlyCapUsd: 1000 } })
    expect(await r.agent.generateImage(ctx, { prompt: "x" })).toMatchObject({ pendingApproval: true })
    expect(await r.agent.generateVideo(ctx, { prompt: "x", model: "openrouter:vendor/video-1" })).toMatchObject({ pendingApproval: true })
    expect(r.jobs.enqueue).not.toHaveBeenCalled()
    // with a duration the price is known and the high threshold lets it through at once
    const started = await r.agent.generateVideo(ctx, { prompt: "x", model: "openrouter:vendor/video-1", duration: 4 })
    expect(started).toMatchObject({ ok: true, jobId: expect.any(String), status: "running" })
    expect(String(started.note)).toMatch(/posted in this chat/)
    expect(r.jobs.enqueue).toHaveBeenCalledTimes(1)
  })

  it("an unknown price at the cap is refused, not asked", async () => {
    const r = makeRig({ models: [imageModel({ price: null })], defaults: { image: "openrouter:vendor/image-1", video: null, speech: null, music: null, sfx: null, transcribe: null }, guard: { approveAboveUsd: 1, monthlyCapUsd: 0 } })
    expect(await r.agent.generateImage(ctx, { prompt: "x" })).toMatchObject({ ok: false, code: "cap" })
  })

  it("approve re-checks the cap, starts the job on the owner's behalf and the result is posted once, with the media", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 0.05, monthlyCapUsd: 0.2 } })
    const { requestId } = (await r.agent.generateImage(ctx, { prompt: "fox", count: 2, saveTo: "out/" })) as unknown as { requestId: string }
    // Money was spent meanwhile: the approval is refused by the cap, nothing starts, the card stays answerable.
    env.store.insert({ id: "spent", source: { kind: "agent", chatId: "x", subChatId: "s", label: null }, kind: "image", provider: "openrouter", model: "m", modelLabel: "M", prompt: "p", params: { aspectRatio: null, resolution: null, duration: null, count: 1, audio: null, seed: null }, inputAssetIds: [], createdAt: env.now() })
    env.store.update("spent", { status: "done", costUsd: 0.15, costEstimated: false })
    await expect(r.agent.approve(requestId)).rejects.toMatchObject({ code: "cap" })
    expect(r.jobs.enqueue).not.toHaveBeenCalled()
    expect(r.agent.request(requestId)!.status).toBe("awaiting")
    env.store.update("spent", { costUsd: 0.01 })

    const approved = await r.agent.approve(requestId)
    expect(approved).toMatchObject({ status: "approved", generationId: expect.any(String), decidedAt: expect.any(Number) })
    expect(r.jobs.enqueue).toHaveBeenCalledTimes(1)
    const id = approved.generationId!
    expect(env.store.get(id)!.generation.source).toMatchObject({ kind: "agent", chatId: "chat1" })
    // A second approve is the same answer, not a second job.
    expect((await r.agent.approve(requestId)).generationId).toBe(id)
    expect(r.jobs.enqueue).toHaveBeenCalledTimes(1)

    await r.finishOk(id, { costUsd: 0.08 })
    r.agent.onSettled(id) // the hook firing twice (restart, race) must not post twice
    await r.agent.reconcile()
    await notesPosted(r, 1)
    expect(r.notes).toHaveLength(1)
    const note = r.notes[0]!
    expect(note.subChatId).toBe("sub-chat1")
    expect(note.message.role).toBe("assistant")
    expect(readServiceJobNote(note.message.metadata)).toMatchObject({ kind: "studio.image", status: "done", runId: id })
    const studio = readStudioAgentNote(note.message.metadata)!
    expect(studio).toMatchObject({ generationId: id, kind: "image", status: "done", modelLabel: "Image One", costUsd: 0.08, requestId })
    expect(studio.files).toHaveLength(1)
    expect(studio.files[0]!.path).toMatch(/project\/out\/\d{8}-\d{4}-fox-1\.png$/)
    expect(existsSync(studio.files[0]!.path)).toBe(true)
    expect(note.message.parts[0].text).toContain(studio.files[0]!.markdown)
    expect(r.wake).toHaveBeenCalledTimes(1)
    expect(r.changed).toHaveBeenLastCalledWith("chat1", "sub-chat1", false)
    // The next turn of the agent is told, once.
    const context = r.agent.pendingContext("chat1")!
    expect(context.text).toMatch(/is ready and was already posted/)
    context.commit()
    expect(r.agent.pendingContext("chat1")).toBeNull()
  })

  it("decline: no job, the agent is told, the answer is final", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 0.01, monthlyCapUsd: 20 } })
    const { requestId } = (await r.agent.generateImage(ctx, { prompt: "fox" })) as unknown as { requestId: string }
    expect(r.agent.decline(requestId).status).toBe("declined")
    expect(r.jobs.enqueue).not.toHaveBeenCalled()
    expect((await r.agent.approve(requestId)).status).toBe("declined")
    expect(r.jobs.enqueue).not.toHaveBeenCalled()
    expect(r.agent.pendingContext("chat1")!.text).toMatch(/owner declined/)
    // A declined request is not reused: the same call raises a fresh card.
    const again = (await r.agent.generateImage(ctx, { prompt: "fox" })) as unknown as { requestId: string }
    expect(again.requestId).not.toBe(requestId)
  })

  it("a request expires after 24 hours: it cannot be approved, and the agent is told", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 0.01, monthlyCapUsd: 20 } })
    const { requestId } = (await r.agent.generateImage(ctx, { prompt: "fox" })) as unknown as { requestId: string }
    env.advance(REQUEST_TTL_MS - 1000)
    expect(r.agent.request(requestId)!.status).toBe("awaiting")
    env.advance(2000)
    expect(r.agent.request(requestId)!.status).toBe("expired")
    await expect(r.agent.approve(requestId)).rejects.toMatchObject({ code: "expired" })
    expect(r.agent.pendingContext("chat1")!.text).toMatch(/expired/)
    expect(r.jobs.enqueue).not.toHaveBeenCalled()
    await expect(r.agent.approve("nope")).rejects.toBeInstanceOf(AgentRequestError)
  })
})

describe("agent jobs: completion", () => {
  it("a video returns at once and its result arrives as one note (media, cost, model), the phone is woken", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 20 } })
    const started = await r.agent.generateVideo(ctx, { prompt: "a fox runs", model: "openrouter:vendor/video-1", duration: 4 })
    const id = started.jobId as string
    expect(r.notes).toHaveLength(0)
    // Still running: studio_job says so and does not wait.
    expect(await r.agent.job(ctx, { id })).toMatchObject({ ok: true, status: "queued" })
    env.store.update(id, { status: "running" })
    await r.finishOk(id, { costUsd: 0.4 })
    await notesPosted(r, 1)
    expect(r.notes).toHaveLength(1)
    const studio = readStudioAgentNote(r.notes[0]!.message.metadata)!
    expect(studio).toMatchObject({ kind: "video", status: "done", costUsd: 0.4, modelLabel: "Video One" })
    expect(studio.files[0]!.path).toMatch(/\.mp4$/)
    expect(studio.files[0]!.markdown).toMatch(/^\[.*\]\(gora-asset:\/\//)
    expect(r.wake).toHaveBeenCalledTimes(1)
    // studio_job after the note returns the same files and posts nothing more.
    expect(await r.agent.job(ctx, { id })).toMatchObject({ ok: true, files: [{ path: studio.files[0]!.path }] })
    expect(r.notes).toHaveLength(1)
  })

  it("an image not done within the wait comes back pending and posts its note when it ends", async () => {
    let calls = 0
    const r = makeRig({ onSleep: () => { calls += 1 } })
    const pending = await r.agent.generateImage(ctx, { prompt: "slow" })
    expect(calls).toBeGreaterThan(100)
    expect(pending).toMatchObject({ ok: true, pending: true, jobId: expect.any(String) })
    await r.finishOk(pending.jobId as string)
    await notesPosted(r, 1)
    expect(r.notes).toHaveLength(1)
    expect(readStudioAgentNote(r.notes[0]!.message.metadata)).toMatchObject({ status: "done" })
  })

  it("a failure posts a short note with its code, and the cost the provider charged anyway", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 20 } })
    const { jobId } = (await r.agent.generateVideo(ctx, { prompt: "x", model: "openrouter:vendor/video-1", duration: 4 })) as unknown as { jobId: string }
    r.finishFailed(jobId, 0.4)
    await notesPosted(r, 1)
    expect(r.notes).toHaveLength(1)
    expect(readServiceJobNote(r.notes[0]!.message.metadata)).toMatchObject({ status: "failed", reason: "download-failed" })
    expect(readStudioAgentNote(r.notes[0]!.message.metadata)).toMatchObject({ status: "failed", code: "download-failed", costUsd: 0.4 })
    expect(r.agent.pendingContext("chat1")!.text).toMatch(/charged \$0\.40 anyway/)
    // ...and it counts in the month.
    expect(r.studio.agentSpend().usd).toBeCloseTo(0.4)
  })

  it("a restart in between loses nothing: reconcile posts the note of a job that ended while nobody listened", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 20 } })
    const { jobId } = (await r.agent.generateVideo(ctx, { prompt: "x", model: "openrouter:vendor/video-1", duration: 4 })) as unknown as { jobId: string }
    await r.finishOk(jobId, { settle: false })
    expect(r.notes).toHaveLength(0)
    await r.agent.reconcile()
    await r.agent.reconcile()
    expect(r.notes).toHaveLength(1)
  })

  it("studio_job answers only for jobs and requests of this chat", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 20 } })
    const { jobId } = (await r.agent.generateVideo(ctx, { prompt: "x", model: "openrouter:vendor/video-1", duration: 4 })) as unknown as { jobId: string }
    expect(await r.agent.job({ chatId: "other" }, { id: jobId })).toMatchObject({ ok: false, code: "not-found" })
    expect(await r.agent.job(ctx, { id: "ghost" })).toMatchObject({ ok: false, code: "not-found" })
  })

  it("a canceled job posts no note but the agent is told", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 20 } })
    const { jobId } = (await r.agent.generateVideo(ctx, { prompt: "x", model: "openrouter:vendor/video-1", duration: 4 })) as unknown as { jobId: string }
    env.store.update(jobId, { status: "canceled", finishedAt: env.now() })
    r.agent.onSettled(jobId)
    await settle()
    expect(r.notes).toHaveLength(0)
    expect(r.agent.pendingContext("chat1")!.text).toMatch(/canceled by the owner/)
  })
})

describe("agent generation: inputs and models", () => {
  it("inputPaths: confined to the chat, pictures only, uploaded as Studio inputs", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 20 } })
    writeFileSync(join(r.project, "ref.png"), PNG)
    writeFileSync(join(r.project, "notes.txt"), "hello")
    writeFileSync(join(r.project, ".env"), "KEY=1")
    writeFileSync(join(env.dir, "elsewhere.png"), PNG)
    expect(await r.agent.generateImage(ctx, { prompt: "x", inputPaths: [join(env.dir, "elsewhere.png")] })).toMatchObject({ ok: false, code: "bad-request" })
    expect(await r.agent.generateImage(ctx, { prompt: "x", inputPaths: [".env"] })).toMatchObject({ ok: false })
    expect(await r.agent.generateImage(ctx, { prompt: "x", inputPaths: ["notes.txt"] })).toMatchObject({ ok: false, error: expect.stringContaining("PNG, JPEG or WebP") })
    expect(r.jobs.enqueue).not.toHaveBeenCalled()
    await r.agent.generateImage(ctx, { prompt: "edit it", inputPaths: ["ref.png"] }).catch(() => {})
    const row = env.store.get(r.generationIds()[0]!)!.generation
    expect(row.inputAssetIds).toHaveLength(1)
    expect(env.assets.get(row.inputAssetIds[0]!)).toMatchObject({ kind: "studio-input", mime: "image/png" })
  })

  it("studio_models lists connected models compactly with the owner's default; the default model is used when none is named", async () => {
    const r = makeRig({ defaults: { image: "openrouter:vendor/image-1", video: null, speech: null, music: null, sfx: null, transcribe: null }, guard: { approveAboveUsd: 5, monthlyCapUsd: 20 } })
    const listed = await r.agent.models({ kind: "image" })
    expect(listed).toMatchObject({ ok: true, default: "openrouter:vendor/image-1", models: [{ id: "openrouter:vendor/image-1", label: "Image One", price: "$0.04/image", maxCount: 4 }] })
    await r.agent.generateImage(ctx, { prompt: "default model please" })
    expect(env.store.get(r.generationIds()[0]!)!.generation.model).toBe("vendor/image-1")
    // no default for video and no model named: a clear instruction, not a guess
    expect(await r.agent.generateVideo(ctx, { prompt: "x" })).toMatchObject({ ok: false, code: "bad-request", error: expect.stringContaining("studio_models") })
    expect(await r.agent.generateImage(ctx, { prompt: "x", model: "nonsense" })).toMatchObject({ ok: false })
    expect(await r.agent.generateImage(ctx, { prompt: "x", model: "openrouter:vendor/ghost" })).toMatchObject({ ok: false, code: "unsupported" })
    expect(await r.agent.generateImage({ chatId: "unknown" }, { prompt: "x" })).toMatchObject({ ok: false, code: "not-found" })
  })
})

describe("agent jobs: open clients are told", () => {
  const live = [{ chatId: "chat1", subChatId: "sub-chat1" }]

  it("an approved request lists its sub-chat as live until the note is written, then says it ended", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 0.05, monthlyCapUsd: 20 } })
    const { requestId } = (await r.agent.generateVideo(ctx, { prompt: "mist", model: "openrouter:vendor/video-1", duration: 4 })) as unknown as { requestId: string }
    // A card nobody answered writes nothing: the chat is not live.
    expect(r.agent.activeSubChats()).toEqual([])
    expect(r.changed).not.toHaveBeenCalled()
    const id = (await r.agent.approve(requestId)).generationId!
    expect(r.agent.activeSubChats()).toEqual(live)
    expect(r.changed.mock.calls).toEqual([["chat1", "sub-chat1", true]])
    // The end is told only after the note is in the transcript and the sub-chat is off the list: the last pull reads it.
    let atEnd: { notes: number; live: number } | null = null
    r.changed.mockImplementation((_chat: string, _sub: string, active: boolean) => { if (!active) atEnd = { notes: r.notes.length, live: r.agent.activeSubChats().length } })
    await r.finishOk(id, { costUsd: 1.6 })
    await notesPosted(r, 1)
    expect(r.notes).toHaveLength(1)
    expect(atEnd).toEqual({ notes: 1, live: 0 })
    expect(r.changed.mock.calls).toEqual([["chat1", "sub-chat1", true], ["chat1", "sub-chat1", false]])
    expect(r.agent.activeSubChats()).toEqual([])
  })

  it("a video started at once is live from the tool's return; two jobs of one chat are one entry", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 20 } })
    const first = await r.agent.generateVideo(ctx, { prompt: "one", model: "openrouter:vendor/video-1", duration: 4 })
    await r.agent.generateVideo(ctx, { prompt: "two", model: "openrouter:vendor/video-1", duration: 4 })
    expect(r.agent.activeSubChats()).toEqual(live)
    expect(r.changed).toHaveBeenCalledWith("chat1", "sub-chat1", true)
    await r.finishOk(first.jobId as string)
    await settle()
    // The other job still runs: the chat stays live.
    expect(r.agent.activeSubChats()).toEqual(live)
  })

  it("an image is not live while its tool call waits (the call returns it), and is once the call gave up waiting", async () => {
    const seen: number[] = []
    const r = makeRig({ onSleep: (rig) => { seen.push(rig.agent.activeSubChats().length) } })
    const pending = await r.agent.generateImage(ctx, { prompt: "slow" })
    expect(new Set(seen)).toEqual(new Set([0]))
    expect(r.agent.activeSubChats()).toEqual(live)
    expect(r.changed.mock.calls).toEqual([["chat1", "sub-chat1", true]])
    await r.finishOk(pending.jobId as string)
    await settle()
    expect(r.changed).toHaveBeenLastCalledWith("chat1", "sub-chat1", false)
    expect(r.agent.activeSubChats()).toEqual([])
  })

  it("a job that survived a restart is live again from the stored records", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 20 } })
    await r.agent.generateVideo(ctx, { prompt: "one", model: "openrouter:vendor/video-1", duration: 4 })
    const again = createStudioAgent(r.deps)
    expect(again.activeSubChats()).toEqual(live)
  })

  it("a canceled job posts no note and lets the chat go", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 20 } })
    const started = await r.agent.generateVideo(ctx, { prompt: "one", model: "openrouter:vendor/video-1", duration: 4 })
    env.store.update(started.jobId as string, { status: "canceled", finishedAt: env.now() })
    r.agent.onSettled(started.jobId as string)
    await settle()
    expect(r.notes).toHaveLength(0)
    expect(r.agent.activeSubChats()).toEqual([])
    expect(r.changed).toHaveBeenLastCalledWith("chat1", "sub-chat1", false)
  })
})

describe("agent context lines", () => {
  it("are kept per chat and dropped only when the turn committed them", () => {
    const memory = new Map<string, string>()
    const kv = { get: (key: string) => memory.get(key) ?? null, set: (key: string, value: string | null) => { if (value === null) memory.delete(key); else memory.set(key, value) } }
    expect(readAgentContext(kv, "c")).toBeNull()
    kv.set("studio.agentContext.c", JSON.stringify([{ id: "1", line: "- a" }, { id: "2", line: "- b" }]))
    const first = readAgentContext(kv, "c")!
    expect(first.text).toContain("- a\n- b")
    first.release()
    expect(readAgentContext(kv, "c")).not.toBeNull()
    kv.set("studio.agentContext.c", JSON.stringify([{ id: "1", line: "- a" }, { id: "2", line: "- b" }, { id: "3", line: "- c" }]))
    first.commit()
    expect(readAgentContext(kv, "c")!.text).toContain("- c")
    expect(readAgentContext(kv, "c")!.text).not.toContain("- a")
    expect(readAgentContext(kv, "other")).toBeNull()
  })
})

describe("agent generation: concurrency and the money in flight", () => {
  it("parallel calls cannot all pass on the same budget: the check and the reservation are one step", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 0.1 } })
    const results = await Promise.all(Array.from({ length: 6 }, (_, n) => r.agent.generateImage(ctx, { prompt: `fox ${n}` })))
    // 0.04 each, cap 0.10: two fit.
    expect(r.jobs.enqueue).toHaveBeenCalledTimes(2)
    expect(results.filter((result) => result.code === "cap")).toHaveLength(4)
  })

  it("a job that is still running counts at its estimate (an unpriced one at a reserve)", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 0.5 } })
    const first = await r.agent.generateVideo(ctx, { prompt: "v", model: "openrouter:vendor/video-1", duration: 4 })
    expect(first).toMatchObject({ ok: true, status: "running" })
    expect(await r.agent.generateImage(ctx, { prompt: "second", count: 4 })).toMatchObject({ ok: false, code: "cap" })
    expect(r.jobs.enqueue).toHaveBeenCalledTimes(1)
  })

  it("a job that failed after it went to the provider with no cost on record keeps counting at its estimate", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 5, monthlyCapUsd: 0.5 } })
    await r.agent.generateVideo(ctx, { prompt: "v", model: "openrouter:vendor/video-1", duration: 4 })
    const id = r.generationIds()[0]!
    env.store.update(id, { status: "running", startedAt: env.now() })
    r.finishFailed(id, null)
    await settle()
    const next = await r.agent.generateImage(ctx, { prompt: "after", count: 4 })
    expect(next).toMatchObject({ ok: false, code: "cap" })
  })

  it("two clicks on «Разрешить» (or two devices) start ONE job; a decline that races an approve cannot undo it", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 0.01, monthlyCapUsd: 20 } })
    const { requestId } = (await r.agent.generateImage(ctx, { prompt: "fox" })) as unknown as { requestId: string }
    const first = r.agent.approve(requestId)
    const second = r.agent.approve(requestId)
    const declined = r.agent.decline(requestId)
    const [a, b] = await Promise.all([first, second])
    expect(r.jobs.enqueue).toHaveBeenCalledTimes(1)
    expect(declined.status).toBe("awaiting")
    expect(r.agent.request(requestId)).toMatchObject({ status: "approved", generationId: a.generationId })
    expect(b.status).toBe("awaiting")
    expect(r.notes).toHaveLength(0)
  })

  it("a start that fails puts the card back to awaiting", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 0.01, monthlyCapUsd: 20 } })
    const { requestId } = (await r.agent.generateImage(ctx, { prompt: "fox" })) as unknown as { requestId: string }
    r.jobs.enqueue.mockImplementationOnce(() => { throw new Error("queue is down") })
    await expect(r.agent.approve(requestId)).rejects.toMatchObject({ code: "start-failed" })
    expect(r.agent.request(requestId)!.status).toBe("awaiting")
    expect(await r.agent.approve(requestId)).toMatchObject({ status: "approved" })
  })

  it("approve refuses when the owner switched the set off after the card was raised", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 0.01, monthlyCapUsd: 20 } })
    const { requestId } = (await r.agent.generateImage(ctx, { prompt: "fox" })) as unknown as { requestId: string }
    r.deps.allowed = () => false
    await expect(r.agent.approve(requestId)).rejects.toMatchObject({ code: "disabled" })
    expect(r.jobs.enqueue).not.toHaveBeenCalled()
    expect(r.agent.request(requestId)!.status).toBe("awaiting")
  })

  it("two identical calls at once make ONE card, even with pictures to upload first", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 0.01, monthlyCapUsd: 20 } })
    writeFileSync(join(r.project, "ref.png"), PNG)
    const [a, b] = await Promise.all([
      r.agent.generateImage(ctx, { prompt: "edit", inputPaths: ["ref.png"] }),
      r.agent.generateImage(ctx, { prompt: "edit", inputPaths: ["ref.png"] }),
    ])
    expect(a.requestId).toBe(b.requestId)
  })

  it("a tool call that was stopped while it waited does not lose the result: the job posts its note", async () => {
    const stop = new AbortController()
    const r = makeRig({ onSleep: async () => { stop.abort() } })
    const result = await r.agent.generateImage(ctx, { prompt: "fox" }, stop.signal)
    expect(result).toMatchObject({ ok: true, pending: true })
    await r.finishOk(r.generationIds()[0]!)
    await notesPosted(r, 1)
    expect(r.notes).toHaveLength(1)
  })

  it("studio_models says a declared price is not confirmed by the owner (and still lists it)", async () => {
    const r = makeRig({ models: [imageModel({ price: { unit: "image", usd: 0.04, unverified: true } })], guard: { approveAboveUsd: 5, monthlyCapUsd: 20 } })
    const listed = await r.agent.models({ kind: "image" })
    expect(listed).toMatchObject({ ok: true, models: [{ id: "openrouter:vendor/image-1", price: expect.stringMatching(/^\$0\.04\/image .*not confirmed by the owner/) }] })
  })

  it("guardTest (a test call of an agent-added provider): unknown or dear prices are refused, the cap counts the tests", async () => {
    const r = makeRig({ guard: { approveAboveUsd: 0.5, monthlyCapUsd: 0.3 } })
    expect(r.agent.guardTest(null, "t0")).toMatchObject({ ok: false, code: "unpriced" })
    expect(r.agent.guardTest(0.6, "t1")).toMatchObject({ ok: false, code: "needs-owner" })
    expect(r.agent.guardTest(0, "t2")).toEqual({ ok: true })
    expect(r.agent.guardTest(0.2, "t3")).toEqual({ ok: true })
    // 0.2 is booked: another 0.2 would pass the 0.3 cap
    expect(r.agent.guardTest(0.2, "t4")).toMatchObject({ ok: false, code: "cap" })
    const none = makeRig({ guard: { approveAboveUsd: 0.5, monthlyCapUsd: 0 } })
    expect(none.agent.guardTest(0.1, "t5")).toMatchObject({ ok: false, code: "cap" })
  })
})
