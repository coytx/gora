// @vitest-environment jsdom
import { TooltipProvider } from "../../../components/ui/tooltip"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { makeProjects, PROJECTS } from "./fixtures"
import type { WpProject } from "../work-projects-model"

const state = vi.hoisted(() => ({
  projects: [] as unknown[],
  archived: new Set<string>(),
  pinnedProjects: [] as string[],
  archivedChats: [] as unknown[],
  openChat: vi.fn(),
  openDraft: vi.fn(),
  newChatIn: vi.fn(),
  openProject: vi.fn(),
  newProject: vi.fn(),
  menus: [] as string[],
  lock: { loaded: true, configured: true, locked: false, access: true, hasPrivate: false, retryAfterSec: 0 },
  questions: [] as unknown[],
  hiddenQuestions: 0,
  requestUnlock: vi.fn(),
  archiveProjects: vi.fn(),
  restoreProjects: vi.fn(),
  purgeProjects: vi.fn(),
}))

vi.mock("../use-work-projects-data", () => ({
  useWorkProjectsData: () => ({ isLoading: false, error: false, refetch: () => {}, projects: state.projects, chatsByProject: new Map() }),
}))
vi.mock("../use-project-actions", () => ({
  useProjectActions: () => ({
    projectActions: (wp: WpProject) => { state.menus.push(wp.project.id); return [{ id: "x", label: "x" }] },
    chatActions: () => [],
    opening: false,
    openProject: state.openProject,
    hiddenProjectIds: new Set<string>(),
    archivedProjectIds: state.archived,
    pinnedChatIds: new Set<string>(),
    pinnedProjectIds: state.pinnedProjects,
    missingProjectIds: new Set<string>(),
    missingLabel: "",
    restoreProjects: state.restoreProjects,
    archiveProjects: state.archiveProjects,
    purgeProjects: state.purgeProjects,
    dialogs: null,
  }),
}))
vi.mock("../use-project-navigation", () => ({
  useProjectNavigation: () => ({ openChat: state.openChat, openDraft: state.openDraft, newChatIn: state.newChatIn }),
}))
vi.mock("../../../lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ invalidate: async () => {} }),
    chats: { listArchived: { useQuery: () => ({ data: state.archivedChats }) } },
    projects: {
      privateLockLock: { useMutation: () => ({ mutate: () => {}, isPending: false }) },
      privateHiddenQuestionCount: { useQuery: () => ({ data: { count: state.hiddenQuestions } }) },
    },
  },
}))
vi.mock("../private-lock", () => ({ usePrivateGate: () => ({ lock: state.lock, request: (then?: () => void) => { state.requestUnlock(); if (state.lock.access) then?.() }, dialog: null }) }))
vi.mock("../../project-orchestrator/owner-question-card", () => ({
  useOwnerQuestions: () => ({ data: state.questions }),
  OwnerQuestionCard: ({ row }: { row: { id: string } }) => <div data-owner-question={row.id} />,
}))
vi.mock("../../dashboard/entity-actions", () => ({
  EntityContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  EntityActionsButton: () => null,
}))
vi.mock("../../agents/ui/archive-popover", () => ({ ArchivePopover: ({ trigger }: { trigger: React.ReactNode }) => <>{trigger}</> }))
vi.mock("../../agents/ui/chat-messages-skeleton", () => ({ ListRowsSkeleton: () => <div /> }))
vi.mock("../../agents/lib/drafts", () => ({ useNewChatDrafts: () => [], deleteNewChatDraft: () => {} }))
vi.mock("../../../components/new-project-dialog", () => ({ openNewProjectDialog: () => state.newProject() }))
vi.mock("../../../components/ui/project-icon", () => ({ ProjectIcon: () => <i data-glyph="" /> }))

import { WorkProjectsPage } from "../work-projects-page"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let host: HTMLDivElement | null = null

