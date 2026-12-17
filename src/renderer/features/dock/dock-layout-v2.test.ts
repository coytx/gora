import { describe, expect, it } from "vitest"
import {
  type LayoutNode,
  type ProjectLayoutV2,
  DEFAULT_CLOSED,
  DEFAULT_OPEN,
  LAYOUT_GEN,
  MAX_RAILS,
  TAB_ORDER,
  applicableTabs,
  canCloseTab,
  canCollapse,
  closeTab,
  closedTabs,
  collapseGroup,
  countOldGenLayouts,
  defaultLayoutV2,
  defaultTree,
  expandRail,
  group,
  inStripOrder,
  layoutV2ForProject,
  newerLayout,
  normalizeTree,
  openClosedTab,
  parseDockStoreV2,
  railIndexOf,
  railTabs,
  reconcileTabs,
  resetLayoutV2,
  sameArrangement,
  sanitizeDockStoreV2,
  sanitizeProjectLayoutV2,
  sanitizeTree,
  singleGroupTree,
  split,
  treeGroups,
  treeTabs,
  treesEqual,
  withChatSide,
  withRailActive,
  withTree,
} from "./dock-layout-v2"
import { DOCK_TAB_IDS } from "./dock-model"

/** Every tab of the catalog (what a default layout holds). */
const CATALOG = [...DOCK_TAB_IDS]
/** Every tab but «Структура»: it applies to every project chat but starts closed, and the tree tests leave it out. */
const ALL = CATALOG.filter((t) => t !== "structure" && t !== "artifact" && t !== "verify")
/** A chat without a working copy, «Структура» left out as in `ALL`: details, results, goal, tasks. */
const NO_WORKTREE = applicableTabs({}).filter((t) => t !== "structure" && t !== "artifact" && t !== "verify")
const WORKTREE = applicableTabs({ hasWorktree: true })

/** A current-generation layout around a hand-built tree: nothing closed unless said so. */
const mk = (tree: LayoutNode | null, extra: Partial<ProjectLayoutV2> = {}): ProjectLayoutV2 => ({
  ...defaultLayoutV2(),
  tree,
  closed: [],
  ...extra,
})
const groupsOf = (n: LayoutNode | null): string[][] => (!n ? [] : n.t === "g" ? [n.tabs] : n.items.flatMap((i) => groupsOf(i.n)))

