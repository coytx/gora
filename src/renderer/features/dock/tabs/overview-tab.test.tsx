// @vitest-environment jsdom
import { Provider, createStore } from "jotai"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "../../../components/ui/tooltip"
import { currentTodosAtomFamily } from "../../agents/atoms"
import { overviewCollapsedAtom } from "./tab-state"

let planText: string | undefined
const openPanel = vi.fn()
vi.mock("../use-dock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../use-dock")>()),
  useDock: () => ({ openPanel }),
}))
vi.mock("../../../lib/trpc", () => ({
  trpc: { files: { readFile: { useQuery: () => ({ data: planText, refetch: vi.fn() }) } } },
}))
vi.mock("../../details-sidebar/widget-section", () => ({
  WidgetSection: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
}))
vi.mock("../../session-panel/session-panel", () => ({
  SessionPanel: (props: { chatId: string; subChatId: string | null; onOpenMcpSettings?: () => void }) => (
    <button data-testid="session-panel" data-chat={props.chatId} data-sub={props.subChatId ?? ""} onClick={props.onOpenMcpSettings} />
  ),
}))
vi.mock("../../details-sidebar/sections/plans-widget", () => ({ PlansWidget: () => <div data-testid="plan-runs" /> }))

import { OverviewTab, type OverviewTabProps } from "./overview-tab"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
beforeEach(() => {
  planText = undefined
  openPanel.mockReset()
  // the atoms persist to localStorage, which jsdom shares between tests
  localStorage.clear()
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

function baseProps(over: Partial<OverviewTabProps> = {}): OverviewTabProps {
  return { chatId: "chat-1", activeSubChatId: "sc-1", planPath: null, mode: "agent", ...over }
}

async function render(props: OverviewTabProps, store = createStore()) {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () =>
    root!.render(
      <Provider store={store}>
        <TooltipProvider>
          <OverviewTab {...props} />
        </TooltipProvider>
      </Provider>,
    ),
  )
  return store
}
const text = () => document.body.textContent ?? ""
const button = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes(label))
const iconButton = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.getAttribute("aria-label") === label)

function withSteps() {
  const store = createStore()
  store.set(currentTodosAtomFamily("sc-1"), {
    creationToolCallId: null,
    todos: [
      { content: "Модель", status: "completed" },
      { content: "Вкладки", status: "in_progress", activeForm: "Пишу вкладки" },
      { content: "Подключение", status: "pending" },
    ],
  })
  return store
}

describe("Шаги", () => {
  it("lists the steps with the count of finished ones", async () => {
    await render(baseProps(), withSteps())
    expect(text()).toContain("Шаги")
    expect(text()).toContain("1/3")
    expect(text()).toContain("Модель")
    expect(text()).toContain("Пишу вкладки")
    expect(text()).toContain("Подключение")
  })

  it("is absent when the sub-chat has no steps", async () => {
    await render(baseProps())
    expect(text()).not.toContain("Шаги")
  })

  it("folds on a click, keeps the current step visible and remembers the fold", async () => {
    const store = await render(baseProps(), withSteps())
    await act(async () => button("Шаги")!.click())
    expect(store.get(overviewCollapsedAtom)).toEqual({ steps: true })
    expect(text()).not.toContain("Модель")
    expect(text()).toContain("Пишу вкладки")
    await act(async () => button("Шаги")!.click())
    expect(text()).toContain("Модель")
  })
})

describe("План", () => {
  const plan = "# Каркас дока\n\nСобрать два дока без перекрытий.\n\n## Шаги\n- модель"

  it("has no plan section without a plan", async () => {
    await render(baseProps())
    expect(text()).not.toContain("Каркас дока")
    expect(iconButton("Открыть план")).toBeUndefined()
  })

  it("shows the title and the first lines, and «Открыть план» asks the dock for the tab", async () => {
    planText = plan
    await render(baseProps({ planPath: "/p/plan.md" }))
    expect(text()).toContain("Каркас дока")
    expect(text()).toContain("Собрать два дока без перекрытий. модель")
    expect(text()).toContain("1 раздел")
    await act(async () => iconButton("Открыть план")!.click())
    expect(openPanel).toHaveBeenCalledWith("plan", { reveal: { kind: "plan", planPath: "/p/plan.md" } })
  })

  it("«Собрать по плану» is only offered in plan mode", async () => {
    planText = plan
    const onBuildPlan = vi.fn()
    await render(baseProps({ planPath: "/p/plan.md", mode: "agent", onBuildPlan }))
    expect(button("Собрать по плану")).toBeUndefined()
    await act(async () => root?.unmount())
    root = null
    document.body.innerHTML = ""
    await render(baseProps({ planPath: "/p/plan.md", mode: "plan", onBuildPlan }))
    await act(async () => button("Собрать по плану")!.click())
    expect(onBuildPlan).toHaveBeenCalledTimes(1)
  })
})

describe("Запуски плана", () => {
  it("is folded by default and opens on a click", async () => {
    await render(baseProps())
    expect(document.querySelector('[data-testid="plan-runs"]')).toBeNull()
    await act(async () => button("Запуски плана")!.click())
    expect(document.querySelector('[data-testid="plan-runs"]')).not.toBeNull()
  })
})

describe("Сессия", () => {
  it("opens with the session panel of the active sub-chat, above the steps", async () => {
    await render(baseProps(), withSteps())
    const panel = document.querySelector('[data-testid="session-panel"]') as HTMLElement
    expect(panel.dataset.chat).toBe("chat-1")
    expect(panel.dataset.sub).toBe("sc-1")
    expect(panel.compareDocumentPosition(button("Шаги")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("hands the MCP settings to the panel's connectors", async () => {
    const onOpenMcpSettings = vi.fn()
    await render(baseProps({ onOpenMcpSettings }))
    await act(async () => (document.querySelector('[data-testid="session-panel"]') as HTMLElement).click())
    expect(onOpenMcpSettings).toHaveBeenCalledTimes(1)
  })
})
