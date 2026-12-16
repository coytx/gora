// @vitest-environment jsdom
/**
 * The multi-select wiring of the Projects sidebar (ProjectsSection + ProjectChatRow): clicks and keys on the rows,
 * Esc only inside the list, the selection ending on navigation or when its rows are hidden, the bulk menu of a
 * selected row, and no leak into the beta Kanban's selection atom.
 */
import { Provider, createStore } from "jotai"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const data = vi.hoisted(() => ({
  overview: [
    { id: "p1", name: "Helpdesk", path: "/w/helpdesk", projectChatId: "main1", tasks: [{ id: "t1", taskChatId: "task1", title: "Task", status: "done", provider: "codex", attention: null, dismissed: false }] },
    { id: "p2", name: "Other", path: "/w/other", projectChatId: "main2", tasks: [] },
  ],
}))

vi.mock("../../../lib/trpc", () => {
  const mutation = () => ({ mutate: () => {}, mutateAsync: async () => ({ chatId: "main1", created: false }) })
  const utils: unknown = new Proxy(() => {}, { get: (_target, key) => (key === "then" ? undefined : key === "invalidate" ? async () => {} : utils) })
  return {
    trpc: {
      macMirror: { projects: { useQuery: () => ({ data: [] }) }, applyForChat: { useQuery: () => ({ data: null }) } }, 
      results: { chatStates: { useQuery: () => ({ data: {} }) } },
      projectOrchestrator: {
        overview: { useQuery: () => ({ data: data.overview, isLoading: false, error: null, refetch: () => {} }) },
        ensure: { useMutation: mutation },
        resolveChatAttention: { useMutation: mutation },
      },
      projects: {
        missingPaths: { useQuery: () => ({ data: { ids: [] } }) },
        rename: { useMutation: mutation },
        purgePlan: { useQuery: () => ({ data: undefined, isLoading: false, error: null }) },
        purgeMany: { useMutation: () => ({ mutateAsync: async () => ({ jobId: null, projects: [] }) }) },
        purgeJobs: { useQuery: () => ({ data: [] }) },
        deleteMany: { useMutation: mutation },
        deletePlan: { useQuery: () => ({ data: undefined, isLoading: false, error: null }) },
      },
      useUtils: () => utils,
    },
  }
})
vi.mock("../../../lib/runtime-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/runtime-target")>()),
  useRuntimeTarget: () => ({ target: null }),
}))
vi.mock("../hooks", () => ({ useDefaultOrchestratorEngine: () => ({ provider: "claude-code", model: "m" }) }))
vi.mock("../task-actions", () => ({ useRefreshTasks: () => () => {} }))
vi.mock("../../agents/components/agents-rename-subchat-dialog", () => ({ AgentsRenameSubChatDialog: () => null }))
vi.mock("../../agents/lib/export-chat", () => ({ exportChat: () => {}, copyChat: () => {} }))
vi.mock("../../../lib/hotkeys", () => ({ useResolvedHotkeyDisplay: () => null }))
// The context menu as plain data: its action ids, and a button per action to run it
vi.mock("../../dashboard/entity-actions", () => ({
  EntityContextMenu: ({ actions, children }: { actions: { id: string; hidden?: boolean; onSelect?: () => void }[]; children: React.ReactNode }) => (
    <div data-menu={actions.filter((a) => !a.hidden).map((a) => a.id).join(",")}>
      {children}
      <span hidden>{actions.map((a) => <button key={a.id} type="button" data-menu-action={a.id} onClick={() => a.onSelect?.()} />)}</span>
    </div>
  ),
  EntityActionsButton: () => null,
}))

import { TooltipProvider } from "../../../components/ui/tooltip"
import { selectedAgentChatIdsAtom } from "../../../lib/atoms"
import type { SidebarChat } from "../project-chat-row"
import { ProjectsSection } from "../projects-section"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const chat = (id: string, projectId: string, minutesAgo: number): SidebarChat =>
  ({ id, name: `Chat ${id}`, branch: null, updatedAt: new Date(Date.UTC(2026, 10, 7, 12, 0) - minutesAgo * 60_000), projectId })
