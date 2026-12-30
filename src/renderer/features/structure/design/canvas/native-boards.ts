/**
 * The design canvas over the Rust module, behind the switch (lib/native-core/mode). One per editor. The boards stay the window's:
 * the module is given their file text when they change, draws them, finds where a dragged box snaps and makes structural edits.
 * The preview and the saved board of a drag are still made here, so a drag never writes what the module holds.
 * Any throw of the module switches it off for this editor, and the TypeScript answers.
 */
import type { Box, Guide, Handle } from "../../../../../shared/design-canvas/geometry"
import { nodeLine, serializeVariables } from "../../../../../shared/design-canvas/format"
import type { Board } from "../../../../../shared/design-canvas/model"
import type { RNode } from "../../../../../shared/design-canvas/render"
import type { Lin } from "../../../../../shared/design-canvas/transform"
import type { Changes, DesignDoc } from "../../../../lib/native-core/gora-web/index.mjs"
import { breakNative, nativeNow } from "../../../../lib/native-core/load"
import { nativeMode, type NativeMode } from "../../../../lib/native-core/mode"
import { firstDifference, reportFailure, reportShadow, timed } from "../../../../lib/native-core/report"
import { boardText } from "./board-history"
import type { Mark } from "./measure"
import type { DrawInputs } from "./tree-cache"
import { alignNodes, deleteNodes, duplicateNodes, groupNodes, insertNode, makeNode, moveNodes, newId, renameNode, shiftOrder, ungroupNode, type AlignHow, type ShapeKind } from "./tree-ops"

export interface DragStart {
  board: Board
  kind: "move" | Handle
  items: readonly { id: string; startBox: Box; local: Box; lin: Lin; flow: boolean; root: boolean }[]
  frame: Box
  others: readonly Box[]
  plain: boolean
}
export interface DragMove { box: Box; guides: Guide[]; marks: Mark[] }
export interface DragKeys { meta: boolean; shift: boolean; alt: boolean }
export interface NativeDrag {
  /** Screen pixels from where the gesture began; null when the module gave up. */
  move(dx: number, dy: number, zoom: number, keys: DragKeys): DragMove | null
  /** The window's board for the move just made: it is drawn from the module's own preview. */
  mirror(board: Board): void
  end(): void
}

const holding = new WeakMap<Board, boolean>()
/** Whether other boards may draw from this one. */
const holdsComponents = (b: Board): boolean => {
  let v = holding.get(b)
  if (v === undefined) holding.set(b, (v = b.nodes.some((n) => n.type === "COMPONENT" || n.type === "COMPONENT_SET")))
  return v
}

export class NativeBoards {
  private doc: DesignDoc | null = null
  private failed = false
  /** What the module holds, by board id: the window's object it was read from; null after an edit of its own. */
  private synced = new Map<string, Board | null>()
  private boards: readonly Board[] | null = null
  private variables: unknown
  private fonts = ""
  private media: Readonly<Record<string, string>> = {}
  private drag: { id: string; mirror: Board | null } | null = null
  /** «shadow»: the drawing compared last, so an unchanged one is not compared on every frame. */
  private compared = new WeakMap<RNode, true>()

  constructor(readonly mode: NativeMode = nativeMode()) {}

  private guard<T>(op: string, run: (doc: DesignDoc) => T): T | null {
    if (this.mode === "off" || this.failed) return null
    const web = nativeNow()
    if (!web) return null
    try {
      return run((this.doc ??= new web.DesignDoc()))
    } catch (error) {
      this.failed = true
      this.drag = null
      this.drop()
      if (typeof WebAssembly !== "undefined" && error instanceof WebAssembly.RuntimeError) breakNative(op, error)
      else reportFailure(op, error)
      return null
    }
  }

  private put(doc: DesignDoc, b: Board): boolean {
    // the preview of a drag is already in the module, as its own preview
    if (this.drag?.mirror === b) return false
    const was = this.synced.get(b.header.id)
    if (was === b) return false
    doc.setBoard(boardText(b))
    this.synced.set(b.header.id, b)
    return was === undefined
  }

