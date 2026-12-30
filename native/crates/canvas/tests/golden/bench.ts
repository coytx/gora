// Times the TypeScript code on the real project; the Rust twin is examples/bench.rs. Run: ts.sh crates/canvas/tests/golden/bench.ts
// Warm OS cache, one discarded warm-up run, median of 5. Uses /golden/canvas-core/root (made by dump.ts).
import { cpSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import * as F from "/src/src/shared/design-canvas/format"
import { qaRev } from "/src/src/shared/design-canvas/qa"
import * as L from "/src/src/shared/design-canvas/links"
import * as G from "/src/src/shared/design-canvas/geometry"
import { mediaRefsOf } from "/src/src/shared/design-canvas/media"
import * as STORE from "/src/src/main/lib/design/canvas-store"

const ROOT = "/golden/canvas-core/root"
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".jsonl") ? [join(dir, e.name)] : []))
const texts = walk("/data/sample-design/canvas").sort().map((f) => readFileSync(f, "utf8"))
const median = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1]!
const report = (what: string, times: number[]) => console.log(`BENCH ${what}\t${median(times).toFixed(3)}`)
const bench = async (what: string, run: (i: number) => unknown) => {
  const times: number[] = []
  for (let i = 0; i < 6; i++) { const t = performance.now(); await run(i); if (i > 0) times.push(performance.now() - t) }
  report(what, times)
}

async function main() {
  let boards: any[] = []
  await bench("parse", () => { boards = texts.map((t) => F.parseBoard(t).board!) })
  await bench("serialize", () => boards.map((b) => F.serializeBoard(b)))
  await bench("qaRev", () => boards.map((b) => qaRev(b)))
  await bench("modelBoxes", () => boards.map((b) => G.modelBoxes(b)))
  // a parsed board is cached by its path, so each cold run reads its own copy of the project
  const copies = Array.from({ length: 6 }, (_, i) => `/golden/canvas-core/bench-${i}`)
  for (const c of copies) cpSync(ROOT, c, { recursive: true, preserveTimestamps: true } as any)
  for (const c of copies) walk(c).forEach((f) => readFileSync(f))
  await bench("readCold", (i) => STORE.readCanvas(copies[i]!))
  await bench("readCached", () => STORE.readCanvas(ROOT))
  await bench("revision", () => STORE.canvasRevision(ROOT))
  await bench("readShared", () => STORE.readCanvasShared(ROOT))
  const { doc } = await STORE.readCanvas(ROOT)
  await bench("links", () => { L.readLinks(doc); L.checkLinks(doc); L.suggestBinds(doc) })
  const refs = mediaRefsOf(doc.boards)
  await bench("media", () => STORE.mediaOfRefs(ROOT, refs))
  console.log(`INPUT files=${texts.length} bytes=${texts.reduce((n, t) => n + Buffer.byteLength(t), 0)} nodes=${boards.reduce((n, b) => n + b.nodes.length, 0)} boards=${doc.boards.length} media=${refs.length}`)
  for (const c of copies) rmSync(c, { recursive: true, force: true })
}
main()