describe("tree helpers", () => {
  it("normalizeTree drops empty groups, unwraps single-child splits and merges same-direction splits", () => {
    const tree = split("col", [
      { n: group([]), size: 1 },
      { n: split("col", [{ n: group(["files"]), size: 1 }, { n: group(["plan"]), size: 3 }]), size: 2 },
      { n: split("row", [{ n: group(["tasks"]), size: 1 }]), size: 1 },
    ])
    const out = normalizeTree(tree)!
    expect(out).toEqual(
      split("col", [
        { n: group(["files"]), size: 0.5 },
        { n: group(["plan"]), size: 1.5 },
        { n: group(["tasks"]), size: 1 },
      ]),
    )
    expect(normalizeTree(group([]))).toBeNull()
    expect(normalizeTree(null)).toBeNull()
  })

  it("sanitizeTree keeps each tab once, drops unknown ids, repairs sizes and refuses garbage", () => {
    const raw = {
      t: "s",
      dir: "row",
      items: [
        { n: { t: "g", tabs: ["files", "nope", "files", 3], active: "files" }, size: -4 },
        { n: { t: "g", tabs: ["files", "plan"], active: "plan" }, size: 2 },
        { n: "bad", size: 1 },
      ],
    }
    const out = sanitizeTree(raw)!
    expect(treeTabs(out)).toEqual(["files", "plan"])
    expect(out).toEqual(split("row", [{ n: group(["files"], "files"), size: 1 }, { n: group(["plan"], "plan"), size: 2 }]))
    expect(sanitizeTree({ t: "x" })).toBeNull()
    expect(sanitizeTree("str")).toBeNull()
    expect(sanitizeTree(undefined)).toBeNull()
  })

  it("sanitizeTree stops at a depth no layout needs", () => {
    let deep: unknown = { t: "g", tabs: ["files"] }
    for (let i = 0; i < 20; i++) deep = { t: "s", dir: i % 2 ? "row" : "col", items: [{ n: deep, size: 1 }, { n: { t: "g", tabs: [] }, size: 1 }] }
    expect(() => sanitizeTree(deep)).not.toThrow()
  })

  it("treesEqual tolerates rounding of the weights, sameArrangement ignores the active tab", () => {
    const a = split("row", [{ n: group(["files", "plan"], "files"), size: 400 }, { n: group(["tasks"]), size: 200 }])
    const b = split("row", [{ n: group(["files", "plan"], "files"), size: 401 }, { n: group(["tasks"]), size: 199 }])
    const c = split("row", [{ n: group(["files", "plan"], "plan"), size: 400 }, { n: group(["tasks"]), size: 200 }])
    const d = split("row", [{ n: group(["files", "plan"], "files"), size: 300 }, { n: group(["tasks"]), size: 300 }])
    expect(treesEqual(a, b)).toBe(true)
    expect(treesEqual(a, c)).toBe(false)
    expect(sameArrangement(a, c)).toBe(true)
    expect(treesEqual(a, d)).toBe(false)
    expect(treesEqual(null, null)).toBe(true)
    expect(treesEqual(a, null)).toBe(false)
  })
})
describe("default layout, reset, chat side", () => {
  it("is one group with the session tab alone; every other tab of the catalog starts closed", () => {
    const l = defaultLayoutV2()
    expect(l.gen).toBe(LAYOUT_GEN)
    expect(l.tree).toEqual(group(["details"], "details"))
    expect(l.closed).toEqual(["preview", "changes", "files", "terminal", "tasks", "plan", "results", "goal", "structure", "artifact", "verify"])
    expect([...l.closed].sort()).toEqual(CATALOG.filter((t) => t !== "details").sort())
    expect([...DEFAULT_OPEN, ...DEFAULT_CLOSED].sort()).toEqual([...CATALOG].sort())
    expect(treeGroups(l.tree)).toHaveLength(1)
    expect([...treeTabs(l.tree), ...l.closed].sort()).toEqual([...CATALOG].sort())
    expect(l).toMatchObject({ v: 2, rails: [], parked: {}, chatSide: "left", rev: 0 })
  })

  it("the strip order is details (the session panel), preview, changes, files, terminal, tasks, plan, results, goal, structure, artifact, verify", () => {
    expect(TAB_ORDER).toEqual(["details", "preview", "changes", "files", "terminal", "tasks", "plan", "results", "goal", "structure", "artifact", "verify"])
    expect(inStripOrder(["goal", "files", "preview", "nope" as never])).toEqual(["preview", "files", "goal"])
  })

  it("a context with a few tabs gets a tree of just those; tabs that start closed are left out", () => {
    expect(defaultTree(["tasks"])).toBeNull()
    expect(defaultTree([])).toBeNull()
    expect(defaultTree(["results", "goal"])).toBeNull()
    // the session panel starts open and first
    expect(defaultTree(["goal", "details"])).toEqual(group(["details"], "details"))
    expect(defaultTree(["tasks", "preview"])).toBeNull()
    expect(defaultTree(["tasks", "preview", "details"])).toEqual(group(["details"], "details"))
  })

  it("resetLayoutV2 brings back the default arrangement, keeps the side of the chat and counts as a new write", () => {
    const moved: ProjectLayoutV2 = { ...defaultLayoutV2(), chatSide: "right", rev: 7, tree: group(["files"]), closed: ["preview"] }
    const reset = resetLayoutV2(moved)
    expect(reset.chatSide).toBe("right")
    expect(reset.rev).toBe(8)
    expect(reset.tree).toEqual(defaultLayoutV2().tree)
    expect(reset.closed).toEqual([...DEFAULT_CLOSED])
    expect(reset.gen).toBe(LAYOUT_GEN)
  })

  it("withChatSide and withTree bump rev, a same value changes nothing", () => {
    const l = defaultLayoutV2()
    expect(withChatSide(l, "left")).toBe(l)
    expect(withChatSide(l, "right")).toMatchObject({ chatSide: "right", rev: 1 })
    expect(withTree(l, group(["files"])).rev).toBe(1)
  })
})

