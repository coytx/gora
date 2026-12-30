// The window's side of gora-web: the same shapes as the TypeScript functions it replaces (layout.ts, grid.ts, route.ts,
// flow-layout.ts, sequence-layout.ts, tree-cache.ts and the editor's edits). Call `init()` once before anything else.
import init, { CanvasDoc, Graph, initSync } from "./gora_web.js"

export { init, initSync }

// ---- maps ----

/** Node ids in the order the module numbers them: a node, then its members. */
function numbered(nodes, out = []) {
  for (const n of nodes) {
    out.push(n.id)
    if (n.children?.length) numbered(n.children, out)
  }
  return out
}

/** `[n, (node, x, y, w, h)*, m, (edge, hasLabel, lx, ly, lw, lh, points, (x, y)*)*]` to a `LayoutResult`. */
function layoutResult(a, ids, edges) {
  const nodes = new Map()
  let i = 1
  for (let k = 0; k < a[0]; k++, i += 5) nodes.set(ids[a[i]], { x: a[i + 1], y: a[i + 2], w: a[i + 3], h: a[i + 4] })
  const lines = new Map()
  const m = a[i++]
  for (let k = 0; k < m; k++) {
    const id = edges[a[i]].id
    const label = a[i + 1] ? { x: a[i + 2], y: a[i + 3], w: a[i + 4], h: a[i + 5] } : undefined
    const count = a[i + 6]
    i += 7
    const points = new Array(count)
    for (let p = 0; p < count; p++, i += 2) points[p] = { x: a[i], y: a[i + 1] }
    lines.set(id, label ? { points, label } : { points })
  }
  return { nodes, edges: lines }
}

/** The translation keys a request flow reads; the module fills the `{name}` places itself. */
export const FLOW_KEYS = [
  ...["body", "query", "params", "header"].map((k) => `structure.flow.step.input.${k}`),
  ...["authn", "authz", "check", "call", "callAgain", "external", "publish", "consume", "branch", "tx", "respond"].map((k) => `structure.flow.step.${k}`),
  ...["select", "query", "insert", "update", "delete", "upsert", "raw"].map((k) => `structure.flow.step.db.${k}`),
  ...["or", "then", "else", "tx"].map((k) => `structure.flow.${k}`),
  "structure.flow.exit.error",
]

/** One drawing of a map or a schema. A new layout replaces the one `routeAround` routes over. */
export class GraphView {
  #graph = new Graph()
  #numbers = new Map()

  #number(ids) {
    this.#numbers = new Map()
    for (let i = 0; i < ids.length; i++) if (!this.#numbers.has(ids[i])) this.#numbers.set(ids[i], i)
  }

