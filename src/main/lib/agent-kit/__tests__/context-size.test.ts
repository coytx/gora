import { describe, expect, it } from "vitest"
import { contextSizeOfModelEntry, probeModelContextSize, resetContextSizeCacheForTests } from "../../openai-compatible/context-size"
import { historyTokenBudget } from "../../openai-compatible/runtime"

describe("the history budget follows the model's real window", () => {
  it("reads the window a model list states, under the names servers use", () => {
    expect(contextSizeOfModelEntry({ id: "a", context_length: 200000 })).toBe(200000)
    expect(contextSizeOfModelEntry({ id: "a", max_model_len: 32768 })).toBe(32768)
    expect(contextSizeOfModelEntry({ id: "a", top_provider: { context_length: 128000 } })).toBe(128000)
    expect(contextSizeOfModelEntry({ id: "a" })).toBeNull()
    expect(contextSizeOfModelEntry(null)).toBeNull()
  })

  it("asks /models of a hosted endpoint for one model and caches the answer", async () => {
    resetContextSizeCacheForTests()
    let calls = 0
    const request = (async (url: string) => {
      calls++
      expect(url).toBe("https://api.example/v1/models")
      return new Response(JSON.stringify({ data: [{ id: "other", context_length: 8000 }, { id: "big", context_length: 400000 }] }), { status: 200 })
    }) as unknown as typeof fetch
    const provider = { baseUrl: "https://api.example/v1/", apiKey: "k" }
    expect(await probeModelContextSize(provider, "big", request)).toBe(400000)
    expect(await probeModelContextSize(provider, "big", request)).toBe(400000)
    expect(calls).toBe(1)
    expect(await probeModelContextSize(provider, "missing", request)).toBeNull()
    const failing = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch
    expect(await probeModelContextSize({ baseUrl: "https://other.example/v1", apiKey: "" }, "big", failing)).toBeNull()
  })

  it("a hosted model with a known window gets what is left of it, not the blanket 100k; the env cap stays the ceiling", () => {
    expect(historyTokenBudget(400_000, 10_000, { local: false })).toBe(100_000)
    expect(historyTokenBudget(400_000, 10_000, { local: false, realContext: true })).toBe(180_000)
    expect(historyTokenBudget(1_000_000, 10_000, { local: false, realContext: true })).toBe(180_000)
    expect(historyTokenBudget(100_000, 10_000, { local: false, realContext: true })).toBe(Math.floor(100_000 * 0.9) - 10_000 - 4_096)
    expect(historyTokenBudget(null, 10_000, { local: false, realContext: true })).toBe(100_000)
    // A slow local server with the kit goes toward its real window, held by the time its prefill takes (60k = 600 s at the cautious 100 tokens/s, inside 60% of the window).
    expect(historyTokenBudget(128_000, 10_000, { local: true, realContext: true })).toBe(60_000)
    // Without the kit it keeps the old 16k.
    expect(historyTokenBudget(128_000, 10_000, { local: true })).toBe(16_000)
    process.env.GORA_HISTORY_TOKEN_CAP = "50000"
    try { expect(historyTokenBudget(400_000, 10_000, { local: false, realContext: true })).toBe(50_000) } finally { delete process.env.GORA_HISTORY_TOKEN_CAP }
  })
})
