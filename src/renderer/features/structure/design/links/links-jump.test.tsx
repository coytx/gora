// @vitest-environment jsdom
/** The links layer inside the real tab: picking a card opens its panel, and a planned request's panel jumps to its card in the server layer. */
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { buildDesignLinks } from "../../../../../shared/design-links"
import { sampleView } from "../../structure-fixtures"
import { impactFixture } from "../build/impact-fixtures"
import { requestOf, screenOf } from "./links-fixtures"

const h = vi.hoisted(() => ({ view: null as unknown, design: undefined as unknown, wire: undefined as unknown, send: vi.fn(async (_c: string, _m: string) => true) }))

vi.mock("../../../../lib/trpc", () => ({
  trpc: {
    designFigma: { inboxList: { useQuery: () => ({ data: undefined, isLoading: false, refetch: vi.fn() }) }, tokenStatus: { useQuery: () => ({ data: undefined }) }, fontCss: { useQuery: () => ({ data: undefined }) } },
    designImportInbox: { write: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) } },
    useUtils: () => ({ structure: { invalidate: vi.fn(), get: { invalidate: vi.fn() } }, projectBranches: { invalidate: vi.fn() } }),
    preview: { project: { useQuery: () => ({ data: { projectId: "p1" }, isLoading: false }) } },
    design: {
      get: { useQuery: () => ({ data: h.design, isLoading: false }) },
      links: { useQuery: () => ({ data: h.wire, isLoading: false, isError: false }) },
      impact: { useQuery: () => ({ data: impactFixture(), isLoading: false, isError: false, refetch: vi.fn() }) },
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
vi.mock("../../../results/use-result-actions", () => ({ sendMessageToChat: h.send }))
vi.mock("../../../service-jobs/use-service-jobs", () => ({ useServiceJobs: () => ({ start: vi.fn(), running: () => null, problem: () => null, open: vi.fn() }) }))
vi.mock("../../structure-map", () => ({ StructureMap: () => <div data-testid="map-stub" /> }))
vi.mock("../../structure-data", () => ({ StructureData: () => <div /> }))
vi.mock("../../structure-processes", () => ({ StructureProcesses: () => <div /> }))
vi.mock("../../structure-gaps", () => ({ StructureGaps: () => <div /> }))
vi.mock("../../structure-flow-panel", () => ({ FlowPanel: () => <div /> }))
vi.mock("../../structure-detail", () => ({ StructureDetail: ({ item }: { item: { key: string } }) => <div data-testid="server-detail" data-key={item.key} /> }))

import { StructureTab } from "../../structure-tab"
import { __resetDesignModesForTests } from "../registry"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

beforeAll(() => {
  class RO { observe() {} unobserve() {} disconnect() {} }
  vi.stubGlobal("ResizeObserver", RO)
  vi.stubGlobal("DOMMatrixReadOnly", class { m22 = 1; constructor(_t?: string) {} })
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, value: 1100 })
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 640 })
})

const stage = (status: "approved" | "proposed") => ({ status, changedSinceApproval: false, files: 1, hash: null, approvedAt: null })
const designSnapshot = () => ({
  exists: true,
  stages: { brand: stage("approved"), ux: stage("proposed") },
  counts: { screens: 1, components: 0, journeys: 0, tokens: 3, brandOptions: 0, gaps: 0 },
  blocking: 0, gaps: [], claims: [],
  overview: { brand: { present: true, tokens: 3, typeSteps: 0, rules: 0, prohibitions: 0, blocking: 0 }, components: [], screens: [{ key: "screen:web/orders", name: "Orders", route: "/orders", app: "web", states: [], actions: { total: 2, bound: 2 }, built: false, blocking: 0, warnings: 0 }], journeys: [], findings: [], findingsTotal: { block: 0, warn: 0, hint: 0 }, findingsCap: 50, unbuilt: 1 },
})

let root: Root | null = null
beforeEach(() => {
  window.localStorage.clear()
  window.localStorage.setItem("gora:structure:layer:p1", "links")
  h.view = sampleView()
  h.design = designSnapshot()
  // the shop of the sample structure: GET /orders is a card of the plan only (a proposed one), POST /orders is in the code
  h.wire = buildDesignLinks({
    screens: [screenOf("orders", "Orders", {
      data: [{ id: "list", reads: "endpoint:GET /orders", planned: true }],
      actions: [{ id: "create", kind: "mutate", calls: "endpoint:POST /orders", onSuccess: "ok", onError: "err" }],
    })],
    requests: [requestOf("GET", "/orders", { inCode: false, inPlan: true, planState: "proposed" }), requestOf("POST", "/orders")],
    tables: [], tableLinks: [],
  })
  h.send.mockClear()
  __resetDesignModesForTests()
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const click = async (el: Element | null) => {
  expect(el).not.toBeNull()
  await act(async () => void (el as HTMLElement).click())
}
async function mount() {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root!.render(<StructureTab chatId="c1" />))
  await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
}

describe("the links layer in the tab", () => {
  it("opens on the canvas of the links, as one canvas view with no mode tabs", async () => {
    await mount()
    expect(q("structure-tab")!.dataset.layer).toBe("links")
    expect(q("design-links")).not.toBeNull()
    expect(q("structure-body")!.className).toContain("overflow-hidden")
    expect(document.querySelector('[aria-label="Виды слоя"]')).toBeNull()
    expect(q("design-links-detail")).toBeNull()
  })

  it("a picked card opens the panel in the shared frame, and the panel's cross closes it", async () => {
    await mount()
    await click(document.querySelector('[data-key="endpoint:POST /orders"]'))
    expect(q("design-links")!.dataset.selected).toBe("endpoint:POST /orders")
    expect(q("design-links-detail")).not.toBeNull()
    expect(q("canvas-detail-title")!.textContent).toBe("POST /orders")
    await click(q("canvas-detail-close"))
    expect(q("design-links-detail")).toBeNull()
    expect(q("design-links")!.dataset.selected).toBe("")
  })

  it("a neighbour picked in the panel becomes the picked card", async () => {
    await mount()
    await click(document.querySelector('[data-key="endpoint:POST /orders"]'))
    await click(document.querySelector("[data-section=screens] [data-testid=design-links-row-pick]"))
    expect(q("design-links")!.dataset.selected).toBe("screen:web/orders")
    expect(q("canvas-detail-title")!.textContent).toBe("Orders")
  })

  it("jumps from a planned request to its proposed card: the layer switches to the server and the card is picked", async () => {
    await mount()
    await click(document.querySelector('[data-key="endpoint:GET /orders"]'))
    expect(q("design-links-open-server")!.dataset.planned).toBe("true")
    await click(q("design-links-open-server"))
    expect(q("structure-tab")!.dataset.layer).toBe("server")
    expect(window.localStorage.getItem("gora:structure:layer:p1")).toBe("server")
    expect(q("design-links")).toBeNull()
    expect(q("server-detail")!.dataset.key).toBe("endpoint:GET /orders")
    expect(q("map-stub")).not.toBeNull()
  })

  it("jumps from the planned binding in a screen's panel too", async () => {
    await mount()
    await click(document.querySelector('[data-key="screen:web/orders"]'))
    await click(q("design-links-action-row-jump") ?? document.querySelector("[data-section=reads] [data-testid=design-links-row-jump]"))
    expect(q("structure-tab")!.dataset.layer).toBe("server")
    expect(q("server-detail")!.dataset.key).toBe("endpoint:GET /orders")
  })
})
