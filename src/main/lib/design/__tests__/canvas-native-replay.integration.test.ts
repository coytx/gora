/**
 * The recorded calls of the `canvas` tool (made by the TypeScript) through Node and the real `gora-core`: the same answers, the
 * same folders, the same pictures asked for and the same words to the reviewer. Needs `GORA_CORE_BIN` and the recordings at
 * `GORA_CANVAS_GOLDEN` (default `/golden/canvas-tool/cases.json`).
 */
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { memoryKv } from "../../structure/__tests__/memory-kv"
import { nativeCore, stopNativeCore } from "../../native"
import { canvasBrowser } from "../canvas-browser"
import { ReadyAnswer } from "../canvas-native"
import { syncCanvasScreens } from "../canvas-bind"
import { runCanvasAnswer } from "../canvas-tool-run"
import { pickDirection } from "../provider/pick"
import { decodePng } from "../png-raster"
import { claimScreens } from "../profile-store"

const GOLDEN = process.env.GORA_CANVAS_GOLDEN ?? "/golden/canvas-tool/cases.json"
const NOW = 1_766_000_000_000
const sha = (x: string | Buffer): string => createHash("sha1").update(x).digest("hex")

// ---- the fake browser of the recordings ----
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc = (b: Buffer): number => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (type: string, data: Buffer): Buffer => { const body = Buffer.concat([Buffer.from(type, "latin1"), data]); const out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4); return out }
function fakePng(seed: Buffer, w: number, h: number): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w * 4; x++) raw[y * (w * 4 + 1) + 1 + x] = x % 4 === 3 ? 255 : seed[(x + y * 3) % seed.length]!
  const blocks: Buffer[] = [Buffer.from([0x78, 0x01])]
  for (let at = 0; at < raw.length; at += 65535) { const part = raw.subarray(at, at + 65535); const head = Buffer.alloc(5); head[0] = at + 65535 >= raw.length ? 1 : 0; head.writeUInt16LE(part.length, 1); head.writeUInt16LE(part.length ^ 0xffff, 3); blocks.push(head, part) }
  let a = 1, b = 0; for (const x of raw) { a = (a + x) % 65521; b = (b + a) % 65521 }
  const adler = Buffer.alloc(4); adler.writeUInt32BE(((b << 16) | a) >>> 0, 0); blocks.push(adler)
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 6
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", Buffer.concat(blocks)), chunk("IEND", Buffer.alloc(0))])
}
let pictures: string[] = []
let criticLog: unknown[] = []

const fakePicture = async (_b: unknown, html: string, v: { width: number; height: number; scale: number }, fn: (p: unknown) => Promise<unknown>): Promise<unknown> => {
  pictures.push(`${sha(html)} ${v.width}x${v.height}@${v.scale}`)
  const ids = [...html.matchAll(/data-id="([^"]*)"/g)].map((m) => m[1]!)
  let height = v.height === 6000 ? 700 + ids.length * 9 : v.height
  return fn({
    evaluate: async () => {
      const boxes: Record<string, number[]> = {}, text: Record<string, number[]> = {}
      ids.forEach((id, i) => {
        boxes[id] = [(i * 7) % 300, (i * 13) % 2000, 100 + ((i * 17) % 200), 20 + ((i * 11) % 60)]
        if (i % 3 === 0) text[id] = [boxes[id]![2]! + (i % 5) * 30 - 60, boxes[id]![3]!, boxes[id]![2]!, boxes[id]![3]!]
      })
      if (ids.length) boxes[ids[0]!] = [0, 0, v.width, height]
      return { boxes, text }
    },
    resize: async (h: number) => { height = h },
    screenshot: async () => fakePng(createHash("sha1").update(`${html}|${v.width}|${height}|${v.scale}`).digest(), Math.max(1, Math.ceil(v.width / 25)), Math.max(1, Math.ceil(height / 25))),
  })
}

