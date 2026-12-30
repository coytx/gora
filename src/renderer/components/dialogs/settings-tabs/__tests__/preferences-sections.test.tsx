import React from "react"
import { parse } from "parse5"
import { renderToStaticMarkup } from "react-dom/server"
import { TooltipProvider } from "../../../ui/tooltip"
import { Provider, createStore } from "jotai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Exercise opening effects without a browser or IPC. UI primitives are replaced
// at the rendering boundary; preference hooks and the Jotai store remain real.
const fixture = vi.hoisted(() => ({ store: null as any, codex: { models: [] as Array<{ id: string; name: string }>, defaultModelId: null as string | null, isReady: true, isLoading: false, isFetching: false, error: null as string | null, retry: async () => {} }, realSidebar: false, profileHarness: null as { slots: unknown[]; cursor: number } | null, effects: [] as Array<() => unknown>, available: true, runtime: { kind: "local", status: "local", fence: null } as { kind: string; status: string; fence: object | null }, queries: [] as string[], selections: [] as Array<{ value: string; change: (value: string) => void }>, questionWait: "stop-6h", saveQuestionWait: vi.fn(), parallelTasks: 8, saveParallelTasks: vi.fn(), routing: "main-first", routingDeadline: 10, saveRouting: vi.fn() }))
// Components are invoked directly here (no React renderer), so the language hook must not use React context: serve Russian.
vi.mock("../../../../lib/i18n", async () => {
  const { catalogs } = await import("../../../../../shared/i18n/catalogs")
  const { createTranslator } = await import("../../../../../shared/i18n")
  const translateIn = createTranslator(catalogs)
  const translate = (key: string, params?: Record<string, string | number | null | undefined>) => translateIn("ru", key, params)
  return { translate, useT: () => translate }
})
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react")
  return {
    ...actual,
    useEffect: (effect: () => unknown) => { fixture.effects.push(effect) },
    // Profile's actual async handlers run against persistent state slots. Other
    // tests keep React/Jotai hooks real; no browser implementation is needed.
    useState: (initial: unknown) => {
      const harness = fixture.profileHarness
      if (!harness) return actual.useState(initial)
      const index = harness.cursor++
      if (!(index in harness.slots)) harness.slots[index] = typeof initial === "function" ? initial() : initial
      return [harness.slots[index], (next: unknown) => { harness.slots[index] = typeof next === "function" ? next(harness.slots[index]) : next }]
    },
    useRef: (initial: unknown) => {
      const harness = fixture.profileHarness
      if (!harness) return actual.useRef(initial)
      const index = harness.cursor++
      if (!(index in harness.slots)) harness.slots[index] = { current: initial }
      return harness.slots[index]
    },
    useCallback: (callback: (...args: never[]) => unknown, dependencies: readonly unknown[]) => fixture.profileHarness ? callback : actual.useCallback(callback, dependencies),
  }
})
vi.mock("../../../../lib/atoms", async () => {
  const { atom } = await import("jotai")
  return Object.fromEntries(Object.entries({
    agentsSettingsDialogActiveTabAtom: "preferences", autoAdvanceTargetAtom: "next", ctrlTabTargetAtom: "workspaces",
    defaultAgentModeAtom: "agent", defaultWorkspaceCodexModelIdAtom: "saved-main-model", defaultWorkspaceCodexThinkingAtom: "saved-thinking",
    defaultWorkspaceCursorModelIdAtom: "saved-cursor", defaultWorkspaceModelIdAtom: "saved-claude", defaultWorkspaceProviderAtom: "codex",
    lastSelectedAgentIdAtom: "codex", lastSelectedModelIdAtom: "saved-claude", defaultSubagentCodexModelIdAtom: "saved-subagent-model",
    defaultSubagentCodexThinkingAtom: "saved-subagent-thinking", defaultSubagentCursorModelIdAtom: "saved-subagent-cursor",
    defaultSubagentModelIdAtom: "saved-subagent-claude", defaultSubagentProviderAtom: "codex", desktopNotificationsEnabledAtom: true,
    enableTasksAtom: true, extendedThinkingEnabledAtom: false, hiddenModelsAtom: [], notifyWhenFocusedAtom: false,
    soundNotificationsEnabledAtom: true, preferredEditorAtom: "cursor", terminalPredictiveEchoAtom: "auto", showWorkspaceIconAtom: true, alwaysExpandTodoListAtom: false, historyEnabledAtom: true, customHotkeysAtom: { version: 1, bindings: {} }, betaKanbanEnabledAtom: true,
  }).map(([name, value]) => [name, atom(value)]))
})
vi.mock("../../../../features/agents/hooks/use-provider-availability", () => ({
  useProviderAvailability: () => {
    fixture.queries.push("providers")
    return { data: { providers: Object.fromEntries(["cursor", "claude-code", "codex", "kimi", "opencode", "qwen"].map(id => [id, { available: id === "cursor" || (id === "codex" && fixture.available) }])) } }
  },
}))
vi.mock("../../../../features/agents/hooks/use-claude-models", () => ({
  useClaudeModels: () => { fixture.queries.push("claude"); return { models: [], isReady: true, isLoading: false, isFetching: false, error: null, retry: vi.fn() } },
}))
vi.mock("../../../../features/agents/components/claude-model-catalog-status", () => ({ ClaudeModelCatalogStatus: () => null }))
vi.mock("../../../../features/agents/hooks/use-codex-models", () => ({ useCodexModels: () => fixture.codex }))
vi.mock("../../../../features/agents/components/agent-model-selector", () => ({ cursorModelShortLabel: (id: string) => id }))
vi.mock("../../../../lib/jotai-store", () => ({ appStore: { get: (atom: any) => fixture.store.get(atom) } }))
vi.mock("../../../../lib/runtime-target", () => ({ getProfileKey: () => "local", useRuntimeTarget: () => ({ target: fixture.runtime }), isProfileFenced: (target: { fence?: unknown } | null) => Boolean(target?.fence) }))
vi.mock("../../../../lib/trpc", () => ({ trpc: {
  subagents: {
    defaults: { useQuery: (_: unknown, options: any) => ({ data: null, isSuccess: options.enabled, refetch: vi.fn() }) },
    catalog: { useQuery: (_: unknown, options: any) => ({ data: { providers: ["cursor", "codex", "claude-code", "kimi", "opencode", "qwen"].map(id => ({ id, label: id, codingSubagentSupported: true, available: id === "cursor" || fixture.available, modelSource: "runtime", models: id === "codex" ? fixture.codex.models : [], supportsProviderDefault: true, stale: false })) }, isSuccess: options.enabled, refetch: vi.fn() }) },
    saveDefaults: { useMutation: () => ({ mutateAsync: vi.fn() }) },
  },
  acpEngine: { cursorModels: { useQuery: () => { fixture.queries.push("cursor"); return {} } } },
  claudeSettings: {
    getIncludeCoAuthoredBy: { useQuery: () => { fixture.queries.push("signature"); return { data: true, refetch: vi.fn() } } },
    setIncludeCoAuthoredBy: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
  },
  runs: {
    askUserWait: { useQuery: () => { fixture.queries.push("questionWait"); return { data: { mode: fixture.questionWait }, refetch: vi.fn(), isLoading: false, error: null } } },
    setAskUserWait: { useMutation: () => ({ mutate: fixture.saveQuestionWait, isPending: false, error: null }) },
  },
  results: { captureMode: { useQuery: () => ({ data: undefined, refetch: vi.fn() }) }, setAutoShots: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) } },
  agentProcesses: { settings: { useQuery: () => ({ data: undefined }) }, setSettings: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) } },
  projectOrchestrator: {
    concurrency: { useQuery: () => { fixture.queries.push("parallelTasks"); return { data: { limit: fixture.parallelTasks, default: 8, min: 1, max: 50 }, refetch: vi.fn(), isLoading: false, error: null } } },
    setConcurrency: { useMutation: () => ({ mutate: fixture.saveParallelTasks, isPending: false, error: null }) },
    questionRouting: { useQuery: () => ({ data: { routing: fixture.routing, global: fixture.routing, deadlineMinutes: fixture.routingDeadline, globalDeadlineMinutes: fixture.routingDeadline, own: null, limits: { min: 1, max: 240 } }, refetch: vi.fn(), isLoading: false, error: null }) },
    setQuestionRouting: { useMutation: () => ({ mutate: fixture.saveRouting, isPending: false, error: null }) },
  },
} }))
vi.mock("../../../ui/select", () => ({
  Select: ({ children, value, onValueChange }: { children: React.ReactNode; value: string; onValueChange: (value: string) => void }) => {
    fixture.selections.push({ value, change: onValueChange })
    return <div>{children}</div>
  },
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
}))
vi.mock("../../../ui/dropdown-menu", () => {
  const Wrapper = ({ children }: { children: React.ReactNode }) => <div>{children}</div>
  return Object.fromEntries(["DropdownMenu", "DropdownMenuContent", "DropdownMenuItem", "DropdownMenuSeparator", "DropdownMenuSub", "DropdownMenuSubContent", "DropdownMenuSubTrigger", "DropdownMenuTrigger"].map(name => [name, Wrapper]))
})
// Model choice lives in the shared models pane, covered by its own tests.
vi.mock("../../../../features/settings/janitor-settings", () => ({ JanitorSettings: () => null })) // its own queries are not under test here
vi.mock("../../../../features/settings/models/models-settings-pane", () => ({ ModelsSettingsPane: () => { fixture.queries.push("models"); return <div>MODELS_PANE</div> } }))
vi.mock("../../../ui/switch", () => ({ Switch: ({ checked }: { checked: boolean }) => <input type="checkbox" checked={checked} readOnly /> }))

