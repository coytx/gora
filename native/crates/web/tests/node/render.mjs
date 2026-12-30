// Parity of `renderWhole` and of the editor's incremental `render` (patches applied in JavaScript) against the goldens of
// gora-canvas (crates/canvas/tests/render_golden.ts):  node render.mjs <pkg dir> <cases.jsonl>
import { createHash } from "node:crypto"
import { createReadStream, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"

const REAL = "/data/sample-design/canvas"
const [pkg, file] = process.argv.slice(2)
const web = await import(resolve(pkg, "index.mjs"))
web.initSync({ module: readFileSync(join(resolve(pkg), "gora_web_bg.wasm")) })
const sha = (s) => createHash("sha1").update(s).digest("hex")

const docs = new Map()
let current = null
function open(spec) {
  // one module document per golden document, built when its first case comes and dropped with the next
  if (current?.id === spec.id) return current
  current?.doc.free()
  const doc = new web.DesignDoc()
  const texts = spec.files ? spec.files.map((f) => readFileSync(join(REAL, f), "utf8")) : spec.boards
  const ids = []
  let twice = false
  for (const text of texts) {
    try {
      const id = doc.setBoard(text)
      twice ||= ids.includes(id)
      ids.push(id)
    } catch {
      // the TypeScript drops a board it cannot read
    }
  }
  if (spec.variables != null) doc.setVariables(spec.variables)
  for (const name of spec.media ?? []) doc.setMedia(name, `data:stub,${name}`)
  for (const [name, url] of Object.entries(spec.mediaMap ?? {})) doc.setMedia(name, url)
  current = { id: spec.id, doc, ids, twice }
  return current
}

const counts = { "renderWhole": [0, 0], "render (patched)": [0, 0], "same again is the same object": [0, 0], "errors": [0, 0], "skipped: two boards with one id": 0 }
let patched = 0
let shared = 0
let nodes = 0
const shown = []
const case_ = (kind, ok, what) => {
  counts[kind][0]++
  if (!ok) {
    counts[kind][1]++
    if (shown.length < 12) shown.push(`${kind}: ${what}`)
  }
}

for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
  if (line.startsWith('{"k":"doc"')) {
    const spec = JSON.parse(line)
    docs.set(spec.id, spec)
    continue
  }
  if (!line.startsWith('{"k":"render"')) continue
  const c = JSON.parse(line)
  const { doc, ids, twice } = open(docs.get(c.doc))
  if (twice) {
    counts["skipped: two boards with one id"]++
    continue
  }
  const id = ids[c.board]
  const what = `doc ${c.doc} board ${c.board} ${c.theme}`
  doc.setFonts(c.fonts)
  if (c.error !== undefined) {
    let threw = false
    try { doc.renderWhole(id, c.theme) } catch { threw = true }
    case_("errors", threw, what)
    continue
  }
  try {
    case_("renderWhole", sha(JSON.stringify(doc.renderWhole(id, c.theme))) === c.tree, what)
    const tree = doc.render(id, c.theme)
    case_("render (patched)", sha(JSON.stringify(tree)) === c.tree, what)
    case_("same again is the same object", doc.render(id, c.theme) === tree, what)
  } catch (e) {
    case_("renderWhole", false, `${what} threw ${String(e).slice(0, 300)}`)
  }
}
console.log(JSON.stringify(counts))
for (const s of shown) console.log(s)
