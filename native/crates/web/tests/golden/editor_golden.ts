// Golden sequences of editor work for tests/node/editor.mjs: the TypeScript's tree-ops, setFields, drag and TreeCache over
// the fixtures, the real project and seeded random steps. Run: ts.sh crates/web/tests/golden/editor_golden.ts
// (writes /golden/wasm/editor.jsonl)
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as T from "/src/src/renderer/features/structure/design/canvas/tree-ops"
import { TreeCache } from "/src/src/renderer/features/structure/design/canvas/tree-cache"
import { distanceMarks } from "/src/src/renderer/features/structure/design/canvas/measure"
import { setFields, setSolidFill, setText } from "/src/src/shared/design-canvas/edit"
import { dragGesture, modelBoxes, parentSpaceDelta, ancestorLin, HANDLES } from "/src/src/shared/design-canvas/geometry"
import { isIdentity } from "/src/src/shared/design-canvas/transform"
import { isUiKitBoard } from "/src/src/shared/design-canvas/uikit"
import { parseBoard, serializeBoard, serializeVariables } from "/src/src/shared/design-canvas/format"
import { loadFixtures, fixtureMedia, FIXTURE_IMAGE_REF } from "/src/src/shared/design-canvas/__tests__/fixtures"

fs.mkdirSync("/golden/wasm", { recursive: true })
const fd = fs.openSync("/golden/wasm/editor.jsonl", "w")
const emit = (o: unknown) => fs.writeSync(fd, JSON.stringify(o) + "\n")
const sha = (s: string) => createHash("sha1").update(Buffer.from(s, "utf8")).digest("hex")
/** A board object as the window holds it, whatever the order of its keys. */
const canon = (v: any): string => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x))

// mulberry32; the replay gives `Math.random` the same one for the same step
const generator = (start: number) => { let seed = start; return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }
const rnd = generator(20261225)
const int = (n: number) => Math.floor(rnd() * n)
const pick = <X>(a: readonly X[]): X => a[int(a.length)]!
const chance = (p: number) => rnd() < p
const some = <X>(a: readonly X[], most: number) => (a.length ? Array.from({ length: 1 + int(most) }, () => pick(a)) : [])
const round2 = (v: number): number => Math.round(v * 100) / 100

// ---- copied from canvas-editor-view.tsx (they are not exported) ----
interface Item { id: string; node: any; startBox: any; local: any; lin: any; flow: boolean; root: boolean }
function itemPatch(it: Item, nb: any, resize: boolean): Record<string, unknown> | null {
  if (it.root) return resize ? sizePatch(it, nb) : null
  if (resize && !isIdentity(it.lin)) return null
  if (!resize && it.flow) return null
  const l = parentSpaceDelta(it.lin, nb.x - it.startBox.x, nb.y - it.startBox.y)
  let patch: Record<string, unknown> = {}
  if (!resize || !it.flow) patch = { x: round2(it.local.x + l.x), y: round2(it.local.y + l.y) }
  return resize ? { ...patch, ...sizePatch(it, nb) } : patch
}
function sizePatch(it: Item, nb: any): Record<string, unknown> {
  const patch: Record<string, unknown> = { w: round2(nb.w), h: round2(nb.h) }
  if (Math.abs(nb.w - it.startBox.w) > 0.01) patch.layoutSizingHorizontal = "FIXED"
  if (Math.abs(nb.h - it.startBox.h) > 0.01) patch.layoutSizingVertical = "FIXED"
  const node = it.node
  if (node.layoutMode === "HORIZONTAL" || node.layoutMode === "VERTICAL") { patch.primaryAxisSizingMode = "FIXED"; patch.counterAxisSizingMode = "FIXED" }
  if (node.type === "TEXT" && node.style) {
    const ar = node.style.textAutoResize
    if (Math.abs(nb.h - it.startBox.h) > 0.01) patch.style = { ...node.style, textAutoResize: "NONE" }
    else if (ar === "WIDTH_AND_HEIGHT" && Math.abs(nb.w - it.startBox.w) > 0.01) patch.style = { ...node.style, textAutoResize: "HEIGHT" }
  }
  return patch
}
const moveHeader = (b: any, x: number, y: number) => ({ ...b, header: { ...b.header, x, y } })
function applyItems(base: any, items: readonly Item[], from: any, to: any, resize: boolean): any {
  const sx = from.w > 0 ? to.w / from.w : 1, sy = from.h > 0 ? to.h / from.h : 1
  let next = base
  for (const it of items) {
    const nb = items.length === 1 ? to : { x: to.x + (it.startBox.x - from.x) * sx, y: to.y + (it.startBox.y - from.y) * sy, w: it.startBox.w * sx, h: it.startBox.h * sy }
    if (it.root) {
      if (!resize) next = moveHeader(next, Math.round(base.header.x + (nb.x - it.startBox.x)), Math.round(base.header.y + (nb.y - it.startBox.y)))
    }
    const patch = itemPatch(it, nb, resize)
    if (patch && Object.keys(patch).length) next = setFields(next, it.id, patch as never)
  }
  return next
}