describe("reconcileTabs: tabs that do not apply are parked and come back to the same place", () => {
  const base = (): ProjectLayoutV2 =>
    mk(
      split("row", [
        { n: group(["details", "files"], "files"), size: 1 },
        { n: split("col", [{ n: group(["preview", "results", "goal", "plan"]), size: 1 }, { n: group(["changes", "tasks", "terminal"]), size: 1 }]), size: 1 },
      ]),
    )

  it("returns the same object when the tabs already match", () => {
    const l = base()
    expect(reconcileTabs(l, ALL)).toBe(l)
    const d = defaultLayoutV2()
    expect(reconcileTabs(d, ALL)).toBe(d)
  })

  it("parks the tabs of a chat without a working copy and restores them among their old neighbours", () => {
    const l = base()
    const noWorktree = NO_WORKTREE
    const parked = reconcileTabs(l, noWorktree)
    expect(treeTabs(parked.tree).sort()).toEqual([...noWorktree].sort())
    expect(Object.keys(parked.parked).sort()).toEqual(["changes", "files", "plan", "preview", "terminal"].sort())
    expect(parked.parked.files).toMatchObject({ peers: ["details"], index: 1 })

    const back = reconcileTabs(parked, ALL)
    expect(back.parked).toEqual({})
    // files is again in the group of details, at its old index; changes among tasks and terminal's group
    const g = groupsOf(back.tree)
    expect(g.find((x) => x.includes("files"))).toEqual(["details", "files"])
    expect(g.find((x) => x.includes("changes"))).toContain("tasks")
    expect(treeTabs(back.tree).sort()).toEqual([...ALL].sort())
  })

  it("a group that was parked whole comes back at its old place beside its old neighbour, with its tabs in order", () => {
    const l = base()
    const away = reconcileTabs(l, ["details", "tasks"]) // files, preview, plan, changes, terminal go
    expect(treeTabs(away.tree).sort()).toEqual(["details", "tasks"])
    const back = reconcileTabs(away, ALL)
    expect(groupsOf(back.tree).find((g) => g.includes("preview"))).toEqual(["preview", "results", "goal", "plan"])
    expect(groupsOf(back.tree).find((g) => g.includes("files"))).toEqual(["details", "files"])
    expect(back.parked).toEqual({})
  })

  it("the layout after park and return has the arrangement it had before (the split that held the group comes back)", () => {
    const l = mk(
      split("row", [
        { n: group(["details", "files"], "details"), size: 300 },
        { n: split("col", [{ n: group(["preview", "plan"], "preview"), size: 500 }, { n: group(["tasks"], "tasks"), size: 250 }]), size: 700 },
      ]),
    )
    const five = ["details", "files", "preview", "plan", "tasks"] as const
    const back = reconcileTabs(reconcileTabs(l, ["details", "files", "tasks"]), five)
    expect(sameArrangement(back.tree, l.tree)).toBe(true)
  })

  it("a tab whose neighbours are gone goes into the first group at its place in the strip order; with an empty tree it starts one", () => {
    const l = mk(group(["details"], "details"), { parked: { files: { peers: ["gone" as never], index: 0 } } })
    const out = reconcileTabs(l, ["details", "files", "terminal"])
    // One group: no lower side any more. details comes first in the strip order
    expect(out.tree).toEqual(group(["details", "files", "terminal"], "details"))

    const empty = reconcileTabs(mk(null), ["tasks"])
    expect(empty.tree).toEqual(group(["tasks"], "tasks"))
  })

  it("a returning tab with no hint joins the first group, not the last", () => {
    const l = mk(split("row", [{ n: group(["preview", "terminal"], "preview"), size: 1 }, { n: group(["tasks"], "tasks"), size: 1 }]))
    const out = reconcileTabs(l, ["preview", "files", "terminal", "tasks"])
    expect(groupsOf(out.tree)).toEqual([["preview", "files", "terminal"], ["tasks"]])
  })

  it("a closed tab is kept out of the tree like one that does not apply, and comes back to its place", () => {
    const l = mk(group(["preview", "files", "tasks"], "files"), { closed: ["files"] })
    const three = ["preview", "files", "tasks"] as const
    const out = reconcileTabs(l, three)
    // The shown tab left: its right neighbour takes over
    expect(out.tree).toEqual(group(["preview", "tasks"], "tasks"))
    expect(out.parked.files).toMatchObject({ peers: ["preview", "tasks"], index: 1 })
    expect(out.closed).toEqual(["files"])
    // Closed again and settled: nothing more to do
    expect(reconcileTabs(out, three)).toBe(out)
    const back = reconcileTabs({ ...out, closed: [] }, three)
    expect(treeTabs(back.tree)).toEqual(["preview", "files", "tasks"])
    expect(back.parked).toEqual({})
  })

  it("the neighbour on the right takes over when the shown tab leaves, else the one on the left", () => {
    const mid = reconcileTabs(mk(group(["files", "plan", "details"], "plan")), ["files", "details"])
    expect(mid.tree).toEqual(group(["files", "details"], "details"))
    const last = reconcileTabs(mk(group(["files", "details", "goal"], "goal")), ["files", "details"])
    expect(last.tree).toEqual(group(["files", "details"], "details"))
    // A tab that was not shown leaves: the shown one stays
    const other = reconcileTabs(mk(group(["files", "details", "goal"], "files")), ["files", "goal"])
    expect(other.tree).toEqual(group(["files", "goal"], "files"))
  })

  it("a broken parked hint cannot hurt", () => {
    const store = sanitizeDockStoreV2({
      v: 2,
      projects: { p: { v: 2, gen: LAYOUT_GEN, tree: null, parked: { files: { peers: [1, "files", "nope"], index: -5 }, nope: 1 }, chatSide: "left", rev: 1 } },
    })!
    expect(store.projects.p.parked).toEqual({ files: { peers: [], index: 0 } })
    expect(() => reconcileTabs(store.projects.p, ALL)).not.toThrow()
  })
})

describe("singleGroupTree (the narrow window)", () => {
  it("is one group in strip order on the given tab", () => {
    expect(singleGroupTree(["terminal", "files", "details"], "files")).toEqual(group(["details", "files", "terminal"], "files"))
    expect(singleGroupTree(["files"], "terminal")).toEqual(group(["files"], "files"))
    expect(singleGroupTree([])).toBeNull()
  })
})

// ---------------------------------------------------------------------------------
// Closed tabs: close, reopen
// ---------------------------------------------------------------------------------

