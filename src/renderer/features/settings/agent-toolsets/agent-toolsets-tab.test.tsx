// @vitest-environment jsdom
import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AGENT_TOOLSETS, AGENT_TOOLSET_IDS, DEFAULT_AGENT_SPEND_GUARD, DEFAULT_AGENT_TOOLSET_POLICY, agentToolsetsPatchSchema, type AgentToolsetId, type AgentToolsetView, type AgentToolsetsOverview } from "../../../../shared/agent-toolsets"

const state = vi.hoisted(() => ({
  overview: null as unknown,
  overviewError: null as Error | null,
  update: vi.fn(),
  projects: [] as unknown[],
  catalog: { models: [] as unknown[], errors: [], kind: "image", fetchedAt: 1 },
  toastError: vi.fn(),
  listeners: new Set<() => void>(),
}))

vi.mock("../../../lib/i18n", async () => {
  const { createTranslator } = await import("../../../../shared/i18n")
  const { catalogs } = await import("../../../../shared/i18n/catalogs")
  const translate = createTranslator(catalogs)
  const t = (key: string, params?: Record<string, string | number>) => translate("ru", key, params)
  return { useT: () => t, translate: t, useIntlLocale: () => "ru-RU", currentIntlLocale: () => "ru-RU" }
})
vi.mock("../../../lib/trpc", async () => {
  const { useSyncExternalStore } = await import("react")
  // The query cache, small: the tab reads it, `setData` changes it and the tab redraws.
  const overview = {
    getData: () => state.overview,
    setData: (_input: unknown, next: unknown) => {
      state.overview = typeof next === "function" ? (next as (current: unknown) => unknown)(state.overview) : next
      state.listeners.forEach((listener) => listener())
    },
  }
  const subscribe = (listener: () => void) => { state.listeners.add(listener); return () => { state.listeners.delete(listener) } }
  return {
    trpc: {
      useUtils: () => ({ agentToolsets: { overview } }),
      agentToolsets: {
        overview: { useQuery: () => ({ data: useSyncExternalStore(subscribe, () => state.overview) ?? undefined, error: state.overviewError, refetch: vi.fn() }) },
        update: { useMutation: () => ({ mutateAsync: state.update, isPending: false }) },
      },
      projects: { list: { useQuery: () => ({ data: state.projects }) } },
      studio: { catalog: { useQuery: () => ({ data: state.catalog, isLoading: false }) } },
    },
  }
})
vi.mock("../../agents/atoms", async () => {
  const { atom } = await import("jotai")
  return { dashboardSectionAtom: atom("chat"), desktopViewAtom: atom<string | null>("settings"), rootViewAtom: atom("workspace") }
})
vi.mock("sonner", () => ({ toast: { error: state.toastError, success: vi.fn() } }))

import { getDefaultStore } from "jotai"
import { dashboardSectionAtom, desktopViewAtom, rootViewAtom } from "../../agents/atoms"
import { model } from "../../studio/studio-test-fixtures"
import { click, keyDown, mountHost, typeInto } from "../../studio/studio-test-dom"
import { studioConnectionsRequestAtom } from "../../studio/studio-state"
import { AgentSpendSection } from "./agent-spend-section"
import { AgentToolsetsTab } from "./agent-toolsets-tab"
import { appStore } from "../../../lib/jotai-store"
import { settingsRouteAtom } from "../settings-state"

const view = (id: AgentToolsetId, patch: Partial<AgentToolsetView> = {}): AgentToolsetView => ({
  id, spec: AGENT_TOOLSETS[id], policy: { ...DEFAULT_AGENT_TOOLSET_POLICY }, available: true, unavailableReason: null, ...patch,
})
const overview = (patch: Partial<AgentToolsetsOverview> = {}, sets: Partial<Record<AgentToolsetId, Partial<AgentToolsetView>>> = {}): AgentToolsetsOverview => ({
  // The server's own order differs from the tab's on purpose.
  sets: [...AGENT_TOOLSET_IDS].reverse().map((id) => view(id, sets[id])),
  guard: { ...DEFAULT_AGENT_SPEND_GUARD },
  defaults: { image: null, video: null, speech: null, music: null, sfx: null, transcribe: null },
  agentMonthUsd: 3.4,
  agentMonthIncludesEstimates: true,
  ...patch,
})

// jsdom has no scrollIntoView; the project list keeps its active row in view.
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}