const CHATS = new Map<string, SidebarChat[]>([
  ["p1", [chat("c1", "p1", 1), chat("c2", "p1", 2), chat("c3", "p1", 3), chat("task1", "p1", 4)]],
  ["p2", [chat("d1", "p2", 5)]],
])

let root: Root | null = null
let store = createStore()
const handlers = {
  onOpenChat: vi.fn(),
  onNewChat: vi.fn(),
  onSelectDraft: vi.fn(),
  onArchiveChats: vi.fn(),
  onDeleteChats: vi.fn(async () => true),
}

beforeEach(() => {
  localStorage.clear()
  // Every project expanded
  localStorage.setItem("project-orchestrator:collapsed-projects", "[]")
  for (const fn of Object.values(handlers)) fn.mockClear()
  store = createStore()
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

function element(selectedChatId: string | null, selectedDraftId: string | null = null) {
  return (
    <Provider store={store}>
      <TooltipProvider>
        <ProjectsSection
          selectedChatId={selectedChatId} selectedDraftId={selectedDraftId} chatsByProject={CHATS} drafts={[]}
          loadingChatIds={new Set()} unseenChanges={new Set()} workspacePendingPlans={new Set()} workspacePendingQuestions={new Set()}
          workspaceFileStats={new Map()} justCreatedIds={new Set()} chatIndexById={new Map()} focusedChatIndex={-1}
          onOpenChat={handlers.onOpenChat} onNewChat={handlers.onNewChat} onAddProject={() => {}} onArchiveChat={() => {}}
          onArchiveChats={handlers.onArchiveChats} onDeleteChats={handlers.onDeleteChats}
          onRenameChat={() => {}} onCopyBranch={() => {}} onDeleteChat={() => {}} onSelectDraft={handlers.onSelectDraft} onDeleteDraft={() => {}}
          onRowMouseEnter={() => {}} onRowMouseLeave={() => {}} nameRefCallback={() => {}} formatTime={() => "1м"}
        />
      </TooltipProvider>
    </Provider>
  )
}

async function render(selectedChatId: string | null = "c3") {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root!.render(element(selectedChatId)))
}
async function rerender(selectedChatId: string | null, selectedDraftId: string | null = null) {
  await act(async () => root!.render(element(selectedChatId, selectedDraftId)))
}

const row = (id: string) => document.querySelector<HTMLElement>(`[data-chat-id="${id}"]`)!
const checked = () => Array.from(document.querySelectorAll<HTMLElement>("[data-chat-id]"))
  .filter((el) => el.querySelector("[role='checkbox']")?.getAttribute("aria-checked") === "true")
  .map((el) => el.dataset.chatId)
const toolbarCount = () => document.querySelector("[role='toolbar'] [aria-live]")?.textContent ?? null

async function click(el: Element, init: MouseEventInit = {}) {
  await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init })) })
}
async function key(el: Element, keyName: string, init: KeyboardEventInit = {}) {
  await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true, ...init })) })
}

