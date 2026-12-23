// @vitest-environment jsdom
/**
 * «Схема → Экраны → Сгенерировать» in a real DOM with tRPC stubbed: the brief starts a run with the chosen size and number of
 * directions, results show as pictures, a pick lands on the canvas and becomes the sample for the next screen, a variant opens
 * only in a script-less sandboxed frame, and members never see the entry.
 */
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTrpcMock, type TrpcMockState } from "../../../../../components/dialogs/settings-tabs/plugin-ext/__tests__/trpc-mock"

const h = vi.hoisted(() => ({ state: { data: {}, results: {}, calls: [], fail: {} } as unknown as TrpcMockState, toastError: vi.fn(), toastSuccess: vi.fn() }))
vi.mock("../../../../../lib/i18n", async () => {
  const { createTranslator } = await import("../../../../../../shared/i18n")
  const { catalogs } = await import("../../../../../../shared/i18n/catalogs")
  const translate = createTranslator(catalogs)
  return { useT: () => (key: string, params?: Record<string, string | number>) => translate("ru", key, params), useLocale: () => "ru" }
})
vi.mock("sonner", () => ({ toast: { error: h.toastError, success: h.toastSuccess } }))
vi.mock("../../../../../lib/trpc", async () => ({ trpc: createTrpcMock(h.state) }))

import { TooltipProvider } from "../../../../../components/ui/tooltip"
import { DesignGenerate, GeneratePanel, PreviewFrame } from "../generate-panel"

const plugin = { pluginId: "juice", name: "Juice", iconDataUrl: null, connected: true }
const shot = "data:image/png;base64,AAAA"
let host: HTMLDivElement
let root: Root
const mount = async (node: React.ReactNode) => { await act(async () => { root.render(<TooltipProvider>{node}</TooltipProvider>) }) }
const click = async (el: Element | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { (el as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true })) }) }
const setValue = async (el: HTMLTextAreaElement | HTMLInputElement | HTMLSelectElement, value: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  await act(async () => { Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value); el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true })) })
}

