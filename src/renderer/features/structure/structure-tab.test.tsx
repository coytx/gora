// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { item as fixtureItem, sampleUnits, sampleView, unitsView } from "./structure-fixtures"

const h = vi.hoisted(() => ({
  view: null as unknown,
  refresh: vi.fn(async () => ({ ok: true })),
  approve: vi.fn(async () => ({ approvedRev: 2, approvedAt: 1, approvedCount: 2 })),
  requestDraft: vi.fn(async () => ({ chatId: "main", subChatId: "sub" })),
  setMode: vi.fn(async () => ({ enabled: true })),
  resetGroups: vi.fn(async () => ({ ok: true })),
  send: vi.fn(async (_chatId: string, _message: string) => true),
  invalidate: vi.fn(),
  jobStart: vi.fn(async (request: { kind: string; title: string; prompt: string }): Promise<{ ok: true; runId: string; chatId: string; kind: string; already: boolean } | { ok: false; reason: string; message: string }> => ({ ok: true, runId: "run-1", chatId: "main", kind: request.kind, already: false })),
  openHelper: vi.fn(),
  problem: null as string | null,
  hookTarget: null as unknown,
  onFinished: undefined as undefined | ((run: unknown) => void),
  hidden: [] as { id: string; hidden: boolean }[],
  processQueries: [] as unknown[],
  gaps: { gaps: [] as unknown[], open: 0 },
  branches: null as unknown,
  unapprove: vi.fn(async () => ({ wasApproved: true })),
  planBuild: vi.fn(async () => ({ created: 2, existing: 0, failed: 0, tasks: [] })),
  planPreview: null as unknown,
  getInputs: [] as unknown[],
  design: undefined as unknown,
}))

vi.mock("../../lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ structure: { invalidate: h.invalidate, get: { invalidate: h.invalidate } }, projectBranches: { invalidate: h.invalidate } }),
    preview: { project: { useQuery: () => ({ data: { projectId: "p1" }, isLoading: false }) } },
    design: { get: { useQuery: () => ({ data: h.design, isLoading: false }) }, links: { useQuery: () => ({ data: undefined, isLoading: true, isError: false }) } },
    projectBranches: {
      list: { useQuery: () => ({ data: h.branches }) },
      compare: { useQuery: () => ({ data: undefined, refetch: vi.fn() }) },
      mergePreview: { useQuery: () => ({ data: undefined }) },
      merge: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      remove: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      setMeta: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      create: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
    },
    structure: {
      processes: { useQuery: (input: unknown, opts: unknown) => { h.processQueries.push({ input, opts }); return { data: h.hidden } } },
      get: { useQuery: (input: unknown) => { h.getInputs.push(input); return { data: h.view, isLoading: false } } },
      unapprove: { useMutation: () => ({ mutateAsync: h.unapprove, isPending: false }) },
      planBuild: { useMutation: () => ({ mutateAsync: h.planBuild, isPending: false }) },
      planBuildPreview: { useQuery: () => ({ data: h.planPreview, isError: false }) },
      scannerGaps: { useQuery: () => ({ data: h.gaps, isLoading: false }) },
      refresh: { useMutation: () => ({ mutateAsync: h.refresh, isPending: false }) },
      approve: { useMutation: () => ({ mutateAsync: h.approve, isPending: false }) },
      requestDraft: { useMutation: () => ({ mutateAsync: h.requestDraft, isPending: false }) },
      setMode: { useMutation: () => ({ mutateAsync: h.setMode, isPending: false }) },
      resetGroups: { useMutation: () => ({ mutateAsync: h.resetGroups, isPending: false }) },
    },
  },
}))
vi.mock("../results/use-result-actions", () => ({ sendMessageToChat: h.send }))
vi.mock("../service-jobs/use-service-jobs", async () => {
  const React = await import("react")
  return {
    // A stateful stand-in for the hook: a started job shows as running, a refusal keeps the button
    useServiceJobs: (target: unknown, options: { onFinished?: (run: unknown) => void } = {}) => {
      h.hookTarget = target
      h.onFinished = options.onFinished
      const [running, setRunning] = React.useState<Record<string, string>>({})
      const test = (m: string | ((k: string) => boolean)) => (typeof m === "string" ? (k: string) => k === m : m)
      return {
        start: async (request: { kind: string; title: string; prompt: string }) => {
          const result = await h.jobStart(request as never)
          if (result.ok) setRunning((prev) => ({ ...prev, [request.kind]: result.runId }))
          return result
        },
        running: (m: string | ((k: string) => boolean)) => {
          const kind = Object.keys(running).find(test(m))
          return kind ? { runId: running[kind], serviceJobKind: kind } : null
        },
        problem: () => h.problem,
        open: h.openHelper,
      }
    },
  }
})
const unitKeys = (units?: { key: string }[]) => (units ? units.map((u) => u.key).join(",") : "none")
vi.mock("./structure-map", () => ({ StructureMap: (p: { units?: { key: string }[]; items: unknown[] }) => <div data-testid="map-stub" data-units={unitKeys(p.units)} data-items={p.items.length} /> }))
vi.mock("./structure-data", () => ({ StructureData: (p: { units?: { key: string }[] }) => <div data-testid="data-stub" data-units={unitKeys(p.units)} /> }))
vi.mock("./structure-processes", () => ({ StructureProcesses: (p: { headerSlot?: (n: unknown) => void; endpointScope?: ReadonlySet<string> | null }) => <div data-testid="processes-stub" data-has-slot={String(typeof p.headerSlot === "function")} data-scope={p.endpointScope ? [...p.endpointScope].join("|") : "none"} /> }))
vi.mock("./structure-gaps", () => ({ StructureGaps: (p: { projectId: string; onClose: () => void }) => <button data-testid="gaps-stub" data-project={p.projectId} onClick={p.onClose} /> }))
vi.mock("./structure-flow-panel", () => ({ FlowPanel: (p: { item: unknown; onDescribeSteps?: (item: unknown) => Promise<void> }) => <button data-testid="flow-stub" onClick={() => void p.onDescribeSteps?.(p.item)} /> }))

