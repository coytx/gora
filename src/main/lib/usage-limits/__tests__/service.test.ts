import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { LIMITS_ALERT_CHANNEL, LIMITS_CHANGED_CHANNEL, type LimitAlert, type LimitEstimate, type LimitsOverview } from "../../../../shared/usage-limits"
import { createUsageEstimator, ESTIMATE_TTL_MS, estimateUsageByProvider } from "../estimate"
import { UsageLimitsService, type LimitsDescriptor } from "../service"

const NOW = Date.UTC(2026, 10, 9, 9, 0)
const RESET = NOW + 2 * 3_600_000
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function setup(options: { statePath?: string | null; descriptors?: LimitsDescriptor[]; estimate?: Map<string, LimitEstimate> } = {}) {
  let now = NOW
  const published: Array<{ channel: string; payload: unknown }> = []
  const descriptors = options.descriptors ?? [{ key: "claude:acc", family: "claude", label: "Claude", account: "me@example.com", providerIds: ["claude-code"] }]
  const service = new UsageLimitsService({
    now: () => now,
    publish: (channel, payload) => published.push({ channel, payload }),
    describe: async () => descriptors,
    estimate: () => options.estimate ?? new Map(),
    statePath: options.statePath ?? null,
    publishDelayMs: 60_000,
  })
  return { service, published, alerts: () => published.filter((p) => p.channel === LIMITS_ALERT_CHANNEL).map((p) => p.payload as LimitAlert), setNow: (value: number) => { now = value } }
}

const session = (usedPercent: number | null, resetsAt = RESET) => ({ id: "five_hour", kind: "session" as const, minutes: 300, usedPercent, resetsAt })