const critic = async (input: { system: string; user: string; images: Array<{ data: string }> }): Promise<string> => {
  criticLog.push({ system: sha(input.system), user: input.user, images: input.images.map((i) => { const r = decodePng(Buffer.from(i.data, "base64")); return sha(Buffer.concat([Buffer.from(`${r.width}x${r.height}|`), Buffer.from(r.data)])) }) })
  const id = /#([^)]+)\)/.exec(input.user.split("\n")[0]!)?.[1] ?? "x"
  switch (createHash("sha1").update(input.user).digest()[0]! % 4) {
    case 0: return `{"summary":"плохо","findings":[{"board":"${id}","severity":"blocker","what":"overlap","fix":"move it"},{"board":null,"severity":"minor","what":"x","fix":"y"}]}`
    case 1: return "sorry, no json here"
    case 2: return `Here: {"summary":"ok","findings":[{"board":"#${id}","severity":"weird","what":"uneven","fix":7},{"severity":"MAJOR","what":""},null,5]} done`
    default: throw new Error("model is down")
  }
}

interface Step { args?: unknown; role?: "orchestrator" | "task"; short?: boolean; gates?: boolean; skill?: boolean; claims?: Array<[string, string]>; write?: Record<string, string>; sync?: { only?: string[]; create?: string[]; journeys?: boolean }; pick?: { genId: string; index: number; name?: string; screen?: string }; browser?: boolean }
interface Case { name: string; seed: "sample" | null; files: Record<string, string>; base64: Record<string, string>; projectIsRoot: boolean; chat: string; steps: Step[]; answers: string[]; trees: Array<Record<string, string>>; traffic: Array<{ pictures: string[]; critic: unknown[] }> }

const walk = (d: string, base = ""): string[] => (existsSync(join(d, base)) ? readdirSync(join(d, base)).flatMap((f) => { const rel = base ? `${base}/${f}` : f; return statSync(join(d, rel)).isDirectory() ? walk(d, rel) : [rel] }) : [])
const decoded = new Map<string, string>()
function tree(root: string, seeded: Set<string>): Record<string, string> {
  const content = (f: string): Buffer => { const b = readFileSync(join(root, f)); if (!(f.includes("canvas-shots/") && f.endsWith(".png"))) return b; const r = decodePng(b); return Buffer.concat([Buffer.from(`${r.width}x${r.height}|`), Buffer.from(r.data)]) }
  const hashOf = (f: string): string => {
    if (!(f.includes("canvas-shots/") && f.endsWith(".png"))) return sha(content(f))
    const key = sha(readFileSync(join(root, f)))
    let h = decoded.get(key)
    if (h === undefined) decoded.set(key, (h = sha(content(f))))
    return h
  }
  return Object.fromEntries(walk(root).filter((f) => !(f.includes("canvas/media/") && seeded.has(f))).sort().map((f) => [f, hashOf(f)]))
}

const cases: Case[] = existsSync(GOLDEN) && process.env.GORA_CORE_BIN ? JSON.parse(readFileSync(GOLDEN, "utf8")) as Case[] : []