import { StructureTab } from "./structure-tab"
import type { StructureView } from "../../../shared/structure"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
async function mount() {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root!.render(<StructureTab chatId="c1" />))
}
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
/** The numbers of the header as their tooltips say them («2 действия»): the view tabs first, then the parts count of a project with several services. */
const counts = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="structure-header"] [data-count]')).map((c) => `${c.getAttribute("aria-label")}`.split(" · ").at(-1)).join(" · ")
const cards = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="structure-card"]')).map((c) => c.dataset.key)
const click = async (el: Element | null) => {
  expect(el).not.toBeNull()
  await act(async () => void (el as HTMLElement).click())
}

const MODE_KEY = "gora:structure:view2:p1"
const OLD_MODE_KEY = "gora:structure:view:p1"
beforeEach(() => {
  window.localStorage.clear()
  h.hidden = []
  h.gaps = { gaps: [], open: 0 }
  h.processQueries = []
  h.branches = null
  h.planPreview = null
  h.getInputs = []
  h.unapprove.mockClear()
  h.planBuild.mockClear()
  h.view = sampleView()
  for (const fn of [h.refresh, h.approve, h.requestDraft, h.setMode, h.resetGroups, h.send, h.invalidate, h.jobStart, h.openHelper]) fn.mockClear()
  h.problem = null
  h.onFinished = undefined
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

const remount = async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
  await mount()
}
const toMode = async (mode: string) => {
  // the list of branches is not a tab: it is reached from the branch picker
  if (mode === "branches") {
    await click(q("structure-branch-switch"))
    await click(q("structure-branch-manage"))
    return
  }
  // the views are tabs of the strip, or rows of the panel beside the content where the tab is wide enough for it
  await click(document.querySelector(`[data-testid="structure-view-tabs"] [data-value="${mode}"], [data-testid="structure-view-list"] [data-value="${mode}"]`))
}
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const set = Object.getOwnPropertyDescriptor(proto, "value")!.set!
  await act(async () => {
    set.call(el, value)
    el.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
const noCode = { hasSnapshot: false, extractedAt: null, stale: false, stacks: [], exact: false, truncated: false, warnings: [] }
const noPlan = { exists: false, rev: 0, approvedRev: null, approvedAt: null, pendingCount: 0 }

describe("StructureTab: the map is home", () => {
  it("opens on the map when nothing was saved; the views are icon-and-number tabs, the active one says its word", async () => {
    await mount()
    expect(q("map-stub")).not.toBeNull()
    expect(q("structure-tab")!.dataset.mode).toBe("map")
    const tabs = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="structure-view-tabs"] [role="tab"]'))
    expect(tabs.map((r) => r.dataset.value)).toEqual(["map", "data", "processes", "list"])
    // the number of each tab is what the view holds; the tooltip names the view and says what is counted
    expect(tabs.map((r) => r.getAttribute("aria-label"))).toEqual(["Карта · 1 часть", "Данные · 2 таблицы", "Процессы · 0 процессов", "Список · 2 действия"])
    expect(tabs.map((r) => r.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false"])
    // only the active tab shows its word beside the number
    expect(tabs.map((r) => r.textContent)).toEqual(["Карта1", "2", "0", "2"])
    await toMode("list")
    const after = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="structure-view-tabs"] [role="tab"]'))
    expect(after.map((r) => r.textContent)).toEqual(["1", "2", "0", "Список2"])
    // no separate text switch and no «Ветки» tab
    expect(document.querySelector('[data-testid="structure-toolbar"] [role="radio"]')).toBeNull()
    expect(document.querySelector('[data-testid="structure-toolbar"] [data-value="branches"]')).toBeNull()
  })

  it("the tabs count what the views hold: services (or parts), tables, processes, actions", async () => {
    h.view = unitsView()
    h.hidden = [{ id: "a", hidden: false }, { id: "b", hidden: false }, { id: "c", hidden: true }]
    await mount()
    expect(counts()).toBe("4 сервиса · 4 таблицы · 2 процесса · 5 действий")
    // the parts count is not a fifth tab: it is the heading of the «…» menu
    expect(q("structure-count-parts")).toBeNull()
    await click(q("structure-parts-menu-button"))
    expect(q("structure-count-parts")!.textContent).toBe("Части · 4")
    expect(q("structure-count-parts")!.dataset.count).toBe("4")
    expect(q("structure-parts-menu-button")!.getAttribute("aria-label")).toBe("Части · 4 · Части: разложить заново или вернуть как было")
    const tab = (v: string) => document.querySelector<HTMLElement>(`[data-testid="structure-toolbar"] [data-value="${v}"]`)!
    expect(tab("map").dataset.testid).toBe("structure-count-services")
    expect(tab("data").dataset.testid).toBe("structure-count-tables")
    expect(tab("processes").dataset.testid).toBe("structure-count-processes")
    expect(tab("list").dataset.testid).toBe("structure-count-actions")
  })

  it("arrow keys move between the tabs", async () => {
    await mount()
    const list = q("structure-view-tabs")!
    await act(async () => void list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })))
    expect(q("structure-tab")!.dataset.mode).toBe("data")
    await act(async () => void list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })))
    expect(q("structure-tab")!.dataset.mode).toBe("map")
  })

  it("a project with tables and no actions opens on the data view", async () => {
    h.view = sampleView({ items: [fixtureItem("table:orders", { name: "orders", status: "live" }), fixtureItem("table:users", { name: "users", status: "live" })] })
    await mount()
    expect(q("data-stub")).not.toBeNull()
    expect(q("structure-tab")!.dataset.mode).toBe("data")
  })

  it("remembers the picked tab per project; the list of branches is a place and is never remembered", async () => {
    await mount()
    await toMode("data")
    expect(q("data-stub")).not.toBeNull()
    expect(window.localStorage.getItem(MODE_KEY)).toBe("data")
    await remount()
    expect(q("data-stub")).not.toBeNull()
    await toMode("list")
    await remount()
    expect(q("structure-list")).not.toBeNull()
    await toMode("processes")
    await remount()
    expect(q("processes-stub")).not.toBeNull()
  })

  it("migrates the old pick: a saved map or data view is kept, a stale list or processes pick opens on the map", async () => {
    window.localStorage.setItem(OLD_MODE_KEY, "data")
    await mount()
    expect(q("data-stub")).not.toBeNull()
    for (const stale of ["processes", "list", "branches"]) {
      window.localStorage.clear()
      window.localStorage.setItem(OLD_MODE_KEY, stale)
      await remount()
      expect(q("map-stub")).not.toBeNull()
    }
  })

  it("the secondary views are one click away", async () => {
    await mount()
    await toMode("processes")
    expect(q("processes-stub")).not.toBeNull()
    expect(q("processes-stub")!.dataset.hasSlot).toBe("true")
    await toMode("list")
    expect(q("structure-list")).not.toBeNull()
    expect(cards()).toHaveLength(5)
    expect(document.querySelectorAll('[data-testid="structure-group"]')).toHaveLength(3)
    expect(cards().some((k) => k!.startsWith("link:"))).toBe(false)
  })
})