describe("UsageLimitsService", () => {
  it("merges run events into the configured providers, with freshness and the estimate", async () => {
    const estimate = new Map([["claude-code", { tokens5h: 1000, tokensDay: 5000, tokensWeek: 90_000, costUsdWeek: 4.2, runsWeek: 12 }]])
    const { service } = setup({
      estimate,
      descriptors: [
        { key: "claude:acc", family: "claude", label: "Claude", account: "me@example.com", providerIds: ["claude-code"] },
        { key: "openai:local", family: "local", label: "LiteLLM", account: null, providerIds: ["openai:local"], note: "local" },
      ],
    })
    await service.refreshDescriptors()
    service.record("claude:acc", { source: "run", windows: [session(62)] })
    const overview = await service.overview()
    expect(overview.providers).toHaveLength(2)
    expect(overview.providers[0]).toMatchObject({ key: "claude:acc", account: "me@example.com", updatedAt: NOW, source: "run", note: null, windows: [session(62)], estimate: estimate.get("claude-code") })
    expect(overview.providers[1]).toMatchObject({ note: "local", windows: [], updatedAt: null })
  })

  it("says «no data» until a provider reports, and keeps numbers when a poll fails", async () => {
    const { service } = setup()
    expect((await service.overview()).providers[0]!.note).toBe("no-data")
    service.record("claude:acc", { source: "poll", windows: [session(40)] })
    service.record("claude:acc", { source: "poll", note: "error", error: "HTTP 500" })
    const entry = (await service.overview()).providers[0]!
    expect(entry.note).toBe("error")
    expect(entry.windows[0]!.usedPercent).toBe(40)
    expect(entry.updatedAt).toBe(NOW)
  })

  it("keeps a known percent when a later event of the same period only carries the reset", async () => {
    const { service } = setup()
    service.record("claude:acc", { source: "run", windows: [session(91)] })
    service.record("claude:acc", { source: "run", windows: [session(null, RESET + 60_000)] })
    expect((await service.overview()).providers[0]!.windows[0]!.usedPercent).toBe(91)
    service.record("claude:acc", { source: "run", windows: [session(null, RESET + 5 * 3_600_000)] })
    expect((await service.overview()).providers[0]!.windows[0]!.usedPercent).toBeNull()
  })

  it("does not carry a remembered 100 % past an allowed event with nothing to warn about, but keeps a lower percent", async () => {
    // Anthropic sometimes resets limits early and keeps the reset time.
    const { service } = setup()
    service.record("claude:acc", { source: "run", windows: [session(100)] })
    service.record("claude:acc", { source: "run", windows: [session(null, RESET + 60_000)], belowWarning: ["five_hour"] })
    expect((await service.overview()).providers[0]!.windows[0]!.usedPercent).toBeNull()
    service.record("claude:acc", { source: "run", windows: [session(91)] })
    service.record("claude:acc", { source: "run", windows: [session(null, RESET + 60_000)], belowWarning: ["five_hour"] })
    expect((await service.overview()).providers[0]!.windows[0]!.usedPercent).toBe(91)
  })

  it("clears only a used-up percent the provider has not confirmed since the run was accepted", async () => {
    const week = (usedPercent: number | null) => ({ id: "seven_day", kind: "week" as const, minutes: 10080, usedPercent, resetsAt: RESET + 86_400_000 })
    const { service } = setup()
    service.record("claude:acc", { source: "poll", note: "percent-unavailable" })
    service.record("claude:acc", { source: "run", windows: [session(80), week(100)] })
    const since = NOW + 1000
    // The week was named again after the run started: it stays.
    service.dropUsedUpRunPercents("claude:acc", since, (id) => (id === "seven_day" ? since + 1 : 0))
    expect((await service.overview()).providers[0]!.windows.map((w) => w.usedPercent)).toEqual([80, 100])
    // Nothing about the week since: the 100 % goes, the 80 % (silence proves nothing about it) stays.
    service.dropUsedUpRunPercents("claude:acc", since, () => 0)
    expect((await service.overview()).providers[0]!.windows.map((w) => w.usedPercent)).toEqual([80, null])
  })

  it("leaves healthy poll readings alone", async () => {
    const { service } = setup()
    service.record("claude:acc", { source: "poll", windows: [session(100)], replaceWindows: true })
    service.dropUsedUpRunPercents("claude:acc", NOW + 1000, () => 0)
    expect((await service.overview()).providers[0]!.windows[0]!.usedPercent).toBe(100)
  })

  it("hides a window's percent once its reset has passed", async () => {
    const { service, setNow } = setup()
    service.record("claude:acc", { source: "run", windows: [session(99)] })
    setNow(RESET + 1)
    expect((await service.overview()).providers[0]!.windows[0]).toMatchObject({ usedPercent: null, exhausted: false })
  })

  it("announces 80 % and 95 % once per window, also across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gora-limits-"))
    dirs.push(dir)
    const statePath = join(dir, "usage-limits.json")
    const first = setup({ statePath })
    await first.service.refreshDescriptors()
    first.service.record("claude:acc", { source: "run", windows: [session(82)] })
    first.service.record("claude:acc", { source: "run", windows: [session(84)] })
    first.service.record("claude:acc", { source: "poll", windows: [session(96)], replaceWindows: true })
    expect(first.alerts().map((a) => [a.threshold, a.usedPercent, a.label, a.windowId])).toEqual([[80, 82, "Claude", "five_hour"], [95, 96, "Claude", "five_hour"]])
    first.service.dispose()

    const second = setup({ statePath })
    await second.service.refreshDescriptors()
    second.service.record("claude:acc", { source: "poll", windows: [session(97)], replaceWindows: true })
    expect(second.alerts()).toEqual([])
    expect((await second.service.overview()).providers[0]!.windows[0]!.usedPercent).toBe(97)
    second.service.record("claude:acc", { source: "poll", windows: [session(81, RESET + 5 * 3_600_000)], replaceWindows: true })
    expect(second.alerts().map((a) => a.threshold)).toEqual([80])
    second.service.dispose()
  })

  it("records a block from a limit error and lifts it after a later successful run", async () => {
    const { service, setNow } = setup()
    service.record("claude:acc", { source: "error", blockedUntil: RESET })
    expect((await service.overview()).providers[0]!.blockedUntil).toBe(RESET)
    // The run that failed was accepted before the block: it does not lift it.
    service.clearBlock("claude:acc", NOW - 1000)
    expect((await service.overview()).providers[0]!.blockedUntil).toBe(RESET)
    setNow(NOW + 60_000)
    service.clearBlock("claude:acc", NOW + 30_000)
    expect((await service.overview()).providers[0]!.blockedUntil).toBeNull()
  })

  it("treats an unknown reset as blocked for a while", async () => {
    const { service, setNow } = setup()
    service.record("claude:acc", { source: "error", blockedUntil: 0 })
    expect((await service.overview()).providers[0]!.blockedUntil).toBe(0)
    setNow(NOW + 7 * 3_600_000)
    expect((await service.overview()).providers[0]!.blockedUntil).toBeNull()
  })

  it("publishes the overview only when it changed", async () => {
    const { service, published } = setup()
    service.record("claude:acc", { source: "run", windows: [session(50)] })
    await service.publishNow()
    await service.publishNow()
    const changes = published.filter((p) => p.channel === LIMITS_CHANGED_CHANNEL)
    expect(changes).toHaveLength(1)
    expect((changes[0]!.payload as LimitsOverview).providers[0]!.windows[0]!.usedPercent).toBe(50)
    await service.publishNow(true)
    expect(published.filter((p) => p.channel === LIMITS_CHANGED_CHANNEL)).toHaveLength(2)
    service.dispose()
  })
})

