/**
 * The contract of the API agent's guard: no tool is executed without passing it. Every tool the toolbox can hold
 * (every access level, kit on, plus the owner-talking tools and a stand-in for an MCP / Gora tool) is guarded with
 * a decision that refuses everything; none of their real `execute` functions may run.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tool } from "ai"
import { z } from "zod"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createWorkspaceTools, type WorkspaceAccess } from "../../openai-compatible/workspace-tools"
import { assertAllGuarded, guardTools, addGuardedCodeTool, GUARDED, unguardedTools } from "../guard"
import { createAskUserQuestionTool, createExitPlanModeTool } from "../session-tools"
import { createSkillTool } from "../../agent-skills/api-skills"
import { childManagedTools } from "../toolbox"
import { streamCompatibleTurn } from "../../openai-compatible/stream"
import { planModeDenial, EXIT_PLAN_MODE_DENIAL } from "../../permissions/policy"

const session = vi.hoisted(() => ({ isPrivate: false }))
vi.mock("../../engines/acp/codex-docker-mode", async (original) => ({ ...(await original<Record<string, unknown>>()), isPrivateSession: () => session.isPrivate }))

describe("no tool executes without passing the guard", () => {
  let root: string
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), "gora-guard-contract-")) })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const everyTool = (access: WorkspaceAccess) => {
    // Everything P2 added: background shells, WebFetch and WebSearch, the skill tool, and the managed tools a Task child gets.
    const tools: Record<string, any> = createWorkspaceTools({ cwd: root, access, kit: true, shellOwner: "chat", web: { searchUrl: "http://searxng:8080" } })
    Object.assign(tools, createSkillTool([{ name: "s", description: "d", dir: root }]), childManagedTools({ parent: { runId: "r", subChatId: "s", chatId: "c" }, provider: "openai:x", cwd: root }))
    tools.AskUserQuestion = createAskUserQuestionTool({ subChatId: "s", runId: "r", emit: () => {}, signal: new AbortController().signal, stopTurn: () => {} })
    tools.ExitPlanMode = createExitPlanModeTool()
    tools.mcp__server__thing = tool({ description: "an MCP tool", inputSchema: z.object({}), execute: async () => "ran" })
    tools.task_report = tool({ description: "a Gora tool", inputSchema: z.object({}), execute: async () => "ran" })
    return tools
  }

  for (const access of ["full", "files", "plan"] as const) {
    it(`refuses every tool of ${access} access before its execute, and the contract check sees them all guarded`, async () => {
      const tools = everyTool(access)
      const executed: string[] = []
      for (const [name, definition] of Object.entries(tools)) {
        const real = definition.execute
        definition.execute = async (...args: unknown[]) => { executed.push(name); return real(...args) }
      }
      expect(unguardedTools(tools).length).toBe(Object.keys(tools).length)
      expect(() => assertAllGuarded(tools)).toThrow(/Tools without the guard/)
      const denied: string[] = []
      guardTools(tools, { mode: "agent", chatId: "c", subChatId: "s", cwd: root, decide: () => "denied for the test", onDenied: (name) => denied.push(name) })
      expect(() => assertAllGuarded(tools)).not.toThrow()
      for (const [name, definition] of Object.entries(tools)) {
        expect(definition[GUARDED]).toBe(true)
        await expect(definition.execute({ file_path: "x", command: "echo hi", pattern: "x", questions: [{ question: "q?" }], todos: [], edits: [{ old_string: "a", new_string: "b" }], content: "c", old_string: "a", new_string: "b" }, { toolCallId: "t", messages: [] })).rejects.toThrow("denied for the test")
        expect(executed, name).not.toContain(name)
      }
      expect(denied.sort()).toEqual(Object.keys(tools).sort())
      expect(executed).toEqual([])
    })
  }

  it("the loop itself refuses a toolbox with an unguarded tool (kit on) and accepts it once guarded", () => {
    const loose = { Bash: tool({ description: "b", inputSchema: z.object({}), execute: async () => "ran" }) } as Record<string, any>
    const options = { model: {} as any, system: "s", messages: [], tools: loose, abortSignal: new AbortController().signal, originalMessages: [], modelId: "m", providerId: "p", startedAt: 0, isFailed: () => false, onStreamError: () => {}, errorText: String, onFinish: async () => {}, kit: { maxSteps: 3 } }
    expect(() => streamCompatibleTurn(options as any)).toThrow(/Tools without the guard: Bash/)
    guardTools(loose, { mode: "agent", chatId: "c", subChatId: "s", cwd: root, decide: () => null, redact: (v) => v })
    expect(() => assertAllGuarded(loose)).not.toThrow()
  })

  it("code mode is added guarded, so the loop starts, and a refused snippet never runs", async () => {
    const tools: Record<string, any> = { Bash: tool({ description: "b", inputSchema: z.object({ command: z.string() }), execute: async () => "ran" }) }
    const seen: string[] = []
    const options = { mode: "agent" as const, chatId: "c", subChatId: "s", cwd: root, decide: (name: string) => { seen.push(name); return "denied for the test" }, redact: <T,>(v: T): T => v }
    guardTools(tools, options)
    addGuardedCodeTool(tools, options)
    expect(Object.keys(tools)).toContain("code")
    expect(() => assertAllGuarded(tools)).not.toThrow()
    await expect(tools.code.execute({ code: "return 1" }, {})).rejects.toThrow("denied for the test")
    expect(seen).toEqual(["code"])
    session.isPrivate = true
    try {
      const own: Record<string, any> = { Bash: tools.Bash }
      addGuardedCodeTool(own, options)
      expect(Object.keys(own)).toEqual(["Bash"])
    } finally { session.isPrivate = false }
  })

  it("lets an allowed call through and redacts its result and its error", async () => {
    const tools: Record<string, any> = {
      Bash: tool({ description: "b", inputSchema: z.object({ command: z.string() }), execute: async ({ command }: { command: string }) => ({ stdout: `out ${command} sk-LIVE-123456789` }) }),
      Boom: tool({ description: "e", inputSchema: z.object({}), execute: async (): Promise<string> => { throw new Error("failed with sk-LIVE-123456789") } }),
    }
    const hide = <T,>(value: T): T => JSON.parse(JSON.stringify(value).split("sk-LIVE-123456789").join("[secret:KEY]"))
    guardTools(tools, { mode: "agent", chatId: "c", subChatId: "s", cwd: root, decide: () => null, redact: hide })
    expect(await tools.Bash.execute({ command: "ls" }, {})).toEqual({ stdout: "out ls [secret:KEY]" })
    await expect(tools.Boom.execute({}, {})).rejects.toThrow("failed with [secret:KEY]")
  })

  it("fails closed when the decision itself throws", async () => {
    const tools: Record<string, any> = { Read: tool({ description: "r", inputSchema: z.object({}), execute: async () => "ran" }) }
    guardTools(tools, { mode: "agent", chatId: "c", subChatId: "s", cwd: root, decide: () => { throw new Error("db gone") } })
    await expect(tools.Read.execute({}, {})).rejects.toThrow(/could not check/)
  })
})

describe("plan-mode rules shared by the engines", () => {
  const cases: Array<[string, Record<string, unknown>, boolean | "plan-card"]> = [
    ["Write", { file_path: "plan.md" }, true],
    ["Write", { file_path: "docs/PLAN.MD" }, true],
    ["Write", { file_path: "src/app.ts" }, false],
    ["Edit", { file_path: "src/app.ts" }, false],
    ["MultiEdit", { file_path: "src/app.ts" }, false],
    ["MultiEdit", { file_path: "plan.md" }, true],
    ["Bash", { command: "ls" }, false],
    ["NotebookEdit", { notebook_path: "a.ipynb" }, false],
    ["Read", { file_path: "src/app.ts" }, true],
    ["Grep", { pattern: "x" }, true],
    ["mcp__blender__run_python", {}, false],
    ["mcp__blender__scene_info", {}, true],
    ["ExitPlanMode", {}, "plan-card"],
  ]
  for (const [name, input, allowed] of cases) {
    it(`${name} ${JSON.stringify(input)} -> ${allowed === true ? "allowed" : allowed === false ? "denied" : "plan card"}`, () => {
      const claudeWay = planModeDenial(name, input)
      const apiWay = planModeDenial(name, input, { exitPlanModeIsOurs: true })
      if (allowed === true) { expect(claudeWay).toBeNull(); expect(apiWay).toBeNull() }
      else if (allowed === false) { expect(claudeWay).toBeTruthy(); expect(apiWay).toBe(claudeWay) }
      else { expect(claudeWay).toBe(EXIT_PLAN_MODE_DENIAL); expect(apiWay).toBeNull() }
    })
  }
})
void vi
