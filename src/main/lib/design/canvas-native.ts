/**
 * The agents' `canvas` tool run by `gora-core` (`canvas_tool.run`): the whole call is done there, and what only this process
 * has (the database, the browser, the reviewer's model, the network, ffmpeg) it asks for through the handlers below, each
 * with the token of the call so that the answer uses that call's dependencies.
 */
import { nativeCall, nativeCore, NativeError, nativeModeFor, registerHostHandler, type HostCall } from "../native"
import { neverSent } from "../native/client"
import { watched } from "../native/heartbeat"
import { differences } from "../native/compare"
import { findBrowser } from "../chat-files/screenshot-tool"
import { canvasBrowser } from "./canvas-browser"
import type { CanvasPage } from "./canvas-browser"
import { packWebp } from "./canvas-media-import"
import { claimScreens, claimToWrite, releaseScreens } from "./profile-store"
import "./folder-turn"
import { forgetReadings } from "./read-cache"
import type { CanvasToolDeps } from "./canvas-tool-run"
import type { DesignRole } from "./tool-definitions"
import type { ChatRootInfo, ProjectToolContextLike } from "../structure/tool-run"
import type { ChatFiles } from "../chat-files/service"

/** A call may draw many pictures and ask the reviewer. */
const RUN_MS = 15 * 60_000

/** An answer that goes to the agent as it is: the text is already `JSON.stringify(answer, null, 2)`. */
export class ReadyAnswer {
  constructor(readonly text: string, readonly ok: boolean) {}
}

export interface CanvasCall {
  args: unknown
  context: ProjectToolContextLike
  role: DesignRole
  info: ChatRootInfo
  runId: string | null
  stopped: () => boolean
  deps: CanvasToolDeps
}

interface Held extends CanvasCall { files?: Promise<ChatFiles | null> }

/** A page of the browser held open for `gora-core`: `end` closes it and says whether the browser asks for the work again. */
interface OpenPage {
  page: CanvasPage
  end: (error?: string) => Promise<{ retry: boolean; error?: string }>
}

const calls = new Map<number, Held>()
const pages = new Map<number, OpenPage>()
let lastCall = 0
let lastPage = 0
let registered = false

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function openPage(html: string, size: { width: number; height: number; scale: number }, browser: NonNullable<ReturnType<typeof findBrowser>>): Promise<OpenPage> {
  return new Promise((opened, failed) => {
    let finish: (error?: string) => void = () => {}
    let waiting: ((outcome: { retry: boolean; error?: string }) => void) | null = null
    let settled: { retry: boolean; error?: string } | null = null
    let held: OpenPage | null = null
    const answer = (outcome: { retry: boolean; error?: string }): void => { const w = waiting; waiting = null; w?.(outcome) }
    canvasBrowser.picture(browser, html, size, (page) => new Promise<void>((resolve, reject) => {
      finish = (error) => (error === undefined ? resolve() : reject(new Error(error)))
      if (held) { held.page = page; return answer({ retry: true }) }
      held = {
        page,
        // the deadline may have ended the picture while `gora-core` was still asking
        end: (error) => settled ? Promise.resolve(settled) : new Promise((r) => { waiting = r; finish(error) }),
      }
      opened(held)
    })).then(
      () => answer(settled = { retry: false }),
      (error) => { if (held) answer(settled = { retry: false, error: message(error) }); else failed(error) },
    )
  })
}

/** A font's css or file for `gora-core`: redirects are its own to follow, and no more than it can use is sent. */
export async function fontFetch(call: HostCall, fetcher: (id: number) => typeof fetch | undefined): Promise<{ value: { ok: boolean }; body: Uint8Array }> {
  const p = call.params as { call: number; url: string; headers: Record<string, string>; maxBytes: number; timeoutMs: number | null }
  const res = await (fetcher(p.call) ?? fetch)(p.url, { redirect: "manual", headers: p.headers, ...(p.timeoutMs ? { signal: AbortSignal.timeout(p.timeoutMs) } : {}) })
  const body = res.ok ? new Uint8Array(await res.arrayBuffer()) : new Uint8Array()
  return { value: { ok: res.ok }, body: body.subarray(0, p.maxBytes + 1) }
}