vi.mock("../../../../features/agents/atoms", async () => {
  const { atom } = await import("jotai")
  return { settingsKeyboardSidebarWidthAtom: atom(240) }
})
vi.mock("../../../ui/resizable-sidebar", async () => {
  const actual = await vi.importActual<typeof import("../../../ui/resizable-sidebar")>("../../../ui/resizable-sidebar")
  return { ResizableSidebar: (props: React.ComponentProps<typeof actual.ResizableSidebar>) => fixture.realSidebar ? <actual.ResizableSidebar {...props} /> : <aside>{props.children}</aside> }
})

import { AgentsProfileTab } from "../agents-profile-tab"
import { ChatViewSettings } from "../../../../features/settings/chat-view-settings"
import { AgentsKeyboardTab } from "../agents-keyboard-tab"
import * as atoms from "../../../../lib/atoms"
import { AgentsPreferencesTab } from "../agents-preferences-tab"

function open(store: ReturnType<typeof createStore>, section: "all" | "general" | "defaults" | "behavior") {
  fixture.store = store
  const html = renderToStaticMarkup(<Provider store={store}><AgentsPreferencesTab section={section} embedded /></Provider>)
  const effects = fixture.effects.splice(0)
  for (const effect of effects) effect()
  return html
}

beforeEach(() => { fixture.codex = { models: [], defaultModelId: null, isReady: true, isLoading: false, isFetching: false, error: null, retry: async () => {} }; fixture.realSidebar = false; fixture.profileHarness = null; fixture.effects = []; fixture.queries = []; fixture.selections = []; fixture.available = true; fixture.questionWait = "stop-6h"; fixture.saveQuestionWait.mockReset(); fixture.parallelTasks = 8; fixture.saveParallelTasks.mockReset(); fixture.routing = "main-first"; fixture.routingDeadline = 10; fixture.saveRouting.mockReset(); fixture.runtime = { kind: "local", status: "local", fence: null }; vi.stubGlobal("window", { innerWidth: 1200, addEventListener: vi.fn(), removeEventListener: vi.fn() }) })

