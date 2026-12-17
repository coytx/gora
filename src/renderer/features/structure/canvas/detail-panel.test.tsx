// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DetailPanel, DetailPanelFrame } from "./detail-panel"
import { PinList, PinMarker } from "./pins"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const all = (id: string) => Array.from(document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`))
async function render(node: React.ReactNode) {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root!.render(node))
}

describe("DetailPanelFrame", () => {
  it("is 320 px wide at the side and at most half the height when stacked", async () => {
    await render(<DetailPanelFrame stacked={false}>x</DetailPanelFrame>)
    expect(q("structure-detail-wrap")!.className).toContain("w-[320px]")
    await act(async () => root!.render(<DetailPanelFrame stacked>x</DetailPanelFrame>))
    expect(q("structure-detail-wrap")!.className).toContain("max-h-[50%]")
  })
})

describe("DetailPanel", () => {
  it("shows the title, the small line, the badge, the sections and the pins, and closes", async () => {
    const onClose = vi.fn()
    const onPick = vi.fn()
    await render(
      <DetailPanel
        title="Orders" subtitle="/orders" badge={<span data-testid="the-badge">3/4</span>} onClose={onClose}
        sections={[{ id: "purpose", title: "Purpose", body: <p>see orders</p> }, { id: "states", title: "States", action: <span data-testid="act">4</span>, body: <p>four</p> }]}
        pins={[{ n: 1, id: "list", label: "List", detail: "data table" }, { n: 2, id: "cancel", label: "Cancel" }]} activePin="cancel" onPickPin={onPick} pinsTitle="Blocks"
      />,
    )
    expect(q("canvas-detail-title")!.textContent).toBe("Orders")
    expect(q("canvas-detail-meta")!.textContent).toContain("/orders")
    expect(q("the-badge")).not.toBeNull()
    expect(all("canvas-detail-section").map((s) => s.dataset.section)).toEqual(["purpose", "states"])
    expect(q("act")!.textContent).toBe("4")
    expect(all("canvas-pin-row")).toHaveLength(2)
    expect(all("canvas-pin").map((p) => [p.textContent, p.dataset.active])).toEqual([["1", undefined], ["2", "true"]])
    await act(async () => void document.querySelector<HTMLElement>('[data-pin="list"] button')!.click())
    expect(onPick).toHaveBeenCalledWith("list")
    await act(async () => void q("canvas-detail-close")!.click())
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("has no meta line without a subtitle or badge and no pins section without pins", async () => {
    await render(<DetailPanel title="Orders" onClose={() => undefined} />)
    expect(q("canvas-detail-meta")).toBeNull()
    expect(q("canvas-detail-pins")).toBeNull()
  })
})

describe("pins", () => {
  it("marks the active pin in the brand blue", async () => {
    await render(<><PinMarker n={3} active /><PinMarker n={4} /></>)
    const [a, b] = all("canvas-pin")
    expect(a!.className).toContain("#0034FF")
    expect(b!.className).not.toContain("#0034FF")
  })

  it("lists plain rows without buttons when nobody can pick", async () => {
    await render(<PinList pins={[{ n: 1, id: "a", label: "A" }]} />)
    expect(document.querySelector("[data-pin] button")).toBeNull()
  })
})
