import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { createSlotDeps, release, snapshot } from "../../server-resources/slots"
import { realSlotPort } from "../index"

describe("the phone's place in the heavy-job queue", () => {
  it("takes the slot granted to its earlier wait instead of queuing a second one", () => {
    const dir = mkdtempSync(join(tmpdir(), "mobile-slots-"))
    try {
      const deps = createSlotDeps({
        dir,
        resources: () => ({ memory: { totalMb: 100_000, availableMb: 80_000, usedMb: 1, limitMb: 100_000, oomKills: 0 }, cpu: { cores: 32, load1: 1 } }),
        limits: () => ({ maxSlots: 1, reserveMb: 1000, loadFactor: 1.5 }),
      })
      const port = realSlotPort(deps)
      const other = port.acquire("task", "build", 1024)
      const waiting = port.acquire("mobile:p", "mobile-preview", 6144)
      expect(waiting.granted).toBe(false)
      release(deps, other.id) // grants the waiting place although nobody is polling it
      expect(port.acquire("mobile:p", "mobile-preview", 6144)).toMatchObject({ granted: true, id: waiting.id })
      expect(snapshot(deps).waiting).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
