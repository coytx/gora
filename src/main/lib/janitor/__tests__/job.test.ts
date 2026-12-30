import { describe, expect, it, vi } from "vitest"

const store = new Map<string, unknown>()
vi.mock("../../db/kv", () => ({ getJson: (key: string) => store.get(key) ?? null, setJson: (key: string, value: unknown) => { store.set(key, value) } }))
// What the server wiring would pull in: unused here, the deps are passed in
vi.mock("../../kanban/auto-archive", () => ({ readPinnedChats: () => ({ ids: new Set() }) }))
vi.mock("../../local-models/idle", () => ({ stopIdleLocalModels: async () => [] }))
vi.mock("../../runs/registry", () => ({ getRunRegistry: () => ({ listActive: () => [] }) }))
vi.mock("../../preview-results", () => ({ chatResultStates: () => [] }))

import { hasNewQuestion, readLastJanitorReport, runJanitorNow } from "../job"
import { realDeps } from "../service"
import { DEFAULT_JANITOR_SETTINGS } from "../settings"

describe("the stored last pass", () => {
  it("is not replaced by the 5-minute sweep: the plan stays there to be approved", async () => {
    const deps = realDeps({
      settings: () => DEFAULT_JANITOR_SETTINGS,
      sqlite: () => ({ prepare: () => ({ get: () => undefined, run: () => undefined, all: () => [] }) }),
      daemons: () => [], idleLocalModels: async () => [], log: () => undefined,
    })
    await runJanitorNow({ dryRun: true, trigger: "on-demand", areas: ["containers"], deps })
    await runJanitorNow({ dryRun: false, trigger: "sweep", areas: ["containers"], deps })
    expect(readLastJanitorReport()).toMatchObject({ dryRun: true, trigger: "on-demand" })
  })
})

describe("the line in the hub chat", () => {
  const asks = (...targets: string[]) => ({ askFirst: targets.map((target) => ({ target })) as never })
  it("comes only with a question the owner has not been asked yet", () => {
    expect(hasNewQuestion(asks(), null)).toBe(false)
    expect(hasNewQuestion(asks("box"), null)).toBe(true)
    expect(hasNewQuestion(asks("box"), asks("box"))).toBe(false)
    expect(hasNewQuestion(asks("box", "other"), asks("box"))).toBe(true)
  })
})
