import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createWorkspaceTools } from "../../openai-compatible/workspace-tools"
import { backgroundShellsNote, killShellsOf, OUTPUT_KEEP_CHARS, readShellOutput, resetBackgroundShellsForTests, RUNNING_PER_OWNER, runningShells, startBackgroundShell, StreamBuffer } from "../background-bash"

const wait = async (check: () => boolean, ms = 4000) => { const end = Date.now() + ms; while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 20)); expect(check()).toBe(true) }
const call = (tools: Record<string, any>, name: string, input: unknown) => tools[name].execute(input, { toolCallId: "t", messages: [], abortSignal: new AbortController().signal })

describe("background shells", () => {
  let cwd: string
  beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "gora-bg-")) })
  afterEach(() => { resetBackgroundShellsForTests(); rmSync(cwd, { recursive: true, force: true }) })

  it("Bash with run_in_background returns a shell_id at once; the command goes on after the call and BashOutput reads it step by step", async () => {
    const tools = createWorkspaceTools({ cwd, access: "full", kit: true, shellOwner: "chat-1", web: false })
    const started = await call(tools, "Bash", { command: "echo first; sleep 1.5; echo second; echo oops >&2", run_in_background: true })
    expect(started.shell_id).toMatch(/^bash_/)
    expect(started.status).toBe("running")
    // The tool call returned while the command still runs: it outlives the turn that started it.
    expect(runningShells("chat-1")).toHaveLength(1)
    let first: any = { stdout: "" }
    for (let tries = 0; tries < 100 && !String(first.stdout).includes("first"); tries++) {
      await new Promise((r) => setTimeout(r, 20))
      const read = await call(tools, "BashOutput", { bash_id: started.shell_id })
      first = { ...read, stdout: String(first.stdout) + String(read.stdout ?? "") }
    }
    expect(first.stdout).toContain("first")
    expect(first.status).toBe("running")
    await wait(() => runningShells("chat-1").length === 0)
    const second = await call(tools, "BashOutput", { bash_id: started.shell_id })
    expect(second.stdout).toContain("second")
    expect(second.stdout).not.toContain("first")
    expect(second.stderr).toContain("oops")
    expect(second.status).toBe("exited")
    expect(second.exitCode).toBe(0)
    expect((await call(tools, "BashOutput", { bash_id: started.shell_id })).stdout).toBe("")
  })

  it("KillShell stops the whole process group of a long job", async () => {
    const tools = createWorkspaceTools({ cwd, access: "full", kit: true, shellOwner: "chat-1", web: false })
    const { shell_id } = await call(tools, "Bash", { command: "sh -c 'sleep 60' & sleep 60", run_in_background: true })
    const shell = runningShells("chat-1")[0]!
    const pid = shell.child.pid!
    expect(await call(tools, "KillShell", { shell_id })).toMatchObject({ stopped: true, status: "killed" })
    await wait(() => shell.endedAt !== null)
    expect(() => process.kill(-pid, 0)).toThrow()
    expect(await call(tools, "KillShell", { shell_id })).toMatchObject({ stopped: false })
  })

  it("is plain Bash for a turn without an owner for its shells, and a chat cannot read another chat's shell", async () => {
    const plain = createWorkspaceTools({ cwd, access: "full", kit: true, web: false })
    expect(Object.keys(plain)).not.toContain("BashOutput")
    const result = await call(plain, "Bash", { command: "echo hi", run_in_background: true })
    expect(result.stdout).toBe("hi\n")
    const a = createWorkspaceTools({ cwd, access: "full", kit: true, shellOwner: "A", web: false })
    const b = createWorkspaceTools({ cwd, access: "full", kit: true, shellOwner: "B", web: false })
    const { shell_id } = await call(a, "Bash", { command: "sleep 5", run_in_background: true })
    await expect(call(b, "BashOutput", { bash_id: shell_id })).rejects.toThrow(/No background shell/)
    await expect(call(b, "KillShell", { shell_id })).rejects.toThrow(/No background shell/)
  })

  it("a chat may keep only a few running; the next start says which cap and how to free one", () => {
    for (let i = 0; i < RUNNING_PER_OWNER; i++) startBackgroundShell({ owner: "c", command: "sleep 30", cwd })
    expect(() => startBackgroundShell({ owner: "c", command: "sleep 30", cwd })).toThrow(/already has \d+ background shells.*KillShell/)
    // Another chat is not held back by it.
    expect(() => startBackgroundShell({ owner: "other", command: "sleep 30", cwd })).not.toThrow()
    expect(killShellsOf("c")).toBe(RUNNING_PER_OWNER)
  })

  it("the output buffer keeps the tail and says that older output was dropped; filter keeps matching lines only", async () => {
    const buffer = new StreamBuffer()
    buffer.push("a".repeat(OUTPUT_KEEP_CHARS))
    buffer.push("TAIL")
    const read = buffer.take()
    expect(read.text.endsWith("TAIL")).toBe(true)
    expect(read.text.length).toBe(OUTPUT_KEEP_CHARS)
    const shell = startBackgroundShell({ owner: "f", command: "printf 'one\\nERROR two\\nthree\\n'", cwd })
    await wait(() => shell.endedAt !== null)
    const out = readShellOutput(shell, "ERROR") as { stdout: string }
    expect(out.stdout).toBe("ERROR two")
  })

  it("the system prompt names the shells a chat left running", () => {
    expect(backgroundShellsNote("n")).toBe("")
    const shell = startBackgroundShell({ owner: "n", command: "sleep 30", cwd })
    expect(backgroundShellsNote("n")).toContain(shell.id)
    expect(backgroundShellsNote("n")).toContain("KillShell")
  })
})
