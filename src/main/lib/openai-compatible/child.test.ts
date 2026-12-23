/**
 * An OpenAI-compatible endpoint as a Task child: a fake model streams a Write tool call, then a final
 * answer. The file is written in the task folder, the steps leave as child events, and a usage limit
 * from the endpoint fails the run with a tagged, readable message.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { parseLimitError } from "../../../shared/usage-limits-parse"

// These cases pin the plain loop (agent kit off); the kit has its own: agent-kit/__tests__.
vi.hoisted(() => { process.env.GORA_API_AGENT_KIT = "0" })
const fakes = vi.hoisted(() => ({
  requests: [] as any[],
  respond: null as null | ((body: any, index: number) => Response),
  provider: { id: "openai:fixture", name: "Fixture", baseUrl: "https://fixture.invalid/v1", apiKey: "SYNTHETIC_KEY", models: ["m1"], defaultModel: "m1", enabled: true },
}))
vi.mock("./config", () => ({ getOpenAICompatibleProvider: async () => fakes.provider }))
vi.mock("../engines/acp/codex-docker-mode", () => ({ isPrivateSession: () => false }))
vi.mock("../agent-kit/profile", async original => ({ ...(await original<typeof import("../agent-kit/profile")>()), resolveCapabilities: async () => null }))
vi.mock("./runtime", async original => {
  const actual = await original<typeof import("./runtime")>()
  return { ...actual, compatibleLanguageModel: (provider: any, model: string) => actual.compatibleLanguageModel(provider, model, async (_url, init) => {
    const body = JSON.parse(String(init!.body))
    fakes.requests.push(body)
    return fakes.respond!(body, fakes.requests.length - 1)
  }) }
})

const sse = (events: any[]) => new Response(new ReadableStream<Uint8Array>({ start(controller) {
  const enc = (delta: any, finish: string | null = null) => new TextEncoder().encode(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
  for (const [delta, finish] of events) controller.enqueue(enc(delta, finish ?? null))
  controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
  controller.close()
} }), { headers: { "content-type": "text/event-stream" } })

describe("openai:<id> as a Task child", () => {
  let cwd: string
  beforeAll(() => { cwd = mkdtempSync(join(tmpdir(), "gora-api-child-")) })
  afterAll(() => rmSync(cwd, { recursive: true, force: true }))
  beforeEach(() => { fakes.requests.length = 0 })

  const turn = (patch: Record<string, unknown> = {}) => {
    const chunks: any[] = []
    return { chunks, turn: {
      input: { runId: "run-1", provider: "openai:fixture", model: "m1", prompt: "Write hello.txt with the word hi", cwd, agentName: "writer", mode: "agent" as const, managedParent: { runId: "p", subChatId: "s", chatId: "c" }, ...patch },
      signal: new AbortController().signal, emit: (chunk: any) => chunks.push(chunk), log: console as any,
    } }
  }

  it("runs the model's tool call in the task folder, streams the steps and ends with its final text", async () => {
    fakes.respond = (_body, index) => index === 0
      ? sse([[{ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Write", arguments: JSON.stringify({ file_path: "hello.txt", content: "hi" }) } }] }], [{}, "tool_calls"]])
      : sse([[{ role: "assistant", content: "Done: wrote hello.txt." }], [{}, "stop"]])
    const { runOpenAICompatibleChild } = await import("./child")
    const { turn: t, chunks } = turn()
    await runOpenAICompatibleChild(t as any)
    expect(readFileSync(join(cwd, "hello.txt"), "utf8")).toBe("hi")
    expect(fakes.requests).toHaveLength(2)
    // The model was offered the workspace tools, and the system prompt names the folder.
    expect(fakes.requests[0].tools.map((tool: any) => tool.function.name).sort()).toEqual(["Bash", "Edit", "Glob", "Read", "Write", "ask_main", "code"])
    expect(fakes.requests[0].messages[0].content).toContain(cwd)
    const types = chunks.map(chunk => chunk.type)
    expect(types).toContain("tool-input-available")
    expect(types).toContain("tool-output-available")
    expect(chunks.filter(chunk => chunk.type === "text-delta").map(chunk => chunk.delta).join("")).toBe("Done: wrote hello.txt.")
  })

  it("plan mode gives it the read-only tools only", async () => {
    fakes.respond = () => sse([[{ role: "assistant", content: "Looked." }], [{}, "stop"]])
    const { runOpenAICompatibleChild } = await import("./child")
    await runOpenAICompatibleChild(turn({ mode: "plan" }).turn as any)
    expect(fakes.requests[0].tools.map((tool: any) => tool.function.name).sort()).toEqual(["Glob", "Read", "ask_main"])
  })

  it("a child outside a project task gets no ask_main (nobody could answer it)", async () => {
    fakes.respond = () => sse([[{ role: "assistant", content: "Done." }], [{}, "stop"]])
    const { runOpenAICompatibleChild } = await import("./child")
    await runOpenAICompatibleChild(turn({ managedParent: undefined }).turn as any)
    expect(fakes.requests[0].tools.map((tool: any) => tool.function.name)).not.toContain("ask_main")
  })

  it("fails with the endpoint's usage limit as a tagged message the limits service can read", async () => {
    fakes.respond = () => new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "7200" } })
    const { runOpenAICompatibleChild } = await import("./child")
    const before = Date.now()
    const error = await runOpenAICompatibleChild(turn().turn as any).then(() => null, (e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error!.message).not.toContain("SYNTHETIC_KEY")
    const limit = parseLimitError(error!.message, { now: Date.now() })
    expect(limit?.kind).toBe("usage")
    expect(limit!.resetsAt! - before).toBeGreaterThan(7_100_000)
  })

  it("refuses a folder that does not exist", async () => {
    const { runOpenAICompatibleChild } = await import("./child")
    await expect(runOpenAICompatibleChild(turn({ cwd: join(cwd, "missing") }).turn as any)).rejects.toThrow(/does not exist/)
  })
})
