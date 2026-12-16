import { describe, expect, it } from "vitest"
import {
  isApplicable,
  type DockAction,
  type DockContext,
  type DockState,
  type DockZone,
  type TabId,
  DOCK_SIZES,
  DOCK_TABS,
  adoptSeed,
  applyReveal,
  chatMinFor,
  containerTabs,
  defaultDockLayout,
  defaultDockState,
  dockProjectKey,
  dockReducer,
  fitLayout,
  fitSections,
  isTabShown,
  layoutForProject,
  resolveDock,
  sanitizeDockLayout,
  sanitizeDockStore,
  stepFilesHistory,
  tabForDigit,
  updateChatContent,
  emptyDockChatStore,
  HUB_DOCK_KEY,
  hubDockContext,
  visibleContainers,
  visibleZones,
} from "./dock-model"

const WT: DockContext = { hasWorktree: true }

function run(state: DockState, actions: DockAction[], ctx: DockContext = WT): DockState {
  return actions.reduce((s, a) => dockReducer(s, a, ctx), state)
}

function open(tab: TabId): DockAction {
  return { type: "open", tab }
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items]
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  )
}

function overlaps(a: DockZone, b: DockZone): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/** A project whose owner closed the right dock (the default is open). */
const closedLayout = () => ({ ...defaultDockLayout(), right: { ...defaultDockLayout().right, open: false } })

describe("catalog (rule 1)", () => {
  it("has exactly eleven tabs, each with one home: nine on top, two sections", () => {
    expect(DOCK_TABS.map((t) => t.id)).toEqual(["details", "changes", "files", "preview", "results", "goal", "structure", "artifact", "verify", "plan", "tasks", "terminal"])
    expect(DOCK_TABS.map((t) => t.label)).toEqual(["Сессия", "Изменения", "Файлы", "Превью", "Результаты", "Цель", "Схема", "Артефакт", "Проверки", "План", "Задачи", "Терминал"])
    expect(DOCK_TABS.filter((t) => t.home === "section.tasks").map((t) => t.id)).toEqual(["tasks"])
    expect(DOCK_TABS.filter((t) => t.home === "section.terminal").map((t) => t.id)).toEqual(["terminal"])
  })

  it("maps ⌘⌥1…6 to Сведения · Изменения · Файлы · Фоновые · Превью · План", () => {
    expect([1, 2, 3, 4, 5, 6].map(tabForDigit)).toEqual(["details", "changes", "files", "tasks", "preview", "plan"])
    expect(tabForDigit(7)).toBeNull()
  })

  it("chatMin = max(400, 300 × panes)", () => {
    expect([1, 2, 3, 4].map(chatMinFor)).toEqual([400, 600, 900, 1200])
  })

  it("opening creates nothing: the layout only holds open flags, sizes and the active tab", () => {
    const s = run(defaultDockState(), [open("files"), open("terminal")])
    expect(Object.keys(s.layout).sort()).toEqual(["right", "sections", "v"])
    expect(Object.keys(s.layout.sections)).toEqual(["tasks", "terminal"])
  })
})

describe("«Артефакт» applies only to a chat that has an artifact open", () => {
  it("is hidden until the chat has one (so another chat of the project never shows an empty tab), and never in Hub", () => {
    expect(isApplicable("artifact", {})).toBe(false)
    expect(isApplicable("artifact", WT)).toBe(false)
    expect(isApplicable("artifact", { ...WT, hasArtifact: true })).toBe(true)
    expect(isApplicable("artifact", { hub: true, hasArtifact: true })).toBe(false)
    expect(resolveDock(defaultDockState(), { ...WT, hasArtifact: true }).right.upper.tabs).toContain("artifact")
    expect(resolveDock(defaultDockState(), WT).right.upper.tabs).not.toContain("artifact")
  })
})