describe("closed tabs", () => {
  // The tabs these tests open besides the session panel (they start closed by default; the tests lay them out themselves)
  const SIX = ["preview", "changes", "files", "terminal", "tasks", "plan"] as const
  const two = () =>
    mk(split("row", [{ n: group(["preview", "changes", "files"], "changes"), size: 7 }, { n: group(["terminal", "tasks", "plan"], "terminal"), size: 3 }]))

  it("closeTab takes the tab out of its group and lists it as closed; the shown tab hands over to its right neighbour", () => {
    const l = two()
    const out = closeTab(l, "changes", SIX)
    expect(groupsOf(out.tree)).toEqual([["preview", "files"], ["terminal", "tasks", "plan"]])
    expect((out.tree as { items: { n: LayoutNode }[] }).items[0].n).toMatchObject({ active: "files" })
    expect(out.closed).toEqual(["changes"])
    expect(out.rev).toBeGreaterThan(l.rev)
    // The last tab of a group hands over to its left neighbour
    const last = closeTab(mk(group(["preview", "files"], "files")), "files", ["preview", "files"])
    expect(last.tree).toEqual(group(["preview"], "preview"))
  })

  it("closeTab then openClosedTab puts the tab back into the same group at the same place", () => {
    const l = two()
    const closed = closeTab(l, "changes", SIX)
    const back = openClosedTab(closed, "changes", SIX)
    expect(groupsOf(back.tree)).toEqual(groupsOf(l.tree))
    expect(sameArrangement(back.tree, l.tree)).toBe(true)
    expect(back.closed).toEqual([])
    expect(back.parked).toEqual({})
    expect(back.rev).toBeGreaterThan(closed.rev)
  })

  it("a group closed tab by tab comes back as a group beside its neighbour", () => {
    const l = mk(split("col", [{ n: group(["preview", "changes"], "preview"), size: 7 }, { n: group(["terminal"], "terminal"), size: 3 }]))
    const three = ["preview", "changes", "terminal"] as const
    const closed = closeTab(l, "terminal", three)
    expect(closed.tree).toMatchObject({ t: "g" })
    const back = openClosedTab(closed, "terminal", three)
    expect(sameArrangement(back.tree, l.tree)).toBe(true)
  })

  it("openClosedTab with `into` joins the group of that tab at the end instead of the old place", () => {
    const closed = closeTab(two(), "tasks", SIX)
    const out = openClosedTab(closed, "tasks", SIX, "preview")
    expect(groupsOf(out.tree)).toEqual([["preview", "changes", "files", "tasks"], ["terminal", "plan"]])
    expect(out.closed).toEqual([])
    // An `into` that is not in the tree falls back to the old place
    const stray = openClosedTab(closed, "tasks", SIX, "goal")
    expect(groupsOf(stray.tree)).toEqual([["preview", "changes", "files"], ["terminal", "tasks", "plan"]])
    // `into` the tab itself is the same as none
    expect(groupsOf(openClosedTab(closed, "tasks", SIX, "tasks").tree)).toEqual(groupsOf(stray.tree))
  })

  it("a tab that starts closed opens into the first group at its place in the strip order", () => {
    const d = defaultLayoutV2()
    const goal = openClosedTab(d, "goal", ALL)
    expect(goal.tree).toMatchObject({ t: "g", tabs: ["details", "goal"] })
    const both = openClosedTab(openClosedTab(d, "goal", ALL), "results", ALL)
    expect((both.tree as { tabs: string[] }).tabs).toEqual(["details", "results", "goal"])
    expect(both.closed).toEqual(["preview", "changes", "files", "terminal", "tasks", "plan", "structure", "artifact", "verify"])
    const middle = openClosedTab(mk(group(["preview", "files", "terminal"], "preview"), { closed: ["changes"] }), "changes", ["preview", "changes", "files", "terminal"])
    expect((middle.tree as { tabs: string[] }).tabs).toEqual(["preview", "changes", "files", "terminal"])
  })

  it("closing and opening what cannot be closed or opened changes nothing", () => {
    const l = two()
    expect(closeTab(l, "goal", SIX)).toBe(l)
    expect(canCloseTab(l, "files")).toBe(true)
    expect(canCloseTab(l, "goal")).toBe(false)
    expect(openClosedTab(l, "files", SIX)).toBe(l)
    // A folded tab is closed by unfolding first
    const folded = collapseGroup(l, "terminal", "right")
    expect(canCloseTab(folded, "terminal")).toBe(false)
    expect(closeTab(folded, "terminal", SIX)).toBe(folded)
  })

  it("closedTabs lists the closed tabs that apply, in strip order", () => {
    const l = mk(group(["preview"], "preview"), { closed: ["goal", "files", "details", "terminal"] })
    expect(closedTabs(l, ALL)).toEqual(["details", "files", "terminal", "goal"])
    expect(closedTabs(l, applicableTabs({}))).toEqual(["details", "goal"])
    expect(closedTabs(defaultLayoutV2(), ALL)).toEqual(["preview", "changes", "files", "terminal", "tasks", "plan", "results", "goal"])
    expect(closedTabs(defaultLayoutV2(), CATALOG)).toEqual(["preview", "changes", "files", "terminal", "tasks", "plan", "results", "goal", "structure", "artifact", "verify"])
    // «Структура» is offered in «+» of every project chat, its structure on or off, and never in Hub
    expect(closedTabs(defaultLayoutV2(), applicableTabs({}))).toContain("structure")
    expect(closedTabs(defaultLayoutV2(), applicableTabs({ hasWorktree: true }))).toContain("structure")
    expect(closedTabs(defaultLayoutV2(), applicableTabs({ hub: true }))).not.toContain("structure")
    expect(closedTabs(mk(null), ALL)).toEqual([])
  })

  it("a closed tab survives a round trip through the stored text", () => {
    const l = closeTab(two(), "files", [...DEFAULT_OPEN])
    const { store } = parseDockStoreV2(JSON.stringify({ v: 2, projects: { p: l } }))
    // «Артефакт» was added after this layout was written: reading it back closes it
    expect(store.projects.p).toEqual({ ...l, closed: ["files", "artifact", "verify"] })
  })

  it("a tab added after a layout was saved starts closed in it, unless the layout already places it", () => {
    const stored = (extra: Record<string, unknown>) => ({ v: 2, gen: LAYOUT_GEN, tree: { t: "g", tabs: ["files", "preview"] }, rails: [], parked: {}, closed: [], chatSide: "left", rev: 1, ...extra })
    expect(sanitizeProjectLayoutV2(stored({}))!.closed).toEqual(["artifact", "verify"])
    expect(sanitizeProjectLayoutV2(stored({ tree: { t: "g", tabs: ["files", "artifact"] } }))!.closed).toEqual(["verify"])
    expect(sanitizeProjectLayoutV2(stored({ closed: ["artifact"] }))!.closed).toEqual(["artifact", "verify"])
    expect(sanitizeProjectLayoutV2(stored({ rails: [{ side: "left", tabs: ["artifact"] }] }))!.closed).toEqual(["verify"])
  })

  it("`closed` is repaired when stored: no duplicates, no tabs that are in the tree or on a rail, no unknown ids", () => {
    const raw = {
      v: 2,
      gen: LAYOUT_GEN,
      tree: { t: "g", tabs: ["files", "preview"] },
      rails: [{ side: "left", tabs: ["terminal"] }],
      parked: {},
      closed: ["goal", "files", "details", "goal", "nope", 5, null, "terminal", "preview", "results"],
      chatSide: "left",
      rev: 2,
    }
    // «Сведения» was in «+» of a layout saved before the session panel: it comes into the strip once (no `ses` mark yet)
    expect(sanitizeProjectLayoutV2(raw)!.closed).toEqual(["goal", "results", "artifact", "verify"])
    // a layout that was already brought in keeps its choice: closed stays closed
    expect(sanitizeProjectLayoutV2({ ...raw, ses: 1 })!.closed).toEqual(["goal", "details", "results", "artifact", "verify"])
    expect(sanitizeProjectLayoutV2({ ...raw, closed: "goal" })!.closed).toEqual(["artifact", "verify"])
    const { closed: _omit, ...without } = raw
    expect(sanitizeProjectLayoutV2(without)!.closed).toEqual(["artifact", "verify"])
  })
})