describe.skipIf(!cases.length)("canvas tool through gora-core, replayed", () => {
  const before = process.env.GORA_NATIVE
  const picture = canvasBrowser.picture
  let parallel: PropertyDescriptor | undefined
  beforeAll(() => {
    process.env.GORA_NATIVE = "on"
    ;(canvasBrowser as { picture: unknown }).picture = fakePicture
    parallel = Object.getOwnPropertyDescriptor(canvasBrowser, "parallel")
    Object.defineProperty(canvasBrowser, "parallel", { value: 4, configurable: true })
  })
  afterAll(async () => {
    process.env.GORA_NATIVE = before
    ;(canvasBrowser as { picture: unknown }).picture = picture
    if (parallel) Object.defineProperty(canvasBrowser, "parallel", parallel)
    await stopNativeCore()
  })

  test.each(cases.map((c) => [c.name, c] as const))("%s", async (_, sc) => {
    const root = mkdtempSync("/tmp/cv-")
    const put = (rel: string, data: string | Buffer): void => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), data) }
    if (sc.seed === "sample") { mkdirSync(join(root, ".gora"), { recursive: true }); cpSync("/data/sample-design", join(root, ".gora/design"), { recursive: true }) }
    const seeded = new Set(walk(root))
    for (const [k, v] of Object.entries(sc.files)) put(k, v)
    for (const [k, v] of Object.entries(sc.base64)) put(k, Buffer.from(v, "base64"))
    const kv = memoryKv()
    let last: Record<string, string> = {}
    const wrong: string[] = []
    let ready = 0, native = 0
    const calls0 = nativeCore().state()
    for (let n = 0; n < sc.steps.length; n++) {
      const s = sc.steps[n]!
      pictures = []; criticLog = []
      for (const [rel, data] of Object.entries(s.write ?? {})) put(rel, data)
      for (const [key, by] of s.claims ?? []) claimScreens("p1", by, [key], undefined, NOW, kv)
      let result: unknown
      let text: string | null = null
      if (s.sync) result = await syncCanvasScreens(root, { ...(s.sync.only ? { only: new Set(s.sync.only) } : {}), ...(s.sync.create ? { create: new Set(s.sync.create) } : {}), ...(s.sync.journeys === false ? { journeys: false } : {}) })
      else if (s.pick) { try { result = await pickDirection(root, s.pick.genId, s.pick.index, { ...(s.pick.name !== undefined ? { name: s.pick.name } : {}), ...(s.pick.screen !== undefined ? { screen: s.pick.screen } : {}) }) } catch (e) { result = { error: (e as Error).message, code: (e as { code?: string }).code ?? null } } }
      else {
        const answer = await runCanvasAnswer(s.args, { chatId: sc.chat } as never, s.role ?? "orchestrator", {
          resolveRoot: () => ({ projectId: "p1", root, projectPath: sc.projectIsRoot ? root : "/project-main" }), enabled: true, sqlite: kv, now: () => NOW,
          gates: s.gates === true, short: s.short === true, skill: s.skill === true, fontEnv: null, critic, stopped: () => false,
          browser: s.browser === false ? null : ({ path: "/fake" } as never),
          locateImage: (p: string) => { const real = p.startsWith("/") ? p : join(root, p); return existsSync(real) && statSync(real).isFile() ? { ok: true, real } : { ok: false, message: "no such file" } },
        } as never)
        native++
        if (answer instanceof ReadyAnswer) { ready++; text = answer.text; result = JSON.parse(answer.text) } else result = answer
      }
      const answer = JSON.stringify(result).split(root).join("$ROOT")
      const now = tree(root, seeded)
      const changed = Object.fromEntries([...Object.entries(now).filter(([k, v]) => last[k] !== v), ...Object.keys(last).filter((k) => !(k in now)).map((k) => [k, ""] as [string, string])])
      last = now
      const label = `step ${n} ${JSON.stringify(s).slice(0, 200)}`
      if (answer !== sc.answers[n]) {
        let at = 0
        while (at < answer.length && answer[at] === sc.answers[n]![at]) at++
        wrong.push(`${label}\n  answer differs at ${at}: got ${answer.slice(Math.max(0, at - 80), at + 160)}\n  want ${sc.answers[n]!.slice(Math.max(0, at - 80), at + 160)}`)
      }
      if (text !== null && text.split(root).join("$ROOT") !== JSON.stringify(JSON.parse(sc.answers[n]!), null, 2)) wrong.push(`${label}: the ready text is not the pretty form`)
      if (JSON.stringify(changed, Object.keys(changed).sort()) !== JSON.stringify(sc.trees[n], Object.keys(sc.trees[n]!).sort())) wrong.push(`${label}: files differ: got ${JSON.stringify(changed).slice(0, 300)} want ${JSON.stringify(sc.trees[n]).slice(0, 300)}`)
      const traffic = JSON.stringify({ pictures: pictures.sort(), critic: criticLog })
      if (traffic !== JSON.stringify(sc.traffic[n])) wrong.push(`${label}: host traffic differs: ${traffic.slice(0, 300)} want ${JSON.stringify(sc.traffic[n]).slice(0, 300)}`)
      if (wrong.length > 5) break
    }
    rmSync(root, { recursive: true, force: true })
    console.log(`${sc.name}: ${sc.steps.length} steps, ${native} tool calls in gora-core, ${ready} ready texts, process ${calls0} -> ${JSON.stringify(nativeCore().state())}`)
    expect(wrong).toEqual([])
  }, 600_000)
})
