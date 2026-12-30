import { describe, expect, it, vi } from "vitest"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openLedger, type HitRecord, type RunRecord } from "../ledger"
import { buildOverview, readEvidenceTail } from "../overview"
import { executeVerify } from "../service"
import { runCheck, type PlannedCheck } from "../runner"
import { realFingerprintDeps, resetFingerprintCaches } from "../fingerprint"
import { fakeExec, makeEnv, makeRepo } from "./helpers"

/** A profile folder shaped like the real one: `<profile>/verify/<key>`. */
function profile() {
  const root = mkdtempSync(join(tmpdir(), "verify-prof-"))
  const dir = join(root, "verify", "k1")
  mkdirSync(dir, { recursive: true })
  return { root, dir }
}

const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  type: "run", v: 1, runId: "abc123def", checkId: "t", fingerprint: "fp1", commandHash: "h", command: "npm test", cwd: ".", status: "pass", exit: 0,
  startedAt: Date.now(), durationMs: 10, queuedMs: 0, owner: "o", branch: "main", worktree: "/w", headCommit: "", inputCount: 1, parts: {}, envNames: [],
  evidence: "", waiters: 0, cacheHits: 0, savedMs: 0, tokensSavedEst: 0, ...over,
})

describe("ledger as untrusted input", () => {
  it("a forged record cannot make the UI read, or compaction delete, a file outside the run logs", async () => {
    const { root, dir } = profile()
    const secret = join(root, "server.db")
    writeFileSync(secret, "do not read or delete")
    const logs = join(dir, "logs")
    mkdirSync(logs, { recursive: true })
    const real = join(logs, "abc123def.log")
    writeFileSync(real, "real log\n")
    const ledger = openLedger(dir)
    ledger.appendRun(run({ runId: "abc123def", evidence: real }))
    ledger.appendRun(run({ runId: "forged1", evidence: "/etc/passwd", startedAt: 1 }))
    ledger.appendRun(run({ runId: "forged2", evidence: secret, startedAt: 1 }))
    ledger.appendRun(run({ runId: "forged3", evidence: join(logs, "..", "..", "..", "server.db"), startedAt: 1 }))
    ledger.refresh()
    expect(ledger.byRunId("forged1")!.evidence).toBe("")
    expect(ledger.byRunId("forged2")!.evidence).toBe("")
    expect(ledger.evidencePath(ledger.byRunId("abc123def")!)).toBe(real)
    expect(await readEvidenceTail(root, "p", null, "forged1")).toBeNull()
    ledger.compact(Date.now() + 40 * 24 * 3600_000) // everything is old: all records are dropped
    expect(existsSync(secret)).toBe(true)
    expect(existsSync(real)).toBe(false) // the legitimate log of a dropped run goes with it
  })
  it("a symlink named like a log is not followed", () => {
    const { root, dir } = profile()
    const target = join(root, "server.db")
    writeFileSync(target, "secret")
    const logs = join(dir, "logs")
    mkdirSync(logs, { recursive: true })
    const link = join(logs, "link123abc.log")
    symlinkSync(target, link)
    const ledger = openLedger(dir)
    ledger.appendRun(run({ runId: "link123abc", evidence: link }))
    ledger.refresh()
    expect(ledger.evidencePath(ledger.byRunId("link123abc")!)).toBeNull()
    ledger.compact(Date.now() + 40 * 24 * 3600_000)
    expect(existsSync(target)).toBe(true)
  })
  it("files and the folder are private to the server user", () => {
    const { dir } = profile()
    const ledger = openLedger(dir)
    ledger.appendRun(run())
    expect(statSync(dir).mode & 0o077).toBe(0)
    expect(statSync(join(dir, "ledger.jsonl")).mode & 0o077).toBe(0)
  })
})