function register(): void {
  if (registered) return
  registered = true
  const on = <P>(name: string, handle: (params: P, held: Held, call: HostCall) => unknown): void => {
    registerHostHandler(name, async (call) => {
      const params = call.params as P & { call: number }
      const held = calls.get(params.call)
      if (!held) throw new Error("the canvas call is over")
      const value = await handle(params, held, call)
      return value instanceof Uint8Array ? { body: value } : { value: value ?? null }
    })
  }
  const pageOf = (id: number): OpenPage => {
    const open = pages.get(id)
    if (!open) throw new Error("the page is closed")
    return open
  }

  on("canvas.stopped", (_, held) => held.stopped())
  on("canvas.now", (_, held) => (held.deps.now ?? Date.now)())
  on<{ projectId: string; key: string; now: number }>("canvas.claimOn", (p, held) => claimToWrite(p.projectId, p.key, p.now, held.deps.sqlite) ?? null)
  on<{ projectId: string; by: string; keys: string[]; now: number }>("canvas.claimScreens", (p, held) => {
    const r = claimScreens(p.projectId, p.by, p.keys, undefined, p.now, held.deps.sqlite)
    return { claimed: r.claimed.map((c) => c.key), rejected: r.rejected.map(({ key, until }) => ({ key, until })) }
  })
  on<{ projectId: string; by: string; keys: string[] | null; now: number }>("canvas.releaseScreens", (p, held) => releaseScreens(p.projectId, p.by, p.keys ?? "all", p.now, held.deps.sqlite))
  on<{ chatId: string; path: string }>("canvas.locate", async (p, held) => {
    const own = held.deps.locateImage
    if (own) return own(p.path)
    const files = await (held.files ??= import("../chat-files").then((m) => m.getChatFiles()).catch(() => null))
    return files ? files.locate(p.chatId, p.path) : { ok: false, message: "files are not available here" }
  })
  on<{ input: string; output: string }>("canvas.toWebp", async (p) => { await packWebp(p.input, p.output) })
  registerHostHandler("canvas.fetch", (call) => fontFetch(call, (id) => calls.get(id)?.deps.fontEnv?.fetchImpl))
  on("canvas.critic", async (_, held, { body }) => {
    const input = JSON.parse(body.toString("utf8")) as { system: string; user: string; images: string[] }
    const full = { system: input.system, user: input.user, images: input.images.map((data) => ({ data, mediaType: "image/png" })) }
    if (held.deps.critic) return held.deps.critic(full)
    return (await import("../life/hub-llm")).oneShotLlm({ ...full, model: "sonnet", timeoutMs: 150_000 })
  })
  on<{ width: number; height: number; scale: number }>("canvas.page.open", async (p, held, { body }) => {
    const browser = held.deps.browser === undefined ? findBrowser() : held.deps.browser
    const open = await openPage(body.toString("utf8"), { width: p.width, height: p.height, scale: p.scale }, browser!)
    pages.set(++lastPage, open)
    return lastPage
  })
  on<{ page: number; script: string }>("canvas.page.eval", (p) => pageOf(p.page).page.evaluate(p.script))
  on<{ page: number; height: number }>("canvas.page.resize", async (p) => { await pageOf(p.page).page.resize(p.height) })
  on<{ page: number }>("canvas.page.shot", (p) => pageOf(p.page).page.screenshot())
  on<{ page: number; error: string | null }>("canvas.page.close", async (p) => {
    const outcome = await pageOf(p.page).end(p.error ?? undefined)
    if (!outcome.retry) pages.delete(p.page)
    return outcome
  })
}

/** `null`: the sidecar did not take the call. Any other failure is the answer, since part of the call may be saved. */
export async function runCanvasNative(call: CanvasCall): Promise<ReadyAnswer | Record<string, unknown> | null> {
  register()
  const { args, context, role, info, runId, deps } = call
  const env = deps.fontEnv === undefined ? (process.env.VITEST ? null : {}) : deps.fontEnv
  const token = ++lastCall
  calls.set(token, call)
  try {
    const reply = await watched(nativeCore(), () => nativeCall<{ ok: boolean; shots: boolean }>("canvas_tool.run", {
      // a `stopped` of the caller's own is asked like that of a run
      call: token, chatId: context.chatId, runId: runId ?? (deps.stopped ? "" : null), subChatId: context.subChatId ?? null, role,
      info: { root: info.root, projectId: info.projectId, projectPath: info.projectPath ?? null },
      short: deps.short === true, gates: deps.gates !== false, skill: deps.skill !== false,
      browser: (deps.browser === undefined ? findBrowser() : deps.browser) !== null, parallel: canvasBrowser.parallel,
      shotsDir: deps.shotsDir ?? null, clock: deps.now !== undefined,
      paint: nativeModeFor("paint", "paint.draw"),
      ...(env ? { fonts: { cssBase: env.cssBase ?? null, fileHosts: env.fileHosts ?? null } } : {}),
    }, { body: Buffer.from(JSON.stringify(args) ?? "null"), feature: "canvas", timeoutMs: RUN_MS }))
    const text = reply.body.toString("utf8")
    // pictures are attached here, from the parsed answer; it is small then
    return reply.value.shots ? JSON.parse(text) as Record<string, unknown> : new ReadyAnswer(text, reply.value.ok)
  } catch (error) {
    if (!(error instanceof NativeError)) throw error
    // `BAD_REQUEST`: the parameters were refused before anything ran
    if (neverSent(error) || error.code === "BAD_REQUEST") return null
    return { ok: false, error: `The canvas helper stopped during this call (${error.code}): some of it may be saved; look with get before calling again` }
  } finally {
    calls.delete(token)
    // the files changed outside this process's writers
    forgetReadings(info.root)
  }
}

/** Shadow mode, calls that write nothing: both run, the TypeScript answer is used, one line says how they compare. */
export async function shadowCanvasNative(call: CanvasCall, ours: Record<string, unknown>, ms: number): Promise<void> {
  const started = performance.now()
  // the skill goes once per chat and each side remembers on its own: the sidecar attaches it only where this one did
  const theirs = await runCanvasNative({ ...call, deps: { ...call.deps, fontEnv: null, browser: null, skill: ours.skill !== undefined } })
  if (theirs === null) return
  const other = theirs instanceof ReadyAnswer ? JSON.parse(theirs.text) as Record<string, unknown> : theirs
  const found = differences(ours, other)
  console.log(`[native] canvas tool shadow: ${found.length ? `differs at ${found.join(", ")}` : "same"}, ts ${Math.round(ms)} ms, core ${Math.round(performance.now() - started)} ms`)
}
