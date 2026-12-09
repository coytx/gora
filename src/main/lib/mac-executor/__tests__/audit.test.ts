import { createHash } from "node:crypto"
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { RejectionCode } from "../../../../shared/executor-protocol"
import {
  EXECUTOR_AUDIT_EVENTS,
  LocalExecutorAuditLog,
  type ExecutorAuditInput,
} from "../audit"

const temporaryDirectories: string[] = []

async function temporaryFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "gora-executor-audit-"))
  temporaryDirectories.push(directory)
  return join(directory, "audit.jsonl")
}

function input(overrides: Partial<ExecutorAuditInput> = {}): ExecutorAuditInput {
  return {
    event: "cmd.completed",
    serverId: "server-1",
    deviceId: "device-1",
    profileId: "profile-1",
    commandId: "command-1",
    ...overrides,
  }
}

function log(filePath: string, options: Partial<ConstructorParameters<typeof LocalExecutorAuditLog>[0]> = {}) {
  let id = 0
  return new LocalExecutorAuditLog({
    filePath,
    now: () => 1_000,
    monotonicNow: () => 123_456n,
    idFactory: () => `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`,
    ...options,
  })
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })))
})

describe("LocalExecutorAuditLog", () => {
  it("appends the exact schema, injected clocks and fixed summaries", async () => {
    const filePath = await temporaryFile()
    const audit = log(filePath)
    const record = await audit.record(input({
      requestId: "request-1", grantId: "grant-1", approvalId: "approval-1",
      delegationId: "delegation-1", taskId: "task-1", runId: "run-1", chatId: "chat-1",
      agentPath: ["root", "child"], scope: "terminal", commandClass: "terminal.spawn",
      decision: "admitted", outcome: "success", exitCode: 0, pathSummary: "/usr/bin/printf",
      durationMs: 20, bytesIn: 2, bytesOut: 3, frames: 0,
    }))
    expect(record).toEqual({
      id: "00000000-0000-4000-8000-000000000001", ts: 1_000, mono: 123_456,
      event: "cmd.completed", serverId: "server-1", deviceId: "device-1", profileId: "profile-1",
      commandId: "command-1", requestId: "request-1", grantId: "grant-1", approvalId: "approval-1",
      delegationId: "delegation-1", taskId: "task-1", runId: "run-1", chatId: "chat-1",
      agentPath: ["root", "child"], scope: "terminal", commandClass: "terminal.spawn",
      decision: "admitted", outcome: "success", exitCode: 0, pathSummary: "printf",
      durationMs: 20, bytesIn: 2, bytesOut: 3, frames: 0, summary: "Command completed.",
    })
    expect(await readFile(filePath, "utf8")).toBe(`${JSON.stringify(record)}\n`)
    if (process.platform !== "win32") expect((await stat(filePath)).mode & 0o777).toBe(0o600)
  })

  it("derives every event summary without interpolating untrusted text", async () => {
    const filePath = await temporaryFile()
    const audit = log(filePath)
    for (const event of EXECUTOR_AUDIT_EVENTS) {
      const record = await audit.record({ ...input({ event }), summary: "MODEL_SECRET" } as ExecutorAuditInput)
      expect(record.summary.length).toBeLessThanOrEqual(500)
      expect(record.summary).not.toContain("MODEL_SECRET")
    }
    expect((await audit.list({ limit: 100 })).length).toBe(EXECUTOR_AUDIT_EVENTS.length)
  })

  it("allowlists fields and never persists raw payloads across varied secrets", async () => {
    const filePath = await temporaryFile()
    const audit = log(filePath)
    for (let index = 0; index < 40; index += 1) {
      const secret = `PRIVATE_PAYLOAD_${index}_\"\n\\\u2028`
      await audit.record({
        ...input(), summary: secret, argv: [secret], stdout: secret, stdin: secret,
        env: { SECRET: secret }, password: secret, token: secret, intent: secret,
        frame: secret, screenshotHash: secret, unknown: { secret },
      } as ExecutorAuditInput)
    }
    const serialized = await readFile(filePath, "utf8")
    expect(serialized).not.toContain("PRIVATE_PAYLOAD")
    expect(serialized).not.toMatch(/"(?:argv|stdout|stdin|env|password|token|intent|frame|screenshotHash|unknown)"/)
  })

  it("hashes canonical args while ignoring a supplied digest and retaining no args", async () => {
    const filePath = await temporaryFile()
    const audit = log(filePath)
    const a = await audit.record({ ...input({ commandClass: "terminal.spawn" }), args: { z: ["PRIVATE_ARG"], a: 1 }, argumentDigest: "untrusted" } as ExecutorAuditInput)
    const b = await audit.record(input({ commandClass: "terminal.spawn", args: { a: 1, z: ["PRIVATE_ARG"] } }))
    expect(a.argumentDigest).toBe(createHash("sha256").update('{"a":1,"z":["PRIVATE_ARG"]}').digest("hex"))
    expect(a.argumentDigest).toBe(b.argumentDigest)
    expect(await readFile(filePath, "utf8")).not.toContain("PRIVATE_ARG")
    expect(a).not.toHaveProperty("args")
  })

  it("never hashes screen events, screen commands, frame fields or binary data", async () => {
    const filePath = await temporaryFile()
    const audit = log(filePath)
    const cases = [
      input({ event: "screen.session", args: { value: "frame" } }),
      input({ commandClass: "screen.capture", args: { value: "frame" } }),
      input({ commandClass: "ui.screenshot", args: { value: "frame" } }),
      input({ commandClass: "ui.click", args: { nested: { screenshotBytes: "frame" } } }),
      input({ args: { frames: ["frame"] } }),
      input({ args: { nested: Buffer.from("frame") } }),
    ]
    for (const value of cases) expect(await audit.record(value)).not.toHaveProperty("argumentDigest")
    expect(await readFile(filePath, "utf8")).not.toContain('"argumentDigest"')
  })

  it("keeps only root-relative file paths and program basenames", async () => {
    const audit = log(await temporaryFile())
    expect((await audit.record(input({ commandClass: "files.read", pathSummary: "docs/notes.txt" }))).pathSummary).toBe("docs/notes.txt")
    for (const pathSummary of ["/Users/private.txt", "../secret", "docs/../secret", "C:\\Users\\secret", "x".repeat(201)]) {
      expect((await audit.record(input({ commandClass: "files.read", pathSummary }))).pathSummary).toBeUndefined()
    }
    expect((await audit.record(input({ scope: "terminal", pathSummary: "/bin/sh --password SECRET" }))).pathSummary).toBeUndefined()
    expect((await audit.record(input({ pathSummary: "sh --password SECRET" }))).pathSummary).toBeUndefined()
  })

  it("retains only public install identity fields", async () => {
    const audit = log(await temporaryFile())
    const record = await audit.record(input({ installIdentity: { kind: "pkg", identifier: "com.example.app", teamId: "TEAM123", source: "SECRET_URL", expectedSha256: "SECRET_HASH" } as never }))
    expect(record.installIdentity).toEqual({ kind: "pkg", identifier: "com.example.app", teamId: "TEAM123" })
  })

  it("rejects invalid event, scope, codes, identities and numeric metadata before writing", async () => {
    const filePath = await temporaryFile()
    const audit = log(filePath)
    for (const overrides of [
      { event: "arbitrary" }, { scope: "admin" }, { reasonCode: "secret" },
      { durationMs: -1 }, { bytesOut: Infinity }, { frames: 1.5 }, { exitCode: 1.5 },
      { agentPath: ["model intent text"] }, { commandClass: "SECRET ARGV" },
    ]) {
      await expect(audit.record(input(overrides as Partial<ExecutorAuditInput>))).rejects.toThrow()
    }
    await expect(readFile(filePath)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(audit.record(input({ reasonCode: RejectionCode.NO_GRANT }))).resolves.toMatchObject({ reasonCode: "NO_GRANT" })
  })

  it("keeps integer nanoseconds lossless and rejects already-imprecise numeric clocks", async () => {
    const filePath = await temporaryFile()
    await expect(log(filePath, { monotonicNow: () => BigInt(Number.MAX_SAFE_INTEGER) }).record(input())).resolves.toMatchObject({ mono: Number.MAX_SAFE_INTEGER })
    for (const mono of [Number.MAX_SAFE_INTEGER + 1, -1n, 0.5, NaN]) {
      await expect(log(filePath, { monotonicNow: () => mono }).record(input())).rejects.toThrow()
    }
  })

  it("writes raw integer tokens and round-trips large hrtime values through compaction", async () => {
    const filePath = await temporaryFile()
    const start = BigInt(Number.MAX_SAFE_INTEGER) + 2n
    let mono = start
    const audit = log(filePath, { monotonicNow: () => mono++, maxFileBytes: 1_800, retainedRecords: 3 })
    for (let index = 0; index < 20; index += 1) await audit.record(input({ commandId: `cmd-${index}` }))
    const serialized = await readFile(filePath, "utf8")
    expect(serialized).toContain(`"mono":${start + 19n}`)
    expect(serialized).not.toContain(`"mono":"${start + 19n}"`)
    expect((await audit.list()).map((record) => record.mono)).toEqual([start + 19n, start + 18n, start + 17n])
    expect((await log(filePath).list())[0].mono).toBe(start + 19n)
  })

  it("does not mistake escaped mono text in a path for a numeric clock token", async () => {
    const filePath = await temporaryFile()
    const audit = log(filePath)
    const pathSummary = 'docs/"mono":9007199254740993'
    await audit.record(input({ commandClass: "files.read", pathSummary }))
    expect((await audit.list())[0]).toMatchObject({ mono: 123_456, pathSummary })
  })

  it("preserves monotonic ordering when the wall clock moves backward", async () => {
    const filePath = await temporaryFile()
    let wall = 50_000
    let mono = 100n
    const audit = log(filePath, { now: () => wall, monotonicNow: () => mono })
    await audit.record(input({ commandId: "before" }))
    wall = 1_000
    mono = 200n
    await audit.record(input({ commandId: "after" }))
    expect((await audit.list()).map((record) => [record.commandId, record.ts, record.mono])).toEqual([
      ["after", 1_000, 200], ["before", 50_000, 100],
    ])
  })

  it("retains append order and distinct JSON lines for concurrent callers", async () => {
    const filePath = await temporaryFile()
    const audit = log(filePath)
    await Promise.all(Array.from({ length: 100 }, (_, index) => audit.record(input({ commandId: `cmd-${index}` }))))
    const records = (await readFile(filePath, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(records.map((record) => record.commandId)).toEqual(Array.from({ length: 100 }, (_, index) => `cmd-${index}`))
    expect((await audit.list({ limit: 100 }))[0].commandId).toBe("cmd-99")
  })

  it("compacts atomically within the byte cap and newest-record count", async () => {
    const filePath = await temporaryFile()
    const audit = log(filePath, { maxFileBytes: 1_800, retainedRecords: 4 })
    await Promise.all(Array.from({ length: 40 }, (_, index) => audit.record(input({ commandId: `cmd-${index}` }))))
    expect((await stat(filePath)).size).toBeLessThanOrEqual(1_800)
    const records = await audit.list({ limit: 100 })
    expect(records.length).toBeLessThanOrEqual(4)
    expect(records[0].commandId).toBe("cmd-39")
    expect(records.map((record) => record.commandId)).toEqual(Array.from({ length: records.length }, (_, index) => `cmd-${39 - index}`))
  })

  it("rejects a record too large for retention before appending", async () => {
    const filePath = await temporaryFile()
    const audit = log(filePath, { maxFileBytes: 10 })
    await expect(audit.record(input())).rejects.toThrow(/size cap/)
    await expect(readFile(filePath)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("skips malformed records and separates an interrupted tail before append", async () => {
    const filePath = await temporaryFile()
    const audit = log(filePath)
    const first = await audit.record(input({ commandId: "first" }))
    await writeFile(filePath, `${JSON.stringify(first)}\n{"interrupted":`)
    const reopened = log(filePath)
    expect(await reopened.list()).toEqual([first])
    await reopened.record(input({ commandId: "second" }))
    expect((await reopened.list()).map((record) => record.commandId)).toEqual(["second", "first"])
  })

  it("does not expose forged summaries or extra fields from an existing file", async () => {
    const filePath = await temporaryFile()
    const audit = log(filePath)
    const record = await audit.record(input())
    await writeFile(filePath, `${JSON.stringify({ ...record, summary: "LEAKED_MODEL_TEXT" })}\n${JSON.stringify({ ...record, stdout: "LEAKED_STDOUT" })}\n`)
    expect(await audit.list()).toEqual([])
  })

  it("recovers the write queue after a filesystem failure without hiding the error", async () => {
    const filePath = await temporaryFile()
    await mkdir(filePath)
    const audit = log(filePath)
    await expect(audit.record(input())).rejects.toMatchObject({ code: "EISDIR" })
    await rm(filePath, { recursive: true })
    await expect(audit.record(input())).resolves.toMatchObject({ event: "cmd.completed" })
    expect((await audit.list()).length).toBe(1)
  })
})
