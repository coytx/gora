// Times the old code; writes its inputs to /golden/media/bench/ for examples/bench.rs. Run with ts.sh before the Rust bench.
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { projectFonts } from "/src/src/main/lib/design/figma-fonts"
import { importBoardImages } from "/src/src/main/lib/design/canvas-media-import"
import { resolveShotPath, sniffImage } from "/src/src/main/lib/design/shots"
import { compareBoxes, figmaBoxes, runFidelity } from "/src/src/main/lib/design/figma-fidelity"
import { externalizeInlineImages } from "/src/src/main/lib/chat-images"
import { canvasFontCss } from "/src/src/main/lib/presentations/fonts"
import { boardDocumentHtml } from "/src/src/shared/design-canvas/render"
import { parseBoard, serializeBoard } from "/src/src/shared/design-canvas/format"

const B = "/golden/media/bench"
rmSync(B, { recursive: true, force: true })
const fontsFrom = "/data/sample-design/canvas-shots/backup/canvas"
const fonts = join(B, "root/.gora/design/canvas/media/fonts")
mkdirSync(fonts, { recursive: true })
for (const f of readdirSync(join(fontsFrom, "media/fonts"))) copyFileSync(join(fontsFrom, "media/fonts", f), join(fonts, f))

const art = readdirSync("/data/sample-design/images/art").filter((f) => f.endsWith(".png")).sort()
mkdirSync(join(B, "art"), { recursive: true })
art.forEach((f, i) => copyFileSync(join("/data/sample-design/images/art", f), join(B, "art", `${i}.png`)))
const big = art.map((_, i) => join(B, "art", `${i}.png`)).sort((a, b) => statSync(b).size - statSync(a).size)[0]!

mkdirSync(join(B, "preview/chat"), { recursive: true })
copyFileSync(big, join(B, "preview/chat/shot.png"))

const pop = readdirSync("/data/sample-design/images/pop").filter((f) => f.endsWith(".jpg")).sort()
mkdirSync(join(B, "pop"), { recursive: true })
for (const f of pop) copyFileSync(join("/data/sample-design/images/pop", f), join(B, "pop", f))
const lines = [JSON.stringify({ v: 2, kind: "board", id: "b", name: "b", page: "p", x: 0, y: 0 }), JSON.stringify({ id: "b", type: "FRAME", name: "b", w: 100, h: 100 })]
pop.forEach((f, i) => lines.push(JSON.stringify({ id: `n${i}`, type: "RECTANGLE", name: f, p: "b", x: 0, y: i, w: 10, h: 10, fills: [{ type: "IMAGE", imageRef: join(B, "pop", f) }] })))
writeFileSync(join(B, "images.jsonl"), lines.join("\n") + "\n")

// a frame of 20 000 nodes
const tree = { id: "0", absoluteBoundingBox: { x: 10, y: 10, width: 1200, height: 20000 }, children: [] as unknown[] }
const gora: Record<string, { x: number; y: number; w: number; h: number }> = {}
for (let i = 1; i <= 20000; i++) {
  tree.children.push({ id: `1:${i}`, absoluteBoundingBox: { x: 10 + (i % 50) * 20, y: 10 + i, width: 100 + (i % 7), height: 20 } })
  gora[`1:${i}`] = { x: (i % 50) * 20 + (i % 5 === 0 ? (i % 97) / 7 : 0), y: i, w: 100 + (i % 7), h: 20 }
}
writeFileSync(join(B, "boxes.json"), JSON.stringify({ tree, gora }))

const pages = "/data/sample-design/canvas/pages"
const boardTexts: string[] = []
const walk = (d: string): void => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith(".jsonl")) boardTexts.push(readFileSync(p, "utf8")) } }
walk(pages)
writeFileSync(join(B, "boards.json"), JSON.stringify(boardTexts))

const results: Record<string, { ms: number; check: unknown }> = {}
async function time(name: string, run: () => unknown | Promise<unknown>): Promise<void> {
  await run(); await run()
  const took: number[] = []
  let check: unknown
  for (let i = 0; i < 5; i++) { const t = performance.now(); check = await run(); took.push(performance.now() - t) }
  results[name] = { ms: took.sort((a, b) => a - b)[2]!, check }
  console.log(name, results[name]!.ms.toFixed(3), JSON.stringify(check))
}
const sha = (d: string | Uint8Array): string => createHash("sha256").update(d).digest("hex")
const scratch = (): string => mkdtempSync("/tmp/bench-")

async function main(): Promise<void> {
  await time("fonts", async () => (await projectFonts(join(B, "root"))).css.length)

  await time("shot", async () => {
    const path = await resolveShotPath(join(B, "preview/chat/shot.png"), "chat", [join(B, "preview")])
    const bytes = readFileSync(path)
    sniffImage(bytes.subarray(0, 16))
    return [bytes.length, sha(bytes)]
  })

  const b64 = readFileSync(big).toString("base64")
  const messages = [{ id: "m", role: "user", parts: [{ type: "data-image", data: { base64Data: b64, mediaType: "image/png", filename: "a.png" } }] }]
  await time("chat", () => {
    let made: unknown = null
    const store = { list: () => [], createFromBufferSync: (i: { data: Uint8Array }) => { made = i.data.length; return { id: "a1" } } }
    const out = externalizeInlineImages(messages as never, "sub", { store: () => store as never })
    return [out.moved, made, (out.messages[0] as never as { parts: Array<{ data: { digest: string } }> }).parts[0]!.data.digest]
  })

  const board = parseBoard(readFileSync(join(B, "images.jsonl"), "utf8")).board!
  await time("images", async () => {
    const root = scratch()
    const done = await importBoardImages(root, board, { locate: (p) => ({ ok: true, real: p }), run: async () => { throw new Error("no ffmpeg here") } }, new Map())
    rmSync(root, { recursive: true, force: true })
    return [done.stored.length, done.errors.length, sha(serializeBoard(done.board))]
  })

  const pictures = art.map((_, i) => readFileSync(join(B, "art", `${i}.png`)))
  const frames = pictures.map((_, i) => {
    const r = parseBoard([JSON.stringify({ v: 2, kind: "board", id: `${i}:1`, name: "f", page: "p", x: 0, y: 0 }), JSON.stringify({ id: `${i}:1`, type: "FRAME", name: "f", w: 10, h: 10 })].join("\n")).board!
    return r
  })
  await time("fidelity", async () => {
    const root = scratch()
    const at = (id: string): number => Number(id.split(":")[0])
    const report = await runFidelity({ root, boards: frames, reference: async (id) => pictures[(at(id) + 1) % pictures.length]!, figmaNode: () => undefined, measure: async (b) => ({ png: pictures[at(b.header.id)]!, boxes: {}, blocked: [], scriptRan: false }), source: "plugin", fontsMissing: [], notes: [] } as never)
    rmSync(root, { recursive: true, force: true })
    return [report.frames.length, report.score, report.frames.map((f) => f.pixelMatch)]
  })

  const { tree: t, gora: g } = JSON.parse(readFileSync(join(B, "boxes.json"), "utf8"))
  await time("boxes", () => { const d = compareBoxes(g, figmaBoxes(t)); return [d.compared, d.bad, d.worst[0]!.id] })

  const boards = boardTexts.map((x) => parseBoard(x).board).filter(Boolean)
  await time("pages", () => {
    let n = 0
    for (const b of boards) n += boardDocumentHtml(b!, { theme: "light", fontCss: canvasFontCss() } as never).length
    return [boards.length, n]
  })
  writeFileSync(join(B, "ts.json"), JSON.stringify(results))
}
void main()