describe("applicability (rule 2)", () => {
  it("hides worktree tabs without a working copy and the plan without a plan, keeping their place", () => {
    let s = run(defaultDockState(), [open("files")], WT)
    expect(resolveDock(s, WT).right.upper.active).toBe("files")
    const noWt = resolveDock(s, {})
    expect(noWt.right.upper.tabs).toEqual(["details", "results", "goal", "structure", "verify"])
    expect(noWt.right.upper.active).toBe("details")
    expect(noWt.right.sections.map((x) => x.id)).toEqual(["tasks"])
    // The place is kept: with the working copy back, «Файлы» is active again.
    expect(resolveDock(s, WT).right.upper.active).toBe("files")
    expect(resolveDock(s, WT).right.sections.map((x) => x.id)).toEqual(["tasks", "terminal"])
    expect(resolveDock(s, { ...WT, hasPlan: true }).right.upper.tabs).toContain("plan")
    expect(resolveDock(s, WT).right.upper.tabs).not.toContain("plan")
    s = dockReducer(s, open("plan"), WT)
    expect(s.layout.right.activeUpper).toBe("files") // opening an inapplicable tab is a no-op
  })

  it("Hub has the session panel and «Фоновые» in the right dock, both as tabs on top, and no sections (rule 16)", () => {
    const hub: DockContext = { hub: true }
    let s = run(defaultDockState(), [open("tasks")], hub)
    const view = resolveDock(s, hub)
    expect(view.right.upper.tabs).toEqual(["details", "tasks"])
    expect(view.right.upper.active).toBe("tasks")
    expect(view.right.sections).toEqual([])
    expect(isTabShown(s, "tasks", hub)).toBe(true)
    s = run(s, [open("terminal")], hub)
    expect(isTabShown(s, "terminal", hub)).toBe(false)
    expect(dockProjectKey("p1", true)).toBe("hub")
  })
})

describe("open X (rule 3)", () => {
  it("opens a closed dock at its remembered size and expands the section", () => {
    let s = run(defaultDockState(), [{ type: "resize", width: 610, sections: { terminal: 333 } }])
    s = dockReducer(s, open("tasks"), WT)
    expect(s.layout.right.open).toBe(true)
    expect(s.layout.right.width).toBe(610)
    expect(s.layout.sections.tasks.open).toBe(true)
    expect(s.layout.right.activeUpper).toBe("details")
    s = dockReducer(s, open("terminal"), WT)
    expect(s.layout.sections.terminal).toEqual({ open: true, height: 333 })
  })

  it("the terminal opens in the right dock, opening it when it is closed", () => {
    const s = dockReducer(defaultDockState(), open("terminal"), WT)
    expect(s.layout.right.open).toBe(true)
    expect(s.layout.sections.terminal.open).toBe(true)
    expect(s.narrowSide).toBe("dock")
    expect(isTabShown(s, "terminal", WT)).toBe(true)
    expect(visibleContainers(s, WT)).toEqual(["right.upper", "section.tasks:header", "section.terminal"])
  })

  it("changes nothing else: sections stay, sizes stay", () => {
    const before = run(defaultDockState(), [open("terminal"), open("tasks"), open("changes")])
    const after = dockReducer(before, open("files"), WT)
    expect(after.layout.sections).toEqual(before.layout.sections)
    expect(after.layout.right.width).toBe(before.layout.right.width)
    expect(after.layout.right.activeUpper).toBe("files")
  })

  it("opening the visible active tab again changes nothing", () => {
    const s = run(defaultDockState(), [open("files")])
    expect(dockReducer(s, open("files"), WT)).toBe(s)
    const t = run(defaultDockState(), [open("terminal")])
    expect(dockReducer(t, open("terminal"), WT)).toBe(t)
  })
})