let dom: ReturnType<typeof mountHost>
const render = () => dom.render(<><AgentToolsetsTab /><AgentSpendSection /></>)
const row = (id: AgentToolsetId) => dom.host.querySelector(`[data-agent-toolset="${id}"]`) as HTMLElement
const sent = () => state.update.mock.calls.map((call) => call[0])
const blur = (element: Element) => React.act(async () => { element.dispatchEvent(new FocusEvent("focusout", { bubbles: true })) })

beforeEach(() => {
  dom = mountHost()
  state.overview = overview()
  state.overviewError = null
  state.projects = [{ id: "p1", name: "Каталог", path: "/srv/sites/catalog" }, { id: "p2", name: "Блог", path: "/srv/sites/blog" }]
  state.catalog = { models: [model({ label: "FLUX.2 Pro" })], errors: [], kind: "image", fetchedAt: 1 }
  state.update.mockReset()
  state.update.mockImplementation(async () => state.overview)
  state.toastError.mockReset()
})
afterEach(() => { dom.unmount(); state.listeners.clear(); document.body.innerHTML = "" })

describe("AgentToolsetsTab", () => {
  it("lists the nine sets in the tab's order, each with its own icon, a name, one line and a switch", async () => {
    await render()
    const rows = Array.from(dom.host.querySelectorAll("[data-agent-toolset]"))
    expect(rows.map((node) => node.getAttribute("data-agent-toolset"))).toEqual(["studio-image", "studio-video", "studio-audio", "studio-transcribe", "studio-providers", "media-process", "blender", "browser", "decisions"])
    expect(rows.map((node) => node.querySelector(".agent-tools-name")?.textContent)).toEqual(["Генерация фото", "Генерация видео", "Озвучка, музыка и звуки", "Текст из аудио", "Новые сервисы в Студии", "Обработка фото и видео", "Blender", "Браузер", "Поиск по большим файлам"])
    expect(new Set(rows.map((node) => node.querySelector("svg")?.getAttribute("data-gora-icon"))).size).toBe(9)
    for (const node of rows) {
      expect(node.querySelector(".agent-tools-text")?.textContent?.length).toBeGreaterThan(10)
      expect(node.querySelector("[data-agent-tools-switch]")?.getAttribute("aria-checked")).toBe("true")
    }
  })

  it("a switch writes the whole policy of its set, shows it at once and keeps the server's answer", async () => {
    await render()
    await click(row("blender").querySelector("[data-agent-tools-switch]"))
    expect(sent()).toEqual([{ policies: { blender: { ...DEFAULT_AGENT_TOOLSET_POLICY, enabled: false } } }])
    expect(agentToolsetsPatchSchema.safeParse(sent()[0]).success).toBe(true)
    expect(row("blender").querySelector("[data-agent-tools-switch]")?.getAttribute("aria-checked")).toBe("false")
    expect(row("browser").querySelector("[data-agent-tools-switch]")?.getAttribute("aria-checked")).toBe("true")
  })

  it("a failed save puts the old state back and says so", async () => {
    state.update.mockImplementation(async () => { throw new Error("offline") })
    await render()
    await click(row("browser").querySelector("[data-agent-tools-switch]"))
    expect(row("browser").querySelector("[data-agent-tools-switch]")?.getAttribute("aria-checked")).toBe("true")
    expect(state.toastError).toHaveBeenCalledTimes(1)
    expect(state.toastError.mock.calls[0]![0]).toBe("Не удалось сохранить")
  })

  it("«Главный чат» is offered only where the set can work there", async () => {
    await render()
    await click(row("blender").querySelector("[data-agent-tools-where]"))
    expect(row("blender").querySelector(".agent-tools-panel")).not.toBeNull()
    expect(row("blender").querySelector("[data-agent-tools-hub]")).toBeNull()
    expect(row("blender").querySelector("[data-agent-tools-where]")?.textContent).toBe("Все проекты")

    await click(row("browser").querySelector("[data-agent-tools-where]"))
    // One row is open at a time.
    expect(row("blender").querySelector(".agent-tools-panel")).toBeNull()
    expect(row("browser").querySelector("[data-agent-tools-where]")?.textContent).toBe("Везде")
    await click(row("browser").querySelector("[data-agent-tools-hub]"))
    expect(sent()).toEqual([{ policies: { browser: { ...DEFAULT_AGENT_TOOLSET_POLICY, hub: false } } }])
    expect(row("browser").querySelector("[data-agent-tools-where]")?.textContent).toBe("Все проекты")
  })

  it("«Проекты: выбранные» adds and removes projects by their paths", async () => {
    await render()
    await click(row("decisions").querySelector("[data-agent-tools-where]"))
    expect(row("decisions").querySelector("[data-agent-tools-projects]")).toBeNull()
    await click(Array.from(row("decisions").querySelectorAll('[data-studio-param="projects"] [role="radio"]')).find((node) => node.textContent === "Выбранные"))
    expect(sent().at(-1)).toEqual({ policies: { decisions: { ...DEFAULT_AGENT_TOOLSET_POLICY, projects: "selected" } } })
    expect(row("decisions").querySelector("[data-agent-tools-projects]")?.textContent).toContain("Проекты не выбраны")
    expect(row("decisions").querySelector("[data-agent-tools-where]")?.textContent).toBe("Только главный чат")

    await click(row("decisions").querySelector('[data-testid="settings-project-picker"]'))
    await click(Array.from(document.querySelectorAll(".settings-project-popover-items button, .settings-project-popover-items [role='option']")).find((node) => node.textContent?.includes("Блог")))
    expect(sent().at(-1)).toEqual({ policies: { decisions: { ...DEFAULT_AGENT_TOOLSET_POLICY, projects: "selected", projectPaths: ["/srv/sites/blog"] } } })
    expect(row("decisions").querySelector(".agent-tools-project")?.textContent).toBe("Блог")
    expect(row("decisions").querySelector("[data-agent-tools-where]")?.textContent).toBe("Главный чат и проекты: 1")
    // The list of projects to add has no «Новый проект» here.
    expect(document.querySelector(".settings-project-popover-footer")).toBeNull()

    await click(row("decisions").querySelector(".agent-tools-project button"))
    expect(sent().at(-1)).toEqual({ policies: { decisions: { ...DEFAULT_AGENT_TOOLSET_POLICY, projects: "selected", projectPaths: [] } } })
  })

  it("a set that cannot run says why in one line and keeps its switch", async () => {
    state.overview = overview({}, {
      "studio-image": { available: false, unavailableReason: "no-provider" },
      "media-process": { available: false, unavailableReason: "no-ffmpeg" },
      blender: { available: false, unavailableReason: "not-installed" },
      decisions: { available: false, unavailableReason: "something-new" },
    })
    await render()
    const reason = (id: AgentToolsetId) => row(id).querySelector("[data-agent-tools-unavailable]")
    expect(reason("studio-image")?.textContent).toBe("Сейчас не работает: в Студии не подключён сервис. Подключить в Студии")
    expect(reason("media-process")?.textContent).toBe("Сейчас не работает: на сервере нет программы для обработки видео (ffmpeg).")
    // Not the description's grey: the line has its own class.
    expect(reason("media-process")?.className).toContain("agent-tools-unavailable")
    expect(reason("blender")?.textContent).toBe("Сейчас не работает: Blender не установлен на сервере.")
    expect(reason("decisions")?.textContent).toBe("Сейчас не работает на этом сервере.")
    expect(reason("browser")).toBeNull()
    expect(reason("media-process")?.querySelector("button")).toBeNull()
    for (const id of ["studio-image", "media-process", "blender"] as const) {
      expect((row(id).querySelector("[data-agent-tools-switch]") as HTMLButtonElement).disabled).toBe(false)
    }
    await click(row("media-process").querySelector("[data-agent-tools-switch]"))
    expect(sent()).toEqual([{ policies: { "media-process": { ...DEFAULT_AGENT_TOOLSET_POLICY, enabled: false } } }])
  })

  it("«Подключить в Студии» leaves settings for Студия with its connections asked for", async () => {
    state.overview = overview({}, { "studio-video": { available: false, unavailableReason: "no-provider" } })
    await render()
    const store = getDefaultStore()
    store.set(studioConnectionsRequestAtom, false)
    await click(row("studio-video").querySelector("[data-agent-tools-connect]"))
    expect(store.get(studioConnectionsRequestAtom)).toBe(true)
    expect(store.get(dashboardSectionAtom)).toBe("studio")
    expect(store.get(rootViewAtom)).toBe("dashboard")
    expect(store.get(desktopViewAtom)).toBeNull()
    store.set(studioConnectionsRequestAtom, false)
  })

  it("the two Студия sets have a default model: none means the agent picks; picking and clearing save it", async () => {
    await render()
    await click(row("browser").querySelector("[data-agent-tools-where]"))
    expect(row("browser").querySelector("[data-agent-tools-model]")).toBeNull()
    await click(row("studio-image").querySelector("[data-agent-tools-where]"))
    const field = () => row("studio-image").querySelector('[data-agent-tools-model="image"]') as HTMLElement
    expect(field().textContent).toBe("Модель по умолчаниюагент выберет самНе выбрана")
    await click(field().querySelector("[data-agent-tools-model-trigger]"))
    expect(document.querySelector("[data-agent-tools-model-clear]")).toBeNull()
    await click(document.querySelector('[data-model="openrouter:black-forest-labs/flux.2-pro"]'))
    expect(sent().at(-1)).toEqual({ defaults: { image: "openrouter:black-forest-labs/flux.2-pro", video: null, speech: null, music: null, sfx: null, transcribe: null } })
    expect(field().querySelector("[data-agent-tools-model-trigger]")?.textContent).toBe("FLUX.2 Pro")

    await click(field().querySelector("[data-agent-tools-model-trigger]"))
    await click(document.querySelector("[data-agent-tools-model-clear]"))
    expect(sent().at(-1)).toEqual({ defaults: { image: null, video: null, speech: null, music: null, sfx: null, transcribe: null } })
  })

  it("sound has three default-model pickers (speech, music, effects), each offering only its own kind of sound; transcription has one", async () => {
    state.catalog = {
      models: [
        model({ provider: "fal", id: "tts/a", kind: "audio", audioKind: "speech", label: "Голос А" }),
        model({ provider: "fal", id: "music/b", kind: "audio", audioKind: "music", label: "Музыка Б" }),
        model({ provider: "fal", id: "sfx/c", kind: "audio", audioKind: "sfx", label: "Эффект В" }),
      ],
      errors: [], kind: "audio", fetchedAt: 1,
    }
    await render()
    await click(row("studio-audio").querySelector("[data-agent-tools-where]"))
    const fields = Array.from(row("studio-audio").querySelectorAll("[data-agent-tools-model]")).map((node) => node.getAttribute("data-agent-tools-model"))
    expect(fields).toEqual(["speech", "music", "sfx"])
    const music = row("studio-audio").querySelector('[data-agent-tools-model="music"]') as HTMLElement
    expect(music.querySelector(".studio-label")?.textContent).toContain("Модель по умолчанию: Музыка")
    await click(music.querySelector("[data-agent-tools-model-trigger]"))
    expect(Array.from(document.querySelectorAll("[data-model]")).map((node) => node.getAttribute("data-model"))).toEqual(["fal:music/b"])
    await click(document.querySelector('[data-model="fal:music/b"]'))
    expect(sent().at(-1)).toEqual({ defaults: { image: null, video: null, speech: null, music: "fal:music/b", sfx: null, transcribe: null } })
    expect(agentToolsetsPatchSchema.safeParse(sent().at(-1)).success).toBe(true)

    await click(row("studio-transcribe").querySelector("[data-agent-tools-where]"))
    expect(row("studio-transcribe").querySelectorAll("[data-agent-tools-model]")).toHaveLength(1)
    expect(row("studio-transcribe").querySelector('[data-agent-tools-model="transcribe"]')).not.toBeNull()
  })

  it("the guard fields save a valid sum and refuse a wrong one with the reason", async () => {
    await render()
    const input = (field: string) => dom.host.querySelector(`[data-agent-tools-money="${field}"]`) as HTMLInputElement
    expect(input("approveAboveUsd").value).toBe("0.50")
    expect(input("monthlyCapUsd").value).toBe("20")

    await typeInto(input("approveAboveUsd"), "1,5")
    await keyDown(input("approveAboveUsd"), "Enter")
    expect(sent()).toEqual([{ guard: { approveAboveUsd: 1.5, monthlyCapUsd: 20 } }])
    expect(agentToolsetsPatchSchema.safeParse(sent()[0]).success).toBe(true)
    expect(input("approveAboveUsd").value).toBe("1.50")

    for (const wrong of ["-1", "abc", "", "100001", "1.234"]) {
      await typeInto(input("monthlyCapUsd"), wrong)
      await blur(input("monthlyCapUsd"))
      expect(input("monthlyCapUsd").getAttribute("aria-invalid")).toBe("true")
      expect(dom.host.querySelector('[data-agent-tools-money-error="monthlyCapUsd"]')?.textContent).toBe("Введите сумму от 0 до $100000.00")
    }
    expect(sent()).toHaveLength(1)

    // 0 is a real choice: agents spend nothing.
    await typeInto(input("monthlyCapUsd"), "0")
    expect(input("monthlyCapUsd").getAttribute("aria-invalid")).toBeNull()
    await blur(input("monthlyCapUsd"))
    expect(sent().at(-1)).toEqual({ guard: { approveAboveUsd: 1.5, monthlyCapUsd: 0 } })
    expect(dom.host.querySelector("[data-agent-tools-money-error]")).toBeNull()
  })

  it("shows what agents spent this month, with ≈ when part of it is an estimate", async () => {
    await render()
    expect(dom.host.querySelector("[data-agent-spent]")?.textContent).toBe("≈ $3.40 из $20.00")
    expect(dom.host.querySelector("[data-agent-spent-reached]")).toBeNull()
    state.overview = overview({ agentMonthUsd: 2, agentMonthIncludesEstimates: false })
    await render()
    expect(dom.host.querySelector("[data-agent-spent]")?.textContent).toBe("$2.00 из $20.00")
    state.overview = overview({ agentMonthUsd: 0, agentMonthIncludesEstimates: true })
    await render()
    expect(dom.host.querySelector("[data-agent-spent]")?.textContent).toBe("$0 из $20.00")
  })

  it("the spent sum stands against the cap: red with the reason when the month is used up, alone when the cap is 0", async () => {
    state.overview = overview({ agentMonthUsd: 20.5, agentMonthIncludesEstimates: false })
    await render()
    expect(dom.host.querySelector("[data-agent-spent]")?.textContent).toBe("$20.50 из $20.00")
    expect(dom.host.querySelector("[data-agent-spent]")?.getAttribute("data-reached")).toBe("true")
    expect(dom.host.querySelector("[data-agent-spent-reached]")?.textContent).toBe("Лимит исчерпан: до следующего месяца агенты не генерируют")
    state.overview = overview({ agentMonthUsd: 2, agentMonthIncludesEstimates: false, guard: { approveAboveUsd: 0.5, monthlyCapUsd: 0 } })
    await render()
    expect(dom.host.querySelector("[data-agent-spent]")?.textContent).toBe("$2.00")
    expect(dom.host.querySelector("[data-agent-spent-reached]")).toBeNull()
  })

  it("a set that is off says «Выключено», never «Везде»; one that is on but works nowhere is marked", async () => {
    state.overview = overview({}, {
      browser: { policy: { ...DEFAULT_AGENT_TOOLSET_POLICY, enabled: false } },
      decisions: { policy: { ...DEFAULT_AGENT_TOOLSET_POLICY, hub: false, projects: "selected" } },
    })
    await render()
    const where = (id: AgentToolsetId) => row(id).querySelector("[data-agent-tools-where]")!
    expect(where("browser").textContent).toBe("Выключено")
    expect(where("browser").getAttribute("data-off")).toBe("true")
    expect(where("decisions").textContent).toBe("Нигде")
    expect(where("decisions").getAttribute("data-nowhere")).toBe("true")
    expect(where("blender").getAttribute("data-off")).toBeNull()
    expect(where("blender").getAttribute("data-nowhere")).toBeNull()
    // The pill of a switched-off set still opens the panel.
    await click(where("browser"))
    expect(row("browser").querySelector(".agent-tools-panel")).not.toBeNull()
  })

  it("paid sets say so with a link to the spending limit on «Провайдеры и лимиты»; free ones do not", async () => {
    await render()
    const paid = (id: AgentToolsetId) => row(id).querySelector("[data-agent-tools-paid]")
    expect(AGENT_TOOLSET_IDS.filter((id) => paid(id))).toEqual(["studio-image", "studio-video", "studio-audio", "studio-transcribe"])
    expect(paid("studio-image")?.textContent).toBe("Платно: предел расходов")
    await click(paid("studio-video"))
    await vi.waitFor(() => expect(appStore.get(settingsRouteAtom)).toMatchObject({ group: "ai", section: "providers", anchor: "agent-spend" }))
  })

  it("a failed load says so with «Повторить», never as an empty list", async () => {
    state.overview = null
    state.overviewError = new Error("down")
    await render()
    expect(dom.host.querySelector("[data-agent-toolset]")).toBeNull()
    expect(dom.host.querySelector("[data-agent-tools-error]")?.textContent).toBe("Не удалось загрузить инструменты агентовПовторить")
  })
})