  /** Brings the module up to what `board` is drawn from: itself, the boards with components, variables, fonts, images. */
  private sync(doc: DesignDoc, board: Board, inputs: DrawInputs): void {
    // another object for the dragged board: the drag is over
    if (this.drag && this.drag.id === board.header.id && this.drag.mirror && this.drag.mirror !== board) this.endDrag(doc)
    let added = false
    if (this.boards !== inputs.boards) {
      this.boards = inputs.boards
      const present = new Set<string>([board.header.id])
      for (const b of inputs.boards) {
        present.add(b.header.id)
        if (holdsComponents(b) || this.synced.has(b.header.id)) added = this.put(doc, b) || added
      }
      for (const id of [...this.synced.keys()]) if (!present.has(id)) { doc.removeBoard(id); this.synced.delete(id) }
    }
    added = this.put(doc, board) || added
    if (added) doc.setOrder(inputs.boards.map((b) => b.header.id))
    if (this.variables !== inputs.variables) { this.variables = inputs.variables; doc.setVariables(serializeVariables(inputs.variables)) }
    const fonts = (inputs.fonts ?? []).join("\n")
    if (this.fonts !== fonts) { this.fonts = fonts; doc.setFonts([...(inputs.fonts ?? [])]) }
    if (this.media !== inputs.media) {
      for (const [src, url] of Object.entries(inputs.media)) if (this.media[src] !== url) doc.setMedia(src, url)
      for (const src of Object.keys(this.media)) if (!(src in inputs.media)) doc.setMedia(src, undefined)
      this.media = inputs.media
    }
  }

  /** `renderBoard` for the editor, sharing what did not change; null: draw it in TypeScript. */
  tree(board: Board, inputs: DrawInputs): RNode | null {
    return this.guard("render", (doc) => { this.sync(doc, board, inputs); return doc.render(board.header.id, inputs.theme) as RNode })
  }

  /** `TreeCache.outdated`; undefined: ask TypeScript. */
  outdated(board: Board, inputs: DrawInputs): RNode | null | undefined {
    const answer = this.guard("outdated", (doc) => { this.sync(doc, board, inputs); return { tree: (doc.outdated(board.header.id, inputs.theme) as RNode | undefined) ?? null } })
    return answer ? answer.tree : undefined
  }

  /** «shadow»: the module draws what TypeScript just drew. */
  compareTree(board: Board, inputs: DrawInputs, tree: RNode, tsMs: number): void {
    if (this.compared.has(tree)) return
    const theirs = timed(() => this.tree(board, inputs))
    if (!theirs.value) return
    this.compared.set(tree, true)
    reportShadow("render", tsMs, theirs.ms, firstDifference(tree, theirs.value))
  }

  dragStart(start: DragStart, inputs: DrawInputs): NativeDrag | null {
    const id = start.board.header.id
    const started = this.guard("dragStart", (doc) => {
      if (this.drag) this.endDrag(doc)
      this.sync(doc, start.board, inputs)
      const items = start.items.map(({ id, startBox, local, lin, flow, root }) => ({ id, startBox, local, lin: [...lin] as [number, number, number, number], flow, root }))
      doc.dragStart(id, start.kind, items, start.frame, start.others, start.plain)
      this.drag = { id, mirror: null }
      return true
    })
    if (!started) return null
    const mine = this.drag
    return {
      move: (dx, dy, zoom, keys) => (this.drag === mine ? this.guard("dragMove", (doc) => {
        const m = doc.dragMove(dx, dy, zoom, keys)
        return { box: m.box, guides: m.guides, marks: m.marks }
      }) : null),
      mirror: (board) => { if (this.drag === mine && mine) mine.mirror = board },
      end: () => { if (this.drag === mine) this.guard("dragEnd", (doc) => this.endDrag(doc)) },
    }
  }

  private endDrag(doc: DesignDoc): void {
    this.drag = null
    doc.dragEnd(false)
  }

  /**
   * A structural edit made by the module over `board`; null when the module cannot be trusted with it. Its answer names unchanged
   * nodes by their place, so the module must have read the board whole.
   */
  edit(board: Board, inputs: DrawInputs, run: (doc: DesignDoc, id: string) => Changes): { board: Board; answer: Changes } | null {
    const id = board.header.id
    return this.guard("edit", (doc) => {
      this.sync(doc, board, inputs)
      if (doc.boardText(id) !== boardText(board)) throw new Error(`board ${id} does not read back as it was written`)
      const answer = run(doc, id)
      const next = nativeNow()!.applyChanges(board as never, answer) as unknown as Board
      // read it anew before the next use: the window may drop this edit
      this.synced.set(id, null)
      // the module already takes an approval back; here that is the editor's `commit`, as after `tree-ops`
      return { board: next === board ? board : { header: board.header, nodes: next.nodes }, answer }
    })
  }

  private drop(): void {
    try { this.doc?.free() } catch { /* a trapped instance cannot even free */ }
    this.doc = null
    this.synced.clear()
    this.boards = null
    this.variables = undefined
    this.fonts = ""
    this.media = {}
  }

  /** The editor closed; a later call starts over. */
  free(): void {
    this.drag = null
    this.drop()
  }
}