function mount() {
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  act(() => root!.render(<TooltipProvider><WorkProjectsPage /></TooltipProvider>))
}
const names = () => Array.from(host!.querySelectorAll("[data-wp-project]")).map((el) => el.querySelector("span")?.textContent)
const click = (el: Element | null | undefined) => act(() => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
const byText = (selector: string, text: string) => Array.from(host!.querySelectorAll(selector)).find((el) => el.textContent?.includes(text))
function type(value: string) {
  const input = host!.querySelector("input")!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

beforeEach(() => {
  state.projects = makeProjects(PROJECTS)
  state.archived = new Set()
  state.pinnedProjects = []
  state.archivedChats = []
  state.menus = []
  state.lock = { loaded: true, configured: true, locked: false, access: true, hasPrivate: false, retryAfterSec: 0 }
  state.questions = []
  state.hiddenQuestions = 0
  state.requestUnlock.mockClear()
  for (const fn of [state.openChat, state.openDraft, state.newChatIn, state.openProject, state.newProject, state.archiveProjects, state.restoreProjects, state.purgeProjects]) fn.mockClear()
})
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

describe("WorkProjectsPage", () => {
  describe("select mode", () => {
    const check = (id: string) => click(host!.querySelector(`[data-wp-check="${id}"]`))
    const bar = () => host!.querySelector("[data-wp-select-bar]")

    it("shows checkboxes and a bar only after the toggle; clicking a row checks it instead of opening it", () => {
      mount()
      expect(host!.querySelector("[data-wp-check]")).toBeNull()
      expect(bar()).toBeNull()
      click(host!.querySelector("[data-wp-select-toggle]"))
      expect(host!.querySelectorAll("[data-wp-check]")).toHaveLength(4)
      expect(bar()!.textContent).toContain("0")
      expect((bar()!.querySelector('[data-wp-bulk="purge"]') as HTMLButtonElement).disabled).toBe(true)
      click(host!.querySelector('[data-wp-project="idle2"]'))
      expect(host!.querySelector('[data-wp-check="idle2"]')!.getAttribute("data-state")).toBe("checked")
      expect(state.openProject).not.toHaveBeenCalled()
      expect(bar()!.textContent).toContain("1")
    })

    it("archives the checked projects and leaves the mode", () => {
      mount()
      click(host!.querySelector("[data-wp-select-toggle]"))
      check("idle1"); check("idle2")
      expect(bar()!.textContent).toContain("2")
      click(bar()!.querySelector('[data-wp-bulk="archive"]'))
      expect(state.archiveProjects).toHaveBeenCalledTimes(1)
      expect([...state.archiveProjects.mock.calls[0]![0]].sort()).toEqual(["idle1", "idle2"])
      expect(host!.querySelector("[data-wp-check]")).toBeNull()
    })

    it("hands the checked projects, with their paths, to the delete-for-good dialog", () => {
      mount()
      click(host!.querySelector("[data-wp-select-toggle]"))
      check("wait1"); check("idle2")
      click(bar()!.querySelector('[data-wp-bulk="purge"]'))
      expect(state.purgeProjects).toHaveBeenCalledTimes(1)
      const [list] = state.purgeProjects.mock.calls[0]!
      expect(list.map((item: { id: string }) => item.id).sort()).toEqual(["idle2", "wait1"])
      expect(list[0]).toEqual(expect.objectContaining({ name: expect.any(String), path: expect.stringMatching(/^\/w\//) }))
    })

    it("restores instead when every checked project is archived", () => {
      state.archived = new Set(["idle1"])
      mount()
      click(host!.querySelector("[data-wp-select-toggle]"))
      click(host!.querySelector('[data-wp-filter="archive"]'))
      check("idle1")
      click(bar()!.querySelector('[data-wp-bulk="archive"]'))
      expect(state.restoreProjects).toHaveBeenCalledWith(["idle1"])
      expect(state.archiveProjects).not.toHaveBeenCalled()
    })
  })

  it("lists projects waiting first, then working, then by last activity, with a quiet state", () => {
    mount()
    expect(names()).toEqual(["Catalog", "Helpdesk", "orders", "Contour"])
    const catalog = host!.querySelector('[data-wp-project="wait1"]')!
    expect(catalog.textContent).toContain("ждёт вас")
    expect(catalog.querySelector(".text-warning")).not.toBeNull()
    expect(host!.querySelector('[data-wp-project="work1"]')!.textContent).toContain("агент работает")
    expect(host!.querySelector('[data-wp-project="idle2"]')!.textContent).not.toMatch(/ждёт|работает/)
  })

  it("puts the pinned projects first, in pin order, each with a small pin", () => {
    state.pinnedProjects = ["idle2", "idle1"]
    mount()
    expect(names()).toEqual(["orders", "Contour", "Catalog", "Helpdesk"])
    expect(Array.from(host!.querySelectorAll("[data-wp-project]")).filter((el) => el.querySelector("[data-wp-pinned]")).map((el) => el.getAttribute("data-wp-project"))).toEqual(["idle2", "idle1"])
  })

  it("marks the picked row with one bar and picks another on click", () => {
    mount()
    expect(host!.querySelectorAll('[aria-current="true"]')).toHaveLength(1)
    expect(host!.querySelector('[data-wp-project="wait1"]')!.getAttribute("aria-current")).toBe("true")
    click(host!.querySelector('[data-wp-project="idle2"]'))
    expect(host!.querySelector('[data-wp-project="idle2"]')!.getAttribute("aria-current")).toBe("true")
    expect(host!.querySelector("h2")!.textContent).toBe("orders")
  })

  it("counts the filter chips and narrows the list by them", () => {
    mount()
    const chips = Array.from(host!.querySelectorAll('[aria-pressed]')).map((el) => el.textContent?.replace(/\s+/g, " ").trim())
    expect(chips).toEqual(["Все 4", "Ждут вас 1", "В работе 1"])
    click(byText("button", "Ждут вас"))
    expect(names()).toEqual(["Catalog"])
    click(byText("button", "В работе"))
    expect(names()).toEqual(["Helpdesk"])
    click(byText("button", "Все"))
    expect(names()).toHaveLength(4)
  })

  it("searches by project name and by any chat name", () => {
    mount()
    type("cont")
    expect(names()).toEqual(["Contour"])
    type("ночной")
    expect(names()).toEqual(["orders"])
    type("ничего-такого")
    expect(names()).toEqual([])
    expect(host!.textContent).toContain("Ничего не найдено")
  })

  it("shows the picked project's chats in groups and opens one on click", () => {
    mount()
    const heads = Array.from(host!.querySelectorAll("h3")).map((el) => el.textContent)
    expect(heads).toEqual(["Ждут вас", "В работе", "Остальные"])
    click(host!.querySelector('[data-wp-chat="c2"]'))
    expect(state.openChat).toHaveBeenCalledWith("c2")
    expect(host!.querySelector('[data-wp-chat="c1"]')!.textContent).toContain("Цены оптом")
    // The main chat is not a row: it opens with «Открыть проект»
    expect(host!.querySelector('[data-wp-chat="wait1-main"]')).toBeNull()
    expect(host!.textContent).not.toContain("Главный чат")
  })

  it("opens the project and starts a chat from the header pills", () => {
    mount()
    click(byText("button", "Открыть проект"))
    expect(state.openProject).toHaveBeenCalledWith("wait1")
    click(byText("button", "Новый чат"))
    expect(state.newChatIn).toHaveBeenCalledWith(expect.objectContaining({ id: "wait1", name: "Catalog" }))
  })

  it("keeps archived projects under their own fold", () => {
    state.archived = new Set(["idle2"])
    mount()
    expect(names()).toEqual(["Catalog", "Helpdesk", "Contour"])
    click(byText("button", "Архив проектов"))
    expect(names()).toEqual(["Catalog", "Helpdesk", "Contour", "orders"])
  })

  it("adds an «Архив N» chip only when something is archived; it shows only the archived projects, and another chip leaves it", () => {
    mount()
    expect(host!.querySelector('[data-wp-filter="archive"]')).toBeNull()
    act(() => root!.unmount())
    host!.remove()
    state.archived = new Set(["idle2", "idle1"])
    mount()
    const chip = host!.querySelector('[data-wp-filter="archive"]')!
    expect(chip.textContent).toBe("Архив 2")
    expect(chip.textContent).toContain("2")
    click(chip)
    expect(chip.getAttribute("aria-pressed")).toBe("true")
    expect(names()).toEqual(["orders", "Contour"])
    expect(byText("button", "Архив проектов")).toBeUndefined()
    click(byText("button", "Все"))
    expect(chip.getAttribute("aria-pressed")).toBe("false")
    expect(names()).toEqual(["Catalog", "Helpdesk"])
  })

  it("drops the chip's pressed state when the last archived project is restored, so a later archive starts unpressed", () => {
    state.archived = new Set(["idle2"])
    mount()
    click(host!.querySelector('[data-wp-filter="archive"]'))
    expect(names()).toEqual(["orders"])
    state.archived = new Set()
    act(() => root!.render(<TooltipProvider><WorkProjectsPage /></TooltipProvider>))
    expect(host!.querySelector('[data-wp-filter="archive"]')).toBeNull()
    expect(names()).toEqual(["Catalog", "Helpdesk", "orders", "Contour"])
    state.archived = new Set(["idle1"])
    act(() => root!.render(<TooltipProvider><WorkProjectsPage /></TooltipProvider>))
    const chip = host!.querySelector('[data-wp-filter="archive"]')!
    expect(chip.getAttribute("aria-pressed")).toBe("false")
    expect(names()).toEqual(["Catalog", "Helpdesk", "orders"])
  })

  it("offers the archive of chats only when there is one, and always «Новый проект»", () => {
    mount()
    expect(byText("button", "Архив")).toBeUndefined()
    act(() => root!.unmount())
    host!.remove()
    state.archivedChats = [{ id: "a" }]
    mount()
    expect(byText("button", "Архив")).toBeDefined()
    click(byText("button", "Новый проект"))
    expect(state.newProject).toHaveBeenCalled()
  })

  it("shows an empty state with «Новый проект» when there are no projects", () => {
    state.projects = []
    mount()
    expect(host!.textContent).toContain("Проектов пока нет")
    const buttons = Array.from(host!.querySelectorAll("button")).filter((el) => el.textContent === "Новый проект")
    expect(buttons.length).toBeGreaterThan(0)
    click(buttons.at(-1))
    expect(state.newProject).toHaveBeenCalled()
  })
})

describe("WorkProjectsPage top row", () => {
  it("starts with «Развернуть меню», out of the tab order while the sidebar is open", () => {
    mount()
    const header = host!.querySelector("h1")!.parentElement!
    const button = header.firstElementChild as HTMLButtonElement
    expect(button.hasAttribute("data-unfold-sidebar")).toBe(true)
    expect(button.tabIndex).toBe(-1)
  })
})

describe("WorkProjectsPage private projects and questions", () => {
  const withPrivate = () => makeProjects([...PROJECTS, { id: "priv", name: "Личное", visibility: "private", chats: [{ id: "p1", name: "Секретный чат", minutes: 5 }] }])
  const question = (id: string, projectId: string) => ({ id, projectId, projectName: null, taskTitle: "t", provider: "claude", model: null, orchestratorChatId: `${projectId}-main`, taskChatId: "x", askedAt: 0, mode: "text", items: [{ question: "Q?", options: [] }] })

  it("keeps the private projects out of the list while the code is closed, and asks for it from a quiet row", () => {
    state.projects = withPrivate()
    state.lock = { loaded: true, configured: true, locked: true, access: false, hasPrivate: true, retryAfterSec: 0 }
    mount()
    expect(names()).not.toContain("Личное")
    expect(host!.textContent).not.toContain("Секретный чат")
    const row = host!.querySelector("[data-wp-private-locked] button")
    expect(row).toBeTruthy()
    click(row)
    expect(state.requestUnlock).toHaveBeenCalledTimes(1)
  })

  it("asks to create the code first when none exists, and still lists nothing private", () => {
    state.projects = withPrivate()
    state.lock = { loaded: true, configured: false, locked: false, access: false, hasPrivate: true, retryAfterSec: 0 }
    mount()
    expect(names()).not.toContain("Личное")
    expect(host!.querySelector("[data-wp-private-locked]")?.textContent).toContain("Создать код")
  })

  it("lists the private projects behind a fold once the code was entered", () => {
    state.projects = withPrivate()
    mount()
    expect(names()).not.toContain("Личное")
    click(byText("button", "Приватные"))
    expect(names()).toContain("Личное")
    expect(host!.querySelector("[data-wp-private-locked]")).toBeNull()
  })

  it("shows a count of the owner's questions on the project row and opens them as cards", () => {
    state.questions = [question("q1", "wait1"), question("q2", "wait1"), question("q3", "idle1")]
    mount()
    const badge = host!.querySelector("[data-wp-questions='wait1']")!
    expect(badge.textContent).toBe("2")
    expect(host!.querySelector("[data-wp-question-list] [data-owner-question]")).toBeNull()
    click(badge)
    expect(Array.from(host!.querySelectorAll("[data-wp-question-list] [data-owner-question]")).map((el) => el.getAttribute("data-owner-question"))).toEqual(["q1", "q2"])
    click(badge)
    expect(host!.querySelector("[data-wp-question-list] [data-owner-question]")).toBeNull()
  })

  it("shows the selected project open questions at the top of the right pane", () => {
    state.questions = [question("q1", "wait1"), question("q3", "idle1")]
    mount()
    click(host!.querySelector("[data-wp-questions='wait1']")!.parentElement!.querySelector("button")!)
    const pane = host!.querySelector("[data-wp-detail-questions='wait1']")
    expect(pane).toBeTruthy()
    expect(Array.from(pane!.querySelectorAll("[data-owner-question]")).map((el) => el.getAttribute("data-owner-question"))).toEqual(["q1"])
  })

  it("shows the questions of a private project only when it is open, otherwise just that there is one", () => {
    state.projects = withPrivate()
    state.questions = [question("q1", "priv")]
    state.lock = { loaded: true, configured: true, locked: true, access: false, hasPrivate: true, retryAfterSec: 0 }
    state.hiddenQuestions = 1
    mount()
    expect(host!.querySelector("[data-wp-questions]")).toBeNull()
    expect(host!.querySelector("[data-wp-private-locked]")?.textContent).toContain("Есть вопрос в приватном проекте")
  })
})
