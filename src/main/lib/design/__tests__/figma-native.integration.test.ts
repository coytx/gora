/**
 * A Figma import with the switch off and on, against a fake Figma and a fake browser: the same summary, the same progress and
 * the same files. Needs `GORA_CORE_BIN`.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"

const asked: Array<{ width: number; height: number; html: string }> = []
vi.mock("../../chat-files/screenshot-tool", async (orig) => ({
  ...(await orig<typeof import("../../chat-files/screenshot-tool")>()),
  findBrowser: () => ({ executable: "/fake", libraryPaths: [] }),
  captureDetailed: async (options: { target: { html: string }; width: number; height: number }) => {
    const html = options.target.html
    asked.push({ width: options.width, height: options.height, html })
    const boxes: Record<string, number[]> = {}
    let n = 0
    for (const found of html.matchAll(/data-id="([^"]+)"/g)) boxes[found[1]!] = [n, n++, 10, 10]
    return { png: Buffer.from(fixtureImagePng()), evaluated: { boxes, ran: false } }
  },
}))

import { F5_VARIABLES, figmaFixtureFile } from "../../../../shared/design-canvas/__tests__/fixtures/figma-fixtures"
import { fixtureImagePng } from "../../../../shared/design-canvas/__tests__/fixtures"
import { stopNativeCore } from "../../native"
import { importFromInbox, importFromRest, inboxOutline, type ImportProgress, type ImportSummary } from "../figma-import-run"
import { FigmaRestClient } from "../figma-rest"
import { decodePng } from "../png-raster"
import { startFakeFigma } from "./fake-figma"
import { writePluginInbox } from "./plugin-fixture"

const TOKEN = "figd_TESTTOKEN0123456789abcdef"
const roots: string[] = []
// every family the file asks for is there
const anyFont = new Proxy({}, { get: (_, family) => new Uint8Array(Buffer.concat([Buffer.from("wOF2"), Buffer.from(String(family)), Buffer.alloc(64)])) }) as Record<string, Uint8Array>
const walk = (d: string, base = ""): string[] => readdirSync(join(d, base)).flatMap((f) => { const rel = base ? `${base}/${f}` : f; return statSync(join(d, rel)).isDirectory() ? walk(d, rel) : [rel] })
const timeless = (text: string) => text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "DATE").replace(/"(at|fetchedAt|mtime)":\d{13}/g, '"$1":0')
const tree = (root: string): Record<string, string> => {
  const dir = join(root, ".gora/design")
  // the report's small pictures are compressed by another zlib: their pixels are compared
  const bytes = (f: string) => {
    const data = readFileSync(join(dir, f))
    if (!f.startsWith("canvas/fidelity/") || !f.endsWith(".png")) return data.toString("base64")
    const { width, height, data: pixels } = decodePng(data)
    return `${width}x${height}:${Buffer.from(pixels).toString("base64")}`
  }
  return Object.fromEntries(walk(dir).filter((f) => !f.startsWith("import/")).sort().map((f) => [f, /\.(png|jpg|gif|webp|woff2)$/.test(f) ? bytes(f) : timeless(readFileSync(join(dir, f), "utf8"))]))
}

describe.skipIf(!process.env.GORA_CORE_BIN)("a Figma import through gora-core", () => {
  const before = process.env.GORA_NATIVE
  afterAll(async () => {
    process.env.GORA_NATIVE = before
    await stopNativeCore()
    for (const root of roots) await rm(root, { recursive: true, force: true })
  })

  const both = async (run: (root: string, fake: Awaited<ReturnType<typeof startFakeFigma>>) => Promise<unknown>) => {
    const out = {} as Record<"off" | "on", { value: unknown; files: Record<string, string>; asked: typeof asked; ms: number }>
    // one server for both: a font's file is named by its address
    const fake = await startFakeFigma({ file: figmaFixtureFile(), variables: F5_VARIABLES, images: { IMGWIDE: new Uint8Array(fixtureImagePng()) }, token: TOKEN, fonts: anyFont })
    for (const mode of ["off", "on"] as const) {
      process.env.GORA_NATIVE = mode
      const root = await mkdtemp(join(tmpdir(), "gora-fignative-"))
      roots.push(root)
      asked.length = 0
      const started = performance.now()
      const value = await run(root, fake)
      out[mode] = { value, files: existsSync(join(root, ".gora/design")) ? tree(root) : {}, asked: [...asked].sort((a, b) => a.html.localeCompare(b.html)), ms: Math.round(performance.now() - started) }
    }
    await fake.close()
    return out
  }
  const same = (r: Awaited<ReturnType<typeof both>>) => {
    expect(r.on.value).toEqual(r.off.value)
    expect(Object.keys(r.on.files)).toEqual(Object.keys(r.off.files))
    for (const [path, text] of Object.entries(r.off.files)) expect(r.on.files[path], path).toBe(text)
    expect(r.on.asked).toEqual(r.off.asked)
  }
  const seen = (progress: ImportProgress[]) => ({ phases: [...new Set(progress.map((p) => p.phase))], last: progress.at(-1) })

  it("from the plugin's inbox, with fonts and the report", async () => {
    const r = await both(async (root, fake) => {
      const stamp = await writePluginInbox(root, { "1:1": Buffer.from(fixtureImagePng()), "2:1": Buffer.from(fixtureImagePng()) })
      const outline = await inboxOutline(root, stamp)
      const progress: ImportProgress[] = []
      const env = { cssBase: `${fake.base}/css2`, fileHosts: [fake.host] }
      const first = await importFromInbox(root, stamp, undefined, { fonts: true, fidelity: true }, { fontEnv: env, progress: (p) => progress.push(p) })
      // again over itself: the Gora layer is put back, nothing is lost
      const second = await importFromInbox(root, stamp, ["1:1"], { fonts: false, fidelity: false }, {})
      const bad = await importFromInbox(root, "20260101-000000", undefined, { fonts: false, fidelity: false }, {}).then(() => null, (e: Error) => e.message)
      return { outline, first, second, bad, progress: seen(progress) }
    })
    same(r)
    const first = (r.on.value as { first: ImportSummary }).first
    expect(first.boards).toBe(6)
    console.log(`inbox import: off ${r.off.ms} ms, on ${r.on.ms} ms; fonts found ${first.fonts.found.join()}, score ${first.score}, ${r.on.asked.length} frames measured, ${Object.keys(r.on.files).length} files`)
  }, 60_000)

  it("by link, and a file that is not there", async () => {
    const r = await both(async (root, fake) => {
      const client = new FigmaRestClient({ token: TOKEN, baseUrl: fake.base, sleep: async () => undefined })
      const env = { cssBase: `${fake.base}/css2`, fileHosts: [fake.host] }
      const progress: ImportProgress[] = []
      const summary = await importFromRest(root, client, { fileKey: "FIXTUREKEY00", nodeIds: [] }, { fonts: true, fidelity: true }, { fontEnv: env, progress: (p) => progress.push(p) })
      const bad = await importFromRest(root, client, { fileKey: "NOSUCHFILE00", nodeIds: [] }, { fonts: false, fidelity: false }, {}).then(() => null, (e: Error & { code?: string }) => `${e.name} ${e.code}: ${e.message}`)
      return { summary, bad, progress: seen(progress) }
    })
    same(r)
    expect((r.on.value as { bad: string }).bad).toContain("notfound")
    console.log(`link import: off ${r.off.ms} ms, on ${r.on.ms} ms; ${r.on.asked.length} frames measured, ${Object.keys(r.on.files).length} files`)
  }, 60_000)
})