describe("Projects multi-select", () => {
  it("⌘-click selects rows; a plain click opens the chat and ends the selection", async () => {
    await render()
    await click(row("c1"), { metaKey: true })
    await click(row("c2"), { ctrlKey: true })
    expect(checked()).toEqual(["c1", "c2"])
    expect(toolbarCount()).toContain("2")
    expect(handlers.onOpenChat).not.toHaveBeenCalled()

    await click(row("c3"))
    expect(handlers.onOpenChat).toHaveBeenCalledWith("c3")
    expect(checked()).toEqual([])
    expect(toolbarCount()).toBeNull()
  })

  it("never offers the main chat or task chats for selection", async () => {
    await render()
    expect(row("task1")).toBeNull()
    expect(document.querySelectorAll("[data-chat-id] [role='checkbox']")).toHaveLength(4) // c1 c2 c3 d1
  })

  it("selects from the keyboard: Space toggles, Shift+↓ extends and moves the focus, Enter opens", async () => {
    await render()
    row("c1").focus()
    await key(row("c1"), " ")
    expect(checked()).toEqual(["c1"])
    expect(handlers.onOpenChat).not.toHaveBeenCalled()
    await key(row("c1"), "ArrowDown", { shiftKey: true })
    expect(checked()).toEqual(["c1", "c2"])
    expect(document.activeElement).toBe(row("c2"))
    await key(row("c2"), "ArrowUp", { shiftKey: true })
    expect(checked()).toEqual(["c1"])
    await key(row("c1"), "Enter")
    expect(handlers.onOpenChat).toHaveBeenCalledWith("c1")
    expect(row("c1").hasAttribute("aria-selected")).toBe(false)
  })

  it("Esc clears the selection only with the focus in the projects list", async () => {
    await render()
    await click(row("c1"), { metaKey: true })
    // Esc in the chat composer, a dock or on the page belongs to them (Rule 12)
    const composer = document.body.appendChild(document.createElement("textarea"))
    await key(composer, "Escape")
    await key(document.body, "Escape")
    expect(checked()).toEqual(["c1"])
    await key(row("c1"), "Escape")
    expect(checked()).toEqual([])
  })

  it("ends the selection when another chat, a draft or a new chat opens (hotkey, search, main chat)", async () => {
    await render("c3")
    await click(row("c1"), { metaKey: true })
    await rerender("main1")
    expect(checked()).toEqual([])

    await click(row("c2"), { metaKey: true })
    await rerender(null, "draft-1")
    expect(checked()).toEqual([])

    // The main chat row, even when it is the open chat already
    await click(row("c2"), { metaKey: true })
    const mainRow = Array.from(document.querySelectorAll("button[data-chat-item]")).find((el) => el.textContent?.includes("Главный") || el.textContent?.includes("Main"))!
    await click(mainRow)
    expect(checked()).toEqual([])
  })

  it("drops the rows of a collapsed project: expanding it again does not bring them back", async () => {
    await render()
    await click(row("c1"), { metaKey: true })
    await click(row("d1"), { metaKey: true })
    const collapseHelpdesk = document.querySelector<HTMLButtonElement>("button[aria-controls='project-tasks-p1']")!
    await click(collapseHelpdesk)
    expect(checked()).toEqual(["d1"])
    await click(document.querySelector<HTMLButtonElement>("button[aria-controls='project-tasks-p1']")!)
    expect(checked()).toEqual(["d1"])

    // The bulk action only receives what is selected and visible
    const menu = row("d1").closest("[data-menu]")!
    await click(menu.querySelector("[data-menu-action='archive']")!)
    expect(handlers.onArchiveChats).toHaveBeenCalledWith(["d1"])
  })

  it("a selected row's menu acts on the whole selection, in display order", async () => {
    await render()
    await click(row("c2"), { metaKey: true })
    await click(row("c1"), { metaKey: true })
    expect(row("c1").closest("[data-menu]")!.getAttribute("data-menu")).toBe("archive,pin,clear,delete")
    // An unselected row keeps its own menu
    expect(row("c3").closest("[data-menu]")!.getAttribute("data-menu")).not.toContain("clear")

    await click(row("c2").closest("[data-menu]")!.querySelector("[data-menu-action='delete']")!)
    expect(handlers.onDeleteChats).toHaveBeenCalledWith(["c1", "c2"])
    expect(checked()).toEqual([])

    await click(row("c1"), { metaKey: true })
    await click(row("c1").closest("[data-menu]")!.querySelector("[data-menu-action='archive']")!)
    expect(handlers.onArchiveChats).toHaveBeenCalledWith(["c1"])
    expect(checked()).toEqual([])
  })

  it("keeps its selection out of the beta Kanban's selection atom", async () => {
    await render()
    await click(row("c1"), { metaKey: true })
    expect(checked()).toEqual(["c1"])
    expect(store.get(selectedAgentChatIdsAtom).size).toBe(0)
  })
})
