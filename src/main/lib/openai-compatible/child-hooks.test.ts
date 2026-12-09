/**
 * A Task child on an API agent: its own tools carry the plugin hooks, and SubagentStop (never Stop) fires when the
 * child itself ends, with the child's own session and folder, and can make it go on.
 */
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HookDef } from "../gora-plugins/hooks/types"

const fakes = vi.hoisted(() => ({ requests: [] as Array<{ body: any }>, hooks: [] as HookDef[] }))
vi.mock("./config", () => ({ getOpenAICompatibleProvider: async (id: string) => ({ id, name: "Fixture", baseUrl: "https://fixture.invalid/v1", apiKey: "K", models: ["exact/model"], defaultModel: "exact/model", enabled: true }) }))
vi.mock("../engines/acp/codex-docker-mode", () => ({ isPrivateSession: () => false }))
vi.mock("../agent-kit/profile", async original => ({ ...(await original<typeof import("../agent-kit/profile")>()), resolveCapabilities: async () => null }))
vi.mock("../gora-plugins/hooks/load", () => ({ loadEnabledHooks: async () => fakes.hooks }))
vi.mock("./runtime", async (original) => {
  const actual = await original<typeof import("./runtime")>()
  return { ...actual, compatibleLanguageModel: (provider: any, model: string) => actual.compatibleLanguageModel(provider, model, async (_url, init) => {
    fakes.requests.push({ body: JSON.parse(String(init!.body)) })
    const encode = (delta: any, finish: string | null = null) => new TextEncoder().encode(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(encode({ role: "assistant", content: `report ${fakes.requests.length}` }))
      controller.enqueue(encode({}, "stop"))
      controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
      controller.close()
    } }), { headers: { "content-type": "text/event-stream" } })
  }) }
})

describe("API-agent Task child hooks", () => {
  let dir: string
  let work: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "gora-child-hooks-")); work = join(dir, "child-folder"); mkdirSync(work); fakes.requests = []; fakes.hooks = [] })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const hook = (event: HookDef["event"], command: string): HookDef => ({ plugin: "mp:kit", root: dir, event, matcher: "", command, timeout: 10 })
  const run = async () => {
    const { runOpenAICompatibleChild } = await import("./child")
    const emitted: unknown[] = []
    await runOpenAICompatibleChild({ input: { provider: "openai:fixture", model: "exact/model", cwd: work, mode: "agent", prompt: "Do the task", runId: "child-run-7", agentName: "worker", managedParent: { chatId: "parent-chat", subChatId: "p", runId: "pr" } }, signal: new AbortController().signal, emit: (chunk: unknown) => emitted.push(chunk) } as never)
    return emitted
  }

  it("fires SubagentStop with the child's own session and folder, and never the plain Stop", async () => {
    const stopDoc = join(dir, "stop.json"), subDoc = join(dir, "subagent.json")
    fakes.hooks = [hook("Stop", `cat > ${stopDoc}`), hook("SubagentStop", `cat > ${subDoc}`)]
    await run()
    expect(existsSync(stopDoc)).toBe(false)
    expect(JSON.parse(readFileSync(subDoc, "utf8"))).toMatchObject({ hook_event_name: "SubagentStop", session_id: "child-run-7", cwd: work })
    expect(fakes.requests).toHaveLength(1)
  })

  it("makes the child go on when SubagentStop asks, with the reason as the next message, capped by the loop guard", async () => {
    const once = join(dir, "once")
    fakes.hooks = [hook("SubagentStop", `if [ -e ${once} ]; then exit 0; fi; touch ${once}; echo 'add the tests' >&2; exit 2`)]
    await run()
    expect(fakes.requests).toHaveLength(2)
    const second = fakes.requests[1]!.body.messages
    expect(JSON.stringify(second)).toContain("add the tests")
    expect(JSON.stringify(second)).toContain("report 1")
    fakes.requests = []
    fakes.hooks = [hook("SubagentStop", "echo again >&2; exit 2")]
    await run()
    expect(fakes.requests).toHaveLength(1 + 3)
  })

  it("runs no hook for a child that may not run code (plan mode)", async () => {
    const marker = join(dir, "ran")
    fakes.hooks = [hook("SubagentStop", `touch ${marker}; exit 2`)]
    const { runOpenAICompatibleChild } = await import("./child")
    await runOpenAICompatibleChild({ input: { provider: "openai:fixture", model: "exact/model", cwd: work, mode: "plan", prompt: "Look", runId: "c", managedParent: { chatId: "x", subChatId: "p", runId: "pr" } }, signal: new AbortController().signal, emit: () => undefined } as never)
    expect(existsSync(marker)).toBe(false)
    expect(fakes.requests).toHaveLength(1)
  })

  it("is the child's own run that fires the hooks: the parent's Task bridge fires none, so a background child is covered and the parent's session and folder are never used", () => {
    const bridge = readFileSync(join(__dirname, "../project-orchestrator/subagent-bridge.ts"), "utf8")
    expect(bridge).not.toContain("createHookSession")
    expect(bridge).not.toContain("SubagentStop")
  })
})