describe("open X from a background task or an agent", () => {
  it("opens the dock at its saved width and never maximizes or resizes it", () => {
    const wide = { ...defaultDockState(), layout: { ...defaultDockLayout(), right: { open: false, width: 625, activeUpper: "details" as const } } }
    for (const ctx of [WT, { hub: true }, { ...WT, v2Shown: ["details"] as TabId[] }]) {
      const after = dockReducer(wide, open("tasks"), ctx)
      expect(after.layout.right.open).toBe(true)
      expect(after.layout.right.width).toBe(625)
      expect(after.maximized).toBeNull()
    }
  })
})

describe("repeat (rule 4)", () => {
  it("the key of a tab on screen hides its container: a section collapses, a tab on top hides the dock", () => {
    let s = run(defaultDockState(), [open("files"), open("tasks"), open("terminal")])
    s = dockReducer(s, { type: "toggle", tab: "tasks" }, WT)
    expect(s.layout.sections.tasks.open).toBe(false) // the section folds to its header
    expect(s.layout.right.open).toBe(true)
    s = dockReducer(s, { type: "toggle", tab: "terminal" }, WT)
    expect(s.layout.sections.terminal.open).toBe(false)
    expect(s.layout.right.open).toBe(true)
    s = dockReducer(s, { type: "toggle", tab: "files" }, WT)
    expect(s.layout.right.open).toBe(false) // the tab on top hides the whole dock
    // ⌘J with the dock hidden opens the dock and expands the terminal again
    s = dockReducer(s, { type: "toggle", tab: "terminal" }, WT)
    expect(s.layout.right.open).toBe(true)
    expect(isTabShown(s, "terminal", WT)).toBe(true)
  })

  it("the key of an inactive tab switches to it instead of hiding", () => {
    let s = run(defaultDockState(), [open("files")])
    s = dockReducer(s, { type: "toggle", tab: "changes" }, WT)
    expect(s.layout.right.open).toBe(true)
    expect(s.layout.right.activeUpper).toBe("changes")
  })

  it("toggleDock hides and brings back the dock as it was, sections included", () => {
    let s = run(defaultDockState(), [open("changes"), open("tasks")])
    s = dockReducer(s, { type: "toggleDock", dock: "right" }, WT)
    expect(isTabShown(s, "changes", WT)).toBe(false)
    expect(isTabShown(s, "tasks", WT)).toBe(false)
    s = dockReducer(s, { type: "toggleDock", dock: "right" }, WT)
    expect(isTabShown(s, "changes", WT)).toBe(true)
    expect(isTabShown(s, "tasks", WT)).toBe(true)
  })

  it("toggleDock on the chat side of level C shows the dock instead of closing it", () => {
    const narrow: DockContext = { ...WT, level: "C" }
    let s = run(defaultDockState(), [open("changes"), { type: "setNarrowSide", side: "chat" }], narrow)
    s = dockReducer(s, { type: "toggleDock", dock: "right" }, narrow)
    expect(s.layout.right.open).toBe(true)
    expect(s.narrowSide).toBe("dock")
    s = dockReducer(s, { type: "toggleDock", dock: "right" }, narrow)
    expect(s.layout.right.open).toBe(false)
  })
})

