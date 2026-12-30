/** What one end of the real `gora-core` (`GORA_CORE_BIN`) counts for, however many calls it takes with it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { featureHealth, paused, resetNativeHealth } from "../health"
import { registerHostHandler } from "../host"
import { nativeCore, setNativeCoreForTests } from "../index"
import { NativeSupervisor } from "../supervisor"

const binary = process.env.GORA_CORE_BIN

beforeEach(() => {
  resetNativeHealth()
  setNativeCoreForTests(new NativeSupervisor({ log: () => {} }))
})
afterEach(async () => {
  await nativeCore().stop()
  setNativeCoreForTests(null)
})

/** `calls` calls that wait for Node, then the process is killed under them; what they were told. */
async function crashUnder(calls: number): Promise<string[]> {
  let waiting = 0
  const off = registerHostHandler("never", () => { waiting++; return new Promise<never>(() => {}) })
  await vi.waitFor(() => expect(nativeCore().available()).toBe(true), { timeout: 30_000, interval: 50 })
  const answers = Array.from({ length: calls }, () => nativeCore().call("ping.host", { m: "never" }).then(() => "ok", (error: { code: string }) => error.code))
  await vi.waitFor(() => expect(waiting).toBe(calls), { timeout: 30_000, interval: 10 })
  process.kill(nativeCore().state().pid!, "SIGKILL")
  const told = await Promise.all(answers)
  off()
  return told
}

describe.skipIf(!binary)("health of gora-core", () => {
  it("counts one crash once, with the calls refused until the restart", async () => {
    expect(await crashUnder(8)).toEqual(Array(8).fill("CRASHED"))
    expect(paused("ping")).toBe(false)
    expect(featureHealth().ping!.failures).toBe(8)
    // the second crash is followed by a wait: calls made in it fail for the same reason
    expect(await crashUnder(1)).toEqual(["CRASHED"])
    for (let i = 0; i < 8; i++) await expect(nativeCore().call("ping.host", { m: "never" })).rejects.toMatchObject({ code: "UNAVAILABLE" })
    expect(paused("ping")).toBe(false)
  })

  it("still pauses a feature after five crashes in a row", async () => {
    for (let i = 0; i < 4; i++) await crashUnder(1)
    expect(paused("ping")).toBe(false)
    await crashUnder(1)
    expect(paused("ping")).toBe(true)
  }, 120_000)
})