// ---------------------------------------------------------------------------------
// Generations: an older stored layout is replaced by the default once
// ---------------------------------------------------------------------------------

describe("the generation of a stored layout", () => {
  const oldLayout = (extra: Record<string, unknown> = {}) => ({
    v: 2,
    tree: { t: "s", dir: "col", items: [{ n: { t: "g", tabs: ["details", "files"] }, size: 7 }, { n: { t: "g", tabs: ["tasks", "terminal"] }, size: 3 }] },
    rails: [],
    parked: {},
    chatSide: "right",
    rev: 4,
    ...extra,
  })

  it("a layout with no gen, or an older one, becomes the default; the side of the chat stays, rev goes up by one", () => {
    for (const stored of [oldLayout(), oldLayout({ gen: 1 }), oldLayout({ gen: 2 }), oldLayout({ gen: 3 })]) {
      const out = sanitizeProjectLayoutV2(stored)!
      expect(out).toEqual({ ...defaultLayoutV2(), chatSide: "right", rev: 5 })
    }
    expect(sanitizeProjectLayoutV2(oldLayout({ chatSide: "sideways", rev: -3 }))).toEqual({ ...defaultLayoutV2(), chatSide: "left", rev: 1 })
  })

  it("parseDockStoreV2 flags a store that held an old layout as migrated", () => {
    const out = parseDockStoreV2(JSON.stringify({ v: 2, projects: { p: oldLayout(), q: defaultLayoutV2() } }))
    expect(out.migrated).toBe(true)
    expect(out.damaged).toBe(false)
    expect(out.store.projects.p).toEqual({ ...defaultLayoutV2(), chatSide: "right", rev: 5 })
    expect(out.store.projects.q).toEqual(defaultLayoutV2())
  })

  it("a generation-3 layout with seven open tabs is replaced by the new default once, keeping the chat side, rev + 1, and counted as old", () => {
    const seven = ["details", "preview", "changes", "files", "terminal", "tasks", "plan"]
    const gen3 = { v: 2, gen: 3, tree: { t: "g", tabs: seven, active: "files" }, rails: [], parked: {}, closed: ["results", "goal", "structure", "artifact", "verify"], chatSide: "right", rev: 6 }
    const out = sanitizeProjectLayoutV2(gen3)!
    expect(out).toEqual({ ...defaultLayoutV2(), chatSide: "right", rev: 7 })
    expect(out.tree).toEqual(group(["details"], "details"))
    expect(countOldGenLayouts({ v: 2, projects: { p: gen3, q: defaultLayoutV2() } })).toBe(1)
    const parsed = parseDockStoreV2(JSON.stringify({ v: 2, projects: { p: gen3 } }))
    expect(parsed.migrated).toBe(true)
    // read again, the replaced layout is current: it is not replaced twice
    const again = parseDockStoreV2(JSON.stringify(parsed.store))
    expect(again.migrated).toBe(false)
    expect(again.store.projects.p).toEqual(out)
  })

  it("a generation-4 layout where the owner opened files and preview is kept as stored (remembered per project)", () => {
    const own = openClosedTab(openClosedTab(defaultLayoutV2(), "files", ALL), "preview", ALL)
    expect(own.tree).toEqual(group(["details", "preview", "files"], "details"))
    const stored = { ...own, chatSide: "right" as const, rev: 5 }
    const out = parseDockStoreV2(JSON.stringify({ v: 2, projects: { p: stored } }))
    expect(out.migrated).toBe(false)
    expect(out.store.projects.p).toEqual(stored)
    expect(countOldGenLayouts({ v: 2, projects: { p: stored } })).toBe(0)
  })

  it("openClosedTab on the default layout puts a deep-linked preview into the first group next to details", () => {
    const out = openClosedTab(defaultLayoutV2(), "preview", ALL)
    expect(out.tree).toMatchObject({ t: "g", tabs: ["details", "preview"] })
    expect(out.closed).not.toContain("preview")
    expect(out.closed).toContain("files")
  })

  it("a current-generation layout is untouched and not flagged", () => {
    const own: ProjectLayoutV2 = { ...closeTab(defaultLayoutV2(), "files", ALL), chatSide: "right", rev: 9 }
    const out = parseDockStoreV2(JSON.stringify({ v: 2, projects: { p: own } }))
    expect(out.migrated).toBe(false)
    expect(out.store.projects.p).toEqual(own)
  })

  it("countOldGenLayouts counts the stored project layouts of another generation", () => {
    expect(countOldGenLayouts({ v: 2, projects: { a: oldLayout(), b: oldLayout({ gen: 2 }), c: defaultLayoutV2(), d: { v: 1 }, e: "x" } })).toBe(2)
    expect(countOldGenLayouts({ v: 2, projects: { a: oldLayout({ gen: 3 }), c: defaultLayoutV2() } })).toBe(1)
    expect(countOldGenLayouts({ v: 2, projects: { c: defaultLayoutV2() } })).toBe(0)
    expect(countOldGenLayouts(null)).toBe(0)
    expect(countOldGenLayouts({ v: 2 })).toBe(0)
  })
})

