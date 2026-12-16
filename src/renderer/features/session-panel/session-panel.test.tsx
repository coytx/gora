// @vitest-environment jsdom
import { Provider, createStore } from "jotai"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "../../components/ui/tooltip"
import { sessionInfoAtom } from "../../lib/atoms"
import { sessionContextAtomFamily, type SessionContextSnapshot } from "./session-context"

const env = {
  runsOn: "server" as "server" | "local",
  hub: false,
  kind: "workspace",
  project: { id: "p1", name: "Пекарня", path: "/w/bakery" } as { id: string; name: string; path: string | null } | null,
  folder: "/w/bakery" as string | null,
  branch: "feat/menu" as string | null,
  instructions: [{ name: "CLAUDE.md", path: "/w/bakery/CLAUDE.md", bytes: 4000, scope: "project" as const }] as Array<{ name: string; path: string; bytes: number; scope: "project" | "user" }>,
  memory: [{ name: "memory/MEMORY.md", path: "/m/MEMORY.md", bytes: 800, scope: "memory" as const }] as Array<{ name: string; path: string; bytes: number; scope: "memory" }>,
  addPath: "/w/bakery/CLAUDE.md" as string | null,
}
const createInstructions = vi.fn()
let configGroups: unknown[] = []
vi.mock("../../lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ sessionPanel: { get: { invalidate: vi.fn() } } }),
    sessionPanel: {
      get: { useQuery: () => ({ data: env, refetch: vi.fn() }) },
      createInstructions: { useMutation: () => ({ mutate: createInstructions, isPending: false }) },
    },
    claude: { getAllMcpConfig: { useQuery: () => ({ data: { groups: configGroups }, isFetched: true }) } },
  },
}))

vi.mock("../details-sidebar/widget-section", () => ({
  WidgetSection: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
}))

import { formatTokens } from "../agents/ui/agent-context-indicator"
import { SessionPanel } from "./session-panel"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
beforeEach(() => {
  localStorage.clear()
  createInstructions.mockReset()
  configGroups = []
  env.runsOn = "server"
  env.hub = false
  env.instructions = [{ name: "CLAUDE.md", path: "/w/bakery/CLAUDE.md", bytes: 4000, scope: "project" }]
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

const snapshot = (over: Partial<SessionContextSnapshot> = {}): SessionContextSnapshot => ({ provider: "claude-code", used: 50_000, window: 200_000, estimated: false, report: null, turn: 1, streaming: false, ...over })
const session = (statuses: Array<[string, string]>, tools: string[] = []) => ({ tools, plugins: [], skills: ["a", "b"], mcpServers: statuses.map(([name, status]) => ({ name, status })) }) as never

async function render(opts: { snap?: SessionContextSnapshot | null; info?: unknown; onOpenMcpSettings?: () => void } = {}) {
  const store = createStore()
  if (opts.snap !== null) store.set(sessionContextAtomFamily("sc-1"), opts.snap ?? snapshot())
  if (opts.info) store.set(sessionInfoAtom, { "sc-1": opts.info as never })
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () =>
    root!.render(
      <Provider store={store}>
        <TooltipProvider>
          <SessionPanel chatId="chat-1" subChatId="sc-1" onOpenMcpSettings={opts.onOpenMcpSettings} />
        </TooltipProvider>
      </Provider>,
    ),
  )
}
const text = () => document.body.textContent ?? ""
const button = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.includes(label))

