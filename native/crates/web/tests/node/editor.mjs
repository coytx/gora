// Replays the editor sequences of tests/golden/editor_golden.ts through the module and its JavaScript wrapper:
//   node editor.mjs <pkg dir> <editor.jsonl>
// Compared at every step: the saved file, the board object the window would hold (applyChanges), the made ids, the drawing
// (incremental: patches applied), which of its nodes stayed the same objects, `outdated`, and every frame of a drag.
import { createHash } from "node:crypto"
import { createReadStream, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"

const [pkg, file] = process.argv.slice(2)
const web = await import(resolve(pkg, "index.mjs"))
web.initSync({ module: readFileSync(join(resolve(pkg), "gora_web_bg.wasm")) })
const sha = (s) => createHash("sha1").update(s).digest("hex")
const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x))
const generator = (start) => { let seed = start; return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }
function shared(old, next) {
  let out = ""
  const walk = (a, b) => {
    if (typeof b === "string") return
    if (a === b) { out += "1"; return }
    out += "0"
    ;(b.children ?? []).forEach((c, i) => walk(a && typeof a !== "string" ? a.children?.[i] : undefined, c))
  }
  walk(old, next)
  return out
}

const counts = {}
const shown = []
let scenario = ""
let step = 0
let dropped = false
const check = (kind, ok, what) => {
  const c = (counts[kind] ??= [0, 0])
  c[0]++
  if (!ok) {
    c[1]++
    if (shown.length < 15) shown.push(`${scenario} line ${step} ${kind}: ${String(what).slice(0, 400)}`)
  }
  return ok
}

let doc = null
let mirror = new Map()
let drawn = new Map()
let theme = "light"
const boardChecks = (op, id) => {
  check("saved file", sha(doc.boardText(id)) === op.board, `${op.kind} ${JSON.stringify(op).slice(0, 200)}`)
  check("board object", sha(canon(mirror.get(id))) === op.object, `${op.kind} ${JSON.stringify(op).slice(0, 200)}`)
}
const apply = (id, answer) => mirror.set(id, web.applyChanges(mirror.get(id), answer))

function operate(op) {
  const id = op.id
  Math.random = generator(op.seed)
  if (op.kind === "copy") return check("copy", doc.copyNodes(id, op.ids) === op.copied, id)
  if (op.kind === "position") {
    apply(id, doc.setPosition(id, op.x, op.y))
    return boardChecks(op, id)
  }
  if (op.kind === "drag") {
    doc.dragStart(id, op.mode, op.items, op.frame, op.others, op.plain)
    if (op.alt) check("alt drag ids", JSON.stringify(doc.dragDuplicate()) === JSON.stringify(op.dup), id)
    for (const m of op.moves) {
      const got = doc.dragMove(m.dx, m.dy, m.zoom, m)
      const want = { box: m.box, board: m.header, guides: m.guides, marks: m.marks }
      check("drag frame", canon(got) === canon(want), `${canon(got)} | ${canon(want)}`)
      const tree = doc.render(id, theme)
      check("drag tree", sha(JSON.stringify(tree)) === m.tree, `${op.mode} ${id}`)
      if (m.shared !== null && drawn.has(id)) check("drag sharing", shared(drawn.get(id), tree) === m.shared, `${op.mode} ${id}: ${shared(drawn.get(id), tree).slice(0, 80)} | ${m.shared.slice(0, 80)}`)
      drawn.set(id, tree)
    }
    apply(id, doc.dragEnd(op.commit))
    return boardChecks(op, id)
  }
  let answer
  if (op.kind === "fields") answer = doc.setMany(id, op.patches.map(([node, patch, unset]) => [node, { ...patch, ...Object.fromEntries(unset.map((k) => [k, undefined])) }]))
  else if (op.kind === "text") answer = doc.setText(id, op.node, op.value)
  else if (op.kind === "fill") answer = doc.setSolidFill(id, op.node, op.value, op.current)
  else if (op.kind === "delete") answer = doc.deleteNodes(id, op.ids)
  else if (op.kind === "duplicate") answer = doc.duplicateNodes(id, op.ids, op.offset)
  else if (op.kind === "paste") answer = doc.pasteNodes(id, op.parent, op.offset)
  else if (op.kind === "move") answer = doc.moveNodes(id, op.ids, op.parent, op.index, op.abs && new Map(op.abs))
  else if (op.kind === "order") answer = doc.shiftOrder(id, op.ids, op.direction)
  else if (op.kind === "group") answer = doc.groupNodes(id, op.ids, op.name)
  else if (op.kind === "ungroup") answer = doc.ungroupNode(id, op.node)
  else if (op.kind === "insert") answer = doc.insertShape(id, op.shape, op.box, op.name, op.parent)
  else if (op.kind === "rename") answer = doc.renameNode(id, op.node, op.value)
  else if (op.kind === "align") answer = doc.alignNodes(id, op.ids, op.how)
  else throw new Error(`unknown op ${op.kind}`)
  apply(id, answer)
  if (op.changed && ["duplicate", "paste", "group", "ungroup", "insert"].includes(op.kind)) {
    const made = answer.ids && ["duplicate", "paste", "ungroup"].includes(op.kind) ? answer.ids : [answer.id]
    check("made ids", JSON.stringify(made) === JSON.stringify(op.made), `${op.kind} ${JSON.stringify(made)} | ${JSON.stringify(op.made)}`)
  }
  boardChecks(op, id)
}

for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
  const op = JSON.parse(line)
  step++
  if (op.k === "doc") {
    doc?.free()
    doc = new web.DesignDoc()
    scenario = op.name
    dropped = false
    const ids = op.boards.map((text) => doc.setBoard(text))
    doc.setOrder(ids)
    if (op.variables != null) doc.setVariables(op.variables)
    for (const [src, url] of Object.entries(op.media)) doc.setMedia(src, url)
    mirror = new Map(op.objects.map((b) => [b.header.id, b]))
    drawn = new Map()
    continue
  }
  if (dropped) continue
  try {
    if (op.k === "render") {
      theme = op.theme
      if (op.error) {
        let threw = false
        try { doc.render(op.id, op.theme) } catch { threw = true }
        check("render refuses", threw, op.id)
        drawn.delete(op.id)
        continue
      }
      check("outdated", (doc.outdated(op.id, op.theme) !== undefined) === op.outdated, `${op.id} ${op.outdated}`)
      const tree = doc.render(op.id, op.theme)
      check("tree", sha(JSON.stringify(tree)) === op.tree, `${op.id} ${op.theme}`)
      if (op.shared !== null && drawn.has(op.id)) check("sharing", shared(drawn.get(op.id), tree) === op.shared, `${op.id}: ${shared(drawn.get(op.id), tree).slice(0, 100)} | ${op.shared.slice(0, 100)}`)
      drawn.set(op.id, tree)
    } else if (op.k === "op") operate(op)
    else if (op.k === "variables") doc.setVariables(op.text)
    else if (op.k === "fonts") doc.setFonts(op.list)
    else if (op.k === "media") doc.setMedia(op.src, op.url)
    else if (op.k === "text") check("file text", doc.boardText(op.id) === op.text, op.id)
  } catch (e) {
    check("threw", false, `${JSON.stringify(op).slice(0, 200)} ${e?.stack ?? e}`)
    dropped = true
  }
}
console.log(JSON.stringify(counts))
for (const s of shown) console.log(s)