describe("layoutV2ForProject", () => {
  it("is the stored layout of the project, else the default (the old v1 dock is not looked at)", () => {
    const own: ProjectLayoutV2 = { ...defaultLayoutV2(), chatSide: "right", rev: 3 }
    expect(layoutV2ForProject({ v: 2, projects: { p1: own } }, "p1")).toBe(own)
    expect(layoutV2ForProject({ v: 2, projects: { p1: own } }, "fresh")).toEqual(defaultLayoutV2())
    expect(layoutV2ForProject({ v: 2, projects: {} }, "p1")).toEqual(defaultLayoutV2())
  })
})

// ---------------------------------------------------------------------------------
// The stored text
// ---------------------------------------------------------------------------------

describe("parseDockStoreV2", () => {
  it("a version from the future is read-only: empty in memory, flagged future, not damaged", () => {
    const out = parseDockStoreV2(JSON.stringify({ v: 3, projects: {} }))
    expect(out).toMatchObject({ damaged: false, future: true, migrated: false, store: { v: 2, projects: {} } })
  })

  it("keeps only the most recently changed layouts past the cap", () => {
    const projects: Record<string, unknown> = {}
    for (let i = 0; i < 250; i++) projects[`p${i}`] = { ...defaultLayoutV2(), rev: i }
    const store = sanitizeDockStoreV2({ v: 2, projects })!
    expect(Object.keys(store.projects)).toHaveLength(200)
    expect(store.projects.p249).toBeTruthy()
    expect(store.projects.p0).toBeUndefined()
  })

  it("nothing stored is an empty store, not damage", () => {
    expect(parseDockStoreV2(null)).toEqual({ store: { v: 2, projects: {} }, damaged: false, future: false, migrated: false })
  })

  it("garbage, a bare number and a version from the past start empty and say so", () => {
    for (const text of ["{nope", "42", JSON.stringify({ v: 1 })]) {
      const out = parseDockStoreV2(text)
      expect(out.damaged).toBe(true)
      expect(out.migrated).toBe(false)
      expect(out.store).toEqual({ v: 2, projects: {} })
    }
  })

  it("a broken project entry is dropped, the others stay", () => {
    const good = defaultLayoutV2()
    const text = JSON.stringify({
      v: 2,
      projects: { a: good, b: { v: 1 }, c: "x", d: { v: 2, gen: LAYOUT_GEN, tree: { t: "x" }, chatSide: "sideways", rev: -1 } },
    })
    const { store, damaged } = parseDockStoreV2(text)
    expect(damaged).toBe(false)
    expect(Object.keys(store.projects).sort()).toEqual(["a", "d"])
    expect(store.projects.d).toMatchObject({ tree: null, chatSide: "left", rev: 0, closed: ["artifact", "verify"] })
  })
})

