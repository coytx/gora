import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as childProcess from "node:child_process"
import * as providers from "./providers"
import * as diagnostics from "./provider-diagnostics"
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

const temporary: string[] = []
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const secret = "PRIVATE_NATIVE_DIAGNOSTIC_SENTINEL_abc123"
const diagnostic = (error: unknown) => (providers as typeof providers & {
  getPrivateCodexFailureDiagnostic?: (error: unknown) => unknown
}).getPrivateCodexFailureDiagnostic?.(error)

async function adapter(body: string) {
  const root = await mkdtemp(join(tmpdir(), "gora-private-diagnostic-")); temporary.push(root)
  const binary = join(root, "fake-native")
  await writeFile(binary, `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{${body}});\n`)
  await chmod(binary, 0o700)
  return providers.createCodexPrivateAdapter({ binary, env: () => ({ PATH: process.env.PATH }), nativeLogRoots: [root], scope: () => "fake-account" })
}
async function failure(body: string) {
  const instance = await adapter(body)
  try { await instance.execute({ modelId: "exact-model[low]", prompt: secret, signal: new AbortController().signal }) }
  catch (error) { expect(error).toBeInstanceOf(Error); expect((error as Error).message).toBe("PRIVATE_PROVIDER_FAILED"); return error }
  throw new Error("Expected fake native failure")
}
const emit = (event: unknown) => `console.log(${JSON.stringify(JSON.stringify(event))});`

