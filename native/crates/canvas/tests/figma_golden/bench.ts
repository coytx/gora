// Times of the ORIGINAL TypeScript; the Rust twin is examples/bench_figma.rs. run.sh <ts.sh> bench
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { importFigmaFile } from "/src/src/shared/design-canvas/figma-import"
import { parsePluginExport } from "/src/src/shared/design-canvas/figma-plugin-export"
import { serializeBoard } from "/src/src/shared/design-canvas/format"
import { mergeImport } from "/src/src/main/lib/design/figma-merge"
import { clearCachedExport, importFromInbox } from "/src/src/main/lib/design/figma-import-run"
import { placeCanvasBoards, readCanvas, writeCanvasDocument, writeCanvasMedia } from "/src/src/main/lib/design/canvas-store"
import * as gen from "./gen"

async function bench(what: string, run: (i: number) => unknown, before: () => void = () => undefined) {
  const times: number[] = []
  for (let i = 0; i < 6; i++) {
    before()
    const t = performance.now()
    await run(i)
    const ms = performance.now() - t
    if (i > 0) times.push(ms)
  }
  times.sort((a, b) => a - b)
  console.log(`BENCH ${what}\t${times[2]!.toFixed(3)}`)
}

async function main() {
  const text = readFileSync("/golden/canvas-figma/big/export.json", "utf8")
  const x = parsePluginExport(text)
  const options = { variables: x.variables, fileKey: x.fileKey!, importedAt: "2026-12-04T00:00:00Z" }
  await bench("parseExport", () => parsePluginExport(text))
  await bench("import", () => importFigmaFile(x.file, options))
  const { doc } = importFigmaFile(x.file, options)
  await bench("serialize", () => doc.boards.map(serializeBoard))
  // an old canvas with something of Gora's in every third node
  const old = importFigmaFile(x.file, options).doc
  for (const b of old.boards) b.nodes.forEach((n, i) => { if (i % 3 === 0) n.gora = { role: "button" } })
  await bench("merge", () => mergeImport(old, doc))

  const root = "/dev/shm/bench-ts"
  const clear = () => { rmSync(root, { recursive: true, force: true }); mkdirSync(root, { recursive: true }) }
  await bench("writeDocumentNew", () => writeCanvasDocument(root, doc), clear)
  await bench("writeDocumentOver", () => writeCanvasDocument(root, doc))
  await bench("writeDocumentReplace", () => writeCanvasDocument(root, doc, { replace: true }))
  const ids = doc.boards.slice(0, 20).map((b) => b.header.id)
  await readCanvas(root)
  await bench("place20", (i) => placeCanvasBoards(root, ids.map((id, k) => ({ id, x: k + i, y: i }))))
  const pictures = Array.from({ length: 100 }, (_, i) => gen.picture(`p${i}`, 100_000))
  await bench("media100x100k", async () => { for (const p of pictures) await writeCanvasMedia(root, p, "png") })

  // end to end from the inbox
  const inbox = () => {
    clear()
    const dir = `${root}/.gora/design/import/20261204-101500`
    mkdirSync(`${dir}/media`, { recursive: true })
    writeFileSync(`${dir}/export.json`, text)
    for (const ref of Object.keys(x.images)) writeFileSync(`${dir}/media/${ref}.png`, gen.picture(ref, 20_000))
    clearCachedExport()
  }
  let summary: any
  const run = async () => { summary = await importFromInbox(root, "20261204-101500", undefined, { fonts: false, fidelity: false }) }
  await bench("inboxImportNew", run, inbox)
  await bench("inboxImportAgain", run, clearCachedExport)
  console.log("INPUT", JSON.stringify({ bytes: Buffer.byteLength(text), boards: summary.boards, nodes: summary.nodes, images: summary.images }))
  rmSync(root, { recursive: true, force: true })
}
main().catch((e) => { console.error(e); process.exit(1) })
