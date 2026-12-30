// @vitest-environment jsdom
import { Provider, createStore } from "jotai"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  repo: undefined as { remote: { fullName: string; service: string; webUrl: string } | null } | undefined,
  project: { id: "p1", name: "Catalog", visibility: "normal" } as { id: string; name: string; visibility: string } | undefined,
  pinned: [] as string[],
  structure: false,
  autoApply: true,
  setMode: vi.fn(),
  agentMode: "off" as "off" | "auto" | "manual",
  setAgentMode: vi.fn(),
  setAutoApply: vi.fn(async () => ({ on: false })),
  setPinned: vi.fn(),
  rename: vi.fn(async () => ({})),
  uploadIcon: vi.fn(async () => null),
  setVisibility: vi.fn(async () => ({})),
  confirm: vi.fn(async () => true),
  mirrors: [] as Array<{ projectId: string; macRoot: string; deviceId: string; importedAt: number; lastAppliedAt: number | null }>,
  automations: [] as Array<{ id: string; name: string; status: string; trigger: unknown }>,
  owner: true,
  openPublish: vi.fn(),
}))

vi.mock("../../structure/design/build/use-owner", () => ({ useIsOwner: () => state.owner }))
vi.mock("../../project-publish/publish-state", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../project-publish/publish-state")>()), openProjectPublish: state.openPublish }))

vi.mock("../../../lib/trpc", () => {
  // Every `utils.x.y.invalidate()` and the like resolves; `utils.client.projects.setVisibility.mutate` is the real call
  const anything: unknown = new Proxy(function () {}, { get: () => anything, apply: () => Promise.resolve() })
  const utils = new Proxy({}, { get: (_target, key) => (key === "client" ? { projects: { setVisibility: { mutate: state.setVisibility } } } : anything) })
  return {
    trpc: {
      useUtils: () => utils,
      projects: {
        get: { useQuery: () => ({ data: state.project }) },
        pinned: { useQuery: () => ({ data: { ids: state.pinned } }) },
        setPinned: { useMutation: () => ({ mutate: state.setPinned }) },
        rename: { useMutation: () => ({ mutateAsync: state.rename }) },
        uploadIcon: { useMutation: () => ({ mutateAsync: state.uploadIcon, isPending: false }) },
      },
      projectPublish: { state: { useQuery: () => ({ data: state.repo }) } },
      macMirror: { projects: { useQuery: () => ({ data: state.mirrors }) } },
      automations: { list: { useQuery: () => ({ data: state.automations }) } },
      structure: {
        getMode: { useQuery: () => ({ data: { enabled: state.structure }, isLoading: false }) },
        setMode: { useMutation: () => ({ mutate: state.setMode, isPending: false }) },
      },
      goraAgents: {
        getProjectMode: { useQuery: () => ({ data: { mode: state.agentMode }, isLoading: false }) },
        setProjectMode: { useMutation: () => ({ mutate: state.setAgentMode, isPending: false }) },
      },
      results: {
        autoApply: { useQuery: () => ({ data: { on: state.autoApply }, isLoading: false }) },
        setAutoApply: { useMutation: () => ({ mutateAsync: state.setAutoApply, isPending: false }) },
      },
    },
  }
})
vi.mock("../../../lib/runtime-target", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../../lib/runtime-target")>()), useRuntimeTarget: () => ({ target: { kind: "server" } }) }))
vi.mock("../../../lib/hooks/use-project-icon", () => ({ invalidateProjectIcon: () => {} }))
vi.mock("../../../components/ui/project-icon", () => ({ ProjectIcon: () => <i data-glyph="" /> }))
vi.mock("../../../components/ui/confirm-dialog", () => ({ confirmDialog: () => state.confirm() }))
const requestSettingsExit = vi.hoisted(() => vi.fn(() => true))
vi.mock("../../settings/settings-editing", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../settings/settings-editing")>()), requestSettingsExit }))

import { desktopViewAtom } from "../../agents/atoms"
import { settingsRouteAtom } from "../../settings/settings-state"
import { ProjectQuickSettings } from "../project-quick-settings"
import { projectQuickSettingsAtom } from "../project-quick-settings-state"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }

let root: Root | null = null
let host: HTMLDivElement | null = null
let store = createStore()

function mount() {
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  act(() => root!.render(<Provider store={store}><ProjectQuickSettings /></Provider>))
}
const open = (id = "p1") => act(async () => { store.set(projectQuickSettingsAtom, id) })
const panel = () => document.querySelector<HTMLElement>('[data-testid="project-quick-settings"]')
const sw = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="quick-${id}-switch"]`)!
const click = (el: Element | null | undefined) => act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
const nameInput = () => document.querySelector<HTMLInputElement>('[data-testid="quick-project-name"]')!

beforeEach(() => {
  store = createStore()
  state.project = { id: "p1", name: "Catalog", visibility: "normal" }
  state.pinned = []
  state.structure = false
  state.autoApply = true
  state.mirrors = []
  requestSettingsExit.mockReset().mockReturnValue(true)
  for (const fn of [state.setMode, state.setAutoApply, state.setPinned, state.rename, state.uploadIcon, state.setVisibility, state.confirm]) fn.mockClear()
})
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  document.body.innerHTML = ""
  root = null
  host = null
})

describe("ProjectQuickSettings", () => {
  it("is closed until a project is named, then shows its name and the four switches as they are", async () => {
    mount()
    expect(panel()).toBeNull()
    await open()
    expect(panel()).not.toBeNull()
    expect(panel()!.textContent).toContain("Настройки проекта")
    expect(nameInput().value).toBe("Catalog")
    expect(panel()!.textContent).toContain("Схема бэкенда")
    expect(panel()!.textContent).toContain("Сразу добавлять на сайт")
    expect(["pin", "auto-apply", "structure", "private"].map((id) => sw(id).getAttribute("aria-checked"))).toEqual(["false", "true", "false", "false"])
  })

  it("«Агенты» shows the project's mode as «Выкл. · Авто · По @», with the hint in each option's tooltip, and saves a new one", async () => {
    state.agentMode = "manual"
    mount()
    await open()
    const group = panel()!.querySelector('[aria-label="Агенты"]') as HTMLElement
    const options = Array.from(group.querySelectorAll('[role="radio"]')) as HTMLElement[]
    expect(options.map((option) => [option.textContent, option.getAttribute("aria-checked")])).toEqual([["Выкл.", "false"], ["Авто", "false"], ["По @", "true"]])
    expect(options.map((option) => option.getAttribute("title"))).toEqual(["Главный агент их не зовёт", "Главный агент сам выбирает", "Только когда вы упомянете через @"])
    await click(options[1]!)
    expect(state.setAgentMode).toHaveBeenCalledWith({ projectId: "p1", mode: "auto" })
  })

  it("«Структура бэкенда» calls the same mutation as the full settings", async () => {
    mount()
    await open()
    await click(sw("structure"))
    expect(state.setMode).toHaveBeenCalledWith({ projectId: "p1", enabled: true })
  })

  it("switches auto-apply and the pin through their own procedures", async () => {
    state.pinned = ["p1"]
    mount()
    await open()
    expect(sw("pin").getAttribute("aria-checked")).toBe("true")
    await click(sw("auto-apply"))
    expect(state.setAutoApply).toHaveBeenCalledWith({ projectId: "p1", on: false })
    await click(sw("pin"))
    expect(state.setPinned).toHaveBeenCalledWith({ id: "p1", pinned: false })
  })

  it("makes the project private only after the usual question", async () => {
    mount()
    await open()
    state.confirm.mockResolvedValueOnce(false)
    await click(sw("private"))
    expect(state.setVisibility).not.toHaveBeenCalled()
    await click(sw("private"))
    expect(state.setVisibility).toHaveBeenCalledWith({ id: "p1", visibility: "private" })
  })

  it("renames the project when the name field is left, and not when the name is the same or empty", async () => {
    mount()
    await open()
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameInput(), value)
      nameInput().dispatchEvent(new Event("input", { bubbles: true }))
    })
    const leave = () => act(async () => { nameInput().focus(); nameInput().blur() })
    await leave()
    expect(state.rename).not.toHaveBeenCalled()
    await type("   ")
    await leave()
    expect(state.rename).not.toHaveBeenCalled()
    expect(nameInput().value).toBe("Catalog")
    await type("Каталог")
    await leave()
    expect(state.rename).toHaveBeenCalledWith({ id: "p1", name: "Каталог" })
  })

  it("closes on Escape and on «Готово»", async () => {
    mount()
    await open()
    await act(async () => { panel()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
    expect(store.get(projectQuickSettingsAtom)).toBeNull()
    await open()
    await click(Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Готово"))
    expect(store.get(projectQuickSettingsAtom)).toBeNull()
  })

  it("«Открыть все настройки» closes the panel and opens the project's page in Settings", async () => {
    mount()
    await open()
    await click(document.querySelector('[data-testid="quick-open-all"]'))
    expect(store.get(projectQuickSettingsAtom)).toBeNull()
    expect(store.get(desktopViewAtom)).toBe("settings")
    expect(store.get(settingsRouteAtom)).toMatchObject({ group: "tools", section: "projects", projectId: "p1" })
  })

  it("lists the project's automations and opens «Автоматизации» for this project", async () => {
    const { automationsProjectFilterAtom } = await import("../../automations/automations-state")
    state.automations = [{ id: "a1", name: "Сводка", status: "active", trigger: { kind: "schedule", schedule: { kind: "weekdays", time: "07:18" } } }]
    mount()
    await open()
    const block = document.querySelector<HTMLElement>('[data-testid="quick-automations"]')!
    expect(block.querySelector('[data-quick-automation="a1"]')!.textContent).toContain("Сводка")
    await click(block.querySelector("button"))
    expect(store.get(automationsProjectFilterAtom)).toBe("p1")
    expect(store.get(desktopViewAtom)).toBe("automations")
    expect(store.get(projectQuickSettingsAtom)).toBeNull()
    state.automations = []
  })

  it("the owner publishes the project from here; a member has no GitHub row", async () => {
    mount()
    await open()
    const row = document.querySelector<HTMLElement>('[data-testid="quick-github"]')!
    expect(row.textContent).toContain("GitHub")
    expect(row.textContent).toContain("Не опубликован")
    // An agent added the address by itself: the project's record does not know, the folder does.
    act(() => root?.unmount())
    document.body.innerHTML = ""
    state.repo = { remote: { fullName: "anna/site", service: "github", webUrl: "https://github.com/anna/site" } }
    mount()
    await open()
    expect(document.querySelector('[data-testid="quick-github"]')!.textContent).toContain("anna/site")
    state.repo = undefined
    await click(document.querySelector<HTMLElement>('[data-testid="quick-github"]')!)
    expect(state.openPublish).toHaveBeenCalledWith("p1")
    expect(store.get(projectQuickSettingsAtom)).toBeNull()
    act(() => root?.unmount())
    document.body.innerHTML = ""
    state.owner = false
    mount()
    await open()
    expect(document.querySelector('[data-testid="quick-github"]')).toBeNull()
    state.owner = true
  })

  it("a Mac mirror project shows its Mac folder, when work last reached it and the «Зеркало Mac» badge; another project shows none", async () => {
    mount()
    await open()
    expect(document.querySelector('[data-testid="quick-mac-mirror"]')).toBeNull()
    act(() => root?.unmount())
    document.body.innerHTML = ""
    state.mirrors = [{ projectId: "p1", macRoot: "/Users/me/CyberStrikeAI", deviceId: "mac-1", importedAt: 1, lastAppliedAt: null }]
    mount()
    await open()
    const row = document.querySelector('[data-testid="quick-mac-mirror"]')!
    expect(row.textContent).toContain("/Users/me/CyberStrikeAI")
    expect(row.textContent).toContain("На Mac ещё ничего не записано")
    expect(row.querySelector('[data-testid="mac-mirror-badge"]')?.textContent).toBe("Зеркало Mac")
    expect(row.querySelector('[data-testid="mac-mirror-badge"]')?.getAttribute("title")).toContain("/Users/me/CyberStrikeAI")
  })
})