describe("StructureTab: header and detail layout", () => {
  const widthOf = (width: number) => vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => ({ width, height: 600, top: 0, left: 0, right: width, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }))
  afterEach(() => vi.restoreAllMocks())

  it("the right group wraps instead of overflowing: it is not a flex-1 box and sits at the end of the line", async () => {
    await mount()
    const actions = q("structure-header-actions")!
    expect(actions.className).toMatch(/\bflex-wrap\b/)
    expect(actions.className).toMatch(/\bml-auto\b/)
    expect(actions.className).toMatch(/\bmin-w-0\b/)
    expect(actions.className).not.toMatch(/\bflex-1\b/)
    // the header itself wraps; the counts never truncate
    expect(q("structure-header")!.className).toMatch(/\bflex-wrap\b/)
    expect(q("structure-toolbar")!.className).not.toMatch(/truncate/)
    for (const chip of Array.from(document.querySelectorAll('[data-testid="structure-toolbar"] [data-count]'))) {
      expect(chip.className).toMatch(/flex-shrink-0/)
      expect(chip.getAttribute("aria-label")).toBeTruthy()
    }
  })

  it("the «read from code» line sits in the footer under the canvas, at any width, with the reread icon beside it", async () => {
    for (const width of [500, 900]) {
      widthOf(width)
      await mount()
      expect(q("structure-footer")!.contains(q("structure-read-at"))).toBe(true)
      expect(q("structure-footer")!.contains(q("structure-refresh"))).toBe(true)
      expect(q("structure-header")!.contains(q("structure-read-at"))).toBe(false)
      expect(q("structure-read-at")!.textContent).toMatch(/^Код прочитан /)
      await act(async () => root?.unmount())
      root = null
      document.body.innerHTML = ""
    }
  })

  it("below 480 px the parts menu moves into the info panel and the parts strip joins the header row", async () => {
    h.view = unitsView()
    widthOf(380)
    await mount()
    expect(q("structure-parts-menu-button")).toBeNull()
    expect(q("structure-header")!.contains(q("structure-info"))).toBe(true)
    await click(q("structure-info"))
    expect(q("structure-info-parts")!.textContent).toContain("Части · 4")
    expect(q("structure-info-parts")!.querySelector('[data-testid="structure-parts-regroup"]')).not.toBeNull()
  })

  it("the detail card is a flex column whose aside fills it and scrolls, also when stacked", async () => {
    for (const width of [500, 1000]) {
      widthOf(width)
      await mount()
      await toMode("list")
      await click(document.querySelector('[data-testid="structure-card"]'))
      const wrap = q("structure-detail-wrap")!
      expect(wrap.className).toMatch(/\bflex\b/)
      expect(wrap.className).toMatch(/\bflex-col\b/)
      expect(wrap.className).toMatch(/\bmin-h-/)
      expect(wrap.className).toMatch(width < 760 ? /max-h-\[50%\]/ : /w-\[320px\]/)
      const aside = q("structure-detail")!
      expect(aside.parentElement).toBe(wrap)
      expect(aside.className).toMatch(/\bflex-1\b/)
      expect(aside.className).toMatch(/\bmin-h-0\b/)
      expect(aside.className).toMatch(/overflow-y-auto/)
      await act(async () => root?.unmount())
      root = null
      document.body.innerHTML = ""
    }
  })
})

