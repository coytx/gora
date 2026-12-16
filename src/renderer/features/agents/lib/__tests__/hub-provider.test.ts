import { beforeEach, describe, expect, it } from "vitest"
import type { ModelCatalog } from "../../../../../shared/model-config"
import { isExplicitPickFor, resetChatChoiceWritersForTests, writeChatChoice } from "../chat-choice-writer"
import { migrateHubPins, reconcileHubProvider } from "../hub-provider"

const catalog = { providers: [{ id: "claude-code" }, { id: "codex" }] } as unknown as ModelCatalog
const STALE = "acp:lfm2-5-8b-qwen-code"

beforeEach(() => resetChatChoiceWritersForTests())

describe("the Hub provider is what the picker shows", () => {
  it("a shown choice replaces an old local pin", () => {
    expect(reconcileHubProvider({ local: STALE, shown: "claude-code", catalog })).toBe("claude-code")
    expect(migrateHubPins({ hub: STALE, other: "codex" }, "hub", "claude-code")).toEqual({ hub: "claude-code", other: "codex" })
  })

  it("with nothing shown, a pin the catalog no longer has is dropped and a listed one stays", () => {
    expect(reconcileHubProvider({ local: STALE, shown: null, catalog })).toBeNull()
    expect(migrateHubPins({ hub: STALE, other: "codex" }, "hub", null)).toEqual({ other: "codex" })
    expect(reconcileHubProvider({ local: "codex", shown: null, catalog })).toBe("codex")
    const pins = { hub: "codex" }
    expect(migrateHubPins(pins, "hub", "codex")).toBe(pins)
  })

  it("without a catalog yet the pin is kept", () => {
    expect(reconcileHubProvider({ local: STALE, shown: null, catalog: null })).toBe(STALE)
  })

  it("a turn is marked as the owner's pick only when the pick names the provider it goes out with", async () => {
    await writeChatChoice("hub", { provider: "claude-code", model: "sonnet", effort: "normal" }, async () => {})
    expect(isExplicitPickFor("hub", STALE)).toBe(false)
    expect(isExplicitPickFor("hub", "claude-code")).toBe(true)
    expect(isExplicitPickFor("other", "claude-code")).toBe(false)
  })
})