afterEach(() => { vi.unstubAllGlobals() })

describe("preference sections", () => {
  it("everyday preferences do not mount AI catalogue or signature queries", () => {
    const html = open(createStore(), "general")
    expect(html).toContain("Уведомления")
    expect(html).toContain("Предпочитаемый редактор")
    // The three notification switches became two (the third shows up under «Уведомления» only while it is on).
    expect(html).toContain("Звук")
    expect(html).toContain("Показывать, даже когда окно Gora открыто")
    expect(html).not.toContain("Звуковые уведомления")
    // The terminal is not about looks; how chats look is «Внешний вид» → «Чаты».
    expect(html).toContain("Мгновенный ввод в терминале")
    const chats = renderToStaticMarkup(<Provider store={createStore()}><ChatViewSettings /></Provider>)
    for (const text of ["Иконка проекта", "Разворачивать список задач"]) { expect(html).not.toContain(text); expect(chats).toContain(text) }
    expect(html).not.toContain("Модель основного агента")
    expect(html).not.toContain("Уровень размышлений")
    expect(fixture.queries).toEqual([])
  })

  it.each(["defaults", "behavior"] as const)("does not mount %s profile queries while the local profile is fenced", (section) => {
    fixture.runtime.fence = { serverId: "moved-profile" }
    const html = open(createStore(), section)
    expect(fixture.queries).toEqual([])
    expect(html).toContain("профиль перенесён на сервер")
  })

  it("does not substitute local provider queries when the active server is disconnected", () => {
    fixture.runtime = { kind: "server", status: "offline", fence: null }
    const html = open(createStore(), "defaults")
    expect(fixture.queries).toEqual([])
    expect(html).toContain("Сервер недоступен")
  })

  it("defaults and behavior expose their controls independently", () => {
    const defaults = open(createStore(), "defaults")
    expect(defaults).toContain("MODELS_PANE")
    expect(defaults).not.toContain("Уровень размышлений")
    expect(fixture.queries).toEqual(["models"])
    fixture.queries = []
    const behavior = open(createStore(), "behavior")
    // The level is picked at the composer and in Models: no control-less row here.
    expect(behavior).not.toContain("Уровень размышлений")
    expect(behavior).toContain("Режим новых агентов")
    expect(behavior).toContain("Подпись коммитов")
    expect(behavior).toContain("Помощники")
    expect(behavior).toContain("Откат сообщений")
    expect(behavior).not.toContain("Планирование и мышление")
    expect(behavior).not.toContain("MODELS_PANE")
    expect(fixture.queries).toEqual(["signature", "questionWait", "parallelTasks"])
  })

  it("behavior offers the four waits for an agent's question and saves the picked one on the runtime", () => {
    fixture.questionWait = "stop-24h"
    const html = open(createStore(), "behavior")
    expect(html).toContain("Ожидание ответа на вопрос агента")
    for (const label of ["6 часов, затем остановить", "24 часа, затем остановить", "Без ограничения", "6 часов, затем продолжить самому"]) {
      expect(html).toContain(label)
    }
    const select = fixture.selections.find((selection) => selection.value === "stop-24h")
    expect(select, "the stored wait is the selected one").toBeDefined()
    select!.change("continue-6h")
    expect(fixture.saveQuestionWait).toHaveBeenCalledWith({ mode: "continue-6h" })
  })

  it("behavior has «Параллельных задач в проекте» (default 8, 1 to 50) and saves the picked number on the runtime", () => {
    fixture.parallelTasks = 12
    const html = open(createStore(), "behavior")
    expect(html).toContain("Параллельных задач в проекте")
    const select = fixture.selections.find((selection) => selection.value === "12")
    expect(select, "the stored limit is the selected one").toBeDefined()
    select!.change("20")
    expect(fixture.saveParallelTasks).toHaveBeenCalledWith({ limit: 20 })
    // A stored value that is not one of the usual steps is still offered.
    fixture.parallelTasks = 7
    expect(open(createStore(), "behavior")).toContain(">7<")
  })
})

