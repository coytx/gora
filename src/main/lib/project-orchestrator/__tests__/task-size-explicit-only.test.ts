import { beforeEach, describe, expect, it, vi } from "vitest"
import type { SubagentCatalog, SubagentCatalogEntry } from "../../../../shared/subagent-selection"

/** project_tasks create: the size-based default effort and the explicit-only (slow/unreliable) engines. */
const state = vi.hoisted(() => ({ created: [] as any[], catalog: null as any }))
vi.mock("../../db", () => ({ chats: {}, projects: {}, subChats: {}, getDatabase: () => ({}) }))
vi.mock("ai", () => ({ tool: (definition: any) => definition }))
vi.mock("../git", () => ({ applyIntegration: vi.fn(), previewIntegration: vi.fn() }))
vi.mock("../../runs/registry", () => ({ getRunRegistry: () => ({ activeForSubChat: () => null }) }))
vi.mock("../../models/config", () => ({ resolvePurpose: vi.fn(async () => null) }))
vi.mock("../../subagents/catalog", () => ({
  getSubagentCatalog: vi.fn(async (input?: { provider?: string }) => {
    const catalog = state.catalog as SubagentCatalog
    return input?.provider ? { providers: catalog.providers.filter(entry => entry.id === input.provider) } : catalog
  }),
}))
vi.mock("../repository", () => ({
  createProjectTask: vi.fn(async (input: any) => {
    state.created.push(input)
    return { created: true, scopeWarnings: [], task: { id: "t1", title: input.title, status: "queued", provider: input.provider, model: input.model ?? null, effort: input.effort ?? null, mode: "agent", scopePaths: [], report: null, lastError: null, taskChatId: "task-chat" } }
  }),
  getOrchestratorSubChat: () => ({ provider: "claude-code", model: "opus" }),
  getProjectChat: (id: string) => id === "project-chat" ? { id: "project-chat", projectId: "project" } : null,
  getTask: vi.fn(), getTaskByChat: vi.fn(), getTaskByIdempotencyKey: () => null, listTasks: () => [], updateTask: vi.fn(),
}))
vi.mock("../runner", () => ({
  projectTaskRunner: {
    enqueue: vi.fn(), whenIdle: vi.fn(async () => {}), queueInfo: vi.fn(async () => null),
    slotsFor: vi.fn(async () => ({ project: { running: 0, queued: 0, limit: 8, free: 8 }, engines: [] })),
    validateModel: vi.fn(async (_provider: string, model: string | null) => ({ status: "unchecked", model, reason: "offline" })),
  },
}))
vi.mock("../execution-view", () => ({
  getTaskExecutionView: (task: any) => ({ ...task, execution: { currentRunId: null, activeRunIds: [], reportIsCurrent: false } }),
  getTaskExecutionViews: (tasks: any[]) => tasks,
}))

import { runProjectTasksTool } from "../tools"
import { defaultTaskEffort } from "../task-effort-default"

const entry = (overrides: Partial<SubagentCatalogEntry> & Pick<SubagentCatalogEntry, "id">): SubagentCatalogEntry => ({
  label: overrides.id, codingSubagentSupported: true, configured: true, available: true, detail: null,
  modelSource: "runtime", models: [], supportsProviderDefault: true, defaultModelId: null, allowsCustomModel: false, stale: false, ...overrides,
})
const context = { chatId: "project-chat", subChatId: "main" }
const create = (input: Record<string, unknown>) =>
  runProjectTasksTool({ action: "create", title: "Rename helpers", objective: "Rename the helpers", ...input }, context) as Promise<any>

beforeEach(() => {
  state.created = []
  state.catalog = {
    providers: [
      entry({ id: "claude-code", label: "Claude Code", kind: "subscription", models: ["opus", "sonnet"].map(id => ({ id, name: id, efforts: ["low", "medium", "high", "xhigh", "max"] })) }),
      entry({ id: "kimi", label: "Kimi", kind: "subscription", modelSource: "configured", allowsCustomModel: true, models: [{ id: "kimi-code/k3", name: "K3" }] }),
      entry({ id: "opencode", label: "OpenCode", kind: "api", models: [{ id: "opencode/big-pickle", name: "Big Pickle" }], defaultModelId: "opencode/big-pickle" }),
      entry({ id: "acp:deepseek", label: "DeepSeek", kind: "custom-acp", modelSource: "configured", models: [{ id: "deepseek-v4.1-flash", name: "flash" }], defaultModelId: "deepseek-v4.1-flash" }),
    ],
  }
})

describe("the effort a task gets by its size", () => {
  it("is medium for small, high for normal, xhigh for hard, and nothing when the size is unknown", () => {
    expect(defaultTaskEffort("small", "implement")).toBe("medium")
    expect(defaultTaskEffort("normal", null)).toBe("high")
    expect(defaultTaskEffort("hard", "docs")).toBe("xhigh")
    expect(defaultTaskEffort(undefined, "implement")).toBeNull()
    expect(defaultTaskEffort(undefined, "docs")).toBe("medium")
    expect(defaultTaskEffort(undefined, undefined)).toBeNull()
  })

  it("is what create stores when no effort is named, and an explicit effort still wins", async () => {
    expect(await create({ provider: "claude-code", model: "sonnet", size: "small" })).toMatchObject({ ok: true })
    expect(state.created[0]).toMatchObject({ effort: "medium" })
    await create({ provider: "claude-code", model: "sonnet", size: "hard", idempotencyKey: "b" })
    expect(state.created[1]).toMatchObject({ effort: "xhigh" })
    await create({ provider: "claude-code", model: "sonnet", size: "small", effort: "max", idempotencyKey: "c" })
    expect(state.created[2]).toMatchObject({ effort: "max" })
    await create({ provider: "claude-code", model: "sonnet", idempotencyKey: "d" })
    expect(state.created[3]).toMatchObject({ effort: null })
  })

  it("works in a batch and does not break an engine that lists no levels", async () => {
    const batch = await runProjectTasksTool({ action: "create", tasks: [
      { title: "A", objective: "a", idempotencyKey: "a", provider: "claude-code", model: "sonnet", size: "small" },
      { title: "B", objective: "b", idempotencyKey: "b", provider: "kimi", size: "small" },
    ] }, context) as any
    expect(batch.ok).toBe(true)
    expect(state.created.map(item => item.effort)).toEqual(["medium", null])
  })
})

describe("slow or unreliable engines are explicit only", () => {
  it("are refused when the main agent names them, and nothing is created", async () => {
    const result = await create({ provider: "opencode" })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/slow\/unreliable.*ownerRequested: true/)
    const flash = await create({ provider: "acp:deepseek", idempotencyKey: "x" })
    expect(flash.ok).toBe(false)
    expect(state.created).toEqual([])
  })

  it("start when the owner asked for them", async () => {
    expect(await create({ provider: "opencode", ownerRequested: true })).toMatchObject({ ok: true })
    expect(state.created[0]).toMatchObject({ provider: "opencode" })
  })

  it("are marked in the engine list the main agent reads", async () => {
    const result = await runProjectTasksTool({ action: "providers" }, context) as any
    const opencode = result.providers.find((item: any) => item.id === "opencode")
    expect(opencode.models[0]).toMatchObject({ id: "opencode/big-pickle", explicitOnly: true })
    expect(result.providers.find((item: any) => item.id === "claude-code").models[0].explicitOnly).toBeUndefined()
  })
})
