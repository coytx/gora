// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  plan: [] as unknown[],
  purge: vi.fn(),
  fetchJobs: vi.fn(),
  onClose: vi.fn(),
  onStarted: vi.fn(),
}))

vi.mock("../../../lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      projects: { purgeJobs: { fetch: state.fetchJobs }, list: { invalidate: async () => {} }, missingPaths: { invalidate: async () => {} } },
      projectOrchestrator: { overview: { invalidate: async () => {} } },
      chats: { list: { invalidate: async () => {} }, listArchived: { invalidate: async () => {} } },
    }),
    projects: {
      purgePlan: { useQuery: (_input: unknown, opts: { enabled: boolean }) => ({ data: opts.enabled ? state.plan : undefined, isLoading: false, error: null }) },
      purgeMany: { useMutation: () => ({ mutateAsync: state.purge }) },
    },
  },
}))
vi.mock("sonner", () => ({ toast: Object.assign(() => {}, { success: () => {}, warning: () => {}, error: () => {} }) }))

import { PurgeProjectsDialog } from "../purge-projects-dialog"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const projects = [
  { id: "a", name: "Alpha", path: "/srv/gora/files/workspaces/alpha" },
  { id: "b", name: "Busy one", path: "/srv/gora/files/workspaces/busy" },
  { id: "c", name: "Gora", path: "/srv/gora/files/workspaces/gora" },
]
const counts = { chats: 4, tasks: 2, worktrees: 1, automations: 1, artifacts: true }
const planItem = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, path: `/p/${id}`, blocked: null, busy: { tasks: [], chats: [] }, folderKept: null, folderExists: true, counts, ...extra })

let root: Root | null = null
let host: HTMLDivElement | null = null
const body = () => document.body

function mount() {
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  act(() => root!.render(<PurgeProjectsDialog projects={projects} onClose={state.onClose} onStarted={state.onStarted} />))
}
function typeConfirm(value: string) {
  const input = body().querySelector<HTMLInputElement>('[data-testid="purge-confirm-input"]')!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
const confirmButton = () => Array.from(body().querySelectorAll("button")).find((button) => button.textContent?.includes("Удалить навсегда ("))!

beforeEach(() => {
  state.plan = [
    planItem("a", "Alpha"),
    planItem("b", "Busy one", { blocked: "busy", busy: { tasks: ["Refactor auth"], chats: [] } }),
    planItem("c", "Gora", { blocked: "protected" }),
  ]
  state.purge.mockReset().mockResolvedValue({ jobId: "job1", projects: [{ id: "a", name: "Alpha", status: "started" }] })
  state.fetchJobs.mockReset().mockResolvedValue([{ id: "job1", finishedAt: 1, items: [{ id: "a", name: "Alpha", status: "done" }] }])
  state.onClose.mockClear()
  state.onStarted.mockClear()
})
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
})

describe("PurgeProjectsDialog", () => {
  it("lists every project with what goes, names the busy and the protected one as not deletable", () => {
    mount()
    const alpha = body().querySelector('[data-project="a"]')!
    expect(alpha.textContent).toContain("4 чата")
    expect(alpha.textContent).toContain("папка с git-историей")
    expect(body().querySelector('[data-project="b"] [data-blocked="busy"]')!.textContent).toContain("Refactor auth")
    expect(body().querySelector('[data-project="c"] [data-blocked="protected"]')).not.toBeNull()
    expect(body().textContent).toContain("Ещё 2 проекта не удалятся")
  })

  it("asks for the number of deletable projects or «удалить» before the button works", async () => {
    mount()
    expect(confirmButton().disabled).toBe(true)
    typeConfirm("3")
    expect(confirmButton().disabled).toBe(true)
    typeConfirm("1")
    expect(confirmButton().disabled).toBe(false)
    typeConfirm("удалить")
    expect(confirmButton().disabled).toBe(false)
    await act(async () => { confirmButton().click() })
    // Only the deletable project goes to the server, with what was typed
    expect(state.purge).toHaveBeenCalledWith({ ids: ["a"], confirm: "удалить" })
    expect(state.onStarted).toHaveBeenCalledWith(["a"])
    expect(state.onClose).toHaveBeenCalled()
  })

  it("does not send anything when nothing can be deleted", () => {
    state.plan = [planItem("b", "Busy one", { blocked: "busy", busy: { tasks: ["T"], chats: [] } })]
    mount()
    expect(body().querySelector('[data-testid="purge-confirm-input"]')).toBeNull()
    expect(confirmButton().disabled).toBe(true)
  })
})