/** What `startDrag` collects, with the boxes of the model in the place of the browser's. */
function dragItems(board: any, ids: string[], move: boolean): { items: Item[]; frame: any; others: any[] } | null {
  const boxes = modelBoxes(board)
  const byId = new Map(board.nodes.map((n: any) => [n.id, n]))
  const root = board.nodes[0]
  const items: Item[] = []
  for (const id of ids) {
    const node: any = byId.get(id)
    const box = boxes.get(id)
    if (!node || !box || T.isVirtualId(id)) continue
    const chain: any[] = []
    for (let p: any = byId.get(node.p); p && chain.length < 50; p = byId.get(p.p)) chain.unshift(p)
    const lin = ancestorLin(chain)
    const flow = T.isFlowNode(byId.get(node.p) as any) && node.layoutPositioning !== "ABSOLUTE"
    if (move && flow) continue
    if (!move && !isIdentity(lin)) continue
    items.push({ id, node, startBox: box, local: { x: node.x ?? 0, y: node.y ?? 0, w: node.w ?? 0, h: node.h ?? 0 }, lin, flow, root: node === root })
  }
  if (!items.length) return null
  const frame = boxes.get(root.id) ?? { x: 0, y: 0, w: root.w ?? 0, h: root.h ?? 0 }
  const others = [...boxes].filter(([id]) => id !== root.id && !items.some((i) => i.id === id)).map(([, b]) => b).slice(0, 60)
  return { items, frame, others }
}

// ---- documents ----
interface Doc { boards: any[]; variables: any; media: Record<string, string>; fonts: string[]; theme: "light" | "dark" }
const counts: Record<string, number> = {}
const count = (k: string) => (counts[k] = (counts[k] ?? 0) + 1)

const virtualIds = (tree: any, out: string[] = []): string[] => {
  if (typeof tree === "string") return out
  const id = tree.attrs?.["data-id"]
  if (id && T.isVirtualId(id)) out.push(id)
  for (const c of tree.children ?? []) virtualIds(c, out)
  return out
}
/** Which nodes of the new drawing are the very objects of the old one, at their places. */
function shared(old: any, next: any): string {
  let out = ""
  const walk = (a: any, b: any) => {
    if (typeof b === "string") return
    if (a === b) { out += "1"; return }
    out += "0"
    ;(b.children ?? []).forEach((c: any, i: number) => walk(a && typeof a !== "string" ? a.children?.[i] : undefined, c))
  }
  walk(old, next)
  return out
}

