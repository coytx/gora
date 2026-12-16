// @vitest-environment jsdom
import { createDockview } from "dockview-core"
import { beforeAll, describe, expect, it } from "vitest"
import { DOCK_PANEL_COMPONENT, distribute, dockviewGroupIds, dockviewToTree, treeToDockview } from "./dock-engine-convert"
import { type LayoutNode, defaultTree, group, sameArrangement, split } from "./dock-layout-v2"

const TWO_GROUPS = (): LayoutNode =>
  split("col", [{ n: group(["preview", "files"], "preview"), size: 7 }, { n: group(["tasks", "terminal"], "tasks"), size: 3 }])

beforeAll(() => {
  class RO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = RO
})

function instance(width = 800, height = 600) {
  const el = document.createElement("div")
  document.body.appendChild(el)
  const api = createDockview(el, {
    createComponent: () => ({ element: document.createElement("div"), init() {}, dispose() {} }),
  } as never)
  api.layout(width, height)
  return api
}

describe("distribute", () => {
  it("shares add up to the total, every share is at least a pixel", () => {
    expect(distribute(100, [1, 1, 1]).reduce((a, b) => a + b, 0)).toBe(100)
    expect(distribute(10, [1, 100]).every((n) => n >= 1)).toBe(true)
    expect(distribute(800, [7, 3])).toEqual([560, 240])
  })
})

describe("treeToDockview and dockviewToTree", () => {
  const trees: Record<string, LayoutNode> = {
    "one group": group(["files", "plan"], "plan"),
    "a column": split("col", [{ n: group(["details", "files"], "files"), size: 7 }, { n: group(["tasks", "terminal"], "tasks"), size: 3 }]),
    "a row": split("row", [{ n: group(["details"]), size: 1 }, { n: group(["files"]), size: 3 }]),
    "nested": split("row", [
      { n: group(["details"]), size: 1 },
      { n: split("col", [{ n: group(["files"]), size: 2 }, { n: split("row", [{ n: group(["tasks"]), size: 1 }, { n: group(["terminal"]), size: 1 }]), size: 1 }]), size: 2 },
    ]),
  }

  for (const [name, tree] of Object.entries(trees)) {
    it(`round trips: ${name}`, () => {
      const json = treeToDockview(tree, 640, 480)
      expect(json.grid.width).toBe(640)
      expect(json.grid.height).toBe(480)
      expect(sameArrangement(dockviewToTree(json), tree)).toBe(true)
    })

    it(`is accepted by a real dockview and read back the same: ${name}`, () => {
      const api = instance(640, 480)
      api.fromJSON(treeToDockview(tree, 640, 480))
      const back = dockviewToTree(api.toJSON())
      expect(sameArrangement(back, tree)).toBe(true)
      expect(api.panels.length).toBeGreaterThan(0)
      api.dispose()
    })
  }

  it("the default layout (one group of the open tabs) loads, every panel uses the one content component", () => {
    const api = instance()
    const tree = defaultTree()!
    const json = treeToDockview(tree, 800, 600)
    expect(Object.values(json.panels).every((p) => p.contentComponent === DOCK_PANEL_COMPONENT)).toBe(true)
    expect(Object.keys(json.panels)).toEqual(["details", "preview", "changes", "files", "terminal", "tasks", "plan"])
    expect(dockviewGroupIds(json)).toEqual(["g1"])
    api.fromJSON(json)
    expect(api.groups.length).toBe(1)
    api.dispose()
  })

  it("a layout of two groups loads as two groups", () => {
    const api = instance()
    const json = treeToDockview(TWO_GROUPS(), 800, 600)
    expect(dockviewGroupIds(json)).toEqual(["g1", "g2"])
    api.fromJSON(json)
    expect(api.groups.length).toBe(2)
    api.dispose()
  })

  it("a tab moved to another group shows up in the tree read back from dockview", () => {
    const api = instance()
    api.fromJSON(treeToDockview(TWO_GROUPS(), 800, 600))
    const target = api.getPanel("tasks")!.group
    api.getPanel("files")!.api.moveTo({ group: target, position: "center" })
    const back = dockviewToTree(api.toJSON())!
    const groups = (n: LayoutNode): string[][] => (n.t === "g" ? [n.tabs] : n.items.flatMap((i) => groups(i.n)))
    expect(groups(back).find((g) => g.includes("tasks"))).toContain("files")
    expect(groups(back).find((g) => g.includes("preview"))).not.toContain("files")
    api.dispose()
  })

  it("a drop on the edge splits the group", () => {
    const api = instance()
    api.fromJSON(treeToDockview(group(["details", "files"], "details"), 800, 600))
    api.getPanel("files")!.api.moveTo({ group: api.getPanel("details")!.group, position: "right" })
    const back = dockviewToTree(api.toJSON())!
    expect(back.t).toBe("s")
    expect(back).toMatchObject({ dir: "row" })
    api.dispose()
  })

  it("ignores things that are not catalog tabs", () => {
    const json = treeToDockview(group(["files"]), 100, 100)
    ;(json.grid.root.data as { data: { views: string[] } }[])[0].data.views.push("alien")
    expect(dockviewToTree(json)).toEqual(group(["files"], "files"))
  })
})
