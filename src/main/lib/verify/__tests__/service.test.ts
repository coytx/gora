import { describe, expect, it } from "vitest"
import { mkdtempSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { executeVerify, sanitizedRunEnv, shQuote, summarizeVerification, verifyInputSchema, verifyToolDefinition } from "../service"
import { realFingerprintDeps, resetFingerprintCaches } from "../fingerprint"
import { runVerifyCommand, installVerifyShim, EXIT_FLAKY } from "../cli"
import { fakeExec, makeRepo, put, sh } from "./helpers"

const CHECKS = `version: 1
checks:
  - id: typecheck
    command: npm run typecheck
    inputs: ["src/**/*.ts", "package.json"]
  - id: unit
    command: npx vitest run {files}
    inputs: ["src/**", "tests/**"]
    deps: auto
    scope: tests
    covers: ["tests/**/*.spec.ts"]
  - id: e2e
    command: npx playwright test
    inputs: ["src/**", "e2e/**"]
    needs: [typecheck]
`
const REPO = {
  ".gora/checks.yaml": CHECKS, "package.json": "{}", "docs/readme.md": "x\n",
  "src/util.ts": "export const u = 1\n", "src/other.ts": "export const o = 1\n",
  "tests/util.spec.ts": 'import { u } from "../src/util"\n', "tests/other.spec.ts": 'import { o } from "../src/other"\n',
}

function scope(root: string, x = fakeExec()) {
  resetFingerprintCaches()
  const profileRoot = mkdtempSync(join(tmpdir(), "verify-profile-"))
  return { x, profileRoot, s: { cwd: root, chatId: "chat-1", projectId: "p1", profileRoot, exec: x.exec, slots: null, fp: { ...realFingerprintDeps(), probe: () => "v1", dockerImageId: () => "sha:1" }, sleep: async () => {} } }
}

describe("verify tool", () => {
  it("has a model-facing definition and a strict schema", () => {
    expect(verifyToolDefinition.description).toMatch(/NOT run again/)
    expect(() => verifyInputSchema.parse({ nonsense: 1 })).toThrow()
    expect(verifyInputSchema.parse({ checks: ["a"], explainOnly: true })).toMatchObject({ explainOnly: true })
  })
  it("runs named checks, then answers the repeat from cache with evidence and savings", async () => {
    const root = makeRepo(REPO)
    const { s, x } = scope(root)
    const first = await executeVerify({ checks: ["typecheck"] }, s)
    expect(first).toMatchObject({ ok: true, passed: true, summary: "0 cached, 1 ran" })
    const second = await executeVerify({ checks: ["typecheck"] }, s) as { results: Array<Record<string, unknown>>; saved: Record<string, number>; summary: string }
    expect(second.summary).toBe("1 cached, 0 ran")
    expect(second.results[0]).toMatchObject({ id: "typecheck", decision: "cached", status: "pass", ageMinutes: 0 })
    expect(existsSync(String(second.results[0]!.evidence))).toBe(true)
    expect(second.saved.hits).toBe(1)
    expect(x.calls).toHaveLength(1)
  })
  it("a failing check is reported with the log tail and passed:false, and is run again next time", async () => {
    const root = makeRepo(REPO)
    const { s, x } = scope(root, fakeExec([{ exit: 2, output: `${"line\n".repeat(60)}error TS2322: bad\n` }, { exit: 2, output: "again\n" }]))
    const out = await executeVerify({ checks: ["typecheck"] }, s) as { passed: boolean; summary: string; results: Array<{ tail: string; status: string }> }
    expect(out.passed).toBe(false)
    expect(out.summary).toMatch(/1 FAILED \(typecheck\)/)
    expect(out.results[0]!.tail.split("\n").length).toBeLessThanOrEqual(40)
    expect(out.results[0]!.tail).toContain("TS2322")
    await executeVerify({ checks: ["typecheck"] }, s)
    expect(x.calls.length).toBeGreaterThanOrEqual(3)
  })
  it("affected + explainOnly says what a diff needs without running anything", async () => {
    const root = makeRepo(REPO)
    const { s, x } = scope(root)
    await executeVerify({ checks: ["typecheck", "e2e"] }, s)
    put(root, "docs/readme.md", "docs only\n")
    const docs = await executeVerify({ affected: true, explainOnly: true }, s) as { results: Array<{ id: string; decision: string; reasonCode: string; reason: string }>; summary: string }
    const by = Object.fromEntries(docs.results.map((r) => [r.id, r]))
    expect(by.typecheck).toMatchObject({ decision: "cached", reasonCode: "cached-untouched" })
    expect(by.typecheck!.reason).toMatch(/none of them feeds this check/)
    expect(by.e2e!.decision).toBe("cached")
    expect(by.unit!.decision).toBe("skip") // no test imports a docs file
    put(root, "src/other.ts", "export const o = 5\n")
    const src = await executeVerify({ affected: true, explainOnly: true }, s) as { results: Array<{ id: string; decision: string; changedInputs?: string[] }> }
    const bySrc = Object.fromEntries(src.results.map((r) => [r.id, r]))
    expect(bySrc.typecheck).toMatchObject({ decision: "rerun", changedInputs: ["src/other.ts"] })
    expect(bySrc.e2e!.decision).toBe("rerun")
    expect(bySrc.unit!.decision).toBe("rerun")
    expect(x.calls).toHaveLength(2) // only the two real runs
  })
  it("a tests-scoped check runs only the test files the diff touches, and caches that exact set", async () => {
    const root = makeRepo(REPO)
    const { s, x } = scope(root)
    sh(root, "tag", "base")
    put(root, "src/other.ts", "export const o = 2\n")
    const out = await executeVerify({ checks: ["unit"], base: "base" }, s) as { results: Array<{ decision: string }> }
    expect(out.results[0]!.decision).toBe("ran")
    expect(x.calls[0]).toContain("tests/other.spec.ts")
    expect(x.calls[0]).not.toContain("tests/util.spec.ts")
    const again = await executeVerify({ checks: ["unit"], base: "base" }, s) as { results: Array<{ decision: string }> }
    expect(again.results[0]!.decision).toBe("cached")
    const none = await executeVerify({ checks: ["unit"], base: "HEAD" }, { ...s })
    expect(none).toBeTruthy()
  })
  it("an ad-hoc command is cached; env prefixes and cd are folder and env, and a defined command maps to its check", async () => {
    const root = makeRepo(REPO)
    const { s, x, profileRoot } = scope(root)
    const cmd = `cd ${root} && export PGPASSWORD=s3cretpw && PORT=20011 node -e "1"`
    const first = await executeVerify({ command: cmd }, s) as { results: Array<{ id: string; adhoc?: boolean; decision: string }> }
    expect(first.results[0]).toMatchObject({ adhoc: true, decision: "ran" })
    expect(first.results[0]!.id).toMatch(/^adhoc:[0-9a-f]{8}$/)
    expect(((await executeVerify({ command: cmd }, s)) as { results: Array<{ decision: string }> }).results[0]!.decision).toBe("cached")
    put(root, "src/util.ts", "changed\n")
    expect(((await executeVerify({ command: cmd }, s)) as { results: Array<{ decision: string }> }).results[0]!.decision).toBe("ran")
    const mapped = await executeVerify({ command: `cd ${root} && npm run typecheck` }, s) as { results: Array<{ id: string }> }
    expect(mapped.results[0]!.id).toBe("typecheck")
    const ledgerText = readFileSync(join(profileRoot, "verify", readdirOne(profileRoot), "ledger.jsonl"), "utf8")
    expect(ledgerText).not.toContain("s3cretpw")
    expect(x.calls.length).toBeGreaterThan(2)
  })
  it("status, suggest, invalidate and input errors", async () => {
    const root = makeRepo(REPO)
    const { s } = scope(root)
    await executeVerify({ checks: ["typecheck"] }, s)
    const status = await executeVerify({ action: "status" }, s) as { checks: Array<{ id: string; status: string }> }
    expect(status.checks.find((c) => c.id === "typecheck")?.status).toBe("pass")
    expect(status.checks.find((c) => c.id === "e2e")?.status).toBe("never run")
    expect(await executeVerify({ action: "invalidate", checks: ["typecheck"] }, s)).toMatchObject({ invalidated: ["typecheck"] })
    expect(((await executeVerify({ checks: ["typecheck"] }, s)) as { summary: string }).summary).toBe("0 cached, 1 ran")
    expect(await executeVerify({ checks: ["nope"] }, s)).toMatchObject({ ok: false, error: expect.stringContaining("Unknown check") })
    expect(await executeVerify({}, s)).toMatchObject({ ok: false })
    expect(await executeVerify({ action: "suggest" }, s)).toMatchObject({ existing: ".gora/checks.yaml" })
    const bare = makeRepo({ "package.json": JSON.stringify({ scripts: { typecheck: "tsc", test: "vitest", "test:e2e": "playwright test" } }), "playwright.config.ts": "" })
    const sug = await executeVerify({ action: "suggest" }, scope(bare).s) as { yaml: string }
    expect(sug.yaml).toMatch(/id: typecheck/)
    expect(sug.yaml).toMatch(/test-e2e/)
    // Outside git: the command still runs, uncached; other actions still need git.
    expect(await executeVerify({ command: "ls" }, { ...scope(root).s, cwd: tmpdir() })).toMatchObject({ ok: true, uncached: true, exitCode: 0 })
    expect(await executeVerify({ action: "status" }, { ...scope(root).s, cwd: tmpdir() })).toMatchObject({ ok: false })
  })
  it("summarizes the ledger for the orchestrator: verified vs stale vs failed", async () => {
    const root = makeRepo(REPO)
    const { s, profileRoot } = scope(root, fakeExec([{}, { exit: 1 }, { exit: 1 }]))
    await executeVerify({ checks: ["typecheck"] }, s)
    await executeVerify({ checks: ["typecheck"] }, s)
    await executeVerify({ checks: ["e2e"] }, s)
    const text = await summarizeVerification(profileRoot, root, Date.now(), s.fp)
    expect(text).toMatch(/- typecheck · verified · 0 min ago .* hits 1/)
    expect(text).toMatch(/- e2e · (skipped|fail|pass)/)
    // HEAD moving with the same files is still verified; an uncommitted edit of an input is not (HEAD equality proves nothing either way)
    sh(root, "commit", "-qam", "x", "--allow-empty")
    expect(await summarizeVerification(profileRoot, root, Date.now(), s.fp)).toMatch(/typecheck · verified/)
    put(root, "src/util.ts", "export const u = 2 // edited after the pass\n")
    expect(await summarizeVerification(profileRoot, root, Date.now(), s.fp)).toMatch(/typecheck · stale \(inputs changed\)/)
    expect(await summarizeVerification(profileRoot, makeRepo({ a: "1" }), Date.now(), s.fp)).toBe("")
  })
})

describe("gora-verify", () => {
  it("serves a cached pass without running and passes the exit code of a failure", async () => {
    const root = makeRepo(REPO)
    const profileRoot = mkdtempSync(join(tmpdir(), "verify-cli-"))
    const lines: string[] = []
    const io = { out: (t: string) => lines.push(t), err: (t: string) => lines.push(t), stdout: () => {}, stderr: () => {} }
    const ok = fakeExec()
    const base = { cwd: root, profileRoot, chatId: "c", projectId: null, slots: null, fp: { ...realFingerprintDeps(), probe: () => "v1" }, exec: ok.exec }
    expect(await runVerifyCommand(["run", "--", "npm", "run", "typecheck"], io, base)).toBe(0)
    expect(await runVerifyCommand(["run", "--", "npm", "run", "typecheck"], io, base)).toBe(0)
    expect(ok.calls).toHaveLength(1)
    expect(lines.join("\n")).toMatch(/\[verify\] cached pass 0 min ago \(run \w+\), nothing was run/)
    const bad = fakeExec([{ exit: 7 }, { exit: 7 }])
    expect(await runVerifyCommand(["run", "--", "false-tool", "--flag"], io, { ...base, exec: bad.exec })).toBe(7)
    expect(await runVerifyCommand(["run", "--id", "e2e"], io, { ...base, exec: fakeExec().exec })).toBe(0)
    expect(await runVerifyCommand(["run", "--mem", "x", "--", "a"], io, base)).toBe(64)
    expect(await runVerifyCommand(["run"], io, base)).toBe(64)
  })
  it("writes an executable shim that sets the profile; without GORA_PROFILE the CLI runs the command directly and keeps no ledger", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "shim-")), "gora-bin")
    expect(installVerifyShim(dir, "/opt/gora/server.cjs", "/usr/bin/node", "/var/lib/gora/profile")).toBe(true)
    const text = readFileSync(join(dir, "gora-verify"), "utf8")
    expect(text).toContain('verify "$@"')
    expect(text).toContain("GORA_PROFILE='/var/lib/gora/profile'")
    const before = process.env.GORA_PROFILE
    delete process.env.GORA_PROFILE
    const lines: string[] = []
    const io = { out: (t: string) => lines.push(t), err: (t: string) => lines.push(t), stdout: () => {}, stderr: () => {} }
    expect(await runVerifyCommand(["run", "--", "true"], io, {})).toBe(0)
    expect(lines.join("\n")).toMatch(/GORA_PROFILE is not set/)
    if (before !== undefined) process.env.GORA_PROFILE = before
  })
  it("a flaky pass exits with its own code, not 0", async () => {
    const root = makeRepo(REPO)
    const profileRoot = mkdtempSync(join(tmpdir(), "verify-cli-"))
    const io = { out: () => {}, err: () => {}, stdout: () => {}, stderr: () => {} }
    const x = fakeExec([{ exit: 1 }, { exit: 0 }])
    const base = { cwd: root, profileRoot, chatId: "c", projectId: null, slots: null, fp: { ...realFingerprintDeps(), probe: () => "v1" }, exec: x.exec }
    expect(await runVerifyCommand(["run", "--id", "typecheck"], io, base)).toBe(EXIT_FLAKY)
  })
})