function scenario(name: string, texts: string[], variablesText: string | null, variables: any, media: Record<string, string>, steps: number) {
  const boards = texts.map((t) => parseBoard(t).board).filter(Boolean) as any[]
  const doc: Doc = { boards, variables, media, fonts: [], theme: "light" }
  if (new Set(boards.map((b) => b.header.id)).size !== boards.length || !boards.length) return
  emit({ k: "doc", name, boards: boards.map(serializeBoard), objects: boards, variables: variablesText, media })
  const cache = new TreeCache()
  const inputs = () => ({ boards: doc.boards, variables: doc.variables, theme: doc.theme, media: doc.media, fonts: doc.fonts })
  const drawn = new Map<string, any>()
  const show = (id: string) => {
    const board = doc.boards.find((b) => b.header.id === id)
    const stale = cache.outdated(board, inputs()) !== null
    let tree: any
    try { tree = cache.tree(board, inputs()) } catch { emit({ k: "render", id, theme: doc.theme, error: true }); drawn.delete(id); return null }
    emit({ k: "render", id, theme: doc.theme, outdated: stale, tree: sha(JSON.stringify(tree)), shared: drawn.has(id) ? shared(drawn.get(id), tree) : null })
    drawn.set(id, tree)
    count("render")
    return tree
  }
  const store = (next: any) => {
    doc.boards = doc.boards.map((b) => (b.header.id === next.header.id ? next : b))
  }
  /** `commit`: the approval goes, the UI kit keeps its place. */
  const commit = (prev: any, next: any) => {
    const out = T.revokeApproval(prev, next)
    store(isUiKitBoard(prev) ? { ...out, header: { ...out.header, x: prev.header.x, y: prev.header.y } } : out)
  }
  let clip: any = null
  const componentBoards = () => doc.boards.filter((b) => b.nodes.some((n: any) => n.type === "COMPONENT" || n.type === "COMPONENT_SET"))

  // the busiest boards to work on: those with copies of components first
  const active = [...doc.boards].sort((a, b) => Number(b.nodes.some((n: any) => n.componentId)) - Number(a.nodes.some((n: any) => n.componentId))).slice(0, 4).map((b) => b.header.id)
  for (let step = 0; step < steps; step++) {
    const id = chance(0.2) && componentBoards().length ? pick(componentBoards()).header.id : pick(active)
    const board = doc.boards.find((b) => b.header.id === id)
    const tree = show(id)
    const nodes = board.nodes as any[]
    const node = () => pick(nodes)
    const ids = () => some(nodes.map((n) => n.id), chance(0.7) ? 2 : 5)
    const seed = 7_000_000 + step * 31 + name.length
    Math.random = generator(seed)
    const kind = pick(["fields", "fields", "fields", "virtual", "text", "fill", "delete", "duplicate", "copy", "paste", "move", "order", "group", "ungroup", "insert", "rename", "align", "drag", "drag", "drag", "drag", "position", "variables", "theme", "fonts", "media"])
    const op: any = { k: "op", id, kind, seed }
    let next: any = null
    let made: string[] | null = null
    const fieldPatch = (n: any): Record<string, unknown> => {
      const all: Array<[string, () => unknown]> = [
        ["x", () => round2(rnd() * 300 - 20)], ["y", () => round2(rnd() * 300 - 20)], ["w", () => pick([10, 0, 123.456789, -5, 400])], ["h", () => pick([8, 0.5, 90, 300])],
        ["opacity", () => pick([0.5, 1, 2, 0])], ["visible", () => pick([true, false, undefined])], ["cornerRadius", () => pick([0, 8, 999, undefined])],
        ["fills", () => [{ type: "SOLID", color: pick(["#ff0000", "$primary", "$fg", "#00000080"]) }]], ["layoutMode", () => pick(["NONE", "HORIZONTAL", "VERTICAL"])],
        ["itemSpacing", () => pick([0, 8, 24])], ["paddingLeft", () => pick([0, 16])], ["clipsContent", () => pick([true, false])], ["rotation", () => pick([0, 15, 90, undefined])],
        ["characters", () => pick(["Привет", "", "two\nlines", "a".repeat(80)])], ["name", () => "n"], ["strokes", () => [{ type: "SOLID", color: "$border" }]], ["strokeWeight", () => pick([1, 2.5])],
      ]
      return Object.fromEntries(some(all, 3).map(([k, v]) => [k, v()]))
    }
    if (kind === "fields") {
      op.patches = Array.from({ length: chance(0.8) ? 1 : 3 }, () => { const n = node(); const p = fieldPatch(n); return [n.id, p, Object.keys(p).filter((k) => p[k] === undefined)] })
      let out = board
      for (const [target, p, unset] of op.patches) out = setFields(out, target, { ...p, ...Object.fromEntries(unset.map((k: string) => [k, undefined])) })
      if (out !== board) next = out
    } else if (kind === "virtual") {
      const list = tree ? virtualIds(tree) : []
      if (!list.length) continue
      const target = pick(list)
      const p = pick([{ characters: "Подмена" }, { fills: [{ type: "SOLID", color: "#123456" }] }, { visible: false }, { opacity: 0.4 }])
      op.kind = "fields"; op.patches = [[target, p, []]]
      const out = setFields(board, target, p)
      if (out !== board) next = out
    } else if (kind === "text") {
      const n = nodes.find((x) => x.type === "TEXT" && chance(0.3)) ?? node()
      op.node = n.id; op.value = pick(["Новый текст", "x", "", "line\nline"])
      const out = setText(board, n.id, op.value)
      if (out !== board) next = out
    } else if (kind === "fill") {
      const n = node()
      op.node = n.id; op.value = pick(["#ff8800", "$accent", "#000000"]); op.current = chance(0.3) ? [{ type: "SOLID", color: "#11223344" }] : undefined
      const out = setSolidFill(board, n.id, op.value, op.current)
      if (out !== board) next = out
    } else if (kind === "delete") {
      if (nodes.length < 4) continue
      op.ids = ids()
      const out = T.deleteNodes(board, op.ids)
      if (out !== board) next = out
    } else if (kind === "duplicate") {
      if (nodes.length > 600) continue
      op.ids = ids(); op.offset = pick([{ x: 0, y: 0 }, { x: 16, y: 16 }])
      const r = T.duplicateNodes(board, op.ids, op.offset)
      if (r.board !== board) { next = r.board; made = r.ids }
    } else if (kind === "copy") {
      op.ids = ids()
      const c = T.copyNodes(board, op.ids)
      if (c) clip = c
      emit({ ...op, copied: !!c }); count("copy")
      continue
    } else if (kind === "paste") {
      if (!clip || nodes.length > 600) continue
      op.parent = chance(0.5) ? node().id : undefined; op.offset = pick([{ x: 0, y: 0 }, { x: 24, y: 24 }])
      const r = T.pasteNodes(board, clip, op.parent, op.offset)
      if (r.board !== board) { next = r.board; made = r.ids }
    } else if (kind === "move") {
      const holders = nodes.filter((n) => T.canHold(n))
      op.ids = ids(); op.parent = pick(holders.length ? holders : nodes).id; op.index = chance(0.5) ? int(5) : undefined
      const abs = chance(0.8) ? modelBoxes(board) : undefined
      op.abs = abs ? [...abs] : undefined
      const out = T.moveNodes(board, op.ids, op.parent, op.index, abs)
      if (out !== board) next = out
    } else if (kind === "order") {
      op.ids = ids(); op.direction = pick([1, -1])
      const out = T.shiftOrder(board, op.ids, op.direction)
      if (out !== board) next = out
    } else if (kind === "group") {
      const parent = node().p
      op.ids = some(nodes.filter((n) => n.p === parent).map((n) => n.id), 3); op.name = "Группа"
      const r = T.groupNodes(board, op.ids, op.name)
      if (r.board !== board) { next = r.board; made = [r.id!] }
    } else if (kind === "ungroup") {
      const groups = nodes.filter((n) => n.type === "GROUP" || (n.type === "FRAME" && n.p))
      if (!groups.length) continue
      op.node = pick(groups).id
      const r = T.ungroupNode(board, op.node)
      if (r.board !== board) { next = r.board; made = r.ids }
    } else if (kind === "insert") {
      const holders = nodes.filter((n) => T.canHold(n))
      if (!holders.length || nodes.length > 600) continue
      op.shape = pick(["FRAME", "RECTANGLE", "ELLIPSE", "TEXT"]); op.box = { x: round2(rnd() * 200), y: round2(rnd() * 200), w: pick([4, 100.555, 0]), h: pick([4, 40]) }; op.name = "Новый"; op.parent = pick(holders).id
      const nid = T.newId(board)
      const out = T.insertNode(board, T.makeNode(op.shape, op.box, op.name, nid, op.parent))
      if (out !== board) { next = out; made = [nid] }
    } else if (kind === "rename") {
      op.node = node().id; op.value = pick(["  Имя  ", "", "я".repeat(230), "Button"])
      const out = T.renameNode(board, op.node, op.value)
      if (out !== board) next = out
    } else if (kind === "align") {
      const parent = node().p
      op.ids = some(nodes.filter((n) => n.p === parent).map((n) => n.id), 3); op.how = pick(["left", "hcenter", "right", "top", "vcenter", "bottom"])
      const out = T.alignNodes(board, op.ids, op.how)
      if (out !== board) next = out
    } else if (kind === "position") {
      op.x = int(5000) - 1000; op.y = int(5000) - 1000
      store(moveHeader(board, op.x, op.y))
      const placed = doc.boards.find((b) => b.header.id === id)
      emit({ ...op, board: sha(serializeBoard(placed)), object: sha(canon(placed)) }); count(kind)
      continue
    } else if (kind === "variables") {
      const copy = structuredClone(doc.variables)
      const first = copy.collections?.[0]
      const colour = first?.variables?.find((v: any) => v.type === "COLOR")
      if (!colour) continue
      colour.values[first.modes[0].id] = pick(["#010203", "#fafafa", "#ff00ff"])
      doc.variables = copy
      emit({ k: "variables", text: serializeVariables(copy) }); count(kind)
      for (const other of active) show(other)
      continue
    } else if (kind === "theme") {
      doc.theme = doc.theme === "light" ? "dark" : "light"
      continue
    } else if (kind === "fonts") {
      doc.fonts = doc.fonts.length ? [] : ["Inter", "Roboto"]
      emit({ k: "fonts", list: doc.fonts }); count(kind)
      continue
    } else if (kind === "media") {
      const names = Object.keys(doc.media)
      if (!names.length) continue
      const src = pick(names)
      doc.media = { ...doc.media, [src]: `data:stub,${int(1000)}` }
      emit({ k: "media", src, url: doc.media[src] }); count(kind)
      for (const other of active) show(other)
      continue
    } else if (kind === "drag") {
      const boxes = modelBoxes(board)
      const mode = chance(0.6) ? "move" : pick(HANDLES)
      const want = chance(0.08) ? [nodes[0].id] : ids()
      const set = dragItems(board, T.topLevelIds(board, want).length ? T.topLevelIds(board, want) : want, mode === "move")
      if (!set || !boxes.size) continue
      let { items } = set
      const union = T.unionOf(items.map((i) => i.startBox))
      const alt = chance(0.15)
      const plain = chance(0.9)
      const zoom = pick([0.25, 1, 1.7, 3])
      let base = board
      let dup: string[] | null = null
      op.mode = mode; op.items = items.map(({ node: _, ...rest }) => rest); op.frame = set.frame; op.others = set.others; op.plain = plain; op.alt = alt && mode === "move"
      if (op.alt) {
        const d = T.duplicateNodes(base, items.map((it) => it.id), { x: 0, y: 0 })
        const top = T.topLevelIds(base, items.map((it) => it.id))
        items = items.map((it) => ({ ...it, id: d.ids[top.indexOf(it.id)] ?? it.id }))
        base = d.board
        dup = items.map((i) => i.id)
      }
      op.dup = dup
      op.moves = []
      let preview: any = null
      for (let m = 0; m < 1 + int(4); m++) {
        let dx = int(400) - 200 + (chance(0.2) ? 0.5 : 0), dy = int(400) - 200
        if (chance(0.15)) { dx = int(9) - 4; dy = int(9) - 4 }
        const keys = { meta: chance(0.15), shift: chance(0.2), alt: chance(0.2) || op.alt }
        const move: any = { dx, dy, zoom, ...keys }
        if (mode === "move" && keys.shift) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0 }
        const r = dragGesture(union, mode as any, dx, dy, { zoom }, set.frame, set.others, { disabled: keys.meta || !plain, keepRatio: keys.shift && mode !== "move", fromCenter: keys.alt && mode !== "move", min: 1 })
        preview = applyItems(base, items, union, r.box, mode !== "move")
        move.box = r.box
        move.header = { x: preview.header.x, y: preview.header.y }
        move.guides = r.guides
        move.marks = plain ? distanceMarks(r.box, set.others, set.frame) : []
        // the preview is drawn while the pointer moves
        const before = doc.boards
        store(preview)
        const t = cache.tree(preview, inputs())
        move.tree = sha(JSON.stringify(t))
        move.shared = drawn.has(id) ? shared(drawn.get(id), t) : null
        drawn.set(id, t)
        doc.boards = before
        op.moves.push(move)
        count("dragMove")
      }
      op.commit = chance(0.75)
      if (op.commit) commit(board, preview)
      const ended = doc.boards.find((b) => b.header.id === id)
      emit({ ...op, board: sha(serializeBoard(ended)), object: sha(canon(ended)) }); count(kind)
      show(id)
      continue
    }
    if (next) commit(board, next)
    const after = doc.boards.find((b) => b.header.id === id)
    emit({ ...op, changed: !!next, made, board: sha(serializeBoard(after)), object: sha(canon(after)) }); count(kind)
    const text = serializeBoard(after)
    if (chance(0.02)) emit({ k: "text", id, text })
    show(id)
    if (next && board.nodes.some((n: any) => n.type === "COMPONENT" || n.type === "COMPONENT_SET")) for (const other of active) show(other)
  }
}

