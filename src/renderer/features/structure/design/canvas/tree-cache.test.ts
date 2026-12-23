import { describe, expect, it } from "vitest"
import { fixtureMedia, loadFixtures } from "../../../../../shared/design-canvas/__tests__/fixtures"
import { mediaRefsOf } from "../../../../../shared/design-canvas/media"
import type { Board, CanvasNode } from "../../../../../shared/design-canvas/model"
import { nodeToHtml, renderBoard, type RNode } from "../../../../../shared/design-canvas/render"
import { shareTree, TreeCache, type DrawInputs } from "./tree-cache"

const fx = loadFixtures()
const media = Object.fromEntries(mediaRefsOf(fx.doc.boards).map((r) => [r, fixtureMedia(r) as string]))
const inputs = (over: Partial<DrawInputs> = {}): DrawInputs => ({ boards: fx.doc.boards, variables: fx.doc.variables, theme: "light", media, ...over })
const uses = (b: Board): Set<string> => new Set(b.nodes.flatMap((n) => (n.componentId ? [n.componentId] : [])))
const owners = fx.doc.boards.filter((b) => b.nodes.some((n) => n.type === "COMPONENT"))
const rename = (b: Board, id: string, patch: Partial<CanvasNode>): Board => ({ ...b, nodes: b.nodes.map((n) => (n.id === id ? { ...n, ...patch } as CanvasNode : n)) })

describe("the drawings of the boards", () => {
  it("draws every board exactly as the whole document would", () => {
    const cache = new TreeCache()
    for (const theme of ["light", "dark"] as const) for (const b of fx.doc.boards) {
      expect(nodeToHtml(cache.tree(b, inputs({ theme }))), b.header.name).toBe(nodeToHtml(renderBoard(b, { theme, doc: fx.doc, media: (s) => media[s] })))
    }
  })

  it("keeps a drawing while other boards change, and draws a board again when a component it uses changes", () => {
    const cache = new TreeCache()
    const component = owners[0]!
    const inside = new Set(component.nodes.map((n) => n.id))
    const user = fx.doc.boards.find((b) => b !== component && [...uses(b)].some((id) => inside.has(id)))!
    const other = fx.doc.boards.find((b) => b !== component && ![...uses(b)].some((id) => inside.has(id)) && !b.nodes.some((n) => n.type === "COMPONENT"))!
    const before = new Map([user, other].map((b) => [b, cache.tree(b, inputs())]))
    const text = component.nodes.find((n) => n.type === "TEXT")!
    // the same content in new objects (a poll brought the document again, a board was moved): nothing is drawn again
    const moved = fx.doc.boards.map((b) => ({ ...b, header: { ...b.header, x: b.header.x + 5 } }))
    expect(cache.tree(moved.find((b) => b.header.id === user.header.id)!, inputs({ boards: moved }))).toBe(before.get(user))
    const boards = fx.doc.boards.map((b) => (b === component ? rename(b, text.id, { characters: "changed in the kit" }) : b))
    expect(cache.tree(other, inputs({ boards }))).toBe(before.get(other))
    // what it showed until now is at hand while the new drawing waits for its turn
    expect(cache.outdated(user, inputs({ boards }))).toBe(before.get(user))
    expect(cache.outdated(other, inputs({ boards }))).toBeNull()
    const drawn = cache.tree(user, inputs({ boards }))
    expect(cache.outdated(user, inputs({ boards }))).toBeNull()
    expect(nodeToHtml(drawn)).toBe(nodeToHtml(renderBoard(user, { doc: { boards, variables: fx.doc.variables }, media: (s) => media[s] })))
  })

  it("an image that arrives draws only the boards that show it", () => {
    const cache = new TreeCache()
    const withImage = fx.doc.boards.find((b) => mediaRefsOf([b]).length > 0)!
    const plain = fx.doc.boards.find((b) => mediaRefsOf([b]).length === 0 && uses(b).size === 0)!
    const empty = inputs({ media: {} })
    const a = cache.tree(withImage, empty), b = cache.tree(plain, empty)
    expect(cache.tree(plain, inputs())).toBe(b)
    expect(cache.tree(withImage, inputs())).not.toBe(a)
  })

  it("a new drawing shares the parts that came out the same", () => {
    const tree = (word: string): RNode => ({ tag: "div", attrs: { "data-id": "root" }, children: [{ tag: "div", style: { color: "red" }, children: ["still"] }, { tag: "div", children: [{ tag: "span", children: [word] }, { tag: "span", children: ["b"] }] }] })
    const old = tree("a")
    expect(shareTree(old, tree("a"))).toBe(old)
    const next = shareTree(old, tree("z"))
    expect(next).toEqual(tree("z"))
    expect(next.children![0]).toBe(old.children![0])
    expect((next.children![1] as RNode).children![1]).toBe((old.children![1] as RNode).children![1])
    // a part that went away, and one that came
    expect(shareTree(old, { ...tree("a"), children: [] })).toEqual({ ...tree("a"), children: [] })
    expect(shareTree({ ...tree("a"), children: undefined }, tree("a"))).toEqual(tree("a"))
  })
})