beforeEach(() => {
  localStorage.clear()
  h.state.data = {
    "design.genList": [
      { genId: "g1", brief: "Экран входа", device: "m390", createdAt: 1, state: "ready", count: 2, pickedBoardId: null },
      { genId: "g0", brief: "Старый экран", device: "web1200", createdAt: 0, state: "pending", count: 1, pickedBoardId: "b9" },
    ],
    "design.genStatus": { state: "ready", error: null, credits: 7, directions: [{ index: 0, state: "ready", shotDataUrl: shot }, { index: 1, state: "failed", shotDataUrl: null }] },
    "design.providerSettings": { pluginId: "juice", agentsMayGenerate: false, dailyCap: 20, usedToday: 3 },
    "plugins.account": { credits: 12, updatedAt: 1 },
    "design.genHtml": { html: "<html><body>hi</body></html>" },
  }
  h.state.results = { "design.genStart": { genId: "g2" }, "design.genPick": { boardId: "b1" }, "design.providerSetSettings": { ok: true }, "design.providerAttach": { ok: true } }
  h.state.calls = []; h.state.fail = {}
  h.toastError.mockClear(); h.toastSuccess.mockClear()
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host)
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterEach(() => { act(() => root.unmount()); host.remove() })

const openForm = async () => { const summary = host.querySelector("[data-gen-summary]"); if (summary) await click(summary) }

describe("GeneratePanel", () => {
  it("starts a run from the brief with the size and the number of directions chosen, and sends the sample of the last pick", async () => {
    await mount(<GeneratePanel projectId="p1" plugin={plugin} onClose={() => {}} />)
    expect(host.querySelector("[data-gen-credits]")?.textContent).toBe("Баланс: $12.00")
    await openForm()
    const start = host.querySelector("[data-gen-start]")!
    expect(start.hasAttribute("disabled")).toBe(true)
    await setValue(host.querySelector("[data-gen-brief]") as HTMLTextAreaElement, "Корзина с кнопкой оплаты")
    const radios = Array.from(host.querySelectorAll('[role="radio"], button'))
    await click(radios.find((b) => b.textContent === "Сайт 1200"))
    await click(radios.find((b) => b.textContent === "4"))
    await click(host.querySelector("[data-gen-start]"))
    expect(h.state.calls).toEqual([["design.genStart", { projectId: "p1", brief: "Корзина с кнопкой оплаты", count: 4, device: "web1200", basedOn: { genId: "g0", index: 0 } }]])
  })

  it("shows results as pictures with a failed direction named, and a pick lands on the canvas and becomes the next sample", async () => {
    await mount(<GeneratePanel projectId="p1" plugin={plugin} onClose={() => {}} />)
    const run = host.querySelector('[data-gen-run="g1"]')!
    expect(run.querySelector('[data-gen-tile="0"] img')?.getAttribute("src")).toBe(shot)
    expect(run.querySelector('[data-gen-tile="1"]')?.getAttribute("data-gen-tile-state")).toBe("failed")
    await openForm()
    await setValue(host.querySelector("[data-gen-screen]") as HTMLInputElement, "Вход")
    await click(run.querySelector('[data-gen-tile="0"] [data-gen-pick]'))
    expect(h.state.calls).toEqual([["design.genPick", { projectId: "p1", genId: "g1", index: 0, name: "Вход" }]])
    expect(h.toastSuccess).toHaveBeenCalledWith("Экран добавлен на холст")
    expect(JSON.parse(localStorage.getItem("gora.designGen.picks.p1")!)).toEqual({ g1: 0 })
    expect(host.querySelector("[data-gen-based]")?.getAttribute("data-value")).toBe("g1:0")
  })

  it("«Следующий экран по образцу» on a tile makes that direction the sample of the next brief", async () => {
    await mount(<GeneratePanel projectId="p1" plugin={plugin} onClose={() => {}} />)
    await click(host.querySelector('[data-gen-run="g1"] [data-gen-tile="0"] [data-gen-next]'))
    await openForm()
    await setValue(host.querySelector("[data-gen-brief]") as HTMLTextAreaElement, "Профиль")
    await click(host.querySelector("[data-gen-start]"))
    expect(h.state.calls.at(-1)).toEqual(["design.genStart", { projectId: "p1", brief: "Профиль", count: 2, device: "m390", basedOn: { genId: "g1", index: 0 } }])
  })

  it("keeps the start disabled and says why when the plugin is not connected", async () => {
    await mount(<GeneratePanel projectId="p1" plugin={{ ...plugin, connected: false }} onClose={() => {}} />)
    await openForm()
    await setValue(host.querySelector("[data-gen-brief]") as HTMLTextAreaElement, "Экран")
    expect(host.querySelector("[data-gen-start]")?.hasAttribute("disabled")).toBe(true)
    expect(host.querySelector("[data-gen-notconnected]")?.textContent).toContain("Juice ещё не подключён")
  })

  it("writes the agents switch and the daily cap through the project settings", async () => {
    await mount(<GeneratePanel projectId="p1" plugin={plugin} onClose={() => {}} />)
    expect(host.querySelector("[data-gen-settings]")?.textContent).toContain("Агенты: 3 из 20 сегодня")
    await click(host.querySelector('[data-gen-settings] [role="switch"]'))
    expect(h.state.calls.at(-1)).toEqual(["design.providerSetSettings", { projectId: "p1", agentsMayGenerate: true, dailyCap: 20 }])
  })

  it("names a refusal in words: the daily limit", async () => {
    h.state.fail = { "design.genStart": Object.assign(new Error("cap_reached"), { data: { reason: "cap_reached" } }) }
    await mount(<GeneratePanel projectId="p1" plugin={plugin} onClose={() => {}} />)
    await openForm()
    await setValue(host.querySelector("[data-gen-brief]") as HTMLTextAreaElement, "Экран")
    await click(host.querySelector("[data-gen-start]"))
    expect(h.toastError).toHaveBeenCalledWith("Дневной лимит исчерпан.")
  })
})

describe("variant preview", () => {
  it("is a frame with every sandbox flag off: no scripts, no same-origin", () => {
    const html = renderToStaticMarkup(<PreviewFrame html="<p>x</p>" device="m390" />)
    expect(html).toContain('sandbox=""')
    expect(html).not.toContain("allow-scripts")
    expect(html).not.toContain("allow-same-origin")

  })
})

describe("DesignGenerate", () => {
  it("shows nothing to a member, or when no design plugin is installed", async () => {
    h.state.data["design.providerList"] = [{ pluginId: "juice", name: "Juice", iconDataUrl: null, connected: true, attached: true }]
    await mount(<DesignGenerate projectId="p1" owner={false} />)
    expect(host.querySelector("[data-gen-open], [data-gen-attach]")).toBeNull()
    h.state.data["design.providerList"] = []
    await mount(<DesignGenerate projectId="p1" owner />)
    expect(host.querySelector("[data-gen-open], [data-gen-attach]")).toBeNull()
  })

  it("offers «Подключить Juice» before the plugin is attached, and attaches it", async () => {
    h.state.data["design.providerList"] = [{ pluginId: "juice", name: "Juice", iconDataUrl: null, connected: true, attached: false }]
    await mount(<DesignGenerate projectId="p1" owner />)
    const button = host.querySelector("[data-gen-attach]")!
    expect(button.getAttribute("aria-label")).toContain("Подключить Juice")
    await click(button)
    expect(h.state.calls).toEqual([["design.providerAttach", { projectId: "p1", pluginId: "juice" }]])
  })

  it("opens the panel from the icon once attached", async () => {
    h.state.data["design.providerList"] = [{ pluginId: "juice", name: "Juice", iconDataUrl: null, connected: true, attached: true }]
    await mount(<DesignGenerate projectId="p1" owner />)
    expect(host.querySelector("[data-gen-panel]")).toBeNull()
    await click(host.querySelector("[data-gen-open]"))
    expect(host.querySelector("[data-gen-panel]")).toBeTruthy()
    await click(host.querySelector('[data-gen-panel] button[aria-label="Закрыть"]'))
    expect(host.querySelector("[data-gen-panel]")).toBeNull()
  })
})