describe("order does not matter (rule 5)", () => {
  const tabs: TabId[] = ["terminal", "tasks", "files", "changes", "preview"]
  const orders = permutations(tabs)

  it("all 120 orders give the same visible containers; the last opened upper tab is active", () => {
    expect(orders).toHaveLength(120)
    const sets = new Set<string>()
    for (const order of orders) {
      const s = run(defaultDockState(), order.map((t) => open(t)))
      sets.add(visibleContainers(s, WT).join(","))
      const lastUpper = [...order].reverse().find((t) => t === "files" || t === "changes" || t === "preview")
      expect(resolveDock(s, WT).right.upper.active).toBe(lastUpper)
    }
    expect([...sets]).toEqual(["right.upper,section.tasks,section.terminal"])
  })

  for (const R of [700, 942, 1100, 1580]) {
    for (const H of [508, 800, 1000]) {
      it(`zones never overlap, stay in the row and leave chatMin outside level C (R ${R}, H ${H})`, () => {
        const chatMin = chatMinFor(1)
        const levels = new Set<string>()
        for (const order of orders) {
          const s = run(defaultDockState(), order.map((t) => open(t)))
          const fit = fitLayout(R, H, chatMin, resolveDock(s, WT))
          levels.add(fit.level)
          const zones = visibleZones(fit)
          for (const { zone: z } of zones) {
            expect(z.x).toBeGreaterThanOrEqual(0)
            expect(z.y).toBeGreaterThanOrEqual(0)
            expect(z.x + z.w).toBeLessThanOrEqual(fit.row)
            expect(z.y + z.h).toBeLessThanOrEqual(H)
          }
          for (let i = 0; i < zones.length; i++) {
            for (let j = i + 1; j < zones.length; j++) expect(overlaps(zones[i].zone, zones[j].zone)).toBe(false)
          }
          if (fit.level !== "C") {
            expect(fit.chat.w).toBeGreaterThanOrEqual(chatMin)
            expect(fit.right!.width).toBeGreaterThanOrEqual(DOCK_SIZES.rightMin)
            expect(fit.chat.w + fit.right!.width).toBe(fit.row)
            // The chat column is the whole height: nothing sits under it
            expect(fit.chat.h).toBe(H)
          } else {
            // Level C: one side fills the row, the other is hidden.
            expect(fit.narrowToggle).toBe(true)
            expect(zones.every((z) => z.zone.w === fit.row)).toBe(true)
          }
          // The tabs keep their minimum; an expanded section is at least 120 px, a collapsed one is its header
          expect(fit.right!.upper.h).toBeGreaterThanOrEqual(DOCK_SIZES.upperMin)
          for (const section of fit.right!.sections) {
            if (section.expanded) expect(section.h).toBeGreaterThanOrEqual(DOCK_SIZES.sectionMin)
            else expect(section.h).toBe(DOCK_SIZES.sectionHeader)
          }
        }
        expect(levels.size).toBe(1)
        expect([...levels][0]).toBe(R < chatMin + DOCK_SIZES.rightMin ? "C" : "A")
      })
    }
  }
})