describe("question routing in the global agent settings", () => {
  it("explains in plain words who is asked first, offers the two choices and the wait time, and saves them globally", () => {
    fixture.routingDeadline = 15
    const html = open(createStore(), "behavior")
    expect(html).toContain("Вопросы от агентов задач")
    expect(html).toContain("Всё сам")
    expect(html).toContain("Простое сам")
    expect(html).toContain("Всегда меня")
    expect(html).toContain("Простое и обратимое решает главный агент")
    expect(html).toContain("Сколько ждать главного агента")
    expect(html).toContain("15 мин")
    // Global: no «as in general settings» choice.
    expect(html).not.toContain("Как в общих настройках")
    const select = fixture.selections.find((selection) => selection.value === "15")
    expect(select, "the stored wait is the selected one").toBeDefined()
    select!.change("30")
    expect(fixture.saveRouting).toHaveBeenCalledWith({ deadlineMinutes: 30 })
  })

  it("with «always ask me» the wait time is not shown: the main agent is not in the chain", () => {
    fixture.routing = "always-owner"
    const html = open(createStore(), "behavior")
    expect(html).toContain("Каждый вопрос задачи приходит вам")
    expect(html).not.toContain("Сколько ждать главного агента")
  })

  it("with «all myself» the description names that mode only, and the wait time is not shown: the owner is never the fallback", () => {
    fixture.routing = "autonomous"
    const html = open(createStore(), "behavior")
    expect(html).toContain("отвечает на все вопросы задач сам и пишет решения в журнал")
    expect(html).not.toContain("Каждый вопрос задачи приходит вам")
    expect(html).not.toContain("Простое и обратимое решает главный агент")
    expect(html).not.toContain("Сколько ждать главного агента")
  })
})