describe("StructureTab: branches", () => {
  const b = (id: string, over: Record<string, unknown> = {}) => ({
    id, repo: "", dir: `/p/${id}`, relDir: id === "main" ? "code" : id, branch: id === "main" ? "beta" : id, head: "abc", detached: false, isPrimary: id === "main", role: id === "main" ? "main" : "feature",
    label: null, purpose: null, owner: null, applied: false, ahead: id === "main" ? null : 2, behind: id === "main" ? null : 0, dirty: false, changedFiles: 1, lastCommitAt: 1, snapshotAt: null, ...over,
  })
  const withBranches = () => { h.branches = { hasRepo: true, repoRoot: "/p/code", mainBranch: "beta", branches: [b("main"), b("design", { label: "дизайн" })] } }
  const lastGetInput = () => h.getInputs.at(-1) as Record<string, unknown>

  it("a project with no checkout has no picker, and asks for the main views as before; one checkout has the picker and, in it, the list of branches (never a tab)", async () => {
    await mount()
    expect(q("structure-branch-switch")).toBeNull()
    expect(lastGetInput()).toEqual({ projectId: "p1" })
    h.branches = { hasRepo: true, repoRoot: "/p", mainBranch: "beta", branches: [b("main")] }
    await remount()
    expect(q("structure-branch-switch")).not.toBeNull()
    expect(document.querySelector('[data-testid="structure-toolbar"] [data-value="branches"]')).toBeNull()
    await toMode("branches")
    expect(q("structure-tab")!.dataset.mode).toBe("branches")
    expect(q("structure-branch-switch")!.dataset.active).toBe("true")
  })

  it("the picker is in the header; picking a branch makes every view read that branch, and the pick is remembered", async () => {
    withBranches()
    await mount()
    expect(q("structure-header")!.contains(q("structure-branch-switch"))).toBe(true)
    await click(q("structure-branch-switch"))
    await click(document.querySelector('[data-testid="structure-branch-option"][data-branch="design"]'))
    expect(lastGetInput()).toEqual({ projectId: "p1", branch: "design" })
    expect(q("structure-tab")!.dataset.branch).toBe("design")
    expect(q("structure-branch-switch")!.textContent).toContain("дизайн")
    expect(window.localStorage.getItem("gora:structure:branch:p1")).toBe("design")
    await remount()
    expect(q("structure-tab")!.dataset.branch).toBe("design")
  })

  it("a remembered branch that is gone from the list shows main", async () => {
    window.localStorage.setItem("gora:structure:branch:p1", "removed")
    withBranches()
    await mount()
    expect(q("structure-tab")!.dataset.branch).toBe("main")
    expect(lastGetInput()).toEqual({ projectId: "p1" })
  })

  it("a branch nobody read yet is read once by itself, in its own folder's scan, and says so while there is nothing to show", async () => {
    withBranches()
    window.localStorage.setItem("gora:structure:branch:p1", "design")
    h.view = sampleView({ items: [], code: { hasSnapshot: false, extractedAt: null, stale: true, stacks: [], exact: false, truncated: false, warnings: [] } })
    await mount()
    expect(h.refresh).toHaveBeenCalledWith({ projectId: "p1", branch: "design" })
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(q("structure-branch-unread")).not.toBeNull()
    expect(q("structure-draft")).toBeNull()
    await click(q("structure-branch-read"))
    expect(h.refresh).toHaveBeenLastCalledWith({ projectId: "p1", branch: "design" })
  })

  it("the «Ветки» view lists the branches; «Открыть» picks one and goes to the map", async () => {
    withBranches()
    await mount()
    await toMode("branches")
    expect(q("structure-branches")).not.toBeNull()
    expect(document.querySelectorAll('[data-testid="branch-card"]')).toHaveLength(2)
    expect(q("structure-footer")).toBeNull()
    await click(document.querySelector('[data-testid="branch-card"][data-branch="design"] [data-testid="branch-open"]'))
    expect(q("structure-tab")!.dataset.branch).toBe("design")
    expect(q("structure-tab")!.dataset.mode).toBe("map")
  })

  it("the picker's «Ветки» button opens the list view", async () => {
    withBranches()
    await mount()
    await click(q("structure-branch-switch"))
    await click(q("structure-branch-manage"))
    expect(q("structure-tab")!.dataset.mode).toBe("branches")
  })

  it("«Поручить агенту» in the list sends the branch context to the project chat", async () => {
    withBranches()
    await mount()
    await toMode("branches")
    await click(document.querySelector('[data-testid="branch-card"][data-branch="design"] [data-testid="branch-assign"]'))
    await type(q("branch-assign-text") as HTMLTextAreaElement, "Поправь шапку")
    await click(q("branch-assign-send"))
    expect(h.send).toHaveBeenCalledTimes(1)
    const [chatId, message] = h.send.mock.calls[0]!
    expect(chatId).toBe("c1")
    expect(message).toContain("«дизайн»")
    expect(message).toContain("Поправь шапку")
  })
})

describe("StructureTab: plan marks on the cards", () => {
  it("a planned card that is not in code says whether it is approved; the plan's header pill stays quiet", async () => {
    h.view = sampleView({ items: sampleView().items.map((i) => (i.key === "endpoint:GET /orders" ? { ...i, planState: "approved" as const } : i)) })
    await mount()
    await toMode("list")
    const mark = document.querySelector<HTMLElement>('[data-testid="card-plan-state"]')
    expect(mark!.dataset.state).toBe("approved")
    expect(mark!.textContent).toBe("утверждено, не в коде")
    expect(document.querySelectorAll('[data-testid="card-plan-state"]')).toHaveLength(1)
  })
})

