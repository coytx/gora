import { describe, expect, it } from "vitest"
import { annotateCatalog, selectSubagent } from "../routing-policy"
import { builtinProfile, resolveProfile } from "../../../../shared/model-profiles"
import type { SubagentCatalog, SubagentCatalogEntry } from "../../../../shared/subagent-selection"

const entry = (id: string, models: string[], extra: Partial<SubagentCatalogEntry> = {}): SubagentCatalogEntry => ({
  id, label: id, codingSubagentSupported: true, configured: true, available: true, detail: null,
  modelSource: "runtime", models: models.map((name) => ({ id: name, name })), supportsProviderDefault: true,
  defaultModelId: models[0] ?? null, allowsCustomModel: false, stale: false, state: "available", ...extra,
})
const catalog = (): SubagentCatalog => ({
  providers: [
    entry("claude-code", ["opus", "sonnet"], { kind: "subscription", usedPercent: 50 }),
    entry("opencode", ["opencode/big-pickle"], { kind: "api", usedPercent: 0 }),
    entry("acp:deepseek", ["deepseek-v4.1-flash"], { kind: "custom-acp", usedPercent: 0 }),
  ],
})
const base = { catalog: catalog(), policy: null, includeApiAgents: false } as const

describe("engines with a poor track record are explicit only", () => {
  it("are flagged by the profile table, by provider and model glob", () => {
    expect(builtinProfile("opencode", "opencode/big-pickle").explicitOnly).toBe(true)
    expect(builtinProfile("acp:deepseek", "deepseek-v4.1-flash").explicitOnly).toBe(true)
    expect(builtinProfile("claude-code", "sonnet").explicitOnly).toBeUndefined()
    expect(builtinProfile("opencode", "other-model").explicitOnly).toBeUndefined()
  })

  it("the owner can lift or add the flag with a profile override", () => {
    const lift = { revision: 1, overrides: [{ provider: "opencode", explicitOnly: false }] }
    expect(resolveProfile("opencode", "opencode/big-pickle", {}, lift).explicitOnly).toBe(false)
    const add = { revision: 1, overrides: [{ provider: "claude-code", model: "sonnet", explicitOnly: true }] }
    expect(resolveProfile("claude-code", "sonnet", {}, add).explicitOnly).toBe(true)
  })

  it("are never picked by ranking, whatever the kind", () => {
    for (const taskKind of ["implement", "bulk", "explore", null]) {
      const result = selectSubagent({ ...base, taskKind })
      expect(result.ordered.map((candidate) => candidate.provider)).toEqual(["claude-code", "claude-code"])
      expect(result.excluded.filter((item) => item.code === "explicit-only").map((item) => item.provider).sort()).toEqual(["acp:deepseek", "opencode"])
    }
  })

  it("are refused when an AI names them, also through the provider default model", () => {
    const named = selectSubagent({ ...base, explicit: { provider: "opencode", model: "opencode/big-pickle" } })
    expect(named.ordered).toEqual([])
    expect(named.refusal).toMatch(/slow\/unreliable.*only when the owner explicitly asks.*ownerRequested: true/)
    const byDefault = selectSubagent({ ...base, explicit: { provider: "opencode" } })
    expect(byDefault.refusal).toContain("opencode/opencode/big-pickle")
  })

  it("pass when the owner asked, and an owner's own action is never blocked", () => {
    expect(selectSubagent({ ...base, explicit: { provider: "opencode" }, ownerRequested: true }).ordered[0]!.provider).toBe("opencode")
    expect(selectSubagent({ ...base, explicit: { provider: "acp:deepseek", model: "deepseek-v4.1-flash" }, origin: "owner" }).refusal).toBeUndefined()
  })

  it("stay when the owner's own default points at them", () => {
    const result = selectSubagent({ ...base, defaults: [{ provider: "opencode", model: null, source: "the owner's default" }] })
    expect(result.ordered[0]!.provider).toBe("opencode")
  })

  it("show in the catalog the agent reads as explicit only", () => {
    const annotated = annotateCatalog(catalog(), null, null)
    const pickle = annotated.providers.find((item) => item.id === "opencode")!.models[0]!
    expect(pickle.policy).toMatch(/^explicit only/)
    expect(pickle.profile?.explicitOnly).toBe(true)
    expect(annotated.providers.find((item) => item.id === "claude-code")!.models[0]!.profile?.explicitOnly).toBeUndefined()
  })
})
