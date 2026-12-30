import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
  chmod,
  mkdir,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  attestPrivateAdapter,
  probePrivatePersistenceBoundary,
} from "./attestation"
import Database from "better-sqlite3"
import {
  createCodexPrivateAdapter,
  createClaudePrivateAdapter,
  codexPrivateArguments,
} from "./providers"
import { createPrivateExecutionService } from "./service"
import type { RunEngineContext, StartRunSpec } from "../runs/registry"
import { RunRegistry } from "../runs/registry"
import { createTrustedCapabilityRunResolver } from "../runtime-capability-tools/trusted-run"
import { createPrivateExecutionRouter } from "../trpc/routers/private-execution"
import { createRunSink } from "../runs/sink"
import { privateDisclosureExecutionAdmitted } from "../runs/private-tool-results"

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 8))
async function temporary() {
  const root = await mkdtemp(join(tmpdir(), "gora-private-test-"))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}
async function fakeAdapter(leaks = false) {
  const root = await temporary(),
    native = join(root, "native"),
    gora = join(root, "gora")
  await mkdir(native)
  await mkdir(gora)
  const binary = join(root, "fake-codex"),
    argsPath = join(root, "args.json"),
    leakPath = join(native, "leak.log")
  await writeFile(
    binary,
    `#!/usr/bin/env node\nlet text=''; process.stdin.setEncoding('utf8'); process.stdin.on('data',s=>text+=s); process.stdin.on('end',()=>{require('fs').writeFileSync(${JSON.stringify(argsPath)},JSON.stringify(process.argv.slice(2)));${leaks ? `require('fs').writeFileSync(${JSON.stringify(leakPath)},text);` : ""}console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'PRIVATE_CANARY_OK'}}));console.log(JSON.stringify({type:'turn.completed'}));});\n`,
  )
  await chmod(binary, 0o700)
  const adapter = createCodexPrivateAdapter({
    binary,
    env: () => ({
      ...process.env,
      ARGUMENTS: argsPath,
      LEAK_PATH: join(native, "leak.log"),
    }),
    nativeLogRoots: [native],
    scope: () => "account-test",
  })
  const persistenceProbe = async (canary: string) => {
    const database = new Database(join(gora, "probe.sqlite"))
    database.exec(
      "CREATE TABLE IF NOT EXISTS run_events(seq INTEGER PRIMARY KEY,payload TEXT NOT NULL)",
    )
    let seq = 0
    try {
      return await probePrivatePersistenceBoundary({
        canary,
        persist: (chunk) => {
          database
            .prepare("INSERT INTO run_events VALUES(?,?)")
            .run(++seq, JSON.stringify(chunk))
          return seq
        },
        readBack: () => database.prepare("SELECT * FROM run_events").all(),
      })
    } finally {
      database.close()
    }
  }
  return { root, native, gora, adapter, argsPath, persistenceProbe }
}

