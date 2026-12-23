// @vitest-environment jsdom
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { buildMode } from "./build"
import { linksMode } from "./links"
import { __resetDesignModesForTests, getDesignMode, registerDesignMode, resolveDesignModeView, type DesignModeId, type DesignModeViewProps } from "./registry"
import { screensMode } from "./screens"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("../../../lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ design: { get: { invalidate: vi.fn() } } }),
    design: {
      get: { useQuery: () => ({ data: { exists: false }, isError: false }) },
      approve: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      unapprove: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
    },
  },
}))
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))

const props: DesignModeViewProps = { projectId: "p1", chatId: null, layer: "interface", onOpenMode: () => {}, selectedKey: null, onSelectKey: () => {} }

let root: Root | null = null
const render = async (id: Parameters<typeof resolveDesignModeView>[0]) => {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root!.render(createElement(resolveDesignModeView(id), props)))
}

beforeEach(() => __resetDesignModesForTests())
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

describe("design mode registry", () => {
  it("every other mode comes from its own folder and has its own view", async () => {
    const folders = { screens: screensMode, layout: buildMode, links: linksMode }
    for (const [id, entry] of Object.entries(folders)) {
      expect(getDesignMode(id as DesignModeId)).toBe(entry)
    }
    expect(screensMode.canvas).toBe(true)
    expect(screensMode.detail).toBeDefined()
    expect(linksMode.canvas).toBe(true)
    // «Вёрстка» is a grid the tab scrolls as a column, with its own panel
    expect(buildMode.canvas).toBeFalsy()
    expect(buildMode.detail).toBeDefined()
  })

  it("a registered mode wins over the fallback", async () => {
    registerDesignMode("screens", { component: () => createElement("div", { "data-testid": "mine" }) })
    expect(getDesignMode("screens")).toBeDefined()
    await render("screens")
    expect(document.querySelector("[data-testid=mine]")).not.toBeNull()
    expect(document.querySelector("[data-testid=design-empty]")).toBeNull()
  })

  it("a second registration replaces the first", () => {
    const a = () => null
    const b = () => null
    registerDesignMode("layout", { component: a })
    registerDesignMode("layout", { component: b })
    expect(getDesignMode("layout")!.component).toBe(b)
  })

  it("reset forgets what was registered and puts the folders' entries back", () => {
    registerDesignMode("links", { component: () => null })
    __resetDesignModesForTests()
    expect(getDesignMode("links")).toBe(linksMode)
  })
})