describe("StructureTab: the header", () => {
  it("says the backend in one sentence and when the code was read", async () => {
    await mount()
    expect(counts()).toBe("1 часть · 2 таблицы · 0 процессов · 2 действия")
    expect(q("structure-view-tabs")!.textContent).toBe("Карта1202")
    expect(q("structure-read-at")!.textContent).toMatch(/^Код прочитан /)
    // the rail of sections, then the content: one strip (views, actions, search), body, footer, in that order, and no «⋯» menu of everything
    expect(Array.from(q("structure-tab")!.children).map((c) => (c as HTMLElement).dataset.testid ?? "")).toEqual(["structure-rail", "structure-main"])
    const order = Array.from(q("structure-main")!.children).map((c) => (c as HTMLElement).dataset.testid ?? "")
    expect(order[0]).toBe("structure-header")
    expect(order[order.length - 1]).toBe("structure-footer")
    expect(q("structure-header")!.querySelector('[data-testid="structure-toolbar"]')).not.toBeNull()
    expect(q("structure-tab")!.querySelectorAll('[data-testid="structure-toolbar"]')).toHaveLength(1)
    expect(q("structure-menu-button")).toBeNull()
    expect(q("structure-filters")).toBeNull()
  })

  it("counts the parts the AI made when there are some, and the services of a project that has several", async () => {
    h.view = sampleView({ aiGroups: { groups: 14, setAt: 1, rev: 1, units: [] } })
    await mount()
    expect(counts()).toBe("14 частей · 2 таблицы · 0 процессов · 2 действия")
    h.view = unitsView()
    await remount()
    expect(counts()).toBe("4 сервиса · 4 таблицы · 0 процессов · 5 действий")
  })

  it("shows only deviations, each with its reason; nothing is said about what simply works", async () => {
    await mount()
    const chips = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="structure-deviation-filter"]'))
    // «в плане, ещё не в коде» is not repeated in the header: the plan popover carries that number
    expect(chips.map((c) => c.dataset.deviation)).toEqual(["diverged", "changing"])
    expect(chips.map((c) => c.textContent)).toEqual(["не сходится с планом1", "агент меняет сейчас1"])
    await toMode("list")
    expect(q("structure-tab")!.textContent).not.toMatch(/Работает|Найдено в коде|Черновик|Расходится|вероятно|требу|авто/i)
    // the working card and the one found in code carry no mark at all
    expect(document.querySelector<HTMLElement>('[data-key="endpoint:POST /orders"]')!.dataset.deviation).toBe("none")
    expect(document.querySelector('[data-key="service:payments"]')!.querySelector('[data-testid="structure-deviation-chip"]')).toBeNull()
    expect(document.querySelector('[data-key="table:users"]')!.textContent).toContain("не сходится с планом")
  })

  it("a deviation chip lists exactly those cards; a second click shows everything again", async () => {
    await mount()
    await click(document.querySelector('[data-testid="structure-deviation-filter"][data-deviation="diverged"]'))
    expect(q("structure-tab")!.dataset.mode).toBe("list")
    expect(cards()).toEqual(["table:users"])
    await click(document.querySelector('[data-testid="structure-deviation-filter"][data-deviation="diverged"]'))
    expect(cards()).toHaveLength(5)
  })

  it("no deviation chips when everything works", async () => {
    h.view = unitsView()
    await mount()
    expect(q("structure-deviation-filter")).toBeNull()
  })

  it("the search is an icon that opens a short field; typing narrows the views and the cross clears it", async () => {
    await mount()
    expect(q("structure-search")).toBeNull()
    await click(q("structure-search-open"))
    const input = q("structure-search") as HTMLInputElement
    expect(input).not.toBeNull()
    expect(input.placeholder).toBe("Найти действие, таблицу или часть")
    await toMode("list")
    await type(input, "users")
    expect(cards()).toEqual(["table:users"])
    await click(q("structure-search-clear"))
    expect(cards()).toHaveLength(5)
    // empty and blurred: it folds back into the icon
    await act(async () => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })) })
    expect(q("structure-search-open")).not.toBeNull()
    await click(q("structure-search-open"))
    await type(q("structure-search") as HTMLInputElement, "zzz")
    expect(q("structure-filtered-empty")!.textContent).toContain("Ничего не найдено")
    await click(q("structure-reset"))
    expect(cards()).toHaveLength(5)
  })

  it("stale status and kind filters saved by the old menu hide nothing", async () => {
    window.localStorage.setItem("gora:structure:filters:p1", JSON.stringify({ ownerStatuses: ["ok"], kinds: { endpoint: false, table: true, service: true, queue: true }, search: "" }))
    await mount()
    await toMode("list")
    expect(cards()).toHaveLength(5)
  })

  it("the plan is a quiet pill that explains itself; approving happens inside it, without a dialog", async () => {
    await mount()
    const pill = q("structure-plan")!
    expect(pill.textContent).toBe("")
    expect(pill.getAttribute("aria-label")).toContain("2")
    expect(pill.className).not.toMatch(/bg-primary/)
    expect(q("structure-approve")).toBeNull()
    await click(pill)
    const popover = q("structure-plan-popover")!.textContent!
    expect(popover).toMatch(/Код не меняется/)
    expect(popover).toMatch(/Отменить можно в любой момент/)
    expect(popover).toMatch(/в коде 1 · не построено/)
    expect(q("structure-approve")!.textContent).toBe("Утвердить план")
    await click(q("structure-approve"))
    expect(h.approve).toHaveBeenCalledWith({ projectId: "p1" })
    expect(h.invalidate).toHaveBeenCalled()
  })

  it("an approved plan shows «план утверждён», offers to take the approval back and nothing to approve", async () => {
    h.view = sampleView({ plan: { exists: true, rev: 2, approvedRev: 2, approvedAt: 1, pendingCount: 0 } })
    await mount()
    expect(q("structure-plan")!.textContent).toBe("")
    expect(q("structure-plan")!.getAttribute("aria-label")).toBe("План утверждён")
    expect(q("structure-plan")!.className).toMatch(/text-primary/)
    await click(q("structure-plan"))
    expect(q("structure-approve")).toBeNull()
    expect(q("plan-nothing-to-approve")).not.toBeNull()
    await click(q("structure-unapprove"))
    expect(h.unapprove).toHaveBeenCalledWith({ projectId: "p1" })
  })

  it("no plan, no pill", async () => {
    h.view = sampleView({ plan: { exists: false, rev: 0, approvedRev: null, approvedAt: null, pendingCount: 0 } })
    await mount()
    expect(q("structure-plan")).toBeNull()
  })

  it("«построить недостающее» is separate: it needs the approval, shows a preview first and creates nothing until confirmed", async () => {
    await mount()
    await click(q("structure-plan"))
    // the sample plan was approved at rev 1 but its only missing card (rev 2) is still just proposed: nothing to build yet
    expect(q("plan-build-open")!.hasAttribute("disabled")).toBe(true)
    // never «(0)» while cards are missing: the count is of what is not built yet, the button waits for the approval
    expect(q("plan-build-open")!.textContent).not.toContain("(0)")
    expect(q("plan-build-needs-approval")).not.toBeNull()
    await act(async () => root?.unmount())
    root = null
    document.body.innerHTML = ""
    const approvedItems = sampleView().items.map((i) => (i.planned ? { ...i, planState: "approved" as const } : i))
    h.view = sampleView({ items: approvedItems, plan: { exists: true, rev: 2, approvedRev: 2, approvedAt: 1, pendingCount: 0 } })
    h.planPreview = { missing: 3, deferred: 0, approvedRev: 2, branch: { id: "main", name: "beta", label: null }, groups: [{ id: "orders", unit: null, part: "orders", label: "Заказы", count: 3, endpoints: 2, tables: 1, other: 0, sample: ["GET /orders"] }] }
    await mount()
    await click(q("structure-plan"))
    const open = q("plan-build-open")!
    expect(open.hasAttribute("disabled")).toBe(false)
    expect(open.textContent).toContain("(1)")
    await click(open)
    expect(q("plan-build-group")!.textContent).toContain("Заказы")
    expect(q("plan-build-branch")!.textContent).toContain("beta")
    expect(h.planBuild).not.toHaveBeenCalled()
    await click(q("plan-build-create"))
    expect(h.planBuild).toHaveBeenCalledWith({ projectId: "p1", confirm: true })
  })

  it("reads the code again by itself when the snapshot is stale, and on the small button by the time", async () => {
    await mount()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(q("structure-refresh")!.title).toBe("Прочитать код заново")
    await click(q("structure-refresh"))
    expect(h.refresh).toHaveBeenCalledTimes(1)
    h.refresh.mockClear()
    const view = sampleView()
    h.view = { ...view, code: { ...view.code, stale: true, extractedAt: Date.now() - 5 * 60_000 } } satisfies StructureView
    await remount()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

describe("StructureTab: states", () => {
  it("off: one line about what you get and a real button «Включить схему»; the server is asked for nothing", async () => {
    h.view = sampleView({ enabled: false })
    await mount()
    expect(q("structure-disabled")!.textContent).toContain("из чего состоит бэкенд")
    expect((h.processQueries.at(-1) as { opts: { enabled: boolean } }).opts.enabled).toBe(false)
    const button = q("structure-enable")!
    expect(button.tagName).toBe("BUTTON")
    expect(button.textContent).toBe("Включить схему")
    await click(button)
    expect(h.setMode).toHaveBeenCalledWith({ projectId: "p1", enabled: true })
  })

  it("empty: says so plainly, offers one plan sketch and then a progress line", async () => {
    h.view = sampleView({ items: [], plan: noPlan, code: noCode })
    await mount()
    expect(q("structure-empty")!.textContent).toContain("Бэкенда в коде пока нет")
    expect(q("structure-draft")!.textContent).toBe("Набросать план (ИИ, ~1 мин)")
    await click(q("structure-draft"))
    expect(h.requestDraft).toHaveBeenCalledWith({ projectId: "p1" })
    // a background job, not a message in the main chat
    expect(h.send).not.toHaveBeenCalled()
    expect(h.jobStart).toHaveBeenCalledTimes(1)
    expect(h.jobStart.mock.calls[0]![0]).toMatchObject({ kind: "structure.draft", title: "Набросок схемы" })
    expect(String((h.jobStart.mock.calls[0]![0] as { prompt: string }).prompt)).toContain("propose_plan")
    expect(h.hookTarget).toEqual({ projectId: "p1" })
    expect(q("structure-waiting")!.textContent).toContain("Агент составляет план")
    expect(q("structure-draft")).toBeNull()
    // the running state has a way to open the helper
    await click(q("structure-job-open"))
    expect(h.openHelper).toHaveBeenCalledWith("run-1")
  })

  it("a refused job shows its reason in one line, offers the button again and never falls back to a chat message", async () => {
    h.view = sampleView({ items: [], plan: noPlan, code: noCode })
    h.jobStart.mockResolvedValueOnce({ ok: false, reason: "plan-mode", message: "Чат в режиме плана: фоновые задачи в нём не запускаются." })
    h.problem = "Чат в режиме плана: фоновые задачи в нём не запускаются."
    await mount()
    await click(q("structure-draft"))
    expect(q("structure-job-problem")!.textContent).toContain("режиме плана")
    expect(q("structure-draft")).not.toBeNull()
    expect(h.send).not.toHaveBeenCalled()
  })

  it("a failed job shows its one-line reason and no toast", async () => {
    h.problem = "Kimi: лимит исчерпан"
    await mount()
    expect(q("structure-job-problem")!.textContent).toBe("Kimi: лимит исчерпан")
  })

  it("a finished structure job refreshes the whole tab at once; other jobs do not", async () => {
    await mount()
    await act(async () => h.onFinished?.({ serviceJobKind: "other.thing" }))
    expect(h.invalidate).not.toHaveBeenCalled()
    await act(async () => h.onFinished?.({ serviceJobKind: "structure.groups" }))
    expect(h.invalidate).toHaveBeenCalledTimes(1)
  })

  it("asks to describe the existing backend (report_code_items, not propose_plan) when the server says code already exists", async () => {
    h.requestDraft.mockResolvedValueOnce({ chatId: "main", subChatId: "sub", mode: "describe" } as never)
    h.view = sampleView({ items: [], plan: noPlan, code: { ...noCode, hasSnapshot: true, extractedAt: 1 } })
    await mount()
    await click(q("structure-draft"))
    const text = String((h.jobStart.mock.calls[0]![0] as { prompt: string }).prompt)
    expect(text).toContain("report_code_items")
    expect(text).not.toContain("BEFORE")
    expect(text).not.toContain("ДО написания")
  })

  it("the legend, the reading notes and the scanner gaps are behind one «i» in the header: no legend line in the footer, no «?»", async () => {
    await mount()
    expect(q("structure-legend")).toBeNull()
    expect(q("structure-legend-more")).toBeNull()
    expect(q("structure-footer")!.querySelector('[data-testid="structure-legend"], [data-testid="structure-warnings"], [data-testid="structure-gaps-signal"]')).toBeNull()
    expect(q("structure-header")!.contains(q("structure-info"))).toBe(true)
    expect(document.querySelectorAll('[data-testid="structure-info"]')).toHaveLength(1)
    await click(q("structure-info"))
    expect(q("structure-legend")!.dataset.view).toBe("map")
    expect(q("structure-info-panel")!.contains(q("structure-legend"))).toBe(true)
    expect(q("structure-legend")!.textContent).toMatch(/плитка — часть или действие.*линия — кто к чему обращается; число — сколько таких связей.*рамка с названием.*пунктир — в плане.*жёлтая точка — не сходится с планом/)
    // the panel slides out from the right
    expect(q("structure-info-panel")!.className).toMatch(/slide-in-from-right/)
    await click(q("structure-info"))
    await toMode("data")
    await click(q("structure-info"))
    expect(q("structure-legend")!.dataset.view).toBe("data")
    expect(q("structure-legend")!.textContent).toMatch(/плитка — таблица.*линия — одна таблица ссылается на другую.*1 и N.*ключ — главное поле/)
    await click(q("structure-info"))
    // the list has no drawing: no legend, and with no notes no icon at all
    await toMode("list")
    expect(q("structure-info")).toBeNull()
  })

  it("reading notes sit in the info panel with their count, only when there are some", async () => {
    await mount()
    expect(q("structure-warnings-list")).toBeNull()
    const view = sampleView()
    h.view = { ...view, code: { ...view.code, warnings: ["unmounted router"] } }
    await remount()
    expect(q("structure-footer")!.contains(q("structure-info"))).toBe(false)
    await click(q("structure-info"))
    expect(q("structure-info-panel")!.textContent).toContain("Замечания при чтении кода · 1")
    expect(q("structure-warnings-list")!.textContent).toContain("unmounted router")
    // reading notes alone are not scanner gaps: no dot
    expect(q("structure-info-dot")).toBeNull()
  })

  it("scanner gaps: no entry and no dot when there are none; open ones show a count dot on the «i» and «Чего не видит сканер · N» in its panel, which opens the gaps and closes", async () => {
    await mount()
    expect(q("structure-info-dot")).toBeNull()
    await click(q("structure-info"))
    expect(q("structure-gaps-signal")).toBeNull()
    await click(q("structure-info"))
    h.gaps = { gaps: [], open: 3 }
    await remount()
    expect(q("structure-info-dot")!.textContent).toBe("")
    expect(q("structure-info-dot")!.className).toMatch(/amber/)
    expect(q("structure-info")!.getAttribute("aria-label")).toContain("сканер не видит 3")
    expect(q("structure-info")!.dataset.gaps).toBe("3")
    expect(q("gaps-stub")).toBeNull()
    await click(q("structure-info"))
    expect(q("structure-gaps-signal")!.textContent).toBe("Чего не видит сканер · 3")
    await click(q("structure-gaps-signal"))
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(q("gaps-stub")!.dataset.project).toBe("p1")
    expect(q("map-stub")).toBeNull()
    // the panel closed itself
    expect(q("structure-gaps-signal")).toBeNull()
    await click(q("gaps-stub"))
    expect(q("map-stub")).not.toBeNull()
    expect(q("structure-info-dot")).not.toBeNull()
  })

  it("hidden processes: a quiet line under the processes, only when there are some", async () => {
    await mount()
    await toMode("processes")
    expect(q("structure-hidden-toggle")).toBeNull()
    h.hidden = [{ id: "a", hidden: true }, { id: "b", hidden: false }]
    // the processes tab is remembered: the tab opens on it again
    await remount()
    expect(q("structure-hidden-toggle")!.textContent).toBe("Показать скрытые процессы (1)")
    await click(q("structure-hidden-toggle"))
    expect(q("structure-hidden-toggle")!.getAttribute("aria-pressed")).toBe("true")
  })
})

describe("StructureTab: the detail panel", () => {
  it("opens on select and follows the next selection", async () => {
    await mount()
    await toMode("list")
    await click(document.querySelector('[data-key="table:users"]'))
    expect(q("structure-detail")).not.toBeNull()
    expect(q("detail-title")!.textContent).toBe("users")
    await click(document.querySelector('[data-key="table:orders"]'))
    expect(q("detail-title")!.textContent).toBe("orders")
  })

  it("«Поручить агенту изменить…» sends the owner's words with the place to the project chat", async () => {
    await mount()
    await toMode("list")
    await click(document.querySelector('[data-key="endpoint:POST /orders"]'))
    expect(q("detail-assign")!.textContent).toBe("Поручить агенту")
    await click(q("detail-assign"))
    await type(q("detail-assign-input") as HTMLTextAreaElement, "добавь скидку")
    await click(q("detail-assign-send"))
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send.mock.calls[0]![0]).toBe("c1")
    const message = String(h.send.mock.calls[0]![1])
    expect(message).toContain("добавь скидку")
    expect(message).toContain("POST /orders")
    expect(message).toContain("src/routes/orders.ts:12")
    expect(q("detail-assign-form")).toBeNull()
  })
})

describe("StructureTab: steps the scanner does not read", () => {
  it("«Описать шаги (ИИ)» hands describing that one action (describe_steps) to a background job, one job per action", async () => {
    await mount()
    await toMode("list")
    await click(document.querySelector('[data-key="endpoint:POST /orders"]'))
    await click(q("structure-detail")!.querySelector('[data-testid="flow-stub"]'))
    expect(h.send).not.toHaveBeenCalled()
    const request = h.jobStart.mock.calls[0]![0] as { kind: string; title: string; prompt: string }
    expect(request.kind).toMatch(/^structure\.steps\.[a-z0-9]+$/)
    expect(request.title).toContain("POST /orders")
    const prompt = request.prompt
    expect(prompt).toContain("describe_steps")
    expect(prompt).toContain("endpoint:POST /orders")
    expect(prompt).toContain("src/routes/orders.ts:12")
  })
})

describe("StructureTab with several own services", () => {
  const sections = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="structure-unit-section"]')).map((s) => s.dataset.unit)
  const pick = async (key: string | null) => {
    await click(q("structure-services-switch"))
    await click(key ? document.querySelector(`[data-testid="structure-service"][data-unit="${key}"]`) : q("structure-services-all"))
  }

  it("a one-backend project has no services switch and no service level in any view", async () => {
    for (const units of [undefined, [], sampleUnits().slice(0, 1)]) {
      // even when every item says which unit it belongs to
      const view = sampleView({ units })
      h.view = { ...view, items: view.items.map((i) => ({ ...i, unit: "api" })) }
      window.localStorage.setItem("gora:structure:filters:p1", JSON.stringify({ units: ["billing"] }))
      await mount()
      expect(q("structure-services-switch")).toBeNull()
      expect(q("structure-count-services")).toBeNull()
      expect(q("map-stub")!.dataset.units).toBe("none")
      await toMode("list")
      expect(sections()).toEqual([])
      // a stale saved service filter filters nothing
      expect(cards()).toHaveLength(5)
      await toMode("data")
      expect(q("data-stub")!.dataset.units).toBe("none")
      await toMode("processes")
      expect(q("processes-stub")!.dataset.scope).toBe("none")
      await act(async () => root?.unmount())
      root = null
      document.body.innerHTML = ""
      window.localStorage.clear()
    }
  })

  it("two or more services: one compact switch inside the header, not a strip; the list groups by service first", async () => {
    h.view = unitsView()
    await mount()
    expect(q("structure-units")).toBeNull()
    expect(document.querySelector('[data-testid="structure-unit-card"]')).toBeNull()
    const sw = q("structure-services-switch")!
    expect(q("structure-header")!.contains(sw)).toBe(true)
    expect(sw.textContent).toBe("Все сервисы (4)")
    await click(sw)
    expect(Array.from(document.querySelectorAll<HTMLElement>('[data-testid="structure-service"]')).map((c) => c.dataset.unit)).toEqual(["api", "billing", "worker", "reports"])
    expect(document.querySelector('[data-testid="structure-service"][data-unit="api"]')!.textContent).toContain("3 действия · 2 таблицы")
    expect(document.querySelector('[data-testid="structure-service"][data-unit="reports"]')!.textContent).toContain("код этого сервиса не читается сам")
    await click(sw)
    await toMode("list")
    expect(sections()).toEqual(["api", "billing", "worker", ""])
    const headers = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="structure-unit-header"]')).map((x) => x.textContent)
    expect(headers[0]).toContain("api")
    expect(headers[3]).toContain("Общее и внешнее")
  })

  it("picking a service narrows every view to it; «Все сервисы» clears", async () => {
    h.view = unitsView()
    await mount()
    await toMode("list")
    expect(cards()).toHaveLength(11)
    await pick("billing")
    expect(q("structure-services-switch")!.textContent).toBe("billing")
    expect(cards()).toEqual(["endpoint:billing:GET /health", "endpoint:billing:POST /charge", "table:billing:invoices", "service:stripe"])
    expect(sections()).toEqual(["billing", ""])
    expect(JSON.parse(window.localStorage.getItem("gora:structure:filters:p1")!).units).toEqual(["billing"])
    await toMode("map")
    expect(q("map-stub")!.dataset.units).toBe("billing")
    expect(q("map-stub")!.dataset.items).toBe("5")
    await toMode("data")
    expect(q("data-stub")!.dataset.units).toBe("billing")
    await toMode("processes")
    expect(q("processes-stub")!.dataset.scope).toBe("endpoint:billing:GET /health|endpoint:billing:POST /charge")
    await toMode("list")
    await pick("worker")
    expect(cards()).toEqual(["table:worker:jobs"])
    await pick(null)
    expect(q("structure-services-switch")!.textContent).toBe("Все сервисы (4)")
    expect(cards()).toHaveLength(11)
    await toMode("map")
    expect(q("map-stub")!.dataset.units).toBe("api,billing,worker,reports")
  })

  it("a service whose code is not read offers to ask an agent to describe it", async () => {
    h.view = unitsView()
    await mount()
    await click(q("structure-services-switch"))
    expect(q("structure-service-describe")!.textContent).toBe("Попросить агента описать (ИИ, ~1 мин)")
    await click(q("structure-service-describe"))
    expect(h.requestDraft).toHaveBeenCalledWith({ projectId: "p1" })
    expect(String((h.jobStart.mock.calls[0]![0] as { prompt: string }).prompt)).toContain("propose_plan")
    expect(h.send).not.toHaveBeenCalled()
  })
})