describe("private execution native boundary", () => {
  it("awaits the actual Claude native child exit before checking/removing its isolated profile", async () => {
    const root = await temporary(),
      binary = join(root, "claude")
    await writeFile(binary, "fake test executable")
    let closed = false
    const query = (input: {
      prompt: string
      options: Record<string, unknown>
    }) => {
      const launch = input.options.spawnClaudeCodeProcess as (options: {
        command: string
        args: string[]
        env: NodeJS.ProcessEnv
      }) => import("node:child_process").ChildProcess
      const child = launch({
        command: "/usr/bin/env",
        args: ["node", "-e", "setTimeout(()=>process.exit(0),80)"],
        env: { PATH: process.env.PATH },
      })
      child.once("close", () => {
        closed = true
      })
      return {
        async *[Symbol.asyncIterator]() {
          yield {
            type: "result",
            subtype: "success",
            result: "Requested output",
          }
        },
        close: () => {},
      }
    }
    const adapter = createClaudePrivateAdapter({
      binary,
      scope: () => "test-account",
      nativeLogRoots: [root],
      env: () => ({ HOME: root }),
      query,
    })
    await adapter.execute({
      modelId: "exact",
      prompt: "private",
      signal: new AbortController().signal,
      inspectBeforeCleanup: async () => {
        expect(closed).toBe(true)
      },
    })
    expect(closed).toBe(true)
  })
  it("revalidates owner access after native environment setup and before sending stdin", async () => {
    const { adapter, argsPath } = await fakeAdapter()
    await expect(
      adapter.execute({
        modelId: "exact-model",
        prompt: "NEVER_SENT_CANARY",
        signal: new AbortController().signal,
        beforeDelivery: async () => {
          throw new Error("OWNER_REVOKED")
        },
      }),
    ).rejects.toThrow("OWNER_REVOKED")
    await expect(readFile(argsPath)).rejects.toMatchObject({ code: "ENOENT" })
  })
  it("maps the exact ACP model and reasoning ID to native CLI without changing the selection", () => {
    const args = codexPrivateArguments(
      "gpt-exact[high]",
      "/tmp/empty-private-root",
    )
    expect(args[args.indexOf("--model") + 1]).toBe("gpt-exact")
    expect(args).toContain('model_reasoning_effort="high"')
  })
  it("runs Claude with no native history, no tools, no inherited config and final output only", async () => {
    const root = await temporary(),
      binary = join(root, "claude")
    await writeFile(binary, "fake test executable")
    const query = vi.fn(
      (_input: { prompt: string; options: Record<string, unknown> }) => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: "assistant",
            message: {
              content: [{ type: "text", text: "PRIVATE_INTERMEDIATE_CANARY" }],
            },
          }
          yield {
            type: "result",
            subtype: "success",
            result: "Requested output",
          }
        },
        close: vi.fn(),
      }),
    )
    const adapter = createClaudePrivateAdapter({
      binary,
      scope: () => "test-account",
      nativeLogRoots: [root],
      env: () => ({ HOME: root }),
      query,
    })
    expect(
      await adapter.execute({
        modelId: "exact-claude",
        prompt: "PRIVATE_INPUT_CANARY",
        signal: new AbortController().signal,
      }),
    ).toBe("Requested output")
    expect(query.mock.calls[0][0].options).toMatchObject({
      persistSession: false,
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      settingSources: [],
      maxTurns: 1,
      permissionMode: "dontAsk",
      model: "exact-claude",
    })
    expect(query.mock.calls[0][0].options).not.toHaveProperty("resume")
  })
  it("takes Claude's instructions and effort without loosening the policy, and reports tokens and the reason of a failure", async () => {
    const root = await temporary(),
      binary = join(root, "claude")
    await writeFile(binary, "fake test executable")
    let result: Record<string, unknown> = { subtype: "success", result: "Answer", usage: { input_tokens: 3, cache_read_input_tokens: 40, cache_creation_input_tokens: 7, output_tokens: 9 } }
    const query = vi.fn((_input: { prompt: string; options: Record<string, unknown> }) => ({
      async *[Symbol.asyncIterator]() { yield { type: "result", ...result } },
      close: vi.fn(),
    }))
    const adapter = createClaudePrivateAdapter({
      binary, scope: () => "s", nativeLogRoots: [root], env: () => ({ HOME: root }), query,
      extraOptions: { systemPrompt: "Write in Russian", effort: "low", tools: ["Bash"], permissionMode: "bypassPermissions", maxTurns: 50 },
    })
    const onUsage = vi.fn(), onNativeError = vi.fn()
    const call = () => adapter.execute({ modelId: "sonnet", prompt: "p", signal: new AbortController().signal, onUsage, onNativeError })
    expect(await call()).toBe("Answer")
    expect(onUsage).toHaveBeenCalledWith({ promptTokens: 50, completionTokens: 9 })
    expect(query.mock.calls[0][0].options).toMatchObject({ systemPrompt: "Write in Russian", effort: "low", tools: [], permissionMode: "dontAsk", maxTurns: 1 })
    result = { subtype: "success", is_error: true, result: "You've hit your session limit" }
    await expect(call()).rejects.toThrow("PRIVATE_PROVIDER_FAILED")
    expect(onNativeError).toHaveBeenCalledWith("You've hit your session limit")
  })
  it("uses actual ephemeral stdin command, rejects resume and does not admit by a made-up proof", async () => {
    const { adapter, gora, argsPath, persistenceProbe } = await fakeAdapter()
    const attestation = await attestPrivateAdapter({
      adapter,
      model: "exact-model",
      goraProfileRoots: [gora],
      persistenceProbe,
    })
    expect(attestation.providerId).toBe("codex")
    const args = JSON.parse(await readFile(argsPath, "utf8")) as string[]
    expect(args).toContain("--ephemeral")
    expect(args).toContain("--ignore-user-config")
    expect(args).toContain("--ignore-rules")
    expect(args).toContain("features.shell_tool=false")
    expect(args).not.toContain("resume")
    expect(args.join(" ")).not.toContain("PRIVATE_CANARY_")
    expect(privateDisclosureExecutionAdmitted("invented", "codex")).toBe(false)
  })
  it("rejects actual native persistence of a random canary", async () => {
    const { adapter, gora, persistenceProbe } = await fakeAdapter(true)
    await expect(
      attestPrivateAdapter({
        adapter,
        model: "exact-model",
        goraProfileRoots: [gora],
        persistenceProbe,
      }),
    ).rejects.toThrow("PRIVATE_CANARY_PERSISTED")
  })
})