describe("sections", () => {
  it("toggleSection expands or collapses a section; an inapplicable one is a no-op", () => {
    let s = run(defaultDockState(), [open("files")])
    s = dockReducer(s, { type: "toggleSection", section: "tasks" }, WT)
    expect(s.layout.sections.tasks.open).toBe(true)
    s = dockReducer(s, { type: "toggleSection", section: "tasks", open: false }, WT)
    expect(s.layout.sections.tasks.open).toBe(false)
    expect(dockReducer(s, { type: "toggleSection", section: "tasks", open: false }, WT)).toBe(s)
    expect(dockReducer(s, { type: "toggleSection", section: "terminal" }, {})).toBe(s)
    expect(dockReducer(s, { type: "toggleSection", section: "tasks" }, { hub: true })).toBe(s)
  })

  it("setActive on a section tab expands it", () => {
    const s = dockReducer(run(defaultDockState(), [open("files")]), { type: "setActive", tab: "terminal" }, WT)
    expect(s.layout.sections.terminal.open).toBe(true)
    expect(s.layout.right.activeUpper).toBe("files")
  })

  it("sections take their saved height under the tabs; the tabs fill the rest", () => {
    const s = run(defaultDockState(), [open("tasks"), open("terminal")])
    const fit = fitLayout(1100, 1000, 400, resolveDock(s, WT))
    expect(fit.right!.sections.map((x) => [x.id, x.h])).toEqual([["tasks", 240], ["terminal", 280]])
    expect(fit.right!.upper.h).toBe(1000 - 240 - 280)
    expect(fit.right!.sections[0].zone.y).toBe(480)
    expect(fit.right!.sections[1].zone.y).toBe(720)
  })

  it("a low dock shrinks expanded sections down to 120, then folds the lowest one (not saved)", () => {
    const open2 = [{ id: "tasks" as const, open: true, height: 400 }, { id: "terminal" as const, open: true, height: 400 }]
    const mid = fitSections(600, open2)
    expect(mid.every((x) => x.expanded && x.h >= DOCK_SIZES.sectionMin)).toBe(true)
    expect(mid.reduce((a, x) => a + x.h, 0)).toBeLessThanOrEqual(600 - DOCK_SIZES.upperMin)
    const low = fitSections(420, open2)
    expect(low.map((x) => [x.expanded, x.forcedCollapsed])).toEqual([[true, false], [false, true]])
    expect(low[1].h).toBe(DOCK_SIZES.sectionHeader)
    const collapsed = fitSections(800, [{ id: "tasks", open: false, height: 300 }, { id: "terminal", open: false, height: 300 }])
    expect(collapsed.map((x) => x.h)).toEqual([32, 32])
  })

  it("only resize writes sizes, within the static bounds; reset brings back a default", () => {
    let s = run(defaultDockState(), [{ type: "resize", width: 100, sections: { tasks: 20, terminal: 999 } }])
    expect(s.layout.right.width).toBe(DOCK_SIZES.rightMin)
    expect(s.layout.sections.tasks.height).toBe(DOCK_SIZES.sectionMin)
    expect(s.layout.sections.terminal.height).toBe(999)
    s = dockReducer(s, { type: "resize", width: 5000 }, WT)
    expect(s.layout.right.width).toBe(DOCK_SIZES.rightMax)
    s = run(s, [{ type: "reset", target: "right" }, { type: "reset", target: "terminal" }, { type: "reset", target: "tasks" }])
    expect(s.layout.right.width).toBe(DOCK_SIZES.rightDefault)
    expect(DOCK_SIZES.rightDefault).toBe(480)
    expect(s.layout.sections.terminal.height).toBe(280)
    expect(s.layout.sections.tasks.height).toBe(240)
    // Fitting a low dock never writes the saved height
    const t = run(defaultDockState(), [open("terminal"), { type: "resize", sections: { terminal: 2000 } }])
    fitLayout(1100, 500, 400, resolveDock(t, WT))
    expect(t.layout.sections.terminal.height).toBe(2000)
  })
})

describe("width budget (rule 8)", () => {
  it("clamps the visible width without rewriting the saved one", () => {
    let s = run(defaultDockState(), [open("files"), { type: "resize", width: 900 }])
    const view = resolveDock(s, WT)
    const narrow = fitLayout(942, 800, 400, view)
    expect(narrow.right!.width).toBe(942 - 400)
    expect(s.layout.right.width).toBe(900)
    const wide = fitLayout(1580, 800, 400, view)
    expect(wide.right!.width).toBe(900)
    // Even after fitting, other actions keep the saved width.
    s = run(s, [open("changes"), { type: "toggleDock", dock: "right" }, { type: "toggleDock", dock: "right" }])
    expect(s.layout.right.width).toBe(900)
  })
})

