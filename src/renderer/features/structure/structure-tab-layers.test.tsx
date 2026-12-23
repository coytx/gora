// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { emptyLinks } from "../../../shared/design-links"
import { sampleView } from "./structure-fixtures"

const h = vi.hoisted(() => ({
  view: null as unknown,
  design: undefined as unknown,
  /** The state of design.get while it has no data: "loading", "error" or "" (answered). */
  designPhase: "" as "" | "loading" | "error",
  refetch: vi.fn(),
  /** What design.links answers: undefined = not loaded yet. */
  links: undefined as unknown,
  send: vi.fn(async (_chatId: string, _message: string) => true),
}))

vi.mock("../../lib/trpc", () => ({
  trpc: {
    designFigma: { inboxList: { useQuery: () => ({ data: undefined, isLoading: false, refetch: vi.fn() }) }, tokenStatus: { useQuery: () => ({ data: undefined }) }, fontCss: { useQuery: () => ({ data: undefined }) } },
    designImportInbox: { write: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) } },
    useUtils: () => ({ structure: { invalidate: vi.fn(), get: { invalidate: vi.fn() } }, projectBranches: { invalidate: vi.fn() } }),
    preview: { project: { useQuery: () => ({ data: { projectId: "p1" }, isLoading: false }) } },
    design: {
      get: { useQuery: () => ({ data: h.design, isLoading: h.designPhase === "loading", isError: h.designPhase === "error", refetch: h.refetch }) },
      // the header's «Связи» number
      links: { useQuery: () => ({ data: h.links, isLoading: h.links === undefined, isError: false }) },
      // the brand view (design/brand) reads these; nothing answers, so it shows its loading state
      brand: { useQuery: () => ({ data: undefined, isLoading: true }) },
      scan: { useQuery: () => ({ data: undefined, isLoading: true }) },
      approve: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      unapprove: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
    },
    projectBranches: { list: { useQuery: () => ({ data: null }) } },
    structure: {
      processes: { useQuery: () => ({ data: [] }) },
      get: { useQuery: () => ({ data: h.view, isLoading: false }) },
      scannerGaps: { useQuery: () => ({ data: { gaps: [], open: 0 }, isLoading: false }) },
      refresh: { useMutation: () => ({ mutateAsync: vi.fn(async () => ({ ok: true })), isPending: false }) },
      requestDraft: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      unapprove: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      approve: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      planBuild: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      planBuildPreview: { useQuery: () => ({ data: null, isError: false }) },
      setMode: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      resetGroups: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
    },
  },
}))
vi.mock("../results/use-result-actions", () => ({ sendMessageToChat: h.send }))
vi.mock("../service-jobs/use-service-jobs", () => ({
  useServiceJobs: () => ({ start: vi.fn(), running: () => null, problem: () => null, open: vi.fn() }),
}))
vi.mock("./structure-map", () => ({ StructureMap: () => <div data-testid="map-stub" /> }))
vi.mock("./structure-data", () => ({ StructureData: () => <div data-testid="data-stub" /> }))
vi.mock("./structure-processes", () => ({ StructureProcesses: () => <div data-testid="processes-stub" /> }))
vi.mock("./structure-gaps", () => ({ StructureGaps: () => <div /> }))
vi.mock("./structure-flow-panel", () => ({ FlowPanel: () => <div /> }))

import { StructureTab } from "./structure-tab"
import { __resetDesignModesForTests, registerDesignMode, type DesignModeViewProps } from "./design/registry"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
async function mount() {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root!.render(<StructureTab chatId="c1" />))
}
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const click = async (el: Element | null) => {
  expect(el).not.toBeNull()
  await act(async () => void (el as HTMLElement).click())
}
const remount = async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
  await mount()
}

const stage = (over: Partial<{ status: "approved" | "proposed"; changedSinceApproval: boolean; files: number }> = {}) => ({ status: "proposed" as const, changedSinceApproval: false, files: 1, hash: null, approvedAt: null, ...over })
const screen = (key: string, built: boolean) => ({ key, name: key, route: `/${key}`, app: "web", states: [], actions: { total: 4, bound: 3 }, built, blocking: 0, warnings: 0 })
function designSnapshot(over: Record<string, unknown> = {}) {
  return {
    exists: true,
    stages: { brand: stage({ status: "approved" }), ux: stage() },
    counts: { screens: 3, components: 1, journeys: 0, tokens: 12, brandOptions: 0, gaps: 0 },
    blocking: 0,
    gaps: [],
    claims: [],
    overview: { brand: { present: true, tokens: 12, typeSteps: 0, rules: 0, prohibitions: 0, blocking: 0 }, components: [], screens: [screen("a", true), screen("b", false), screen("c", false)], journeys: [], findings: [], findingsTotal: { block: 0, warn: 0, hint: 0 }, findingsCap: 50, unbuilt: 2 },
    ...over,
  }
}
const withClientApp = () => ({ ...(sampleView() as object), logic: { hasLogic: true, flows: 0, apps: 1, processes: 0, autoProcesses: false } })