describe("ledger lock and storage", () => {
  it("a lock left by a dead process is taken over at once; a live holder is never robbed", () => {
    const { dir } = profile()
    const ledger = openLedger(dir)
    mkdirSync(join(dir, "ledger.lock"))
    writeFileSync(join(dir, "ledger.lock", "owner"), "2147483000 0")
    const started = Date.now()
    ledger.appendRun(run())
    expect(Date.now() - started).toBeLessThan(1500)
    expect(readdirSync(dir).filter((n) => n.startsWith("ledger.lock"))).toEqual([])
  })
  it("cache hits live in their own file: thousands of them do not push runs out of the window", () => {
    const { dir } = profile()
    const ledger = openLedger(dir)
    ledger.appendRun(run({ runId: "firstrun1" }))
    const hit: HitRecord = { type: "hit", at: Date.now(), checkId: "t", runId: "firstrun1", fingerprint: "fp1", savedMs: 1000, tokensEst: 1540, owner: "o", kind: "cache" }
    appendFileSync(join(dir, "hits.jsonl"), `${JSON.stringify(hit)}\n`.repeat(6000))
    ledger.refresh()
    expect(ledger.byRunId("firstrun1")).not.toBeNull()
    expect(ledger.findPass("fp1")).not.toBeNull()
    expect(ledger.stats().hits).toBe(6000)
    ledger.appendHit(hit)
    expect(ledger.stats().hits).toBe(6001)
  })
  it("compaction keeps what was appended while it ran, and drops old hits into the totals", () => {
    const { dir } = profile()
    const ledger = openLedger(dir)
    const old: HitRecord = { type: "hit", at: Date.now() - 40 * 24 * 3600_000, checkId: "t", runId: "x", fingerprint: "f", savedMs: 500, tokensEst: 10, owner: "o", kind: "cache" }
    appendFileSync(join(dir, "hits.jsonl"), `${JSON.stringify(old)}\n`)
    ledger.appendRun(run({ runId: "keepme123" }))
    ledger.compact()
    expect(ledger.byRunId("keepme123")).not.toBeNull()
    expect(ledger.stats().hits).toBe(1) // the old hit is folded into stats.json
    expect(ledger.stats().savedMs).toBe(500)
  })
  it("a pass lives as long as the check's ttl says", () => {
    const { dir } = profile()
    const ledger = openLedger(dir)
    ledger.appendRun(run({ startedAt: Date.now() - 2 * 3600_000 }))
    expect(ledger.findPass("fp1", Date.now(), 3 * 3600_000)).not.toBeNull()
    expect(ledger.findPass("fp1", Date.now(), 3600_000)).toBeNull()
  })
  it("manifests are written for defined checks only", async () => {
    const root = makeRepo({ ".gora/checks.yaml": "checks:\n  - id: tc\n    command: npm run tc\n    inputs: [\"src/**\"]\n", "src/a.ts": "1" })
    resetFingerprintCaches()
    const profileRoot = mkdtempSync(join(tmpdir(), "verify-prof-"))
    const s = { cwd: root, chatId: "c", projectId: "p", profileRoot, exec: fakeExec().exec, slots: null, fp: { ...realFingerprintDeps(), probe: () => "v" }, sleep: async () => {} }
    await executeVerify({ checks: ["tc"] }, s)
    await executeVerify({ command: "node -e 1" }, s)
    const key = readdirSync(join(profileRoot, "verify"))[0]!
    expect(readdirSync(join(profileRoot, "verify", key, "manifests")).length).toBe(1)
    expect((await buildOverview(profileRoot, "p", root)).rows.length).toBe(2)
  })
})

const check = (id = "typecheck", over: Record<string, unknown> = {}): PlannedCheck => ({ id, command: `npm run ${id}`, def: { inputs: ["src/**"], env: [], images: [], timeout: 60, deps: "none", noCache: false, retry: true, needs: [], ...over } as never, cwd: ".", adhoc: false })
const REPO = { "src/a.ts": "export const a = 1\n" }

describe("dedupe markers", () => {
  it("a marker whose owner died is taken over, and the run happens exactly once", async () => {
    const root = makeRepo(REPO)
    const x = fakeExec()
    const { env } = makeEnv(root, { exec: x.exec })
    const planned = check()
    const first = await runCheck(env, planned, { explainOnly: true })
    const dir = join(env.ledger.dir, "inflight")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${first.fingerprint.slice(0, 24)}.json`), JSON.stringify({ pid: 2147483000, startTicks: 0, runId: "dead1234", startedAt: Date.now(), timeoutSec: 60 }))
    const r = await runCheck(env, planned)
    expect(r).toMatchObject({ decision: "ran", status: "pass" })
    expect(x.calls).toHaveLength(1)
    expect(readdirSync(dir).filter((n) => n.endsWith(".json"))).toEqual([])
  })
  it("a marker is never visible half written, and an unreadable one is not treated as a live owner's", async () => {
    const root = makeRepo(REPO)
    const { env } = makeEnv(root, { exec: fakeExec([{ delayMs: 30 }]).exec })
    const results = await Promise.all([runCheck(env, check()), runCheck(env, check()), runCheck(env, check())])
    expect(results.map((r) => r.decision).sort()).toEqual(["deduped", "deduped", "ran"])
  })
  it("an owner that was aborted is not the waiters' failure: a waiter runs it itself", async () => {
    const root = makeRepo(REPO)
    const abort = new AbortController()
    const exec = fakeExec([{ delayMs: 400, exit: 143 }, { delayMs: 5 }]) // long enough for the waiter to fingerprint and join
    const { env } = makeEnv(root, { exec: exec.exec, signal: abort.signal })
    const waiterEnv = { ...env, signal: undefined }
    const owner = runCheck(env, check()).catch((e: Error) => e)
    await vi.waitFor(() => expect(exec.calls).toHaveLength(1)) // the owner holds the marker: its command has started
    const waiter = runCheck(waiterEnv, check())
    abort.abort()
    const ownerResult = await owner
    expect(ownerResult).toBeInstanceOf(Error)
    const waiterResult = await waiter
    expect(waiterResult).toMatchObject({ status: "pass" })
    expect(env.ledger.runs().filter((r) => r.status === "fail")).toHaveLength(0) // an abort leaves no "failed on these inputs" record
  })
  it("a flaky retry never applies to noCache or ad-hoc checks", async () => {
    const root = makeRepo(REPO)
    const x = fakeExec([{ exit: 1 }, { exit: 0 }])
    const { env } = makeEnv(root, { exec: x.exec })
    const r = await runCheck(env, check("deploy", { noCache: true }))
    expect(r.status).toBe("fail")
    expect(x.calls).toHaveLength(1)
  })
})