/** A board as it is compared: each node as its line in the file (a default written out or left out is the same node). */
export const asSaved = (board: Board) => ({ header: board.header, nodes: board.nodes.map((n) => JSON.parse(nodeLine(n)) as unknown) })

/** A board with the ids `from` does not know replaced by their order of appearance: two sides draw their own random ids. */
export function withoutNewIds(from: Board, board: Board): Board {
  const known = new Set(from.nodes.map((n) => n.id))
  const names = new Map<string, string>()
  for (const n of board.nodes) if (!known.has(n.id)) names.set(n.id, `new#${names.size}`)
  if (names.size === 0) return board
  return { ...board, nodes: board.nodes.map((n) => ({ ...n, id: names.get(n.id) ?? n.id, ...(n.p !== undefined ? { p: names.get(n.p) ?? n.p } : {}) })) }
}

/** The structural edits of `tree-ops`, behind the switch. Copy and paste stay in TypeScript: the clipboard outlives an editor. */
export function boardOps(native: NativeBoards, inputs: () => DrawInputs) {
  function behind<R>(op: string, board: Board, ts: () => R, boardOf: (r: R) => Board, run: (doc: DesignDoc, id: string) => Changes, result: (next: Board, answer: Changes) => R): R {
    if (native.mode === "off") return ts()
    if (native.mode === "on") {
      const theirs = native.edit(board, inputs(), run)
      return theirs ? result(theirs.board, theirs.answer) : ts()
    }
    const mine = timed(ts)
    const theirs = timed(() => native.edit(board, inputs(), run))
    if (theirs.value) reportShadow(op, mine.ms, theirs.ms, firstDifference(asSaved(withoutNewIds(board, boardOf(mine.value))), asSaved(withoutNewIds(board, theirs.value.board))))
    return mine.value
  }
  const same = (b: Board) => b
  const plain = (op: string, board: Board, ts: () => Board, run: (doc: DesignDoc, id: string) => Changes): Board => behind(op, board, ts, same, run, (next) => next)
  return {
    deleteNodes: (board: Board, ids: string[]): Board => plain("deleteNodes", board, () => deleteNodes(board, ids), (doc, id) => doc.deleteNodes(id, ids)),
    duplicateNodes: (board: Board, ids: string[], offset = { x: 10, y: 10 }): { board: Board; ids: string[] } =>
      behind("duplicateNodes", board, () => duplicateNodes(board, ids, offset), (r) => r.board, (doc, id) => doc.duplicateNodes(id, ids, offset), (next, a) => ({ board: next, ids: a.ids ?? [] })),
    moveNodes: (board: Board, ids: string[], parent: string, index: number | undefined, abs: ReadonlyMap<string, Box>): Board =>
      plain("moveNodes", board, () => moveNodes(board, ids, parent, index, abs), (doc, id) => doc.moveNodes(id, ids, parent, index, abs)),
    shiftOrder: (board: Board, ids: string[], dir: 1 | -1): Board => plain("shiftOrder", board, () => shiftOrder(board, ids, dir), (doc, id) => doc.shiftOrder(id, ids, dir)),
    groupNodes: (board: Board, ids: string[], name: string): { board: Board; id: string | null } =>
      behind("groupNodes", board, () => groupNodes(board, ids, name), (r) => r.board, (doc, id) => doc.groupNodes(id, ids, name), (next, a) => ({ board: next, id: a.id ?? null })),
    ungroupNode: (board: Board, node: string): { board: Board; ids: string[] } =>
      behind("ungroupNode", board, () => ungroupNode(board, node), (r) => r.board, (doc, id) => doc.ungroupNode(id, node), (next, a) => ({ board: next, ids: a.ids ?? [] })),
    /** A new shape on top of `parent`; `id` is null when nothing was made. */
    insertShape: (board: Board, kind: ShapeKind, box: Box, name: string, parent: string): { board: Board; id: string | null } =>
      behind("insertShape", board, () => {
        const id = newId(board)
        const next = insertNode(board, makeNode(kind, box, name, id, parent))
        return { board: next, id: next === board ? null : id }
      }, (r) => r.board, (doc, id) => doc.insertShape(id, kind, box, name, parent), (next, a) => ({ board: next, id: next === board ? null : a.id ?? null })),
    renameNode: (board: Board, node: string, name: string): Board => plain("renameNode", board, () => renameNode(board, node, name), (doc, id) => doc.renameNode(id, node, name)),
    alignNodes: (board: Board, ids: string[], how: AlignHow): Board => plain("alignNodes", board, () => alignNodes(board, ids, how), (doc, id) => doc.alignNodes(id, ids, how)),
  }
}