describe("narrow window (section 5)", () => {
  const s = run(defaultDockState(), [open("files"), open("terminal")])
  const view = resolveDock(s, WT)

  it("A: everything fits, the dock only narrows to 320", () => {
    const fit = fitLayout(720, 800, 400, view, { projectsWidth: 240 })
    expect(fit.level).toBe("A")
    expect(fit.right!.width).toBe(320)
    expect(fit.autoCollapseProjects).toBe(false)
  })

  it("B: folds the projects list and lays out for the freed row", () => {
    const fit = fitLayout(600, 800, 400, view, { projectsWidth: 240 })
    expect(fit.level).toBe("B")
    expect(fit.autoCollapseProjects).toBe(true)
    expect(fit.row).toBe(840)
    expect(fit.chat.w).toBeGreaterThanOrEqual(400)
  })

  it("B: the list comes back only with 40 px to spare", () => {
    expect(fitLayout(840 + 30, 800, 400, view, { projectsWidth: 240, projectsAutoCollapsed: true }).level).toBe("B")
    const back = fitLayout(720 + 240 + 40, 800, 400, view, { projectsWidth: 240, projectsAutoCollapsed: true })
    expect(back.level).toBe("A")
    expect(back.autoCollapseProjects).toBe(false)
    expect(back.row).toBe(720 + 40)
  })

  it("B: closing the dock gives the list back", () => {
    const closed = resolveDock(dockReducer(s, { type: "close", dock: "right" }, WT), WT)
    const fit = fitLayout(840, 800, 400, closed, { projectsWidth: 240, projectsAutoCollapsed: true })
    expect(fit.autoCollapseProjects).toBe(false)
    expect(fit.right).toBeNull()
  })

  it("C: the owner's ⌘\\ wins over B; chat and dock take the row in turn", () => {
    const dockSide = resolveDock(dockReducer(s, { type: "setNarrowSide", side: "dock" }, WT), WT)
    const fit = fitLayout(600, 800, 400, dockSide, { projectsWidth: 240, projectsUserExpanded: true })
    expect(fit.level).toBe("C")
    expect(fit.autoCollapseProjects).toBe(false)
    expect(fit.chat.hidden).toBe(true)
    expect(fit.right!.upper.hidden).toBe(false)
    expect(fit.right!.width).toBe(600)
    const chatSide = fitLayout(600, 800, 400, resolveDock(dockReducer(s, { type: "setNarrowSide", side: "chat" }, WT), WT), {
      projectsUserExpanded: true,
    })
    expect(chatSide.chat.hidden).toBe(false)
    expect(chatSide.chat.w).toBe(600)
    expect(chatSide.right!.upper.hidden).toBe(true)
    expect(chatSide.right!.sections.every((x) => x.zone.hidden)).toBe(true)
  })

  it("C: opening a tab or the terminal shows the dock side", () => {
    let c = dockReducer(s, { type: "setNarrowSide", side: "chat" }, WT)
    const ctxC: DockContext = { ...WT, level: "C" }
    expect(isTabShown(c, "files", ctxC)).toBe(false)
    c = dockReducer(c, { type: "toggle", tab: "files" }, ctxC)
    expect(c.narrowSide).toBe("dock")
    expect(c.layout.right.open).toBe(true)
    c = dockReducer(c, { type: "setNarrowSide", side: "chat" }, ctxC)
    expect(isTabShown(c, "terminal", ctxC)).toBe(false)
    c = dockReducer(c, { type: "toggle", tab: "terminal" }, ctxC)
    expect(c.narrowSide).toBe("dock")
    expect(isTabShown(c, "terminal", ctxC)).toBe(true)
  })

  it("split panes raise chatMin, so 3–4 panes go to B or C instead of squeezing panes", () => {
    expect(fitLayout(1100, 800, chatMinFor(3), view, { projectsWidth: 240 }).level).toBe("B")
    expect(fitLayout(1100, 800, chatMinFor(4), view, { projectsWidth: 240 }).level).toBe("C")
  })
})