describe("private Codex failure metadata", () => {
  it("retains failure evidence without leaking native stderr, error fields or private final output", async () => {
    const logs = [vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "log")]
    const error = await failure(`process.stderr.write(${JSON.stringify(`authentication failed ${secret}`)});` +
      emit({ type: "item.completed", item: { type: "agent_message", text: secret } }) +
      emit({ type: "error", message: secret, detail: { [secret]: secret } }) + emit({ type: "turn.completed" }) + "process.exitCode=2;")
    const metadata = diagnostic(error)
    expect(metadata).toMatchObject({ exitCode: 2, signal: "none", spawnErrno: "none", nativeError: true,
      turnCompleted: true, finalPresent: true, stderrHint: "authentication", stderrAuthentication: true })
    const serialized = JSON.stringify({ error, metadata, logs: logs.map(log => log.mock.calls) })
    expect(serialized).not.toContain(secret)
    expect(Object.keys(error as object)).toEqual([])
    expect(Object.isFrozen(metadata)).toBe(true)
    expect(logs.every(log => log.mock.calls.length === 0)).toBe(true)
    expect(Object.values(metadata as object).every(value => typeof value === "boolean" || typeof value === "string" || (typeof value === "number" && Number.isFinite(value)))).toBe(true)
  })

  it("distinguishes malformed JSON, native turn failure and rejected tool items using booleans only", async () => {
    for (const [body, expected] of [
      [`console.log(${JSON.stringify(secret)});`, { malformedJson: true }],
      [emit({ type: "turn.failed", error: { message: secret } }), { turnFailed: true }],
      [emit({ type: "item.started", item: { type: secret, input: secret } }), { toolRejected: true }],
    ] as const) {
      const metadata = diagnostic(await failure(body))
      expect(metadata).toMatchObject(expected)
      expect(JSON.stringify(metadata)).not.toContain(secret)
    }
  })

  it("distinguishes rejected native error notices, model reroutes and real tools without changing rejection or retaining text", async () => {
    const logs = [vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "log")]
    for (const [item, expected] of [
      [{ type: "error", message: `configuration key warning /owner/${secret}` },
        { rejectedItemType: "error", itemErrorConfiguration: true, itemErrorHint: "configuration", itemErrorModelRerouted: false }],
      [{ type: "error", message: `model rerouted: ${secret} -> ${secret} (capacity)` },
        { rejectedItemType: "error", itemErrorModelRerouted: true, itemErrorModel: true, itemErrorHint: "model" }],
      [{ type: "mcp_tool_call", arguments: { message: `model rerouted: ${secret}` }, server: secret },
        { rejectedItemType: "mcp_tool_call", itemErrorBytes: 0, itemErrorModelRerouted: false, itemErrorHint: "none" }],
      [{ type: secret, message: `model rerouted: ${secret}` },
        { rejectedItemType: "unknown", itemErrorBytes: 0, itemErrorModelRerouted: false }],
      [{ type: "error", message: { text: `model rerouted: ${secret}` }, nested: { message: `configuration key ${secret}` } },
        { rejectedItemType: "error", itemErrorBytes: 0, itemErrorHint: "none", itemErrorModelRerouted: false }],
    ] as const) {
      const error = await failure(emit({ type: "item.completed", item }) + "setTimeout(()=>{},10000);")
      const metadata = diagnostic(error)
      expect(metadata).toMatchObject({ version: 2, toolRejected: true, signal: "SIGTERM", turnCompleted: false, finalPresent: false, ...expected })
      const child = vi.mocked(childProcess.spawn).mock.results.at(-1)!.value as childProcess.ChildProcessWithoutNullStreams
      expect(child.signalCode).toBe("SIGTERM")
      const cwd = (vi.mocked(childProcess.spawn).mock.calls.at(-1)![2] as { cwd: string }).cwd
      const { access } = await import("node:fs/promises")
      await expect(access(cwd)).rejects.toMatchObject({ code: "ENOENT" })
      expect(JSON.stringify({ error, metadata, logs: logs.map(log => log.mock.calls) })).not.toContain(secret)
    }
    expect(logs.every(log => log.mock.calls.length === 0)).toBe(true)
  })

  it("records missing completion/final, output-limit termination and asynchronous spawn errno", async () => {
    expect(diagnostic(await failure(emit({ type: "item.completed", item: { type: "agent_message", text: secret } })))).toMatchObject({ turnCompleted: false, finalPresent: true })
    expect(diagnostic(await failure(emit({ type: "turn.completed" })))).toMatchObject({ turnCompleted: true, finalPresent: false })
    expect(diagnostic(await failure("process.stdout.write(Buffer.alloc(3*1024*1024,120));setTimeout(()=>{},10000);"))).toMatchObject({ outputLimited: true, signal: "SIGTERM" })
    const missing = providers.createCodexPrivateAdapter({ binary: "/nonexistent-gora-private-test/native", env: () => ({}), nativeLogRoots: ["/tmp"], scope: () => "fake" })
    let error: unknown
    try { await missing.execute({ modelId: "exact", prompt: secret, signal: new AbortController().signal }) } catch (value) { error = value }
    expect((error as Error).message).toBe("PRIVATE_PROVIDER_FAILED")
    expect(diagnostic(error)).toMatchObject({ spawnErrno: "ENOENT", exitCode: -1, signal: "none" })
  })

  it("takes Codex's notice about its switched-off code mode for no tool call, but no other notice", async () => {
    const notice = "Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable `features.code_mode_host`."
    const answer = emit({ type: "item.completed", item: { type: "agent_message", text: "ok" } }) + emit({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 3 } })
    const usage = vi.fn()
    const instance = await adapter(emit({ type: "item.completed", item: { type: "error", message: notice } }) + answer)
    expect(await instance.execute({ modelId: "exact-model", prompt: secret, signal: new AbortController().signal, onUsage: usage })).toBe("ok")
    expect(usage).toHaveBeenCalledWith({ promptTokens: 7, completionTokens: 3 })
    expect(diagnostic(await failure(emit({ type: "item.completed", item: { type: "error", message: "x" + notice } }) + answer))).toMatchObject({ toolRejected: true })
  })

  it("preserves successful private output and ordinary error serialization", async () => {
    const instance = await adapter(emit({ type: "item.completed", item: { type: "agent_message", text: secret } }) + emit({ type: "turn.completed" }))
    expect(await instance.execute({ modelId: "exact", prompt: "fake input", signal: new AbortController().signal })).toBe(secret)
    expect(diagnostic(new Error(secret))).toBeNull()
  })

  it("returns the same successful private output even when diagnostic cleanup throws", async () => {
    const realDiagnostics = diagnostics.createPrivateCodexDiagnostics()
    vi.spyOn(diagnostics, "createPrivateCodexDiagnostics").mockReturnValue({
      ...realDiagnostics, dispose() { throw new Error("TEST_DIAGNOSTIC_CLEANUP_FAILURE") },
    })
    const realSpawn = vi.mocked(childProcess.spawn).getMockImplementation()!
    let closeFault: unknown
    let nativeClosed!: () => void
    const closed = new Promise<void>(resolve => { nativeClosed = resolve })
    // Keep the real owned native child, but catch the close callback fault in
    // this harness so the RED does not become an uncaught test-runner error.
    vi.spyOn(childProcess, "spawn").mockImplementation(((...args: Parameters<typeof childProcess.spawn>) => {
      const child = realSpawn(...args)
      const cwd = (args[2] as { cwd?: string } | undefined)?.cwd
      if (cwd?.startsWith(join(tmpdir(), "gora-private-codex-"))) temporary.push(cwd)
      const once = child.once as (this: typeof child, event: string | symbol, listener: (...values: any[]) => void) => typeof child
      child.once = function (event: string | symbol, listener: (...values: any[]) => void) {
        if (event !== "close") return once.call(this, event, listener)
        return once.call(this, event, (...values: any[]) => {
          try { listener(...values) } catch (error) { closeFault = error }
          finally { nativeClosed() }
        })
      }
      return child
    }) as typeof childProcess.spawn)
    const instance = await adapter(emit({ type: "item.completed", item: { type: "agent_message", text: secret } }) + emit({ type: "turn.completed" }))
    let output: string | undefined
    let rejected: unknown
    const result = instance.execute({ modelId: "exact", prompt: "fake input", signal: new AbortController().signal })
      .then(value => { output = value }, error => { rejected = error })
    await closed
    expect(closeFault).toBeUndefined()
    await result // The isolated adapter also awaits removal of its private cwd.
    expect(rejected).toBeUndefined()
    expect(output).toBe(secret)
  })

  it("classifies only schema-defined native error strings as hints and keeps conflicting evidence", async () => {
    const model = diagnostic(await failure(emit({ type: "error", message: `unsupported model ${secret}` })))
    expect(model).toMatchObject({ nativeErrorModel: true, nativeErrorHint: "model", hintEvidence: "native-error-pattern" })
    const conflict = diagnostic(await failure(`process.stderr.write('network connection failed');` +
      emit({ type: "turn.failed", error: { message: `authentication failed ${secret}` } })))
    expect(conflict).toMatchObject({ stderrNetwork: true, nativeErrorAuthentication: true, hintEvidence: "conflicting-patterns" })
    const ignored = diagnostic(await failure(emit({ type: "error", message: { text: `unsupported model ${secret}` }, nested: { message: "authentication failed" } })))
    expect(ignored).toMatchObject({ nativeErrorBytes: 0, nativeErrorModel: false, nativeErrorAuthentication: false })
    expect(JSON.stringify([model, conflict, ignored])).not.toContain(secret)
  })

  it("preserves explicit cancellation and closes the fake native process without private diagnostics", async () => {
    const instance = await adapter("setTimeout(()=>{},10000);")
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 100)
    try {
      let error: unknown
      try { await instance.execute({ modelId: "exact", prompt: secret, signal: controller.signal }) } catch (value) { error = value }
      expect((error as Error).message).toBe("PRIVATE_EXECUTION_CANCELLED")
      expect(diagnostic(error)).toMatchObject({ aborted: true, signal: "SIGTERM" })
      expect(JSON.stringify({ error, metadata: diagnostic(error) })).not.toContain(secret)
    } finally { clearTimeout(timer) }
  })
})
