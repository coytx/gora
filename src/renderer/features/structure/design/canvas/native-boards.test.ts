/** The module behind the design canvas against the TypeScript it stands in for, over the canvas fixtures. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { fixtureMedia, loadFixtures } from "../../../../../shared/design-canvas/__tests__/fixtures"
import { dragGesture, type Box } from "../../../../../shared/design-canvas/geometry"
import { mediaRefsOf } from "../../../../../shared/design-canvas/media"
import type { Board } from "../../../../../shared/design-canvas/model"
import { isIdentity, linOf } from "../../../../../shared/design-canvas/transform"
import { loadNative, resetNativeForTests } from "../../../../lib/native-core/load"
import { firstDifference, nativeStats, resetNativeStats } from "../../../../lib/native-core/report"
import { distanceMarks } from "./measure"
import { asSaved, boardOps, NativeBoards, withoutNewIds } from "./native-boards"
import { TreeCache, type DrawInputs } from "./tree-cache"

const fx = loadFixtures()
const media = Object.fromEntries(mediaRefsOf(fx.doc.boards).map((r) => [r, fixtureMedia(r) as string]))
const inputs = (over: Partial<DrawInputs> = {}): DrawInputs => ({ boards: fx.doc.boards, variables: fx.doc.variables, theme: "light", media, ...over })
/** A board with a root that has two or more plain children, to edit. */
const editable = fx.doc.boards.map((b) => ({ b, kids: b.nodes.filter((n) => n.p === b.nodes[0]!.id && n.x !== undefined && isIdentity(linOf(n))).map((n) => n.id) })).find((x) => x.kids.length >= 2)!

beforeAll(async () => { await loadNative() })
afterAll(() => resetNativeForTests())

