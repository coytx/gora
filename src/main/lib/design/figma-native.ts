/**
 * A Figma import run by `gora-core` (`canvas.figmaImport`). This process keeps the Figma token and its client, the browser and
 * the progress the screen asks about; the handlers below answer for the import named by its `call`.
 */
import { registerHostHandler } from "../native"
import { findBrowser } from "../chat-files/screenshot-tool"
import { canvasCore } from "./canvas-core"
import { fontFetch } from "./canvas-native"
import { captureBoard } from "./canvas-png"
import type { FontFetchEnv } from "./figma-fonts"
import type { ImportOptions, ImportPhase, ImportProgress, ImportSummary, InboxOutline } from "./figma-import-run"
import type { FigmaRestClient } from "./figma-rest"
import { forgetReadings } from "./read-cache"

/** Hundreds of pictures, the fonts and a picture of each of the first frames. */
const IMPORT_MS = 30 * 60_000

export type ImportFrom = { stamp: string; frames: string[] } | { client: FigmaRestClient; fileKey: string; nodeIds: string[] }

interface Job {
  client: FigmaRestClient | null
  env: FontFetchEnv
  progress: (p: ImportProgress) => void
  /** What the Figma client threw: the job words it by its kind. */
  failed?: unknown
}

const jobs = new Map<number, Job>()
let last = 0
let registered = false

function register(): void {
  if (registered) return
  registered = true
  const jobOf = (params: unknown): Job => {
    const job = jobs.get((params as { call: number }).call)
    if (!job) throw new Error("the import is over")
    return job
  }
  const figma = <P>(name: string, ask: (client: FigmaRestClient, params: P) => Promise<{ value?: unknown; body?: Uint8Array }>): void => {
    registerHostHandler(`canvas.figma.${name}`, async (call) => {
      const job = jobOf(call.params)
      try {
        return await ask(job.client!, call.params as P)
      } catch (error) {
        job.failed = error
        throw error
      }
    })
  }
  figma<{ fileKey: string; nodeIds: string[] }>("getFile", async (client, p) => ({ body: Buffer.from(JSON.stringify(await client.getFile(p))) }))
  figma<{ fileKey: string }>("getImageFills", async (client, p) => ({ value: await client.getImageFills(p.fileKey) }))
  figma<{ fileKey: string }>("getVariables", async (client, p) => ({ value: await client.getVariables(p.fileKey) }))
  figma<{ fileKey: string; nodeIds: string[]; scale: number }>("getRenders", async (client, p) => ({ value: await client.getRenders(p.fileKey, p.nodeIds, p.scale) }))
  figma<{ url: string }>("download", async (client, p) => {
    const got = await client.download(p.url)
    return { value: got !== null, ...(got ? { body: got.bytes } : {}) }
  })
  registerHostHandler("canvas.figma.fetch", (call) => fontFetch(call, (id) => jobs.get(id)?.env.fetchImpl))
  registerHostHandler("canvas.figma.progress", (call) => {
    const { phase, done, total } = call.params as { phase: ImportPhase; done: number; total: number }
    jobOf(call.params).progress({ phase, done, total })
    return { value: null }
  })
  registerHostHandler("canvas.figma.measure", async (call) => {
    const { width, height } = call.params as { width: number; height: number }
    const { png, evaluated, blocked } = await captureBoard(call.body.toString("utf8"), { width, height })
    return { value: { evaluated, blocked }, body: png }
  })
}

export async function importThroughCore(root: string, from: ImportFrom, options: ImportOptions, extra: { progress?: (p: ImportProgress) => void; fontEnv?: FontFetchEnv }): Promise<ImportSummary> {
  register()
  const id = ++last
  const env = extra.fontEnv ?? {}
  const job: Job = { client: "client" in from ? from.client : null, env, progress: extra.progress ?? (() => undefined) }
  jobs.set(id, job)
  try {
    const reply = await canvasCore("canvas.figmaImport", {
      call: id, root, ...("stamp" in from ? { stamp: from.stamp, frames: from.frames } : { fileKey: from.fileKey, nodeIds: from.nodeIds }),
      fonts: options.fonts, fidelity: options.fidelity, browser: findBrowser() !== null,
      fontEnv: { cssBase: env.cssBase ?? null, fileHosts: env.fileHosts ?? null },
    }, { feature: "canvas", timeoutMs: IMPORT_MS })
    return JSON.parse(reply.body.toString("utf8")) as ImportSummary
  } catch (error) {
    throw job.failed ?? error
  } finally {
    jobs.delete(id)
    forgetReadings(root)
  }
}

export async function outlineThroughCore(root: string, stamp: string): Promise<InboxOutline> {
  const reply = await canvasCore("canvas.figmaOutline", { root, stamp }, { feature: "canvas", timeoutMs: 5 * 60_000 })
  return JSON.parse(reply.body.toString("utf8")) as InboxOutline
}