describe("newerLayout", () => {
  it("the higher rev wins, a tie keeps the local copy, a missing side yields the other", () => {
    const a = { ...defaultLayoutV2(), rev: 1 }
    const b = { ...defaultLayoutV2(), rev: 2 }
    expect(newerLayout(a, b)).toBe(b)
    expect(newerLayout(b, a)).toBe(b)
    expect(newerLayout(a, { ...a })).toBe(a)
    expect(newerLayout(undefined, a)).toBe(a)
    expect(newerLayout(a, undefined)).toBe(a)
  })
})

describe("rails: a group folded to an icon strip and unfolded", () => {
  // Two groups: the tabs on top and terminal with tasks under them
  const base = () =>
    mk(split("col", [{ n: group(["preview", "changes", "files"], "preview"), size: 7 }, { n: group(["terminal", "tasks"], "terminal"), size: 3 }]), {
      closed: ["details", "results", "goal", "structure", "artifact", "verify"],
    })
  const lowerGroup = (l: ProjectLayoutV2) => (l.tree && l.tree.t === "s" ? l.tree.items[1].n : null)

  it("folding the lower group takes its tabs out of the tree and onto a rail, remembering the place", () => {
    const folded = collapseGroup(base(), "terminal", "right")
    expect(treeTabs(folded.tree)).not.toContain("terminal")
    expect(treeTabs(folded.tree)).not.toContain("tasks")
    expect(folded.rails).toEqual([
      { side: "right", tabs: ["terminal", "tasks"], active: "terminal", at: { ref: "preview", edge: "below", share: 0.3 } },
    ])
    expect(folded.rev).toBe(base().rev + 1)
    // The tree is the upper group alone now
    expect(folded.tree).toEqual(group(["preview", "changes", "files"], "preview"))
    expect(railIndexOf(folded, "terminal")).toBe(0)
    expect(railIndexOf(folded, "files")).toBe(-1)
  })

  it("unfolding puts the group where it was, with the share it had, and empties the rail", () => {
    const before = base()
    const back = expandRail(collapseGroup(before, "tasks", "left"), 0)
    expect(back.rails).toEqual([])
    expect(treesEqual(back.tree, before.tree)).toBe(true)
    expect(lowerGroup(back)).toEqual(group(["terminal", "tasks"], "terminal"))
  })

  it("the only group cannot fold: an empty dock would have nothing to peek over", () => {
    const one = mk(group(["details"], "details"))
    expect(canCollapse(one, "details")).toBe(false)
    expect(collapseGroup(one, "details", "left")).toBe(one)
    // The default layout is one group too
    expect(canCollapse(defaultLayoutV2(), "preview")).toBe(false)
  })

  it("a tab that is not in the tree, and a rail index that does not exist, change nothing", () => {
    const l = base()
    expect(collapseGroup(l, "terminal", "left").rails).toHaveLength(1)
    expect(expandRail(l, 3)).toBe(l)
    const folded = collapseGroup(l, "terminal", "left")
    expect(collapseGroup(folded, "terminal", "left")).toBe(folded)
  })

  it("unfolding when the neighbour is gone gives the group a third of the room below the rest", () => {
    let l = collapseGroup(base(), "terminal", "right")
    // The neighbour «preview» group went away too
    l = { ...l, tree: group(["files"], "files") }
    const back = expandRail(l, 0)
    expect(back.tree).toMatchObject({ t: "s", dir: "col" })
    expect(treeTabs(back.tree)).toEqual(["files", "terminal", "tasks"])
  })

  it("two folded groups unfold one at a time, each to its own place", () => {
    let l = base()
    l = collapseGroup(l, "terminal", "right")
    const split2 = { ...l, tree: split("row", [{ n: group(["preview", "changes"], "preview"), size: 1 }, { n: group(["files", "plan"], "files"), size: 1 }]) }
    const two = collapseGroup(split2, "files", "left")
    expect(two.rails.map((r) => r.side)).toEqual(["right", "left"])
    const pinned = expandRail(two, 1)
    expect(pinned.rails).toHaveLength(1)
    expect(treeTabs(pinned.tree).sort()).toEqual(["changes", "files", "plan", "preview"])
  })

  it("the number of rails is capped", () => {
    const tree = split("row", ALL.map((t) => ({ n: group([t], t), size: 1 })))
    let l: ProjectLayoutV2 = mk(tree)
    for (let i = 0; i < MAX_RAILS + 2; i++) {
      const tab = treeTabs(l.tree)[0]
      if (!tab) break
      l = collapseGroup(l, tab, "right")
    }
    expect(l.rails.length).toBeLessThanOrEqual(MAX_RAILS)
    expect(treeTabs(l.tree).length).toBeGreaterThanOrEqual(1)
  })

  it("rail tabs count as placed: reconcile neither duplicates nor moves them, a tab that stops applying stays on its rail", () => {
    const folded = collapseGroup(base(), "terminal", "right")
    expect(reconcileTabs(folded, WORKTREE)).toBe(folded)
    const noWorktree = applicableTabs({})
    const same = reconcileTabs(folded, noWorktree)
    expect(same.rails).toEqual(folded.rails)
    expect(treeTabs(same.tree)).not.toContain("tasks")
    // Only the tabs that apply are drawn on the rail
    expect(railTabs(folded.rails[0], ["tasks"])).toEqual(["tasks"])
    expect(railTabs(folded.rails[0], ["details"])).toEqual([])
  })

  it("a closed tab of a rail is not listed as closed twice: the rail holds it", () => {
    const folded = collapseGroup(base(), "terminal", "right")
    const { store } = parseDockStoreV2(JSON.stringify({ v: 2, projects: { p: { ...folded, closed: ["terminal", "goal"] } } }))
    expect(store.projects.p.closed).toEqual(["goal", "artifact", "verify"])
  })

  it("the tab a rail shows first is remembered", () => {
    const folded = collapseGroup(base(), "terminal", "right")
    const next = withRailActive(folded, 0, "tasks")
    expect(next.rails[0].active).toBe("tasks")
    expect(next.rev).toBe(folded.rev + 1)
    expect(withRailActive(next, 0, "tasks")).toBe(next)
    expect(withRailActive(next, 0, "files")).toBe(next)
  })

  it("a reset brings every folded group back to the default arrangement", () => {
    const reset = reconcileTabs(resetLayoutV2(collapseGroup(base(), "terminal", "right")), WORKTREE)
    expect(reset.rails).toEqual([])
    // Only the session panel is open; every other tab is closed again
    expect(treeTabs(reset.tree)).toEqual(["details"])
    expect(reset.closed).toEqual([...DEFAULT_CLOSED])
  })
})

