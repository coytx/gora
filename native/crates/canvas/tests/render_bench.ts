// The TypeScript side of the speed comparison with examples/render_bench.rs (median of 5 after 2 warm-up runs, same real input).
// Run: ts.sh crates/canvas/tests/render_bench.ts
import * as fs from "node:fs"
import { boardDocumentHtml } from "/src/src/shared/design-canvas/render"
import { parseBoard, parseVariables } from "/src/src/shared/design-canvas/format"
import { checkBoard } from "/src/src/shared/design-canvas/check"
import { lintPage } from "/src/src/shared/design-canvas/lint"
import { modelBoxes } from "/src/src/shared/design-canvas/geometry"
import { decodePng, encodePng, diffRasters, thumbnail, type Raster } from "/src/src/main/lib/design/png-raster"

const root = "/data/sample-design/canvas"
const boards: any[] = []
for (const page of fs.readdirSync(`${root}/pages`).sort()) for (const f of fs.readdirSync(`${root}/pages/${page}`).sort()) if (f.endsWith(".jsonl")) { const b = parseBoard(fs.readFileSync(`${root}/pages/${page}/${f}`, "utf8")).board; if (b) boards.push(b) }
const variables = parseVariables(fs.readFileSync(`${root}/variables.json`, "utf8"))
const names = new Set(fs.readdirSync(`${root}/media`).map((n) => `media/${n}`))
const media = (s: string) => (names.has(s) ? `data:stub,${s}` : null)
const brand = variables.collections.find((c: any) => c.id === "gora:brand") as any
const fonts = [...new Set((brand?.variables ?? []).filter((v: any) => v.name.startsWith("font.")).map((v: any) => v.values[brand.defaultModeId]))].filter((v) => typeof v === "string") as string[]
const doc = { boards, variables }
const boxes = boards.map((b) => Object.fromEntries(modelBoxes(b)))
const pages = new Map<string, number[]>()
boards.forEach((b, i) => pages.set(b.header.page, [...(pages.get(b.header.page) ?? []), i]))

let sink = 0
const time = (what: string, f: () => void) => {
  f(); f()
  const t: number[] = []
  for (let i = 0; i < 5; i++) { const s = process.hrtime.bigint(); f(); t.push(Number(process.hrtime.bigint() - s) / 1e6) }
  t.sort((a, b) => a - b)
  console.log(`${what}\t${t[2]!.toFixed(2)}`)
}
console.log(`boards\t${boards.length}\tnodes\t${boards.reduce((a, b) => a + b.nodes.length, 0)}`)
time("render", () => { for (const b of boards) sink += boardDocumentHtml(b, { theme: "light", doc, media, fonts, fontCss: "" }).length })
time("check", () => { boards.forEach((b, i) => { sink += checkBoard({ board: b, doc, boxes: boxes[i], fonts }).length }) })
time("page", () => { for (const list of pages.values()) sink += lintPage(list.map((i) => ({ board: boards[i], boxes: boxes[i] }))).length })

const found: string[] = []
const walk = (dir: string, depth: number) => {
  if (depth > 6) return
  let entries: fs.Dirent[] = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "target" || e.name.includes("private")) continue
    const p = `${dir}/${e.name}`
    if (e.isDirectory()) walk(p, depth + 1)
    else if (e.isFile() && e.name.toLowerCase().endsWith(".png")) found.push(p)
  }
}
walk("/data/sample-code", 0)
const usable: { file: string; px: number }[] = []
for (const file of found.sort()) {
  try { const st = fs.statSync(file); if (st.size < 100_000 || st.size > 8_000_000) continue; const r = decodePng(fs.readFileSync(file)); usable.push({ file, px: r.width * r.height }) } catch {}
  if (usable.length >= 60) break
}
usable.sort((a, b) => b.px - a.px || (a.file < b.file ? -1 : 1))
const files = usable.slice(0, 8).map((u) => u.file)
fs.writeFileSync("/golden/canvas-render/bench-pngs.json", JSON.stringify(files))
const bytes = files.map((f) => fs.readFileSync(f))
const rasters: Raster[] = bytes.map(decodePng)
console.log(`pngs\t${files.length}\tmegapixels\t${(rasters.reduce((a, r) => a + r.width * r.height, 0) / 1e6).toFixed(1)}`)
time("decode", () => { for (const b of bytes) sink += decodePng(b).data.length })
time("encode", () => { for (const r of rasters) sink += encodePng(r).length })
time("thumbnail", () => { for (const r of rasters) sink += thumbnail(r).data.length })
time("diff", () => { for (let i = 0; i + 1 < rasters.length; i += 2) sink += diffRasters(rasters[i]!, rasters[i + 1]!).diff.data.length })
if (sink === 1) console.log()
