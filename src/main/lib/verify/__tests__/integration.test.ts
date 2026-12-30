import { describe, expect, it } from "vitest"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { taskReportSchema } from "../../project-orchestrator/types"
import { normalizeTaskReportInput, normalizeVerification } from "../../project-orchestrator/report-input"
import { ORCHESTRATOR_GUIDE, TASK_AGENT_GUIDE } from "../../project-orchestrator/context"
import { buildOverview, readEvidenceTail } from "../overview"
import { executeVerify } from "../service"
import { realFingerprintDeps, resetFingerprintCaches } from "../fingerprint"
import { fakeExec, makeRepo, put } from "./helpers"

describe("task_report verification", () => {
  it("accepts verification entries and reads loose ones", () => {
    const parsed = taskReportSchema.parse({ status: "completed", summary: "s", verification: [{ checkId: "typecheck", runId: "r1", decision: "cached", evidence: "/x/r1.log" }] })
    expect(parsed.verification?.[0]?.decision).toBe("cached")
    expect(taskReportSchema.parse({ status: "completed", summary: "s" }).verification).toBeUndefined() // old reports stay valid
    expect(normalizeVerification(["typecheck", { id: "e2e", run: "r2", status: "ran" }, 5, null])).toEqual([{ checkId: "typecheck" }, { checkId: "e2e", runId: "r2", decision: "ran" }])
    expect(normalizeTaskReportInput({ status: "done", summary: "x", verification: "unit" }).verification).toEqual([{ checkId: "unit" }])
    expect(normalizeTaskReportInput({ status: "done", summary: "x" }).verification).toBeUndefined()
  })
  it("tells both guides to use verify and not to re-run", () => {
    expect(TASK_AGENT_GUIDE).toMatch(/`verify` tool \(in a shell: `gora-verify run -- <command>`\)/)
    expect(TASK_AGENT_GUIDE).toMatch(/Do not re-run a check you have not changed the inputs of/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/Verification ledger/)
    expect(ORCHESTRATOR_GUIDE).toMatch(/affected:true, explainOnly:true/)
  })
})

describe("view data", () => {
  it("builds one row per check with status, hits and savings, and reads a log by run id only", async () => {
    const root = makeRepo({ ".gora/checks.yaml": "checks:\n  - id: typecheck\n    command: npm run typecheck\n    inputs: [\"src/**\"]\n  - id: e2e\n    command: npx playwright test\n    inputs: [\"src/**\"]\n  - id: never\n    command: echo\n    inputs: [\"x\"]\n", "src/a.ts": "1\n" })
    resetFingerprintCaches()
    const profileRoot = mkdtempSync(join(tmpdir(), "verify-ov-"))
    const x = fakeExec([{ output: "tsc ok\n" }, { exit: 1, output: "e2e broke\n" }, { exit: 1, output: "e2e broke\n" }])
    const scope = { cwd: root, chatId: "c1", projectId: "p1", profileRoot, exec: x.exec, slots: null, fp: { ...realFingerprintDeps(), probe: () => "v1" }, sleep: async () => {} }
    await executeVerify({ checks: ["typecheck"] }, scope)
    await executeVerify({ checks: ["typecheck"] }, scope)
    await executeVerify({ checks: ["e2e"] }, scope)
    const ov = await buildOverview(profileRoot, "p1", root)
    const by = Object.fromEntries(ov.rows.map((r) => [r.id, r]))
    expect(by.typecheck).toMatchObject({ status: "pass", hits: 1, defined: true })
    expect(by.e2e).toMatchObject({ status: "fail" })
    expect(by.e2e!.reasonHint).toContain("e2e broke")
    expect(by.never!.status).toBe("never")
    expect(ov.rows[0]!.id).toBe("e2e") // failures first
    expect(ov.stats.hits).toBe(1)
    expect(ov.hasChecksFile).toBe(true)
    expect(await readEvidenceTail(profileRoot, "p1", root, by.typecheck!.runId!)).toContain("tsc ok")
    expect(await readEvidenceTail(profileRoot, "p1", root, "../../etc/passwd")).toBeNull()
    expect((await buildOverview(profileRoot, "other-project", null)).rows).toEqual([])
    put(root, "src/a.ts", "2\n")
    expect((await buildOverview(profileRoot, "p1", root)).rows.find((r) => r.id === "typecheck")!.status).toBe("pass") // HEAD did not move; inputs are judged by `verify`, the view says so by commit
  })
})