function readdirOne(profileRoot: string): string {
  const { readdirSync } = require("node:fs") as typeof import("node:fs")
  return readdirSync(join(profileRoot, "verify"))[0]!
}

describe("verify tool: what a run is allowed to do", () => {
  it("runs with a short allowlisted environment, never the server's own", async () => {
    process.env.ZZ_SERVER_PLAIN_NAME = "leak-me"
    process.env.ZZ_SERVER_TOKEN = "leak-me-too"
    const root = makeRepo(REPO)
    const { s, x } = scope(root)
    await executeVerify({ checks: ["typecheck"] }, s)
    delete process.env.ZZ_SERVER_PLAIN_NAME
    delete process.env.ZZ_SERVER_TOKEN
    const env = x.envs[0]!
    expect(env.PATH).toBeTruthy()
    expect(env.ZZ_SERVER_PLAIN_NAME).toBeUndefined()
    expect(env.ZZ_SERVER_TOKEN).toBeUndefined()
    const clean = sanitizedRunEnv({ PATH: "/bin", HOME: "/h", LC_ALL: "C", OPENAI_API_KEY: "k", SOME_NAME: "v", DOCKER_HOST: "unix:///x", GORA_VERIFY_PASS_ENV: "MY_DB", MY_DB: "postgres://x" })
    expect(Object.keys(clean).sort()).toEqual(["DOCKER_HOST", "HOME", "LC_ALL", "MY_DB", "PATH"])
  })
  it("file names are single-quoted: nothing in a name expands", async () => {
    const hostile = "tests/x$(touch pwned)`id`.spec.ts"
    const quote = "tests/it's.spec.ts"
    const root = makeRepo({ ...REPO, [hostile]: 'import { u } from "../src/util"\n', [quote]: 'import { u } from "../src/util"\n' })
    const { s, x } = scope(root)
    put(root, "src/util.ts", "export const u = 3\n")
    await executeVerify({ checks: ["unit"], affected: false, base: "HEAD" }, s)
    const call = x.calls[0]!
    expect(call).toContain(`'${hostile}'`)
    expect(call).toContain(`'tests/it'\\''s.spec.ts'`)
    expect(call).not.toMatch(/"tests\/x\$/)
    expect(shQuote("a'b")).toBe("'a'\\''b'")
    expect(existsSync(join(root, "pwned"))).toBe(false)
  })
  it("a file name with a control character is not passed: the whole command runs", async () => {
    const root = makeRepo({ ...REPO, "tests/odd\nname.spec.ts": 'import { u } from "../src/util"\n' })
    const { s, x } = scope(root)
    put(root, "src/util.ts", "export const u = 4\n")
    await executeVerify({ checks: ["unit"], base: "HEAD" }, s)
    expect(x.calls[0]).toBe("npx vitest run ")
  })
  it("an ad-hoc docker, database or deploy command always runs and is never run twice on its own", async () => {
    const root = makeRepo(REPO)
    const { s, x } = scope(root, fakeExec([{ exit: 1 }, {}, {}]))
    const failed = await executeVerify({ command: "docker compose up -d" }, s) as { results: Array<{ decision: string; status: string }> }
    expect(failed.results[0]).toMatchObject({ decision: "ran", status: "fail" })
    expect(x.calls).toHaveLength(1) // a failed deploy is not re-executed by the automatic retry
    await executeVerify({ command: "psql -c 'select 1'" }, s)
    const again = await executeVerify({ command: "psql -c 'select 1'" }, s) as { results: Array<{ decision: string }> }
    expect(again.results[0]!.decision).toBe("ran")
    expect(x.calls).toHaveLength(3)
  })
  it("an ad-hoc command that equals a defined check runs with the env prefix it was given, and the cd inside the repo is not repeated", async () => {
    const root = makeRepo(REPO)
    const { s, x } = scope(root)
    await executeVerify({ command: `cd ${root} && PORT=3100 DATABASE_URL=x npm run typecheck` }, s)
    expect(x.calls[0]).toBe("export PORT=3100; export DATABASE_URL=x; npm run typecheck")
  })
  it("a flaky pass is not passed:true and says so", async () => {
    const root = makeRepo(REPO)
    const { s } = scope(root, fakeExec([{ exit: 1 }, { exit: 0 }]))
    const out = await executeVerify({ checks: ["typecheck"] }, s) as { passed: boolean; summary: string; warnings: string[] }
    expect(out.passed).toBe(false)
    expect(out.summary).toMatch(/1 FLAKY \(typecheck\)/)
    expect(out.warnings.join(" ")).toMatch(/failed once and passed on the retry/)
  })
  it("a narrowed tests run says how much of the suite it was", async () => {
    const root = makeRepo(REPO)
    const { s } = scope(root)
    put(root, "src/util.ts", "export const u = 5\n")
    const out = await executeVerify({ checks: ["unit"], base: "HEAD" }, s) as { summary: string; results: Array<{ scoped?: { ran: number; total: number } }>; warnings: string[] }
    expect(out.results[0]!.scoped).toEqual({ ran: 1, total: 2 })
    expect(out.summary).toMatch(/scoped: unit 1 of 2 test files/)
    expect(out.warnings.join(" ")).toMatch(/not the whole suite/)
  })
  it("a check's own ttl and volatile flag stop a pass from being reused", async () => {
    const root = makeRepo({ ...REPO, ".gora/checks.yaml": `${CHECKS}  - id: links\n    command: npm run links\n    inputs: ["src/**"]\n    volatile: true\n` })
    const { s, x } = scope(root)
    await executeVerify({ checks: ["links"] }, s)
    const again = await executeVerify({ checks: ["links"] }, s) as { results: Array<{ decision: string; reasonCode: string }> }
    expect(again.results[0]).toMatchObject({ decision: "ran", reasonCode: "ran" })
    expect(x.calls).toHaveLength(2)
  })
  it("a draft from suggest names every file of the repository as an input", async () => {
    const bare = makeRepo({ "package.json": JSON.stringify({ scripts: { typecheck: "tsc" } }), "components/Button.tsx": "1" })
    const sug = await executeVerify({ action: "suggest" }, scope(bare).s) as { yaml: string }
    expect(sug.yaml).toMatch(/inputs: \["\*\*"\]/)
    const { parseChecks } = await import("../schema")
    expect(parseChecks(sug.yaml).file.checks[0]!.inputs).toEqual(["**"])
  })
})
