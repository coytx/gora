import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { beforeEach, expect, it, vi } from "vitest"

type Part = { type: string; text?: string; error?: unknown }

const state = vi.hoisted(() => ({
  available: true,
  parts: [] as Part[],
  hang: false,
  modes: null as null | Array<{ id: string }>,
  created: [] as Array<{ launch: Record<string, any>; cwd: string; options: Record<string, unknown> }>,
  providers: [] as any[],
  streamOptions: null as Record<string, any> | null,
  launchContext: null as Record<string, any> | null,
}))

vi.mock("../../provider-availability", () => ({ getProviderRuntimeSecrets: async () => ({}) }))
vi.mock("../../codex-cli", () => ({ buildCodexProviderEnv: () => ({ CODEX_ENV: "1" }), getCodexAuthMethodId: () => "chatgpt" }))
vi.mock("../../codex-runtime", () => ({ codexAdapterLaunch: () => ({ command: "/bin/node", args: ["codex-acp.js"], env: { CODEX_PATH: "/bin/codex" } }) }))
vi.mock("./definitions", () => ({
  assertAcpEngineAvailable: async () => { if (!state.available) throw new Error("not signed in") },
  getAcpEngineDefinition: () => ({}),
  engineHooks: { describeError: (_d: unknown, error: unknown) => (error instanceof Error ? error.message : String(error)) },
  resolveAcpModel: (engine: string, model: string | undefined) => ({ resolvedModel: model ?? "", engineModelId: model ?? (engine === "codex" ? "gpt-default" : "") }),
  resolveAcpLaunch: async (context: Record<string, any>) => {
    state.launchContext = context
    return { command: "/bin/kimi", args: ["acp"], env: {}, mcpServers: [{ name: "gora-browser" }], fingerprint: "kimi" }
  },
}))
vi.mock("./provider", () => ({
  createAcpProvider: (launch: Record<string, any>, cwd: string, options: Record<string, unknown>) => {
    state.created.push({ launch, cwd, options })
    const agentProcess = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null })
    let handler: ((request: unknown) => unknown) | null = null
    const provider = {
      model: null as any,
      cleaned: 0,
      modeSet: null as string | null,
      permission: (request: unknown) => handler?.(request),
      languageModel(id: string) {
        this.model = { modelId: id, agentProcess, client: { setPermissionRequestHandler: (h: typeof handler) => { handler = h } } }
        return this.model
      },
      async initSession() { return state.modes ? { modes: { availableModes: state.modes } } : {} },
      async setMode(mode: string) { this.modeSet = mode },
      tools: { "acp.acp_provider_agent_dynamic_tool": {} },
      cleanup() { this.cleaned++ },
      agentProcess,
    }
    state.providers.push(provider)
    return provider
  },
}))
vi.mock("ai", () => ({
  streamText: (options: Record<string, any>) => {
    state.streamOptions = options
    return {
      fullStream: (async function* () {
        for (const part of state.parts) yield part
        if (state.hang) await new Promise(() => {})
      })(),
    }
  },
}))

const { acpOneShot, refusePermission } = await import("./oneshot")

const input = { engine: "kimi" as const, model: null, system: "QA система", prompt: "QA вопрос", timeoutMs: 5000 }

beforeEach(() => {
  state.available = true
  state.parts = [{ type: "reasoning-delta", text: "думаю" }, { type: "text-delta", text: "Отв" }, { type: "tool-call" }, { type: "text-delta", text: "ет " }]
  state.hang = false
  state.modes = null
  state.created = []
  state.providers = []
  state.streamOptions = null
  state.launchContext = null
})

it("Kimi: a throwaway session in a temp folder, no MCP servers, only the text, the process always killed", async () => {
  expect(await acpOneShot(input)).toBe("Ответ")
  const [created] = state.created
  expect(created!.launch.mcpServers).toEqual([])
  expect(created!.options).toEqual({ persistSession: false, engine: "kimi" })
  expect(created!.cwd).toMatch(/gora-oneshot-/)
  expect(state.launchContext).toMatchObject({ engine: "kimi", cwd: created!.cwd })
  expect(existsSync(created!.cwd)).toBe(false)
  expect(state.providers[0].cleaned).toBe(1)
  expect(state.streamOptions!.system).toContain("QA система")
  expect(state.streamOptions!.messages).toEqual([{ role: "user", content: "QA вопрос" }])
  // Every tool permission is refused.
  expect(state.providers[0].permission({ options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] }))
    .toEqual({ outcome: { outcome: "selected", optionId: "no" } })
})

it("refusePermission cancels when there is no reject option", () => {
  expect(refusePermission({ options: [{ optionId: "yes", kind: "allow_once" }] })).toEqual({ outcome: { outcome: "cancelled" } })
  expect(refusePermission({})).toEqual({ outcome: { outcome: "cancelled" } })
})

it("Codex: the discovery launch without its MCP servers, read-only only when the agent lists it", async () => {
  state.modes = [{ id: "read-only" }, { id: "auto" }]
  await acpOneShot({ ...input, engine: "codex", model: "gpt-6-luna[medium]" })
  expect(state.created[0]!.launch).toMatchObject({ command: "/bin/node", args: ["codex-acp.js"], mcpServers: [], authMethodId: "chatgpt", env: { CODEX_ENV: "1", CODEX_PATH: "/bin/codex" } })
  expect(state.launchContext).toBeNull()
  expect(state.providers[0].model.modelId).toBe("gpt-6-luna[medium]")
  expect(state.providers[0].modeSet).toBe("read-only")
  state.modes = [{ id: "auto" }]
  await acpOneShot({ ...input, engine: "codex" })
  expect(state.providers[1].modeSet).toBeNull()
})

it("errors, a timeout and a dead process are plain reasons, and the process is killed every time", async () => {
  state.available = false
  await expect(acpOneShot(input)).rejects.toThrow("не подключён")
  expect(state.created).toHaveLength(0)
  state.available = true

  state.parts = [{ type: "error", error: new Error("Authentication required") }]
  await expect(acpOneShot(input)).rejects.toThrow("Authentication required")
  expect(state.providers.at(-1).cleaned).toBe(1)

  state.parts = []
  await expect(acpOneShot(input)).rejects.toThrow("пустой ответ")

  state.hang = true
  await expect(acpOneShot({ ...input, timeoutMs: 30 })).rejects.toThrow("модель не ответила вовремя")
  expect(state.providers.at(-1).cleaned).toBe(1)

  const running = acpOneShot({ ...input, timeoutMs: 10_000 })
  await new Promise((resolve) => setTimeout(resolve, 20))
  state.providers.at(-1).agentProcess.emit("exit", 1, null)
  await expect(running).rejects.toThrow("процесс Kimi завершился (код 1)")
  expect(state.providers.at(-1).cleaned).toBe(1)
  for (const created of state.created) expect(existsSync(created.cwd)).toBe(false)
})

it("an untrusted prompt: the first tool call ends the run, and a caller who left stops it", async () => {
  await expect(acpOneShot({ ...input, stopOnToolCall: true, note: "Text only." })).rejects.toThrow("модель попыталась использовать инструмент")
  expect(state.streamOptions!.system).toBe("QA система\n\nText only.")
  expect(state.providers.at(-1).cleaned).toBe(1)
  state.parts = []
  state.hang = true
  const caller = new AbortController()
  const running = acpOneShot({ ...input, signal: caller.signal })
  await new Promise((resolve) => setTimeout(resolve, 20))
  caller.abort()
  await expect(running).rejects.toThrow("запрос прерван")
  expect(state.providers.at(-1).cleaned).toBe(1)
})