describe("keyboard settings", () => {
  it("is one list: each shortcut is a row whose keys are edited in place, with no list-and-detail frame", () => {
    const html = renderToStaticMarkup(<Provider store={createStore()}><AgentsKeyboardTab embedded /></Provider>)
    expect(html).toContain('data-shortcut-id="open-settings"')
    expect(html).not.toContain("settings-collection-detail")
    expect(html).not.toContain("cursor-col-resize")
    expect(html).toContain('aria-label="Записать сочетание клавиш: ')
    expect(html).not.toContain("Нажмите на поле, чтобы записать новое сочетание")
  })

  it("a shortcut with a fixed handler shows its real keys and is not offered for recording", () => {
    const store = createStore()
    store.set(atoms.customHotkeysAtom, { version: 1, bindings: { "undo-archive": "cmd+shift+j" } })
    const html = renderToStaticMarkup(<Provider store={store}><AgentsKeyboardTab embedded /></Provider>)
    const row = html.slice(html.indexOf('data-shortcut-id="undo-archive"')).split('data-shortcut-id=')[1]!
    expect(row).toContain('data-fixed="true"')
    expect(row).not.toContain("<button")
    expect(row).toContain(">Z</kbd>")
  })

  it("does not capture the global search shortcut while its retained pane is hidden", () => {
    const addEventListener = vi.fn()
    vi.stubGlobal("document", { addEventListener, removeEventListener: vi.fn() })
    renderToStaticMarkup(<Provider store={createStore()}><AgentsKeyboardTab embedded active={false} /></Provider>)
    for (const effect of fixture.effects.splice(0)) effect()
    expect(addEventListener).not.toHaveBeenCalled()
  })

  it("shows the saved binding in the row with a way back to the default", () => {
    const store = createStore()
    store.set(atoms.customHotkeysAtom, { version: 1, bindings: { "open-settings": "cmd+shift+j" } })
    const html = renderToStaticMarkup(<Provider store={store}><TooltipProvider><AgentsKeyboardTab embedded initialSelection={{ itemId: "open-settings" }} /></TooltipProvider></Provider>)
    const row = html.slice(html.indexOf('data-shortcut-id="open-settings"'))
    expect(row.slice(0, row.indexOf('data-shortcut-id', 10) > 0 ? row.indexOf('data-shortcut-id', 10) : undefined)).toContain(">J</kbd>")
    expect(html).toContain('aria-label="Вернуть сочетание по умолчанию"')
  })
})


describe("profile blur save", () => {
  it.each([
    { description: "retains a newer name draft when an earlier save resolves", draft: "New draft B", response: "Name A", expected: "New draft B" },
    { description: "applies a normalized name when the submitted draft is still current", draft: "Name A", response: "Name A normalized", expected: "Name A normalized" },
  ])("$description", async ({ draft, response, expected }) => {
    fixture.profileHarness = { slots: [], cursor: 0 }
    let finishSave!: (user: { id: string; email: string; name: string; imageUrl: null; username: null }) => void
    const savedUser = { id: "owner", email: "owner@example.test", name: "Original", imageUrl: null, username: null }
    const updateUser = vi.fn(() => new Promise<typeof savedUser>(resolve => { finishSave = resolve }))
    vi.stubGlobal("window", { innerWidth: 1200, addEventListener: vi.fn(), removeEventListener: vi.fn(), desktopApi: { getUser: async () => savedUser, updateUser } })
    const render = () => { fixture.profileHarness!.cursor = 0; return AgentsProfileTab({ embedded: true }) }
    const nameInput = (node: React.ReactNode): React.ReactElement<{ id: string; value: string; onChange: (event: { target: { value: string } }) => void; onBlur: () => Promise<void> }> | undefined => {
      if (!React.isValidElement<{ id?: string; children?: React.ReactNode }>(node)) return undefined
      if (node.props.id === "settings-profile-name") return node as ReturnType<typeof nameInput>
      for (const child of React.Children.toArray(node.props.children)) {
        const found = nameInput(child)
        if (found) return found
      }
      return undefined
    }
    render()
    for (const effect of fixture.effects.splice(0)) effect()
    await Promise.resolve()
    nameInput(render())!.props.onChange({ target: { value: "Name A" } })
    const submitted = nameInput(render())!
    const pending = submitted.props.onBlur()
    expect(updateUser).toHaveBeenCalledWith({ name: "Name A" })
    submitted.props.onChange({ target: { value: draft } })
    expect(nameInput(render())!.props.value).toBe(draft)
    finishSave({ ...savedUser, name: response })
    await pending
    expect(nameInput(render())!.props.value).toBe(expected)
  })
})
