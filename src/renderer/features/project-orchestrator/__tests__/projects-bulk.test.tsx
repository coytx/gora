// @vitest-environment jsdom
/**
 * Multi-select of the PROJECTS themselves in the Projects sidebar: ⌘/Shift-click and keys on the project headings,
 * the compact action bar, bulk archive with one undo toast and one ⌘Z entry, and the delete dialog with
 * «Также удалить папки проектов с диска» off (folders kept) and on (folders to the Files trash, per-project notes).
 */
import { Provider, createStore } from "jotai"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const data = vi.hoisted(() => ({
  overview: [
    { id: "p1", name: "Alpha", path: "/srv/files/workspaces/alpha", projectChatId: "main1", tasks: [] },
    { id: "p2", name: "Beta", path: "/srv/files/workspaces/beta", projectChatId: "main2", tasks: [] },
    { id: "p3", name: "Gamma", path: "/home/me/gamma", projectChatId: "main3", tasks: [] },
  ],
  plan: [
    { id: "p1", name: "Alpha", path: "/srv/files/workspaces/alpha", folder: { state: "trash", path: "/srv/files/workspaces/alpha", drivePath: "workspaces/alpha" }, worktrees: [{ state: "outside", path: "/wt/a" }], busy: { tasks: [], chats: [] } },
    { id: "p2", name: "Beta", path: "/srv/files/workspaces/beta", folder: { state: "trash", path: "/srv/files/workspaces/beta", drivePath: "workspaces/beta" }, worktrees: [], busy: { tasks: ["Refactor auth"], chats: [] } },
    { id: "p3", name: "Gamma", path: "/home/me/gamma", folder: { state: "outside", path: "/home/me/gamma" }, worktrees: [], busy: { tasks: [], chats: [] } },
  ],
  deleteMany: vi.fn(async (input: { ids: string[]; deleteFolders: boolean }) => ({
    results: input.ids.map((id) => ({
      id, name: id, status: "deleted", worktreesTrashed: 0, worktreesKept: 0,
      folder: input.deleteFolders ? (id === "p3" ? "outside" : "trashed") : "kept",
    })),
  })),
  planInputs: [] as unknown[],
}))
const toasts = vi.hoisted(() => {
  const toast = Object.assign(vi.fn(), { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() })
  return { toast }
})
vi.mock("sonner", () => ({ toast: toasts.toast }))
// The undo window elapses at once: the deferred delete runs right away
vi.mock("../../../components/ui/undo-toast", () => ({
  deleteWithUndo: async (opts: { run: () => Promise<void> }) => { await opts.run(); return { undone: false } },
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
        deleteMany: { useMutation: () => ({ mutateAsync: data.deleteMany }) },
        deletePlan: {
          useQuery: (input: { ids: string[] }, opts: { enabled: boolean }) => {
            if (!opts.enabled) return { data: undefined, isLoading: false, error: null }
            data.planInputs.push(input)
            return { data: data.plan.filter((item) => input.ids.includes(item.id)), isLoading: false, error: null }
          },
        },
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
import { translate } from "../../../lib/i18n"
import { undoStackAtom } from "../../agents/atoms"
import { ARCHIVED_PROJECTS_KEY, readIdSet, toggleId } from "../project-prefs"
import type { SidebarChat } from "../project-chat-row"
import { ProjectsSection } from "../projects-section"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const chat = (id: string, projectId: string): SidebarChat => ({ id, name: `Chat ${id}`, branch: null, updatedAt: new Date(Date.UTC(2026, 10, 7)), projectId })
const CHATS = new Map<string, SidebarChat[]>([["p1", [chat("c1", "p1"), chat("c2", "p1")]], ["p2", []], ["p3", []]])

let root: Root | null = null
let store = createStore()

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem("project-orchestrator:collapsed-projects", "[]")
  for (const id of readIdSet(ARCHIVED_PROJECTS_KEY)) toggleId(ARCHIVED_PROJECTS_KEY, id, false)
  data.deleteMany.mockClear()
  data.planInputs.length = 0
  toasts.toast.mockClear()
  toasts.toast.success.mockClear()
  toasts.toast.warning.mockClear()
  store = createStore()
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

async function render() {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root!.render(
    <Provider store={store}>
      <TooltipProvider>
        <ProjectsSection
          selectedChatId={null} selectedDraftId={null} chatsByProject={CHATS} drafts={[]}
          loadingChatIds={new Set()} unseenChanges={new Set()} workspacePendingPlans={new Set()} workspacePendingQuestions={new Set()}
          workspaceFileStats={new Map()} justCreatedIds={new Set()} chatIndexById={new Map()} focusedChatIndex={-1}
          onOpenChat={() => {}} onNewChat={() => {}} onAddProject={() => {}} onArchiveChat={() => {}}
          onArchiveChats={() => {}} onDeleteChats={async () => true}
          onRenameChat={() => {}} onCopyBranch={() => {}} onDeleteChat={() => {}} onSelectDraft={() => {}} onDeleteDraft={() => {}}
          onRowMouseEnter={() => {}} onRowMouseLeave={() => {}} nameRefCallback={() => {}} formatTime={() => "1м"}
        />
      </TooltipProvider>
    </Provider>,
  ))
}

const heading = (id: string) => document.querySelector<HTMLElement>(`[data-project-id="${id}"]`)!
const checkedProjects = () => Array.from(document.querySelectorAll<HTMLElement>("[data-project-id]"))
  .filter((el) => el.parentElement?.querySelector("[role='checkbox']")?.getAttribute("aria-checked") === "true")
  .map((el) => el.dataset.projectId)
const checkedChats = () => Array.from(document.querySelectorAll<HTMLElement>("[data-chat-id]"))
  .filter((el) => el.querySelector("[role='checkbox']")?.getAttribute("aria-checked") === "true")
  .map((el) => el.dataset.chatId)
const toolbarCount = () => document.querySelector("[role='toolbar'] [aria-live]")?.textContent ?? null
const toolbarButton = (key: string) => document.querySelector<HTMLButtonElement>(`[role='toolbar'] button[aria-label="${translate(key)}"]`)
const dialog = () => document.querySelector<HTMLElement>("[role='alertdialog']")
const dialogButton = (key: string) => Array.from(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? []).find((b) => b.textContent === translate(key))!

async function click(el: Element, init: MouseEventInit = {}) {
  await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init })) })
}
async function key(el: Element, keyName: string, init: KeyboardEventInit = {}) {
  await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true, ...init })) })
}

