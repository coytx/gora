import { describe, expect, it } from "vitest"
import { selectIdleLocalModels, MINUTE_MS } from "../../local-models/idle"
import type { LocalModelRecord } from "../../local-models/types"

const NOW = 1_800_000_000_000
const model = (patch: Partial<LocalModelRecord> = {}): LocalModelRecord => ({ id: "m1", target: "server", status: "running", providerId: "prov1", updatedAt: NOW - 2 * 60 * MINUTE_MS, name: "Qwen", ...patch } as LocalModelRecord)
const pick = (records: LocalModelRecord[], extra: Partial<Parameters<typeof selectIdleLocalModels>[1]> = {}) =>
  selectIdleLocalModels(records, { now: NOW, idleMinutes: 30, lastUsed: {}, activeProviderIds: new Set(), ...extra })

describe("local model idle stop", () => {
  it("stops a running model idle for 30 minutes", () => expect(pick([model()])).toHaveLength(1))
  it("keeps one used recently (last use beats the status time)", () => expect(pick([model()], { lastUsed: { m1: NOW - 10 * MINUTE_MS } })).toHaveLength(0))
  it("keeps one a turn works on right now", () => expect(pick([model()], { activeProviderIds: new Set(["prov1"]) })).toHaveLength(0))
  it("0 minutes means never", () => expect(pick([model()], { idleMinutes: 0 })).toHaveLength(0))
  it("leaves stopped models and other targets alone", () => {
    expect(pick([model({ status: "stopped" }), model({ id: "m2", target: "mac" as never })])).toHaveLength(0)
  })
})