describe("Среда", () => {
  it("shows where it runs, the project and its folder, the branch, instructions, memory and remote access", async () => {
    await render()
    const t = text()
    expect(t).toContain("Среда")
    expect(t).toContain("Сервер")
    expect(t).toContain("Пекарня")
    expect(t).toContain("/w/bakery")
    expect(t).toContain("feat/menu")
    expect(t).toContain("CLAUDE.md")
    expect(t).toContain("1 файл")
    expect(t).toContain("включён")
  })

  it("a chat on this computer says so and has no remote access", async () => {
    env.runsOn = "local"
    await render()
    expect(text()).toContain("Этот компьютер")
    expect(text()).toContain("выключен")
  })

  it("offers «Добавить» only while the folder has no instruction file, and it asks the server to create one", async () => {
    await render()
    expect(button("Добавить")).toBeUndefined()
    await act(async () => root?.unmount())
    document.body.innerHTML = ""
    env.instructions = []
    await render()
    expect(text()).toContain("не найдены")
    await act(async () => button("Добавить")!.click())
    expect(createInstructions).toHaveBeenCalledWith({ chatId: "chat-1" })
  })

  it("the Hub has no folder", async () => {
    env.hub = true
    env.project = null
    env.folder = null
    env.branch = null
    env.addPath = null
    env.instructions = []
    await render()
    expect(text()).toContain("Хаб")
    expect(text()).toContain("без папки")
    expect(button("Добавить")).toBeUndefined()
    env.project = { id: "p1", name: "Пекарня", path: "/w/bakery" }
    env.folder = "/w/bakery"
    env.branch = "feat/menu"
    env.addPath = "/w/bakery/CLAUDE.md"
  })
})

describe("Контекст", () => {
  it("shows used and window, the percent, and rows marked as estimates for Claude Code", async () => {
    await render({ info: session([], ["Read", "Bash", "mcp__web__search"]) })
    const t = text()
    expect(t).toContain(`${formatTokens(50_000)} из ${formatTokens(200_000)}`) // the compact form of the composer meter
    expect(t).toContain("25 %")
    for (const row of ["Системный промпт", "Системные инструменты", "Инструменты MCP", "Навыки", "Файлы памяти", "Сообщения", "Буфер автосжатия", "Свободно"]) expect(t).toContain(row)
    expect(t).toContain("Оценка по составу сессии")
    expect(document.querySelectorAll("[data-segment]").length).toBeGreaterThan(3)
  })

  it("expands the MCP tools list from its row", async () => {
    await render({ info: session([], ["Read", "mcp__web__search", "mcp__web__fetch"]) })
    expect(text()).not.toContain("search")
    await act(async () => button("2 инструмента")!.click())
    expect(text()).toContain("search")
    expect(text()).toContain("fetch")
  })

  it("an engine without a breakdown shows the total only", async () => {
    await render({ snap: snapshot({ provider: "codex", used: 84_000, window: 272_000 }) })
    expect(text()).toContain("Этот движок сообщает только общий размер")
    expect(text()).not.toContain("Системный промпт")
  })

  it("shows the engine's own rows as readings, without the estimate note", async () => {
    await render({ snap: snapshot({ report: { rows: { systemPrompt: 2900, systemTools: 13800, messages: 30000, autocompactBuffer: 33000 }, window: 200000 } }) })
    expect(text()).toContain("Системный промпт")
    expect(text()).not.toContain("Оценка по составу сессии")
  })

  it("says the context is empty before the first answer", async () => {
    await render({ snap: null })
    expect(text()).toContain("Контекст ещё пуст")
  })

  it("never invents a percent for a window nobody knows", async () => {
    await render({ snap: snapshot({ provider: "qwen", window: null }) })
    expect(text()).toContain("Размер окна неизвестен")
    expect(text()).not.toMatch(/\d %/)
  })
})

describe("Коннекторы", () => {
  it("lists the session's servers with their state, problems first, and opens the settings", async () => {
    const onOpenMcpSettings = vi.fn()
    await render({ info: session([["web", "connected"], ["crm", "needs-auth"], ["db", "failed"]], ["mcp__web__search"]), onOpenMcpSettings })
    const t = text()
    expect(t.indexOf("crm")).toBeLessThan(t.indexOf("web"))
    expect(t).toContain("нужен вход")
    expect(t).toContain("выключен")
    expect(t).toContain("подключён")
    expect(t).toContain("1/3")
    await act(async () => (document.querySelector('button[aria-label="Настройки MCP"]') as HTMLElement).click())
    expect(onOpenMcpSettings).toHaveBeenCalledTimes(1)
  })

  it("before the first turn it reads the configured servers", async () => {
    configGroups = [{ projectPath: null, mcpServers: [{ name: "notion", status: "needs-auth" }] }]
    await render({ snap: null })
    expect(text()).toContain("notion")
  })

  it("says there are none", async () => {
    await render({ info: session([]) })
    expect(text()).toContain("MCP-серверы не подключены")
  })
})