describe("Projects multi-select of projects", () => {
  it("⌘-click toggles, Shift-click selects a range, a plain click expands and ends it, Esc clears", async () => {
    await render()
    await click(heading("p1"), { metaKey: true })
    await click(heading("p3"), { shiftKey: true })
    expect(checkedProjects()).toEqual(["p1", "p2", "p3"])
    expect(toolbarCount()).toBe(translate("macDock.projects.projectSelection.count", { count: 3 }))
    await click(heading("p2"), { ctrlKey: true })
    expect(checkedProjects()).toEqual(["p1", "p3"])
    // Still expanded: a modified click never toggles the project open or closed
    expect(heading("p1").getAttribute("aria-expanded")).toBe("true")

    await key(heading("p1"), "Escape")
    expect(checkedProjects()).toEqual([])

    await click(heading("p2"), { metaKey: true })
    await click(heading("p1"))
    expect(checkedProjects()).toEqual([])
    expect(heading("p1").getAttribute("aria-expanded")).toBe("false")
  })

  it("the hover checkbox toggles a project; selecting projects and chats are mutually exclusive", async () => {
    await render()
    const box = heading("p2").parentElement!.querySelector<HTMLElement>("[role='checkbox']")!
    await click(box)
    expect(checkedProjects()).toEqual(["p2"])

    await click(document.querySelector("[data-chat-id='c1']")!, { metaKey: true })
    expect(checkedChats()).toEqual(["c1"])
    expect(checkedProjects()).toEqual([])

    await click(heading("p3"), { metaKey: true })
    expect(checkedProjects()).toEqual(["p3"])
    expect(checkedChats()).toEqual([])
  })

  it("from the keyboard: Space toggles the focused project, Shift+↓ extends and moves the focus", async () => {
    await render()
    heading("p1").focus()
    await key(heading("p1"), " ")
    expect(checkedProjects()).toEqual(["p1"])
    await key(heading("p1"), "ArrowDown", { shiftKey: true })
    expect(checkedProjects()).toEqual(["p1", "p2"])
    expect(document.activeElement).toBe(heading("p2"))
    await key(heading("p2"), "ArrowDown", { shiftKey: true })
    expect(checkedProjects()).toEqual(["p1", "p2", "p3"])
    await key(heading("p3"), "ArrowUp", { shiftKey: true })
    expect(checkedProjects()).toEqual(["p1", "p2"])
  })

  it("bulk archive: one undo toast and one ⌘Z entry for the whole batch", async () => {
    await render()
    await click(heading("p1"), { metaKey: true })
    await click(heading("p2"), { metaKey: true })
    await click(toolbarButton("macDock.projects.projectSelection.archive")!)
    expect([...readIdSet(ARCHIVED_PROJECTS_KEY)].sort()).toEqual(["p1", "p2"])
    expect(checkedProjects()).toEqual([])
    expect(toasts.toast).toHaveBeenCalledTimes(1)
    const stack = store.get(undoStackAtom)
    expect(stack).toHaveLength(1)
    expect(stack[0]).toMatchObject({ type: "projects", projectIds: ["p1", "p2"] })

    // The toast's «Отменить» brings both back and takes the ⌘Z entry off the stack
    const options = toasts.toast.mock.calls[0]![1] as { action: { onClick: () => void } }
    await act(async () => options.action.onClick())
    expect(readIdSet(ARCHIVED_PROJECTS_KEY).size).toBe(0)
    expect(store.get(undoStackAtom)).toHaveLength(0)
  })

  it("«Вернуть из архива» appears for archived projects shown under «Архив»", async () => {
    toggleId(ARCHIVED_PROJECTS_KEY, "p3", true)
    await render()
    await click(Array.from(document.querySelectorAll("button[aria-expanded]")).find((b) => b.textContent?.includes(translate("macDock.projects.archiveToggle")))!)
    await click(heading("p3"), { metaKey: true })
    expect(toolbarButton("macDock.projects.projectSelection.archive")).toBeNull()
    await click(toolbarButton("macDock.projects.projectSelection.restore")!)
    expect(readIdSet(ARCHIVED_PROJECTS_KEY).has("p3")).toBe(false)
  })

  it("delete dialog with the box off: lists the projects, deletes them, keeps the folders", async () => {
    await render()
    await click(heading("p1"), { metaKey: true })
    await click(heading("p3"), { metaKey: true })
    await click(toolbarButton("macDock.projects.projectSelection.delete")!)
    expect(dialog()!.textContent).toContain(translate("macDock.projects.deleteDialog.titleMany", { count: 2 }))
    const listed = Array.from(dialog()!.querySelectorAll<HTMLElement>("[data-project]")).map((el) => el.dataset.project)
    expect(listed).toEqual(["p1", "p3"])
    expect(dialog()!.querySelector("[role='checkbox']")!.getAttribute("aria-checked")).toBe("false")
    expect(data.planInputs).toHaveLength(0)

    await click(dialogButton("macDock.projects.deleteDialog.confirm"))
    expect(data.deleteMany).toHaveBeenCalledWith({ ids: ["p1", "p3"], deleteFolders: false })
    expect(toasts.toast.success).toHaveBeenCalledWith(
      translate("macDock.projects.deleteSummary.deleted", { count: 2 }),
      expect.objectContaining({ description: translate("macDock.projects.deleteSummary.foldersKept") }),
    )
  })

  it("delete dialog with the box on: notes per project, folders to the trash, a summary toast", async () => {
    await render()
    await click(heading("p1"), { metaKey: true })
    await click(heading("p2"), { metaKey: true })
    await click(heading("p3"), { metaKey: true })
    await click(toolbarButton("macDock.projects.projectSelection.delete")!)
    await click(dialog()!.querySelector("[role='checkbox']")!)
    const notes = (id: string) => Array.from(dialog()!.querySelectorAll(`[data-project="${id}"] [data-note]`)).map((el) => el.textContent)
    expect(notes("p1")).toEqual([translate("macDock.projects.deleteDialog.note.trash"), translate("macDock.projects.deleteDialog.note.worktreesKept", { count: 1 })])
    expect(notes("p2")).toEqual([translate("macDock.projects.deleteDialog.note.busy", { items: "Refactor auth" })])
    expect(notes("p3")).toEqual([translate("macDock.projects.deleteDialog.note.outside")])

    await click(dialogButton("macDock.projects.deleteDialog.confirmWithFolders"))
    expect(data.deleteMany).toHaveBeenCalledWith({ ids: ["p1", "p2", "p3"], deleteFolders: true })
    expect(toasts.toast.success).toHaveBeenCalledWith(
      translate("macDock.projects.deleteSummary.trashed", { count: 3 }),
      expect.objectContaining({ description: translate("macDock.projects.deleteSummary.keptOnDisk", { names: "p3" }) }),
    )
  })

  it("the single «Удалить проект…» uses the same dialog", async () => {
    await render()
    const menu = heading("p2").closest("[data-menu]")!
    await click(menu.querySelector("[data-menu-action='delete']")!)
    expect(Array.from(dialog()!.querySelectorAll<HTMLElement>("[data-project]")).map((el) => el.dataset.project)).toEqual(["p2"])
    expect(dialog()!.textContent).toContain(translate("macDock.projects.deleteTitle", { name: "Beta" }))
    await click(dialogButton("common.cancel"))
    expect(data.deleteMany).not.toHaveBeenCalled()
  })
})
