// Timing of the TypeScript on the real project; the same operations as examples/bench.rs. Run: ts.sh crates/codegen/tests/bench.ts
import * as fs from "node:fs"
import { generate } from "/src/src/main/lib/design/codegen/generate"
import { outlineOf } from "/src/src/main/lib/design/codegen/outline"
import { writeGenerated } from "/src/src/main/lib/design/codegen/write"
import { codegenFactsFor } from "/src/src/main/lib/design/codegen/facts"
import { readCanvas, mediaOfBoards } from "/src/src/main/lib/design/canvas-store"
import { projectFonts } from "/src/src/main/lib/design/figma-fonts"

async function time(name: string, f: () => unknown) {
  await f()
  const ms: number[] = []
  for (let i = 0; i < 5; i++) { const at = process.hrtime.bigint(); await f(); ms.push(Number(process.hrtime.bigint() - at) / 1e6) }
  ms.sort((a, b) => a - b)
  console.log(name, ms[2]!.toFixed(1), "ms")
}

;(async () => {
  fs.mkdirSync("/tmp/sample/.gora/design", { recursive: true })
  fs.cpSync("/data/sample-design/canvas", "/tmp/sample/.gora/design/canvas", { recursive: true })
  let loaded = await readCanvas("/tmp/sample")
  for (const f of loaded.files) {
    const abs = `/tmp/sample/.gora/design/${f.path}`
    const lines = fs.readFileSync(abs, "utf8").split("\n")
    const head = JSON.parse(lines[0]!)
    head.status = "approved"
    lines[0] = JSON.stringify(head)
    fs.writeFileSync(abs, lines.join("\n"))
  }
  loaded = await readCanvas("/tmp/sample")
  const doc = loaded.doc
  const urls = await mediaOfBoards("/tmp/sample", doc.boards)
  const media = (src: string) => { const m = /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,(.+)$/.exec(urls[src] ?? ""); return m ? { bytes: Buffer.from(m[2]!, "base64"), ext: m[1]! } : null }
  const fonts = await projectFonts("/tmp/sample")
  const screens = [...new Set(doc.boards.map((b) => b.header.screen).filter(Boolean))] as string[]
  let files = 0, bytes = 0
  await time("generate_all", () => { const r = generate(doc, { includeFree: true, media, fonts }); files = r.files.length; bytes = r.files.reduce((n, f) => n + f.content.length, 0) })
  console.log("files", files, "length", bytes)
  await time("generate_screens", () => generate(doc, { only: screens, media, fonts }))
  await time("generate_one", () => generate(doc, { only: ["screen:web/home"], media, fonts }))
  await time("outline_all", () => doc.boards.map((b) => outlineOf(b, doc, 60)))
  await time("project_fonts", () => projectFonts("/tmp/sample"))
  await time("facts", () => codegenFactsFor("/tmp/sample", screens, { write: false }))
  const result = generate(doc, { includeFree: true, media, fonts })
  fs.mkdirSync("/tmp/out", { recursive: true })
  await writeGenerated("/tmp/out", result)
  await time("write_again", () => writeGenerated("/tmp/out", result))
  console.log("screens", screens.length, "boards", doc.boards.length)
})()