describe("rails in storage", () => {
  const folded = () =>
    collapseGroup(
      mk(split("col", [{ n: group(["preview", "changes"], "preview"), size: 7 }, { n: group(["terminal", "tasks"], "terminal"), size: 3 }])),
      "terminal",
      "left",
    )

  it("survive a round trip through the stored text", () => {
    const store = { v: 2 as const, projects: { p: { ...folded(), closed: ["artifact" as const, "verify" as const] } } }
    const { store: back, damaged } = parseDockStoreV2(JSON.stringify(store))
    expect(damaged).toBe(false)
    expect(back.projects.p).toEqual(store.projects.p)
  })

  it("a layout stored before rails existed reads as having none", () => {
    const old = { v: 2, projects: { p: { v: 2, gen: LAYOUT_GEN, tree: { t: "g", tabs: ["details", "files"] }, parked: {}, chatSide: "left", rev: 4 } } }
    const { store } = parseDockStoreV2(JSON.stringify(old))
    expect(store.projects.p.rails).toEqual([])
    expect(store.projects.p.rev).toBe(4)
  })

  it("garbage rails are repaired: unknown tabs and tabs the tree already holds go, a bad side becomes the right, an empty rail disappears", () => {
    const stored = {
      v: 2,
      projects: {
        p: {
          v: 2,
          gen: LAYOUT_GEN,
          tree: { t: "g", tabs: ["details"] },
          parked: {},
          chatSide: "left",
          rev: 1,
          rails: [
            { side: "sideways", tabs: ["files", "nope", 7, "details", "files"], active: "plan", at: { ref: "files", edge: "left" } },
            { side: "left", tabs: ["details", "bogus"] },
            "junk",
            null,
            { side: "left", tabs: ["plan"], active: "plan", at: { ref: "details", edge: "above", share: 5 } },
          ],
        },
      },
    }
    const out = sanitizeDockStoreV2(stored)!.projects.p
    expect(out.rails).toEqual([
      { side: "right", tabs: ["files"] },
      { side: "left", tabs: ["plan"], active: "plan", at: { ref: "details", edge: "above", share: 0.8 } },
    ])
  })

  it("rails that are not an array are ignored", () => {
    const out = sanitizeDockStoreV2({ v: 2, projects: { p: { v: 2, gen: LAYOUT_GEN, tree: null, rails: { a: 1 }, rev: 0 } } })!.projects.p
    expect(out.rails).toEqual([])
  })

  it("the default layout starts without rails", () => {
    expect(defaultLayoutV2().rails).toEqual([])
  })
})
