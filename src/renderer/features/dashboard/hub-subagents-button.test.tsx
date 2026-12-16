// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "../../components/ui/tooltip"
import type { BackgroundItem, BackgroundTasks } from "../background-tasks/model"

const openPanel = vi.fn()
let tasks: BackgroundTasks = { running: [], finished: [] }
vi.mock("../background-tasks/use-background-tasks", () => ({ useBackgroundTasks: () => tasks }))
vi.mock("../dock/use-dock", () => ({ useDock: () => ({ openPanel }) }))
vi.mock("../agents/context/chat-view-visibility", () => ({ useChatViewVisible: () => true }))

import { HubSubagentsButton } from "./hub-subagents-button"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
beforeEach(() => {
  openPanel.mockClear()
  tasks = { running: [], finished: [] }
  root = createRoot(document.body.appendChild(document.createElement("div")))
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.body.innerHTML = ""
})

const item = (over: Partial<BackgroundItem>): BackgroundItem => ({
  id: "run:r1", kind: "run", title: "Найти баг", provider: "codex", model: null, effort: null, status: "running", reason: null,
  createdAt: Date.now() - 65_000, startedAt: Date.now() - 65_000, finishedAt: null, currentTool: null, command: null, output: null, children: [], stop: null, openChatId: null, task: null, ...over,
})

const render = () => act(async () => root.render(<TooltipProvider><HubSubagentsButton chatId="hub" /></TooltipProvider>))
const button = () => document.querySelector<HTMLButtonElement>("[data-hub-subagents]")!

describe("the Hub header's sub-agents button", () => {
  it("is always there, quiet without sub-agents, and says there are none when opened", async () => {
    await render()
    expect(button().getAttribute("aria-label")).toBe("Суб-агенты")
    expect(button().querySelector("[data-running-helpers]")).toBeNull()
    expect(button().textContent).toBe("")
    await act(async () => button().click())
    expect(document.querySelector("[data-hub-subagents-list]")!.textContent).toContain("Суб-агентов нет")
  })

  it("shows the number of running sub-agents (the rows of the list) and the solid glyph while any runs", async () => {
    tasks = { running: [item({}), item({ id: "workflow:a1", title: "discover:gpu" })], finished: [item({ id: "run:d", status: "done", finishedAt: Date.now() })] }
    await render()
    expect(button().getAttribute("aria-label")).toBe("Суб-агенты: работают 2: 2")
    expect(button().textContent).toBe("2")
    expect(button().querySelector("[data-running-helpers]")).not.toBeNull()
    expect(button().hasAttribute("data-running")).toBe(true)
  })

  it("lists them with status, engine and duration, and a row opens that sub-agent in the right dock", async () => {
    tasks = { running: [item({})], finished: [item({ id: "run:d", title: "Проверить тесты", status: "failed", reason: "Ошибка: нет доступа", finishedAt: Date.now() - 1000, startedAt: Date.now() - 31_000, provider: "kimi" })] }
    await render()
    await act(async () => button().click())
    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-subagent-row]"))
    expect(rows.map((row) => row.dataset.subagentStatus)).toEqual(["running", "failed"])
    expect(rows[0]!.textContent).toContain("Найти баг")
    expect(rows[0]!.textContent).toContain("Codex")
    expect(rows[0]!.textContent).toContain("1:05")
    expect(rows[1]!.textContent).toContain("Ошибка: нет доступа")
    await act(async () => rows[1]!.click())
    expect(openPanel).toHaveBeenCalledWith("tasks", { reveal: { kind: "task", taskId: "run:d" } })
    expect(document.querySelector("[data-hub-subagents-list]")).toBeNull()
  })

  it("draws every status its own way: stopped is grey, failed red with its reason, stalled amber", async () => {
    // Fixed finish times: the list is newest-first, and two Date.now() calls can land on the same or the next millisecond.
    const finishedAt = Date.now()
    tasks = {
      running: [item({ status: "stalled", startedAt: finishedAt - 60_000 }), item({ id: "run:q", status: "queued", startedAt: finishedAt - 61_000 })],
      finished: [
        item({ id: "run:s", status: "stopped", reason: "Остановлен", finishedAt }),
        item({ id: "run:u", status: "uncertain", reason: "Итог неизвестен", finishedAt: finishedAt - 1000 }),
      ],
    }
    await render()
    expect(button().textContent).toBe("2")
    await act(async () => button().click())
    const marks = Array.from(document.querySelectorAll<HTMLElement>("[data-subagent-row]")).map((row) => row.querySelector("[data-status-mark]")!.getAttribute("data-status-mark"))
    expect(marks).toEqual(["waiting", "queued", "stopped", "failed"])
    expect(document.querySelector("[data-subagent-row='run:s']")!.textContent).toContain("Остановлен")
  })

  it("never lists project tasks or shells", async () => {
    tasks = { running: [item({ id: "task:t1", kind: "task", title: "Project task" }), item({ id: "shell:x", kind: "shell", title: "npm test" })], finished: [] }
    await render()
    expect(button().textContent).toBe("")
  })
})
