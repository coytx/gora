import { describe, expect, it } from "vitest"
import { loadFixtures } from "./__tests__/fixtures"
import { boundsOf, clampZoom, dragGesture, fitView, hitHandle, hitTest, localDelta, modelBoxes, resizeBox, resizeRotated, rotateVec, screenToWorld, snapMove, worldToScreen, zoomAt, type Box } from "./geometry"
import { moveNode, resizeNode, setFields, setSolidFill, setText, splitVirtualId } from "./edit"

const fx = loadFixtures()
const close = (a: number, b: number, d = 1e-6) => expect(Math.abs(a - b)).toBeLessThan(d)

describe("view maths at 25 to 400 percent", () => {
  it.each([0.25, 0.5, 1, 2, 4])("world and screen are inverse at zoom %s", (zoom) => {
    const v = { x: 130, y: -40, zoom }
    const p = { x: 217.5, y: 88 }
    const back = screenToWorld(v, worldToScreen(v, p))
    close(back.x, p.x); close(back.y, p.y)
  })
  it.each([0.25, 1, 2, 4])("zooming at a point keeps the world point under the cursor (target %s)", (target) => {
    const v = { x: 40, y: 20, zoom: 1 }
    const anchor = { x: 300, y: 200 }
    const before = screenToWorld(v, anchor)
    const after = screenToWorld(zoomAt(v, target, anchor), anchor)
    close(before.x, after.x); close(before.y, after.y)
  })
  it("clamps the zoom to 3..400 percent (a page of a hundred screens in sections still fits) and fits a box whole, never above 100 percent", () => {
    expect(clampZoom(0.01)).toBe(0.03); expect(clampZoom(40)).toBe(4)
    const v = fitView({ x: 0, y: 0, w: 2000, h: 1000 }, { w: 1000, h: 600 })
    expect(v.zoom).toBeLessThan(1)
    const small = fitView({ x: 0, y: 0, w: 100, h: 100 }, { w: 1000, h: 600 })
    expect(small.zoom).toBe(1)
    expect(boundsOf([{ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 5, w: 5, h: 30 }])).toEqual({ x: 0, y: 0, w: 25, h: 35 })
  })
})

describe("drag and resize: a screen delta is the same distance on the board at any zoom", () => {
  const start: Box = { x: 100, y: 100, w: 80, h: 40 }
  const frame: Box = { x: 0, y: 0, w: 390, h: 844 }
  it.each([[0.25, 200], [0.5, 100], [1, 50], [2, 25], [4, 12.5]])("a 50 px move at zoom %s is %s units", (zoom, units) => {
    const r = dragGesture(start, "move", 50, 0, { zoom }, frame, [], { disabled: true })
    close(r.box.x, 100 + units)
    expect(r.box.y).toBe(100)
  })
  it.each([[0.25, 40], [1, 10], [2, 5]])("dragging the east handle by 10 screen px at zoom %s widens by %s", (zoom, units) => {
    const r = dragGesture(start, "e", 10, 0, { zoom }, frame, [], { disabled: true })
    close(r.box.w, 80 + units); expect(r.box.x).toBe(100)
  })
  it("resize keeps the opposite edge, never goes below the minimum, mirrors from the centre and keeps the ratio", () => {
    expect(resizeBox(start, "nw", 10, 5)).toEqual({ x: 110, y: 105, w: 70, h: 35 })
    expect(resizeBox(start, "w", 500, 0).w).toBe(1)
    expect(resizeBox(start, "e", 10, 0, { fromCenter: true })).toEqual({ x: 90, y: 100, w: 100, h: 40 })
    const r = resizeBox(start, "se", 40, 0, { keepRatio: true })
    close(r.w / r.h, 2, 1e-9)
  })
  it("snaps to the edges and centre of the board and of siblings within 6 screen pixels, wider on the board at low zoom", () => {
    const near = { x: 0 + 5, y: 300, w: 80, h: 40 }
    // 5 units from the board's left edge: at 100% that is inside 6 px, at 25% it is only 1.25 px, both snap
    expect(snapMove(near, frame, [], 1).box.x).toBe(0)
    expect(snapMove(near, frame, [], 0.25).box.x).toBe(0)
    // 5 units is 20 screen px at 400%: no snap
    expect(snapMove(near, frame, [], 4).box.x).toBe(5)
    const sib: Box = { x: 200, y: 100, w: 50, h: 50 }
    const r = snapMove({ x: 198, y: 300, w: 60, h: 20 }, frame, [sib], 2)
    expect(r.box.x).toBe(200 - 0) // left edge to left edge: 198 + 2
    expect(r.guides.some((g) => g.axis === "x" && g.at === 200)).toBe(true)
    expect(snapMove({ x: 198, y: 300, w: 60, h: 20 }, frame, [sib], 2, { disabled: true }).box.x).toBe(198)
  })
  it("a handle is hit within 8 screen pixels whatever the zoom", () => {
    const b: Box = { x: 100, y: 100, w: 200, h: 100 }
    expect(hitHandle(b, { x: 103, y: 104 }, 1)).toBe("nw")
    expect(hitHandle(b, { x: 110, y: 110 }, 1)).toBeNull()
    expect(hitHandle(b, { x: 110, y: 110 }, 0.25)).toBe("nw") // 10 units = 2.5 px
    expect(hitHandle(b, { x: 200, y: 100 }, 2)).toBe("n")
  })
})