describe("maximize", () => {
  it("is a layout state: the dock takes the chat's place, the chat stays mounted (hidden)", () => {
    let s = run(defaultDockState(), [open("files"), open("terminal"), { type: "toggleMaximize", dock: "right" }])
    const fit = fitLayout(1100, 800, 400, resolveDock(s, WT))
    expect(fit.right!.upper).toMatchObject({ x: 0, w: 1100, hidden: false })
    expect(fit.chat.hidden).toBe(true)
    expect(visibleZones(fit).map((z) => z.id)).toEqual(["right.upper", "section.tasks", "section.terminal"])
    s = dockReducer(s, { type: "toggleMaximize", dock: "right" }, WT)
    expect(s.maximized).toBeNull()
    s = dockReducer(s, { type: "maximize", dock: null }, WT)
    expect(s.maximized).toBeNull()
  })

  it("maximizing a closed dock opens it; closing a maximized dock returns", () => {
    let s = dockReducer(defaultDockState(), { type: "toggleMaximize", dock: "right" }, WT)
    expect(s.layout.right.open).toBe(true)
    s = dockReducer(s, { type: "close", dock: "right" }, WT)
    expect(s.maximized).toBeNull()
    expect(s.layout.right.open).toBe(false)
  })

  it("the terminal opens inside a maximized dock and keeps it maximized", () => {
    const s = run(defaultDockState(), [{ type: "maximize", dock: "right" }, open("terminal")])
    expect(s.maximized).toBe("right")
    expect(isTabShown(s, "terminal", WT)).toBe(true)
  })

  it("reset without a target restores the default layout", () => {
    const s = run(defaultDockState(), [open("files"), open("terminal"), { type: "resize", width: 700 }, { type: "reset" }])
    expect(s).toEqual(defaultDockState())
  })
})

describe("storage schema", () => {
  it("sanitizes stored layouts", () => {
    const l = sanitizeDockLayout({
      right: { open: true, width: 9999, activeUpper: "nope" },
      sections: { tasks: { open: "yes", height: 10 }, terminal: { open: true, height: 300 }, bogus: { open: true } },
    })
    expect(l.right).toEqual({ open: true, width: 900, activeUpper: "details" })
    expect(l.sections).toEqual({ tasks: { open: false, height: 120 }, terminal: { open: true, height: 300 } })
    expect(sanitizeDockLayout({ right: { activeUpper: "tasks" } }).right.activeUpper).toBe("details")
    expect(sanitizeDockLayout(null)).toEqual(defaultDockLayout())
  })

  it("carries a layout saved before the sections over: the bottom terminal lands in the sidebar section", () => {
    const old = sanitizeDockLayout({
      v: 1,
      right: { open: false, width: 500, lowerRatio: 0.5, lowerCollapsed: false, activeUpper: "files", activeLower: "changes" },
      bottom: { open: true, height: 310 },
      placement: { changes: "lower" },
    })
    expect(old.right).toEqual({ open: true, width: 500, activeUpper: "files" })
    expect(old.sections).toEqual({ tasks: { open: true, height: 240 }, terminal: { open: true, height: 310 } })
    const closedBottom = sanitizeDockLayout({ right: { open: true, lowerCollapsed: true }, bottom: { open: false, height: 200 } })
    expect(closedBottom.sections).toEqual({ tasks: { open: false, height: 240 }, terminal: { open: false, height: 200 } })
    expect(closedBottom.right.open).toBe(true)
  })

  it("a project without its own layout starts from the migrated seed, Hub from the default", () => {
    const seed = { ...defaultDockLayout(), right: { ...defaultDockLayout().right, open: true } }
    const store = sanitizeDockStore({ v: 1, projects: { a: closedLayout() }, seed })
    expect(layoutForProject(store, "a").right.open).toBe(false)
    expect(layoutForProject(store, "b").right.open).toBe(true)
    expect(layoutForProject(store, "hub")).toEqual(defaultDockLayout())
    expect(layoutForProject(sanitizeDockStore(undefined), "b")).toEqual(defaultDockLayout())
  })

  it("adoptSeed gives the seed to the first real project only, then drops it", () => {
    const seed = { ...defaultDockLayout(), right: { ...defaultDockLayout().right, open: true } }
    const store = sanitizeDockStore({ v: 1, projects: { a: closedLayout() }, seed })
    expect(adoptSeed(store, "hub")).toBeNull()
    expect(adoptSeed(store, "none")).toBeNull()
    const adopted = adoptSeed(store, "b")!
    expect(adopted.seed).toBeUndefined()
    expect(layoutForProject(adopted, "b").right.open).toBe(true)
    // A project created later starts from the default
    expect(layoutForProject(adopted, "c")).toEqual(defaultDockLayout())
    expect(adoptSeed(adopted, "c")).toBeNull()
    // A project with its own layout keeps it; the seed is dropped anyway
    const own = adoptSeed(store, "a")!
    expect(own.seed).toBeUndefined()
    expect(own.projects.a.right.open).toBe(false)
  })
})