const trusted = (runId: string, parentRunId?: string) => ({
  serverId: "server",
  profileId: "profile",
  ownerId: "owner",
  taskId: "parent",
  runId,
  chatId: "chat",
  subChatId: "sub",
  providerId: "codex",
  agentLineage: parentRunId ? [parentRunId, runId] : [runId],
  agentName: "Private task",
  ownerEpoch: 1,
})
async function fixture() {
  const { adapter, gora, persistenceProbe } = await fakeAdapter()
  const attestation = await attestPrivateAdapter({
    adapter,
    model: "exact-model",
    goraProfileRoots: [gora],
    persistenceProbe,
  })
  const specs: StartRunSpec[] = [],
    events: unknown[] = [],
    outcomes: unknown[] = []
  const active = new Map<string, ReturnType<typeof trusted>>([
    ["parent", trusted("parent")],
  ])
  const controllers = new Map<string, AbortController>()
  const disclosure = {
    request: vi.fn(async (run: ReturnType<typeof trusted>) => ({
      requestId: "vreq-abcdefghijklmnopqrstuv",
      serverId: "server",
      profileId: "profile",
      taskId: run.taskId,
      runId: run.runId,
      providerId: "codex",
      agentLineage: run.agentLineage,
      recipient: "codex / Private task",
      expiresAt: Date.now() + 10000,
      supportsPrivateRun: true,
    })),
    readyForRequest: vi.fn(
      async () =>
        null as null | {
          receiptId: string
          expiresAt: number
          files: Array<{
            fileId: string
            versionId: string
            name: string
            size: number
          }>
        },
    ),
    endRequest: vi.fn(async () => {}),
    read: vi.fn(async () => ({
      bytes: Buffer.from("PRIVATE_FILE_CANARY"),
      eof: true,
    })),
    list: vi.fn(async () => ({
      receiptId: "dis-abcdefghijklmnopqrstuv",
      expiresAt: Date.now() + 10000,
      files: [],
    })),
  }
  const registry = {
    start(spec: StartRunSpec) {
      specs.push(spec)
      const runId = spec.runId!,
        controller = new AbortController()
      controllers.set(runId, controller)
      active.set(runId, trusted(runId, "parent"))
      const context = {
        runId,
        subChatId: "sub",
        chatId: "chat",
        signal: controller.signal,
        abortController: controller,
        sink: createRunSink({
          persist: (chunk) => {
            events.push(chunk)
            return events.length
          },
          deliver: () => {},
        }),
        userMessage: null,
        isAuthoritative: () => true,
      } as RunEngineContext
      void spec.engine(context).then((value) => {
        outcomes.push(value)
        active.delete(runId)
      })
      return {
        runId,
        status: "accepted" as const,
        lastSeq: 0,
        deduplicated: false,
      }
    },
    cancel(runId: string) {
      controllers.get(runId)?.abort()
      return true
    },
  }
  const service = createPrivateExecutionService({
    registry,
    resolveRun: (id) => active.get(id) ?? null,
    getDisclosure: () => disclosure,
    adapters: [adapter],
    getCatalog: async () => ({
      providers: [
        {
          id: "codex",
          available: true,
          stale: false,
          models: [{ id: "exact-model", name: "Exact" }],
        },
      ],
    }),
    attestations: [attestation],
    pollMs: 5,
  })
  cleanups.push(async () => {
    await service.close()
  })
  const input = {
    idempotencyKey: "unique",
    subChatId: "sub",
    chatId: "chat",
    parentRunId: "parent",
    providerId: "codex" as const,
    modelId: "exact-model",
    instruction: "Summarize the file",
    durationMs: 10000,
  }
  return {
    service,
    input,
    specs,
    events,
    outcomes,
    active,
    disclosure,
    adapter,
    attestation,
  }
}
describe("private execution lifetime", () => {
  it.each(["catalog", "canary"])(
    "refuses new durable acceptance after owner device revoke during %s",
    async (phase) => {
      const f = await fixture()
      let release!: () => void,
        waiting = false,
        authorized = true
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const registry = { start: vi.fn(), cancel: vi.fn() }
      const service = createPrivateExecutionService({
        registry,
        resolveRun: () => trusted("parent"),
        getDisclosure: () => f.disclosure,
        adapters: [f.adapter],
        attestations: [],
        authorizeDevice: (id) => id === "owner-device" && authorized,
        getCatalog: async () => {
          if (phase === "catalog") {
            waiting = true
            await held
          }
          return {
            providers: [
              {
                id: "codex",
                available: true,
                models: [{ id: "exact-model", name: "Exact" }],
              },
            ],
          }
        },
        ensureAttested: async () => {
          if (phase === "canary") {
            waiting = true
            await held
          }
          return f.attestation
        },
      })
      cleanups.push(() => service.close())
      const caller = createPrivateExecutionRouter(() => service).createCaller({
        identity: { kind: "device", deviceId: "owner-device" },
        getWindow: () => null,
      })
      const pending = caller.start(f.input)
      for (let n = 0; n < 30 && !waiting; n++) await tick()
      expect(waiting).toBe(true)
      authorized = false
      release()
      await expect(pending).rejects.toThrow("PRIVATE_OWNER_NOT_AUTHORIZED")
      await expect(pending).rejects.toMatchObject({ code: "FORBIDDEN" })
      expect(registry.start).not.toHaveBeenCalled()
      expect(service.list()).toEqual([])
    },
  )
  it("uses the real durable registry with no file canary in metadata, events, transcript or viewer replay", async () => {
    const { adapter, gora, persistenceProbe } = await fakeAdapter()
    const proof = await attestPrivateAdapter({
      adapter,
      model: "exact-model",
      goraProfileRoots: [gora],
      persistenceProbe,
    })
    const database = new Database(join(gora, "durable.sqlite"))
    cleanups.push(async () => database.close())
    database.exec(
      "CREATE TABLE sub_chats(id TEXT PRIMARY KEY,messages TEXT,stream_id TEXT,message_revision INTEGER DEFAULT 0)",
    )
    database
      .prepare("INSERT INTO sub_chats(id,messages) VALUES(?,?)")
      .run("sub", "[]")
    database.exec(
      (
        await readFile(
          join(process.cwd(), "drizzle/0039_durable_runs.sql"),
          "utf8",
        )
      ).replaceAll("--> statement-breakpoint", ""),
    )
    database.exec("ALTER TABLE runs ADD COLUMN parent_run_id TEXT")
    database.exec(await readFile(join(process.cwd(), "drizzle/0044_run_resolved_model.sql"), "utf8"))
    const registry = new RunRegistry({
      sqlite: () => database,
      isDatabaseOpen: () => true,
      runtimeKind: () => "server",
      ownerEpoch: () => 1,
      log: () => {},
    })
    const resolveRun = createTrustedCapabilityRunResolver({
      registry: () => registry,
      identity: () => ({
        serverId: "server",
        profileId: "profile",
        ownerId: "owner",
      }),
    })
    const bytes = Buffer.from("PRIVATE_FILE_CANARY")
    const disclosure = {
      request: async (run: Awaited<ReturnType<typeof resolveRun>>) => ({
        requestId: "vreq-abcdefghijklmnopqrstuv",
        serverId: "server",
        profileId: "profile",
        taskId: run!.taskId,
        runId: run!.runId,
        providerId: "codex",
        agentLineage: run!.agentLineage,
        recipient: "codex",
        expiresAt: Date.now() + 10000,
        supportsPrivateRun: true,
      }),
      readyForRequest: async () => ({
        receiptId: "dis-abcdefghijklmnopqrstuv",
        expiresAt: Date.now() + 10000,
        files: [
          {
            fileId: "a".repeat(32),
            versionId: "b".repeat(32),
            name: "approved.txt",
            size: bytes.length,
          },
        ],
      }),
      read: async () => ({ bytes: Buffer.from(bytes), eof: true }),
      list: async () => ({ expiresAt: Date.now() + 10000 }),
      endRequest: async () => {},
    }
    const service = createPrivateExecutionService({
      registry,
      resolveRun,
      getDisclosure: () => disclosure,
      adapters: [adapter],
      attestations: [proof],
      getCatalog: async () => ({
        providers: [
          {
            id: "codex",
            available: true,
            models: [{ id: "exact-model", name: "Exact" }],
          },
        ],
      }),
    })
    cleanups.push(() => service.close())
    const accepted = await service.start({
      idempotencyKey: "real-registry",
      chatId: "chat",
      subChatId: "sub",
      providerId: "codex",
      modelId: "exact-model",
      instruction: "Summarize",
      durationMs: 10000,
    })
    const viewers: unknown[] = []
    registry.attach(accepted.runId, 0, {
      next: (event) => viewers.push(event),
      complete: () => {},
    })
    expect((await registry.whenFinished(accepted.runId)).status).toBe(
      "completed",
    )
    const persisted = JSON.stringify({
      runs: database.prepare("SELECT * FROM runs").all(),
      events: database.prepare("SELECT * FROM run_events").all(),
      transcript: database.prepare("SELECT * FROM sub_chats").all(),
      viewers,
    })
    expect(persisted).not.toContain("PRIVATE_FILE_CANARY")
    expect(persisted).not.toContain("PRIVATE_CANARY_OK")
    expect(persisted).not.toContain("approved.txt")
    expect(service.output(accepted.runId)).toBe("PRIVATE_CANARY_OK")
  })
  it("refuses a missing canary attestation before starting a durable run", async () => {
    const f = await fixture()
    const service = createPrivateExecutionService({
      registry: { start: vi.fn(), cancel: vi.fn() },
      resolveRun: () => trusted("parent"),
      getDisclosure: () => f.disclosure,
      adapters: [f.adapter],
      getCatalog: async () => ({
        providers: [
          {
            id: "codex",
            available: true,
            models: [{ id: "exact-model", name: "Exact" }],
          },
        ],
      }),
      attestations: [],
    })
    cleanups.push(() => service.close())
    await expect(service.start(f.input)).rejects.toThrow(
      "PRIVATE_EXECUTION_UNATTESTED",
    )
  })
  it("validates exact catalog selection before a lazy canary or durable acceptance", async () => {
    const f = await fixture(),
      ensureAttested = vi.fn(async () => f.attestation),
      start = vi.fn()
    const service = createPrivateExecutionService({
      registry: { start, cancel: vi.fn() },
      resolveRun: () => trusted("parent"),
      getDisclosure: () => f.disclosure,
      adapters: [f.adapter],
      attestations: [],
      ensureAttested,
      getCatalog: async () => ({
        providers: [
          {
            id: "codex",
            available: true,
            models: [{ id: "exact-model", name: "Exact" }],
          },
        ],
      }),
    })
    cleanups.push(() => service.close())
    await expect(
      service.start({ ...f.input, modelId: "invented-model" }),
    ).rejects.toThrow("PRIVATE_PROVIDER_MODEL_UNAVAILABLE")
    expect(ensureAttested).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })
  it("holds the actual parent invocation until owner denial/cancellation and returns no private output", async () => {
    const f = await fixture(),
      controller = new AbortController()
    let settled = false
    const pending = f.service
      .startFromAgent(
        {
          idempotencyKey: "agent-private",
          providerId: "codex",
          modelId: "exact-model",
          instruction: "Summarize",
          durationMs: 10000,
        },
        {
          parent: { runId: "parent", subChatId: "sub", chatId: "chat" },
          provider: "codex",
          signal: controller.signal,
        },
      )
      .then((result) => {
        settled = true
        return result
      })
    await tick()
    await tick()
    expect(settled).toBe(false)
    expect(f.service.list()[0].state).toBe("waiting-owner")
    controller.abort()
    expect(await pending).toMatchObject({
      state: "cancelled",
      privateOutput: "Owner destination only",
    })
  })
  it("keeps the engine alive for owner selection and stores metadata only", async () => {
    const f = await fixture(),
      result = await f.service.start(f.input)
    await tick()
    expect(f.service.list()[0]).toMatchObject({
      runId: result.runId,
      state: "waiting-owner",
      requestId: "vreq-abcdefghijklmnopqrstuv",
    })
    expect(f.outcomes).toHaveLength(0)
    expect(() => f.service.forget(result.runId)).toThrow(
      "PRIVATE_TASK_STILL_ACTIVE",
    )
    expect(JSON.stringify(f.specs[0].input)).not.toContain(f.input.instruction)
    f.disclosure.readyForRequest.mockResolvedValue({
      receiptId: "dis-abcdefghijklmnopqrstuv",
      expiresAt: Date.now() + 10000,
      files: [
        {
          fileId: "a".repeat(32),
          versionId: "b".repeat(32),
          name: "approved.txt",
          size: 19,
        },
      ],
    })
    for (let n = 0; n < 80 && f.outcomes.length === 0; n++) await tick()
    expect(f.outcomes).toEqual([{ status: "completed" }])
    expect(f.service.output(result.runId)).toBe("PRIVATE_CANARY_OK")
    expect(JSON.stringify(f.events)).not.toContain("PRIVATE_FILE_CANARY")
    expect(f.disclosure.endRequest).toHaveBeenCalled()
    expect(privateDisclosureExecutionAdmitted(result.runId, "codex")).toBe(
      false,
    )
    expect(f.service.forget(result.runId)).toBe(true)
    expect(f.service.output(result.runId)).toBeNull()
  })
  it.each(["cancel", "provider-change", "expiry"])(
    "closes waiting owner request on %s",
    async (mode) => {
      const f = await fixture(),
        result = await f.service.start({
          ...f.input,
          durationMs: mode === "expiry" ? 1000 : 10000,
        })
      await tick()
      if (mode === "cancel") f.service.cancel(result.runId)
      if (mode === "provider-change")
        f.active.set(result.runId, {
          ...trusted(result.runId, "parent"),
          providerId: "claude-code",
        })
      if (mode === "expiry")
        await new Promise((resolve) => setTimeout(resolve, 1020))
      for (let n = 0; n < 30 && f.outcomes.length === 0; n++) await tick()
      expect(f.outcomes.length).toBe(1)
      expect(f.disclosure.read).not.toHaveBeenCalled()
      expect(f.disclosure.endRequest).toHaveBeenCalled()
      expect(privateDisclosureExecutionAdmitted(result.runId, "codex")).toBe(
        false,
      )
    },
  )
})
