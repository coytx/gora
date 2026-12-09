import { describe, expect, it } from "vitest"
import { FIRST_OUTPUT_TIMEOUT_CLOUD_MS, FIRST_OUTPUT_TIMEOUT_LOCAL_MAX_MS, firstOutputTimeoutFor, noteLocalCompatibleProvider } from "./first-output"

describe("first-output watchdog of OpenAI-compatible connections", () => {
  it("a connection on this machine or network gets the local limit (a prompt read at 25 tokens/s needs minutes), a hosted one the cloud limit", () => {
    expect(firstOutputTimeoutFor("openai:hosted")).toBe(FIRST_OUTPUT_TIMEOUT_CLOUD_MS)
    noteLocalCompatibleProvider("openai:local-qwen")
    expect(firstOutputTimeoutFor("openai:local-qwen")).toBe(FIRST_OUTPUT_TIMEOUT_LOCAL_MAX_MS)
    expect(firstOutputTimeoutFor("openai:hosted")).toBe(FIRST_OUTPUT_TIMEOUT_CLOUD_MS)
  })
})