describe("token estimate", () => {
  it("sums the last usage metadata of each run per provider", () => {
    const hour = 3_600_000
    const runs = [
      { id: "r1", provider: "claude-code", createdAt: NOW - hour },
      { id: "r2", provider: "claude-code", createdAt: NOW - 3 * 24 * hour },
      { id: "r3", provider: "codex", createdAt: NOW - 2 * hour },
    ]
    const events = [
      { id: "r1", payload: JSON.stringify({ type: "message-metadata", messageMetadata: { inputTokens: 2, outputTokens: 10, totalTokens: 12 } }) },
      { id: "r1", payload: JSON.stringify({ type: "message-metadata", messageMetadata: { totalTokens: 1200, totalCostUsd: 0.5 } }) },
      { id: "r2", payload: JSON.stringify({ type: "message-metadata", messageMetadata: { totalTokens: 3000, totalCostUsd: 1.25 } }) },
      { id: "r3", payload: JSON.stringify({ type: "message-metadata", messageMetadata: { inputTokens: 400, outputTokens: 100 } }) },
      { id: "r3", payload: "not json" },
    ]
    const sqlite = {
      prepare: () => ({
        all: () => runs.map((run) => ({ ...run, status: "completed" })),
        // Newest first, as the query asks.
        iterate: (runId?: unknown) => events.filter((e) => e.id === runId).reverse(),
      }),
    }
    const estimate = estimateUsageByProvider(sqlite, NOW)
    expect(estimate.get("claude-code")).toMatchObject({ tokens5h: 1200, tokensWeek: 4200, costUsdWeek: 1.75, runsWeek: 2 })
    expect(estimate.get("codex")).toMatchObject({ tokens5h: 500, tokensWeek: 500, costUsdWeek: null, runsWeek: 1 })
  })

  it("is kept for a few minutes, reads a finished run once, and is not computed for the limits alone", async () => {
    const reads: unknown[] = []
    const runs = [{ id: "done", provider: "codex", status: "completed", createdAt: NOW }, { id: "live", provider: "codex", status: "running", createdAt: NOW }]
    const estimate = createUsageEstimator(() => ({ prepare: () => ({ all: () => runs, iterate: (runId?: unknown) => { reads.push(runId); return [] } }) }))
    await estimate(NOW)
    await estimate(NOW + ESTIMATE_TTL_MS - 1)
    expect(reads).toEqual(["done", "live"])
    await estimate(NOW + ESTIMATE_TTL_MS)
    expect(reads).toEqual(["done", "live", "live"])

    const service = new UsageLimitsService({ now: () => NOW, publish: () => {}, describe: async () => [], estimate: () => { throw new Error("not asked") }, statePath: null, log: (line) => reads.push(line) })
    await service.overview({ estimate: false })
    expect(reads).toHaveLength(3)
  })
})

describe("Claude limits when the usage endpoint refuses", () => {
  it("says the percents are missing, and a run event does not hide that", async () => {
    const { service } = setup()
    service.record("claude:acc", { source: "poll", note: "percent-unavailable", error: "HTTP 429 from api.anthropic.com" })
    service.record("claude:acc", { source: "run", windows: [{ id: "seven_day", kind: "week", minutes: 10080, usedPercent: null, resetsAt: NOW + 5 * 86_400_000 }], blockedUntil: null })
    const entry = (await service.overview()).providers[0]!
    expect(entry.note).toBe("percent-unavailable")
    expect(entry.windows[0]).toMatchObject({ id: "seven_day", usedPercent: null })
    // A poll that answers clears it.
    service.record("claude:acc", { source: "poll", replaceWindows: true, windows: [{ id: "seven_day", kind: "week", minutes: 10080, usedPercent: 62, resetsAt: NOW + 5 * 86_400_000 }] })
    expect((await service.overview()).providers[0]).toMatchObject({ note: null, windows: [{ usedPercent: 62 }] })
  })

  it("drops a window that reset more than a whole period ago (the real state: a 5 h window from 13 days back)", async () => {
    const { service } = setup()
    service.record("claude:acc", { source: "run", windows: [session(null, NOW - 312 * 3_600_000), { id: "seven_day", kind: "week", minutes: 10080, usedPercent: null, resetsAt: NOW + 121 * 3_600_000 }] })
    const entry = (await service.overview()).providers[0]!
    expect(entry.windows.map((w) => w.id)).toEqual(["seven_day"])
    // A window that just reset stays, as «reset» with no percent.
    service.record("claude:acc", { source: "run", windows: [session(80, NOW - 3_600_000)] })
    expect((await service.overview()).providers[0]!.windows.find((w) => w.id === "five_hour")).toMatchObject({ usedPercent: null })
  })
})