  layoutStructure(nodes, edges, opts = {}) {
    this.#graph.setLines(JSON.stringify({ nodes, edges }))
    const ids = numbered(nodes)
    this.#number(ids)
    return layoutResult(this.#graph.layoutStructure(opts.aspect), ids, edges)
  }

  layoutGrid(nodes, room) {
    this.#graph.setGrid(JSON.stringify({ nodes }))
    const ids = numbered(nodes)
    this.#number(ids)
    return layoutResult(this.#graph.layoutGrid(room.width, room.height), ids, [])
  }

  /** Route over these absolute boxes instead of the last layout's. */
  setBoxes(rects, containers) {
    const ids = [...rects.keys()]
    this.#number(ids)
    const boxes = new Float64Array(ids.length * 4)
    ids.forEach((id, i) => {
      const r = rects.get(id)
      boxes.set([r.x, r.y, r.w, r.h], i * 4)
    })
    const inside = []
    for (const id of containers) if (this.#numbers.has(id)) inside.push(this.#numbers.get(id))
    this.#graph.setBoxes(ids, boxes, Uint32Array.from(inside))
  }

  /** `routeAround` over the absolute boxes of the last layout (or of `setBoxes`). A request with an unknown end is left out. */
  routeAround(requests, opts = {}) {
    const pairs = []
    const asked = []
    for (const q of requests) {
      const from = this.#numbers.get(q.from)
      const to = this.#numbers.get(q.to)
      if (from === undefined || to === undefined) continue
      pairs.push(from, to)
      asked.push(q.id)
    }
    const a = this.#graph.route(Uint32Array.from(pairs), opts.streetX, opts.streetY, !!opts.apart)
    const out = new Map()
    let i = 1
    for (let k = 0; k < a[0]; k++) {
      const id = asked[a[i]]
      const count = a[i + 1]
      i += 2
      const points = new Array(count)
      for (let p = 0; p < count; p++, i += 2) points[p] = { x: a[i], y: a[i + 1] }
      out.set(id, points)
    }
    return out
  }

  /** The steps stay in the module; folding a group only calls `layoutFlow` again. */
  setFlow(steps, t) {
    this.#graph.setFlow(JSON.stringify(steps), JSON.stringify(Object.fromEntries(FLOW_KEYS.map((k) => [k, t(k)]))))
  }

  layoutFlow(opts = {}) {
    return JSON.parse(this.#graph.layoutFlow([...(opts.expanded ?? [])], [...(opts.collapsed ?? [])]))
  }

  setSequence(actors, items) {
    this.#graph.setSequence(JSON.stringify(actors), JSON.stringify(items))
  }

  layoutSequence(width) {
    return JSON.parse(this.#graph.layoutSequence(width))
  }

  free() {
    this.#graph.free()
  }
}

// ---- design canvas ----

/** Drawings kept on this side, the last used ones (the module keeps as many). */
const MAX_KEPT = 140

/** A patch of `render` over the tree held before: kept subtrees stay the same objects. */
export function applyPatch(old, p) {
  if (p === 0) return old
  if (p.attrs === 1) p.attrs = old.attrs
  if (p.style === 1) p.style = old.style
  const children = p.children
  if (children) {
    const was = old?.children
    for (let i = 0; i < children.length; i++) {
      const c = children[i]
      if (c === 0) children[i] = was[i]
      else if (typeof c === "object") children[i] = applyPatch(was?.[i], c)
    }
  }
  return p
}

/** What an edit answered, over the board the window holds: untouched nodes stay the same objects. */
export function applyChanges(board, answer) {
  if (!answer.changed) return board
  let header = board.header
  if (answer.header) {
    const { v, kind, ...rest } = answer.header
    header = rest
  }
  const nodes = answer.nodes ? answer.nodes.map((n) => (typeof n === "number" ? board.nodes[n] : n)) : board.nodes
  return { header, nodes }
}

/** The boards of one canvas. Every edit answers with what changed (see `applyChanges`). */
export class DesignDoc {
  #doc = new CanvasDoc()
  #trees = new Map()

  setBoard(text) { return this.#doc.setBoard(text) }
  removeBoard(id) {
    this.#doc.removeBoard(id)
    this.#trees.delete(id)
  }
  setOrder(ids) { this.#doc.setOrder(ids) }
  boardText(id) { return this.#doc.boardText(id) }
  setVariables(text) { this.#doc.setVariables(text) }
  setFonts(fonts) { this.#doc.setFonts(fonts) }
  setMedia(src, url) { this.#doc.setMedia(src, url) }

  #keep(id, tree) {
    this.#trees.delete(id)
    this.#trees.set(id, tree)
    if (this.#trees.size > MAX_KEPT) this.#trees.delete(this.#trees.keys().next().value)
    return tree
  }

  /** `renderBoard` for the editor: the same object while nothing it is drawn from changed. */
  render(id, theme) {
    const old = this.#trees.get(id)
    const answer = this.#doc.render(id, theme, old !== undefined)
    return this.#keep(id, answer === "0" ? old : applyPatch(old, JSON.parse(answer)))
  }

  /** The tree held for a board whose own nodes did not change but whose sources did: show it, redraw when idle. */
  outdated(id, theme) {
    return this.#doc.outdated(id, theme) ? this.#trees.get(id) : undefined
  }

  /** `renderBoard` with every board as the document, nothing kept (thumbnails). */
  renderWhole(id, theme) { return JSON.parse(this.#doc.renderWhole(id, theme)) }

  setFields(board, node, patch) { return this.setMany(board, [[node, patch]]) }
  /** `[[node id, patch], …]`; a key that is `undefined` is removed. */
  setMany(board, patches) {
    const list = patches.map(([node, patch]) => [node, patch, Object.keys(patch).filter((k) => patch[k] === undefined)])
    return JSON.parse(this.#doc.setFields(board, JSON.stringify(list)))
  }
  setText(board, node, characters) { return JSON.parse(this.#doc.setText(board, node, characters)) }
  setSolidFill(board, node, color, current) { return JSON.parse(this.#doc.setSolidFill(board, node, color, current && JSON.stringify(current))) }
  setPosition(board, x, y) { return JSON.parse(this.#doc.setPosition(board, x, y)) }
  deleteNodes(board, ids) { return JSON.parse(this.#doc.deleteNodes(board, ids)) }
  duplicateNodes(board, ids, offset = { x: 0, y: 0 }) { return JSON.parse(this.#doc.duplicateNodes(board, ids, offset.x, offset.y)) }
  copyNodes(board, ids) { return this.#doc.copyNodes(board, ids) }
  pasteNodes(board, parent, offset = { x: 0, y: 0 }) { return JSON.parse(this.#doc.pasteNodes(board, parent, offset.x, offset.y)) }
  moveNodes(board, ids, parent, index, abs) {
    const boxIds = abs ? [...abs.keys()] : []
    const boxes = new Float64Array(boxIds.length * 4)
    boxIds.forEach((id, i) => {
      const r = abs.get(id)
      boxes.set([r.x, r.y, r.w, r.h], i * 4)
    })
    return JSON.parse(this.#doc.moveNodes(board, ids, parent, index, boxIds, boxes))
  }
  shiftOrder(board, ids, direction) { return JSON.parse(this.#doc.shiftOrder(board, ids, direction)) }
  groupNodes(board, ids, name) { return JSON.parse(this.#doc.groupNodes(board, ids, name)) }
  ungroupNode(board, id) { return JSON.parse(this.#doc.ungroupNode(board, id)) }
  insertShape(board, kind, box, name, parent) { return JSON.parse(this.#doc.insertShape(board, kind, box.x, box.y, box.w, box.h, name, parent)) }
  renameNode(board, id, name) { return JSON.parse(this.#doc.renameNode(board, id, name)) }
  alignNodes(board, ids, how) { return JSON.parse(this.#doc.alignNodes(board, ids, how)) }

  /** `items`: what the editor's `startDrag` collects; `frame` and `others`: boxes of the board. */
  dragStart(board, kind, items, frame, others, plain) {
    const flat = new Float64Array(others.length * 4)
    others.forEach((r, i) => flat.set([r.x, r.y, r.w, r.h], i * 4))
    this.#doc.dragStart(board, kind, JSON.stringify(items), Float64Array.of(frame.x, frame.y, frame.w, frame.h), flat, plain)
  }
  /** Alt: drag copies instead. The ids now dragged, in the order of the items. */
  dragDuplicate() { return this.#doc.dragDuplicate() }
  dragMove(dx, dy, zoom, keys = {}) {
    const a = this.#doc.dragMove(dx, dy, zoom, !!keys.meta, !!keys.shift, !!keys.alt)
    let i = 6
    const guides = new Array(a[i++])
    for (let k = 0; k < guides.length; k++, i += 4) guides[k] = { axis: a[i] ? "y" : "x", at: a[i + 1], from: a[i + 2], to: a[i + 3] }
    const marks = new Array(a[i++])
    for (let k = 0; k < marks.length; k++, i += 5) marks[k] = { x1: a[i], y1: a[i + 1], x2: a[i + 2], y2: a[i + 3], label: String(a[i + 4]) }
    return { box: { x: a[0], y: a[1], w: a[2], h: a[3] }, board: { x: a[4], y: a[5] }, guides, marks }
  }
  dragEnd(commit) { return JSON.parse(this.#doc.dragEnd(commit)) }

  free() {
    this.#doc.free()
    this.#trees.clear()
  }
}