const fx = loadFixtures()
const fxMedia = { [FIXTURE_IMAGE_REF]: fixtureMedia(FIXTURE_IMAGE_REF)! }
for (let r = 0; r < 12; r++) scenario(`fixtures-${r}`, fx.doc.boards.map(serializeBoard), serializeVariables(fx.doc.variables), fx.doc.variables, fxMedia, 400)

const REAL = "/data/sample-design/canvas"
if (fs.existsSync(REAL)) {
  const files = fs.readdirSync(REAL, { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl")).sort()
  const all = files.map((f) => ({ f, text: fs.readFileSync(`${REAL}/${f}`, "utf8") })).map((x) => ({ ...x, board: parseBoard(x.text).board })).filter((x) => x.board) as any[]
  const seen = new Set<string>()
  const unique = all.filter((x) => (seen.has(x.board.header.id) ? false : (seen.add(x.board.header.id), true)))
  const kit = unique.filter((x) => x.board.nodes.some((n: any) => n.type === "COMPONENT" || n.type === "COMPONENT_SET"))
  const screens = unique.filter((x) => !kit.includes(x) && x.board.nodes.some((n: any) => n.componentId))
  const varsPath = [`${REAL}/variables.json`, `${REAL}/../variables.json`].find((p) => fs.existsSync(p))
  const varsText = varsPath ? fs.readFileSync(varsPath, "utf8") : null
  const { parseVariables } = require("/src/src/shared/design-canvas/format")
  for (let r = 0; r < 5; r++) {
    const picked = [...kit, ...Array.from({ length: 6 }, () => pick(screens.length ? screens : unique))]
    const uniq = [...new Map(picked.map((x) => [x.board.header.id, x])).values()]
    scenario(`real-${r}`, uniq.map((x) => x.text), varsText, parseVariables(varsText), {}, 120)
  }
}
console.log(JSON.stringify(counts))