describe("the design canvas over the module", () => {
  it("draws every board as the TypeScript does, and keeps an unchanged drawing the same object", () => {
    const native = new NativeBoards("on")
    const ts = new TreeCache()
    for (const theme of ["light", "dark"] as const) {
      const given = inputs({ theme })
      for (const b of fx.doc.boards) {
        const theirs = native.tree(b, given)
        expect(firstDifference(ts.tree(b, given), theirs), b.header.name).toBeNull()
        expect(native.tree(b, given)).toBe(theirs)
      }
    }
    native.free()
  })

  it("follows edited boards, as the drawing cache does", () => {
    const cache = new TreeCache(new NativeBoards("on"))
    const ts = new TreeCache()
    const component = fx.doc.boards.find((b) => b.nodes.some((n) => n.type === "COMPONENT") && b.nodes.some((n) => n.type === "TEXT"))!
    for (const b of fx.doc.boards) cache.tree(b, inputs())
    const text = component.nodes.find((n) => n.type === "TEXT")!
    const boards = fx.doc.boards.map((b) => (b === component ? { ...b, nodes: b.nodes.map((n) => (n === text ? { ...n, characters: "changed in the kit" } : n)) } as Board : b))
    for (const b of boards) expect(firstDifference(ts.tree(b, inputs({ boards })), cache.tree(b, inputs({ boards }))), b.header.name).toBeNull()
  })

  it("drags like the TypeScript: box, guides, marks and the drawing of the preview, and leaves the board it began with", () => {
    const { b, kids } = editable
    const node = b.nodes.find((n) => n.id === kids[0])!
    const local: Box = { x: node.x!, y: node.y!, w: node.w ?? 40, h: node.h ?? 20 }
    const others = b.nodes.filter((n) => kids.slice(1).includes(n.id)).map((n) => ({ x: n.x!, y: n.y!, w: n.w ?? 0, h: n.h ?? 0 }))
    const frame: Box = { x: 0, y: 0, w: b.nodes[0]!.w ?? 800, h: b.nodes[0]!.h ?? 600 }
    const native = new NativeBoards("on")
    const cache = new TreeCache(native)
    cache.tree(b, inputs())
    const drag = native.dragStart({ board: b, kind: "move", items: [{ id: node.id, startBox: local, local, lin: [1, 0, 0, 1], flow: false, root: false }], frame, others, plain: true }, inputs())!
    for (const [dx, dy, shift] of [[13, 7, false], [-40, 2, true], [120, 90, false]] as const) {
      const moved = drag.move(dx, dy, 1, { meta: false, shift, alt: false })!
      const r = dragGesture(local, "move", shift && Math.abs(dx) <= Math.abs(dy) ? 0 : dx, shift && Math.abs(dx) > Math.abs(dy) ? 0 : dy, { zoom: 1 }, frame, others, { disabled: false, keepRatio: false, fromCenter: false, min: 1 })
      expect(firstDifference({ box: r.box, guides: r.guides, marks: distanceMarks(r.box, others, frame) }, moved)).toBeNull()
      const preview: Board = { ...b, nodes: b.nodes.map((n) => (n.id === node.id ? { ...n, x: Math.round(moved.box.x * 100) / 100, y: Math.round(moved.box.y * 100) / 100 } : n)) }
      drag.mirror(preview)
      const boards = fx.doc.boards.map((x) => (x === b ? preview : x))
      expect(firstDifference(new TreeCache().tree(preview, inputs({ boards })), cache.tree(preview, inputs({ boards })))).toBeNull()
    }
    drag.end()
    expect(firstDifference(new TreeCache().tree(b, inputs()), cache.tree(b, inputs()))).toBeNull()
  })

  it("edits a board like tree-ops, keeping the untouched nodes the same objects", () => {
    const { b, kids } = editable
    const ts = boardOps(new NativeBoards("off"), inputs)
    const native = new NativeBoards("on")
    const wasm = boardOps(native, inputs)
    const same = (a: Board, c: Board) => expect(firstDifference(asSaved(withoutNewIds(b, a)), asSaved(withoutNewIds(b, c)))).toBeNull()
    const two = kids.slice(0, 2)
    same(ts.deleteNodes(b, two), wasm.deleteNodes(b, two))
    same(ts.duplicateNodes(b, two).board, wasm.duplicateNodes(b, two).board)
    expect(wasm.duplicateNodes(b, two).ids).toHaveLength(ts.duplicateNodes(b, two).ids.length)
    same(ts.groupNodes(b, two, "G").board, wasm.groupNodes(b, two, "G").board)
    same(ts.shiftOrder(b, [kids[0]!], 1), wasm.shiftOrder(b, [kids[0]!], 1))
    same(ts.moveNodes(b, [kids[0]!], b.nodes[0]!.id, 0, new Map()), wasm.moveNodes(b, [kids[0]!], b.nodes[0]!.id, 0, new Map()))
    same(ts.alignNodes(b, two, "left"), wasm.alignNodes(b, two, "left"))
    same(ts.renameNode(b, kids[0]!, "  another name "), wasm.renameNode(b, kids[0]!, "  another name "))
    for (const kind of ["FRAME", "RECTANGLE", "ELLIPSE", "TEXT"] as const) {
      same(ts.insertShape(b, kind, { x: 1.234, y: 2, w: 3, h: 4 }, "new", b.nodes[0]!.id).board, wasm.insertShape(b, kind, { x: 1.234, y: 2, w: 3, h: 4 }, "new", b.nodes[0]!.id).board)
    }
    const renamed = wasm.renameNode(b, kids[0]!, "x")
    expect(renamed.nodes.filter((n, i) => n !== b.nodes[i])).toHaveLength(1)
    // nothing to do: the very same board
    expect(wasm.deleteNodes(b, [])).toBe(b)
    expect(wasm.renameNode(b, kids[0]!, "   ")).toBe(b)
    native.free()
  })

  it("shadow: answers with the TypeScript and counts no difference", () => {
    resetNativeStats()
    vi.spyOn(console, "debug").mockImplementation(() => {})
    const native = new NativeBoards("shadow")
    const cache = new TreeCache(native)
    for (const b of fx.doc.boards.slice(0, 5)) cache.tree(b, inputs())
    const { b, kids } = editable
    boardOps(native, inputs).duplicateNodes(b, kids.slice(0, 1))
    expect(nativeStats().get("render")).toMatchObject({ differs: 0, failures: 0 })
    expect(nativeStats().get("duplicateNodes")).toMatchObject({ runs: 1, differs: 0 })
    vi.restoreAllMocks()
  })

  it("leaves a board the module does not read back to the TypeScript and does not ask it again", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const native = new NativeBoards("on")
    // a node the reader refuses: the module would count the nodes differently
    const root = editable.b.nodes[0]!.id
    const bad = { ...editable.b, nodes: [...editable.b.nodes, { id: "zz", type: "NOPE", name: "n", p: root }] } as unknown as Board
    const cache = new TreeCache(native)
    expect(boardOps(native, inputs).deleteNodes(bad, ["zz"]).nodes).toHaveLength(editable.b.nodes.length)
    expect(warn).toHaveBeenCalled()
    expect(native.tree(editable.b, inputs())).toBeNull()
    expect(cache.tree(editable.b, inputs())).toBeTruthy()
    vi.restoreAllMocks()
  })
})