describe("StructureTab: sorting by meaning", () => {
  const bigView = (endpoints: number, over: Partial<StructureView> = {}) =>
    sampleView({ items: Array.from({ length: endpoints }, (_, i) => fixtureItem(`endpoint:GET /r${i}`, { method: "GET", path: `/r${i}`, name: `GET /r${i}`, status: "live", inCode: true })), ...over })
  const grouped = { groups: 5, setAt: 1, rev: 1, units: [] as string[] }
  const openPartsMenu = async () => click(q("structure-parts-menu-button"))

  it("a big backend with no parts gets one suggestion that says who does it and how long, and sends the request to the main chat", async () => {
    h.view = bigView(41)
    await mount()
    expect(q("structure-parts-suggestion")!.textContent).toContain("ИИ соберёт их по смыслу")
    expect(q("structure-parts-ask")!.textContent).toBe("Запустить")
    expect(q("structure-parts-ask")!.title).toBe("ИИ, около минуты")
    expect(q("structure-parts-later")!.title).toBe("Скрыть")
    await click(q("structure-parts-ask"))
    expect(h.send).not.toHaveBeenCalled()
    expect(h.jobStart.mock.calls[0]![0]).toMatchObject({ kind: "structure.groups", title: "Группировка действий по смыслу" })
    const prompt = String((h.jobStart.mock.calls[0]![0] as { prompt: string }).prompt)
    expect(prompt).toContain("set_groups")
    expect(prompt).toContain("patterns")
    // while the AI works the same place says so
    expect(q("structure-parts-suggestion")).toBeNull()
    expect(q("structure-parts-waiting")!.textContent).toContain("ИИ раскладывает по частям")
    await click(q("structure-parts-open"))
    expect(h.openHelper).toHaveBeenCalledWith("run-1")
  })

  it("the suggestion is made once: the cross puts it away for good, the action stays in «…» by the parts", async () => {
    h.view = bigView(41)
    await mount()
    await click(q("structure-parts-later"))
    expect(q("structure-parts-suggestion")).toBeNull()
    await remount()
    expect(q("structure-parts-suggestion")).toBeNull()
    await openPartsMenu()
    expect(q("structure-parts-regroup")!.textContent).toBe("Разложить по смыслу (ИИ, ~1 мин)")
    expect(q("structure-parts-reset")).toBeNull()
  })

  it("no suggestion at 40 actions or fewer", async () => {
    h.view = bigView(40)
    await mount()
    expect(q("structure-parts-suggestion")).toBeNull()
  })

  it("once parts exist they just exist: no suggestion; sorting again and putting back live in «…» next to the parts count", async () => {
    h.view = bigView(60, { aiGroups: grouped })
    await mount()
    expect(q("structure-parts-suggestion")).toBeNull()
    expect(q("structure-header")!.contains(q("structure-parts-menu-button"))).toBe(true)
    await openPartsMenu()
    expect(q("structure-parts-regroup")!.textContent).toBe("Разложить заново (ИИ, ~1 мин)")
    await click(q("structure-parts-regroup"))
    expect(String((h.jobStart.mock.calls[0]![0] as { prompt: string }).prompt)).toContain("set_groups")
    expect(h.send).not.toHaveBeenCalled()
    await openPartsMenu()
    expect(q("structure-parts-reset")!.textContent).toBe("Вернуть части по адресам из кода")
    await click(q("structure-parts-reset"))
    expect(h.resetGroups).toHaveBeenCalledWith({ projectId: "p1" })
    expect(h.invalidate).toHaveBeenCalled()
  })
})