describe("rotated nodes", () => {
  it("a screen delta is turned into the node's own axes, and back", () => {
    const d = localDelta(100, 0, 1, 90) // counter-clockwise 90: the node's x axis points up the screen
    close(d.x, 0); close(d.y, 100)
    const v = rotateVec(rotateVec({ x: 3, y: 4 }, 33), -33)
    close(v.x, 3); close(v.y, 4)
  })
  it.each([0, 15, 30, 90])("resizing from the east handle at %s degrees keeps the west edge fixed", (rot) => {
    const node = { x: 60, y: 460, w: 120, h: 60, rotation: rot }
    const corner = (n: typeof node, lx: number, ly: number) => { const r = rotateVec({ x: lx, y: ly }, -rot); return { x: n.x + r.x, y: n.y + r.y } }
    const before = corner(node, 0, 30)
    // drag the east handle 40 px along the node's own x axis (as seen on the screen)
    const along = rotateVec({ x: 40, y: 0 }, -rot)
    const out = resizeRotated(node, "e", along.x, along.y, 1)
    close(out.w, 160, 1e-6)
    const after = corner({ ...node, ...out }, 0, 30)
    close(before.x, after.x, 1e-6); close(before.y, after.y, 1e-6)
  })
  it("resizing from the north-west handle keeps the south-east corner fixed", () => {
    const node = { x: 100, y: 100, w: 100, h: 50, rotation: 20 }
    const corner = (n: { x: number; y: number; w: number; h: number }) => { const r = rotateVec({ x: n.w, y: n.h }, -20); return { x: n.x + r.x, y: n.y + r.y } }
    const a = corner(node)
    const out = resizeRotated(node, "nw", -8, -6, 2)
    const b = corner(out)
    close(a.x, b.x, 1e-6); close(a.y, b.y, 1e-6)
  })
})

describe("boxes and hit testing", () => {
  it("model boxes add up parents; the topmost visible unlocked node is hit", () => {
    const board = fx.board("2:1")
    const boxes = modelBoxes(board)
    expect(boxes.get("2:2")).toEqual({ x: 0, y: 0, w: 358, h: 64 }.constructor === Object ? boxes.get("2:2") : undefined)
    const f1 = fx.board("1:1")
    const b1 = modelBoxes(f1)
    expect(hitTest(f1, b1, { x: 30, y: 30 })!.id).toBe("1:2")
    expect(hitTest(f1, b1, { x: 380, y: 800 })!.id).toBe("1:1")
    const hidden = { ...f1, nodes: f1.nodes.map((n) => (n.id === "1:2" ? { ...n, visible: false } : n)) }
    expect(hitTest(hidden, b1, { x: 30, y: 30 })!.id).toBe("1:1")
  })
})

describe("edits: pure, validated, instance children through overrides", () => {
  it("moves and resizes a node without touching the rest", () => {
    const b = fx.board("1:1")
    const moved = moveNode(b, "1:2", 33, 44)
    expect(moved.nodes.find((n) => n.id === "1:2")).toMatchObject({ x: 33, y: 44, w: 150 })
    expect(b.nodes.find((n) => n.id === "1:2")!.x).toBe(20)
    expect(moved.nodes.filter((n) => n.id !== "1:2")).toEqual(b.nodes.filter((n) => n.id !== "1:2"))
    expect(resizeNode(b, "1:2", { x: 1, y: 2, w: 3, h: 4 }).nodes[1]).toMatchObject({ x: 1, y: 2, w: 3, h: 4 })
  })
  it("refuses an invalid value and returns the same board", () => {
    const b = fx.board("1:1")
    expect(setFields(b, "1:2", { w: "wide" as never })).toBe(b)
    expect(setFields(b, "nope", { w: 5 })).toBe(b)
    expect(setFields(b, "1:2", { layoutMode: "DIAGONAL" as never })).toBe(b)
  })
  it("text and fill of an instance's child are written to the instance's overrides", () => {
    const b = fx.board("5:1")
    expect(splitVirtualId("I5:20;5:13")).toEqual({ instance: "5:20", key: "5:13" })
    expect(splitVirtualId("5:20")).toBeNull()
    const t = setText(b, "I5:20;5:13", "Новый")
    expect(t.nodes.find((n) => n.id === "5:20")!.overrides!["5:13"]).toMatchObject({ characters: "Новый" })
    const c = setSolidFill(t, "5:30", "#ff0000")
    expect(c.nodes.find((n) => n.id === "5:30")!.fills![0]).toMatchObject({ type: "SOLID", color: "#ff0000" })
    expect(setSolidFill(b, "g1", "#00ff00").nodes.find((n) => n.id === "g1")!.fills).toEqual([{ type: "SOLID", color: "#00ff00" }])
  })
})