describe("terminal without a working copy", () => {
  it("is not applicable: ⌘J changes nothing and the section is not there", () => {
    const noWt: DockContext = {}
    expect(containerTabs("section.terminal", noWt)).toEqual([])
    const s = defaultDockState()
    expect(dockReducer(s, { type: "toggle", tab: "terminal" }, noWt)).toBe(s)
    const opened = dockReducer(s, { type: "toggle", tab: "terminal" }, WT)
    expect(resolveDock(opened, noWt).right.sections.map((x) => x.id)).toEqual(["tasks"])
  })
})

describe("content per chat", () => {
  it("keeps at most 200 chats, most recent first", () => {
    let store = emptyDockChatStore()
    for (let i = 0; i < 205; i++) store = updateChatContent(store, `c${i}`, () => ({ preview: { url: `u${i}` } }))
    expect(store.order).toHaveLength(200)
    expect(store.order[0]).toBe("c204")
    expect(store.chats.c0).toBeUndefined()
    store = updateChatContent(store, "c10", (c) => c)
    expect(store.order[0]).toBe("c10")
  })

  it("a file opened from the diff keeps «← Изменения» to the same selection; history steps ‹ ›", () => {
    let c = applyReveal({}, { kind: "change", path: "a.ts" })
    expect(c.changes).toMatchObject({ selectedFile: "a.ts", segment: "changes" })
    c = applyReveal(c, { kind: "file", path: "a.ts", fromChanges: true })
    expect(c.files).toMatchObject({ openFile: "a.ts", backToChanges: "a.ts", history: ["a.ts"], historyIndex: 0 })
    expect(c.changes?.selectedFile).toBe("a.ts") // the diff selection is untouched
    c = applyReveal(c, { kind: "file", path: "b.ts" })
    expect(c.files?.history).toEqual(["a.ts", "b.ts"])
    c = stepFilesHistory(c, -1)
    expect(c.files?.openFile).toBe("a.ts")
    c = applyReveal(c, { kind: "file", path: "c.ts" })
    expect(c.files?.history).toEqual(["a.ts", "c.ts"])
    expect(applyReveal({}, { kind: "task", taskId: "t1" }).tasks?.selectedTaskId).toBe("t1")
  })
})

describe("Hub link context (rule 16, level C)", () => {
  it("takes the level the Hub row measured, only from the Hub's own scope", () => {
    expect(hubDockContext({ projectKey: HUB_DOCK_KEY, ctx: { hub: true, level: "C" } })).toEqual({ hub: true, level: "C" })
    expect(hubDockContext({ projectKey: HUB_DOCK_KEY, ctx: { hub: true } })).toEqual({ hub: true })
    expect(hubDockContext({ projectKey: "p1", ctx: { hasWorktree: true, level: "C" } })).toEqual({ hub: true })
  })

  it("on the chat side of level C «Фоновые» is not shown and the link brings the dock back instead of closing it", () => {
    const ctx = hubDockContext({ projectKey: HUB_DOCK_KEY, ctx: { hub: true, level: "C" } })
    let s = run(defaultDockState(), [open("tasks"), { type: "setNarrowSide", side: "chat" }], ctx)
    expect(isTabShown(s, "tasks", ctx)).toBe(false)
    s = dockReducer(s, { type: "toggle", tab: "tasks" }, ctx)
    expect(s.layout.right.open).toBe(true)
    expect(s.narrowSide).toBe("dock")
    expect(isTabShown(s, "tasks", ctx)).toBe(true)
  })
})