beforeEach(() => {
  window.localStorage.clear()
  h.view = sampleView()
  h.design = undefined
  h.links = undefined
  h.designPhase = ""
  h.refetch.mockClear()
  h.send.mockClear()
  __resetDesignModesForTests()
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

describe("the rail of sections", () => {
  it("opens on the server: the rail names every section of the tab, the server is picked and its views are the tab as it was", async () => {
    await mount()
    const tabs = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="structure-rail"] [role="tab"]'))
    expect(tabs.map((t) => t.dataset.value)).toEqual(["server", "screens", "layout", "links"])
    expect(tabs.map((t) => t.dataset.layer)).toEqual(["server", "interface", "interface", "links"])
    expect(tabs.map((t) => t.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false"])
    // every section is an icon with its word under it: nothing is behind a menu or a tooltip
    expect(tabs.map((t) => t.textContent)).toEqual(["Сервер", "Макет", "Вёрстка", "Связи"])
    expect(q("structure-tab")!.dataset.layer).toBe("server")
    expect(q("map-stub")).not.toBeNull()
    expect(q("structure-views")).not.toBeNull()
    // the rail takes no column of its own: it floats over the content, under the strip that holds the views
    expect(q("structure-stage")!.firstElementChild).toBe(q("structure-rail"))
    expect(q("structure-rail")!.className).toMatch(/\babsolute\b/)
    expect(q("structure-header")!.contains(q("structure-views"))).toBe(true)
  })

  it("hides behind a handle at the edge, stays hidden, and comes back", async () => {
    await mount()
    await click(q("structure-rail-hide"))
    expect(q("structure-rail")).toBeNull()
    expect(q("map-stub")).not.toBeNull()
    await remount()
    expect(q("structure-rail")).toBeNull()
    await click(q("structure-rail-show"))
    expect(q("structure-rail")).not.toBeNull()
    expect(q("structure-rail-show")).toBeNull()
  })

  it("the picked section is the one marked", async () => {
    await mount()
    const labels = Array.from(document.querySelectorAll('[data-testid="structure-layer-label"]')).map((l) => l.textContent)
    expect(labels).toEqual(["Сервер"])
  })

  it("the interface sections and the links are empty until the project has a client app or design files, and say what makes them appear", async () => {
    await mount()
    await click(q("structure-mode-layout"))
    expect(q("structure-tab")!.dataset.layer).toBe("interface")
    expect(q("structure-layer-empty")!.dataset.layer).toBe("interface")
    expect(q("map-stub")).toBeNull()
    // the rail names the section; there is no strip over its content
    expect(q("structure-layer-label")!.textContent).toBe("Вёрстка")
    expect(q("structure-header")).toBeNull()
    await click(q("structure-mode-layout"))
    expect(q("structure-layer-empty")!.dataset.layer).toBe("interface")
    await click(q("structure-layer-links"))
    expect(q("structure-layer-empty")!.dataset.layer).toBe("links")
    expect(q("structure-layer-ask")).toBeNull()
  })

  it("the empty interface layer asks the agent to describe the interface", async () => {
    await mount()
    await click(q("structure-mode-layout"))
    await click(q("structure-layer-ask"))
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send.mock.calls[0]![0]).toBe("c1")
    expect(h.send.mock.calls[0]![1]).toContain(".gora/design")
  })

  it("remembers the layer per project", async () => {
    await mount()
    await click(q("structure-mode-screens"))
    expect(window.localStorage.getItem("gora:structure:layer:p1")).toBe("interface")
    await remount()
    expect(q("structure-tab")!.dataset.layer).toBe("interface")
    await click(q("structure-layer-server"))
    expect(window.localStorage.getItem("gora:structure:layer:p1")).toBe("server")
    await remount()
    expect(q("structure-tab")!.dataset.layer).toBe("server")
  })

})

describe("the interface layer", () => {
  const registerStubs = () => {
    const View = (name: string) => function Stub({ onSelectKey, selectedKey, onOpenMode, layer }: DesignModeViewProps) {
      return (
        <div data-testid={`mode-${name}`} data-layer={layer} data-selected={selectedKey ?? ""}>
          <button type="button" data-testid={`pick-${name}`} onClick={() => onSelectKey("screen:web/a")} />
          <button type="button" data-testid={`goto-links-${name}`} onClick={() => onOpenMode("links")} />
        </div>
      )
    }
    registerDesignMode("screens", { component: View("screens"), canvas: true, detail: ({ selectedKey, onClose }) => <button type="button" data-testid="detail-stub" data-key={selectedKey} onClick={onClose} /> })
    registerDesignMode("links", { component: View("links"), canvas: true })
    registerDesignMode("layout", { component: View("layout") })
  }
  // the interface layer as it opens by itself (no section picked yet): the first step that is not approved
  const openInterface = () => window.localStorage.setItem("gora:structure:layer:p1", "interface")
  const toInterface = async () => {
    h.design = designSnapshot()
    openInterface()
    await mount()
  }

  it("brand approved: opens on the screens; the rail says where each step stands and each opens its section", async () => {
    registerStubs()
    await toInterface()
    expect(q("structure-tab")!.dataset.mode).toBe("screens")
    expect(q("structure-mode-screens")!.dataset.mark).toBe("review")
    expect(q("structure-mode-layout")!.getAttribute("aria-label")).toContain("1/3")
    await click(q("structure-mode-layout"))
    expect(q("structure-tab")!.dataset.mode).toBe("layout")
    expect(window.localStorage.getItem("gora:structure:ifmode:p1")).toBe("layout")
    await click(q("structure-mode-layout"))
    expect(q("structure-tab")!.dataset.mode).toBe("layout")
    expect(q("mode-layout")).not.toBeNull()
  })

  it("the layout step counts the screens the owner accepted, of all", async () => {
    registerStubs()
    // one screen has code (the overview says «built»), but none is accepted: the step says 0/3
    h.design = designSnapshot({ pipeline: { screens: [], counts: { planned: 2, in_progress: 0, built: 1, drifted: 0, accepted: 0, total: 3, unbuilt: 2, awaiting: 1 }, buildable: 0 } })
    await mount()
    expect(q("structure-mode-layout")!.getAttribute("aria-label")).toContain("0/3")
    h.design = designSnapshot({ pipeline: { screens: [], counts: { planned: 0, in_progress: 0, built: 1, drifted: 0, accepted: 2, total: 3, unbuilt: 0, awaiting: 1 }, buildable: 0 } })
    await remount()
    expect(q("structure-mode-layout")!.getAttribute("aria-label")).toContain("2/3")
  })

  it("remembers the interface mode per project", async () => {
    registerStubs()
    await toInterface()
    await click(document.querySelector('[data-testid="structure-mode-layout"]'))
    await remount()
    expect(q("structure-tab")!.dataset.mode).toBe("layout")
  })

  it("the sections count what they hold: screens, built screens, and the layer's own screen → request links", async () => {
    registerStubs()
    h.links = { ...emptyLinks(), counts: { ...emptyLinks().counts, links: 7 } }
    await toInterface()
    expect(q("structure-mode-screens")!.dataset.count).toBe("3")
    expect(q("structure-mode-layout")!.dataset.count).toBe("1")
    expect(q("structure-layer-links")!.dataset.count).toBe("7")
    // the bound actions on the screens (3 + 3 + 3) are not the number: it is the layer's own links, and there is none until they are read
    h.links = undefined
    await remount()
    expect(q("structure-layer-links")!.dataset.count).toBeUndefined()
  })

  it("says the design is being read, or could not be read, instead of «there is no interface yet»", async () => {
    registerStubs()
    h.designPhase = "loading"
    await mount()
    await click(q("structure-mode-layout"))
    expect(q("structure-design-loading")).not.toBeNull()
    expect(q("structure-layer-empty")).toBeNull()
    expect(q("structure-layer-ask")).toBeNull()
    h.designPhase = "error"
    await remount()
    expect(q("structure-design-error")!.getAttribute("role")).toBe("alert")
    expect(q("structure-layer-empty")).toBeNull()
    await click(q("structure-design-retry"))
    expect(h.refetch).toHaveBeenCalledTimes(1)
  })

  it("keeps the server's own controls out of the design layers", async () => {
    registerStubs()
    await toInterface()
    expect(q("structure-footer")).toBeNull()
    expect(q("structure-branch-switch")).toBeNull()
    expect(q("structure-search")).toBeNull()
  })

  it("a canvas view owns its scroll; a picked key shows the mode's detail panel, which closes", async () => {
    registerStubs()
    await toInterface()
    expect(q("structure-body")!.className).toContain("overflow-hidden")
    expect(q("detail-stub")).toBeNull()
    await click(q("pick-screens"))
    expect(q("detail-stub")!.dataset.key).toBe("screen:web/a")
    expect(q("structure-detail-wrap")).not.toBeNull()
    await click(q("detail-stub"))
    expect(q("detail-stub")).toBeNull()
    await click(q("structure-mode-layout"))
    expect(q("structure-body")!.className).toContain("overflow-y-auto")
  })

  it("a view can open another mode, also on another layer", async () => {
    registerStubs()
    await toInterface()
    await click(q("goto-links-screens"))
    expect(q("structure-tab")!.dataset.layer).toBe("links")
    expect(q("mode-links")!.dataset.layer).toBe("links")
    expect(q("structure-layer-links")!.getAttribute("aria-selected")).toBe("true")
  })

  it("the links section is one canvas, and it opens the links view", async () => {
    registerStubs()
    h.design = designSnapshot()
    await mount()
    await click(q("structure-layer-links"))
    expect(q("mode-links")).not.toBeNull()
    expect(q("structure-layer-label")!.textContent).toBe("Связи")
  })

})
