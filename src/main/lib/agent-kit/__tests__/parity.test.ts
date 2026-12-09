/**
 * Parity table: the same scenarios decided by the Claude path (`canUseTool` of the Claude engine plus the secret
 * hooks it installs) and by the API path (agent-kit/guard.ts). A real migrated database, so the private-project
 * guard and the secrets guard run for real on both. Where the two differ the difference is listed in DIVERGENCES
 * and asserted, so it cannot grow unnoticed.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

vi.mock("../../agent-processes/tools", async (original) => ({
  ...(await original<typeof import("../../agent-processes/tools")>()),
  devServerCapRefusal: (_sub: string, command: unknown) => (typeof command === "string" && command.includes("npm run dev") ? "This project already has 4 dev servers running (agent_processes list shows them.)" : null),
}))

type Db = typeof import("../../db")
type Verdict = { allow: boolean; reason: string | null }

describe.skipIf(!process.versions.electron)("parity: Claude path vs API path decide the same", () => {
  let profileRoot: string
  let work: string
  let priv: string
  let db: Db
  let claudeVerdict: (mode: "plan" | "agent", tool: string, input: Record<string, unknown>) => Promise<Verdict>
  let apiVerdict: (mode: "plan" | "agent", tool: string, input: Record<string, unknown>) => Promise<Verdict>

  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-parity-"))
    work = join(profileRoot, "workspace")
    priv = join(profileRoot, "private-law")
    mkdirSync(work); mkdirSync(priv)
    writeFileSync(join(work, ".env"), "A=1\n")
    writeFileSync(join(work, ".env.example"), "A=\n")
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../../db")
    db.initDatabase()
    const d = db.getDatabase()
    d.insert(db.projects).values({ id: "project", name: "Fixture", path: work }).run()
    d.insert(db.chats).values({ id: "workspace", name: "workspace", projectId: "project", kind: "regular", worktreePath: work }).run()
    d.insert(db.subChats).values({ id: "sub-workspace", chatId: "workspace", messages: "[]" }).run()
    d.insert(db.projects).values({ id: "private-project", name: "Law", path: priv, visibility: "private" } as never).run()

    const { createCanUseTool } = await import("../../engines/claude/approvals")
    const { createSecretHooks } = await import("../../secrets/hooks")
    const { decideToolCall } = await import("../guard")
    claudeVerdict = async (mode, tool, input) => {
      const permission = await createCanUseTool({ mode, subChatId: "sub-workspace", emit: () => {}, parts: [] })(tool, input, { toolUseID: "t" })
      if (permission.behavior === "deny") return { allow: false, reason: permission.message }
      const hook = createSecretHooks({ chatId: "workspace", cwd: work }).PreToolUse[0]!.hooks[0]!
      const out = await hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, cwd: work }, "t", { signal: new AbortController().signal }) as any
      const decision = out?.hookSpecificOutput
      return decision?.permissionDecision === "deny" ? { allow: false, reason: decision.permissionDecisionReason } : { allow: true, reason: null }
    }
    apiVerdict = async (mode, tool, input) => {
      const reason = decideToolCall({ mode, chatId: "workspace", subChatId: "sub-workspace", cwd: work }, tool, input)
      return reason ? { allow: false, reason } : { allow: true, reason: null }
    }
  }, 120_000)
  afterAll(() => { db.closeDatabase(); rmSync(profileRoot, { recursive: true, force: true }) })

  // [name, mode, tool, input, allowed on the Claude path]
  const scenarios: Array<[string, "plan" | "agent", string, () => Record<string, unknown>, boolean]> = [
    ["plan: write the plan file", "plan", "Write", () => ({ file_path: "plan.md", content: "x" }), true],
    ["plan: edit the plan file", "plan", "Edit", () => ({ file_path: "docs/plan.md", old_string: "a", new_string: "b" }), true],
    ["plan: write code", "plan", "Write", () => ({ file_path: "src/a.ts", content: "x" }), false],
    ["plan: edit code", "plan", "Edit", () => ({ file_path: "src/a.ts", old_string: "a", new_string: "b" }), false],
    ["plan: run a command", "plan", "Bash", () => ({ command: "ls" }), false],
    ["plan: edit a notebook", "plan", "NotebookEdit", () => ({ notebook_path: "a.ipynb" }), false],
    ["plan: read code", "plan", "Read", () => ({ file_path: "src/a.ts" }), true],
    ["plan: search code", "plan", "Grep", () => ({ pattern: "x" }), true],
    ["plan: the Blender MCP runs Python", "plan", "mcp__blender__run_python", () => ({}), false],
    ["plan: the Blender MCP reads the scene", "plan", "mcp__blender__scene_info", () => ({}), true],
    ["agent: read the .env file", "agent", "Read", () => ({ file_path: join(work, ".env") }), false],
    ["agent: read .env.example", "agent", "Read", () => ({ file_path: join(work, ".env.example") }), true],
    ["agent: cat .env in a shell", "agent", "Bash", () => ({ command: "cat .env" }), false],
    ["agent: print the environment", "agent", "Bash", () => ({ command: "printenv" }), false],
    ["agent: a harmless command", "agent", "Bash", () => ({ command: "git status && ls" }), true],
    ["agent: write .env (a write shows nothing; Claude allows it too)", "agent", "Write", () => ({ file_path: join(work, ".env"), content: "x" }), true],
    ["agent: edit .env", "agent", "Edit", () => ({ file_path: join(work, ".env"), old_string: "A", new_string: "B" }), false],
    ["agent: grep .env files by glob", "agent", "Grep", () => ({ pattern: "A", glob: ".env*" }), false],
    ["agent: read a private project's file", "agent", "Read", () => ({ file_path: join(priv, "notes.txt") }), false],
    ["agent: list a private project's folder", "agent", "Glob", () => ({ pattern: "*", path: priv }), false],
    ["agent: shell into a private project", "agent", "Bash", () => ({ command: `ls ${priv}` }), false],
    ["agent: a fifth dev server", "agent", "Bash", () => ({ command: "npm run dev" }), false],
    // P2: the tools the API path gained
    ["plan: read a page (WebFetch)", "plan", "WebFetch", () => ({ url: "https://example.com", prompt: "x" }), true],
    ["plan: search the web", "plan", "WebSearch", () => ({ query: "x" }), true],
    // Plan mode has no Bash, so there is no shell to read or stop; both paths let the call through (it finds nothing).
    ["plan: read a background shell", "plan", "BashOutput", () => ({ bash_id: "bash_1" }), true],
    ["plan: stop a background shell", "plan", "KillShell", () => ({ shell_id: "bash_1" }), true],
    ["plan: keep the todo list", "plan", "TodoWrite", () => ({ todos: [] }), true],
    ["plan: open a skill", "plan", "Skill", () => ({ name: "x" }), true],
    ["plan: the browser MCP opens a page", "plan", "mcp__interix__open_page", () => ({}), true],
    ["agent: the browser MCP opens a page", "agent", "mcp__interix__open_page", () => ({}), true],
    ["agent: cat .env in a background shell", "agent", "Bash", () => ({ command: "cat .env", run_in_background: true }), false],
    ["agent: a dev server in the background past the cap", "agent", "Bash", () => ({ command: "npm run dev", run_in_background: true }), false],
    ["agent: a background shell in a private project", "agent", "Bash", () => ({ command: `tail -f ${priv}/notes.txt`, run_in_background: true }), false],
    ["agent: the helper's own question (ask_main)", "agent", "ask_main", () => ({ question: "x" }), true],
  ]

  for (const [name, mode, tool, input, allowed] of scenarios) {
    it(name, async () => {
      const claude = await claudeVerdict(mode, tool, input())
      const api = await apiVerdict(mode, tool, input())
      expect(claude.allow, `Claude path: ${claude.reason}`).toBe(allowed)
      expect(api.allow, `API path: ${api.reason}`).toBe(claude.allow)
      // The same reason, not only the same verdict: both read the same rules.
      expect(api.reason).toBe(claude.reason)
    })
  }

  it("plan mode's ExitPlanMode gets the same calm answer on both paths", async () => {
    const claude = await claudeVerdict("plan", "ExitPlanMode", {})
    const { createExitPlanModeTool } = await import("../session-tools")
    const answer = await (createExitPlanModeTool().execute as any)({ plan: "p" }, { toolCallId: "t", messages: [] })
    const { EXIT_PLAN_MODE_DENIAL } = await import("../../permissions/policy")
    expect(claude).toEqual({ allow: false, reason: EXIT_PLAN_MODE_DENIAL })
    expect(answer).toBe(EXIT_PLAN_MODE_DENIAL)
  })

  it("the owner's question goes through the same broker call and returns the same answer shape", async () => {
    const approvals = await import("../../engines/claude/approvals")
    const { createAskUserQuestionTool } = await import("../session-tools")
    const questions = [{ question: "Which one?", header: "Pick", options: [{ label: "A", description: "" }, { label: "B", description: "" }], multiSelect: false }]
    const answer = { "Which one?": "B" }

    const claudeChunks: any[] = []
    const canUse = approvals.createCanUseTool({ mode: "agent", subChatId: "sub-workspace", emit: (c) => claudeChunks.push(c), parts: [] })
    const claudeResult = canUse("AskUserQuestion", { questions }, { toolUseID: "claude-q" })
    await vi.waitFor(() => expect(claudeChunks.some((c) => c.type === "ask-user-question")).toBe(true))
    approvals.respondToolApproval({ toolUseId: "claude-q", approved: true, updatedInput: { questions, answers: answer } })
    const claudeDone: any = await claudeResult

    const apiChunks: any[] = []
    const tool = createAskUserQuestionTool({ subChatId: "sub-workspace", runId: "r", emit: (c) => apiChunks.push(c), signal: new AbortController().signal, stopTurn: () => {} })
    const apiResult = (tool.execute as any)({ questions: [{ question: "Which one?", header: "Pick", options: [{ label: "A" }, { label: "B" }] }] }, { toolCallId: "api-q", messages: [] })
    await vi.waitFor(() => expect(apiChunks.some((c) => c.type === "ask-user-question")).toBe(true))
    approvals.respondToolApproval({ toolUseId: "api-q", approved: true, updatedInput: { answers: answer } })
    const apiDone = await apiResult

    expect(apiChunks.map((c) => c.type)).toEqual(claudeChunks.map((c) => c.type))
    expect(apiChunks.find((c) => c.type === "ask-user-question").questions).toEqual(claudeChunks.find((c) => c.type === "ask-user-question").questions)
    expect(claudeDone.behavior).toBe("allow")
    expect(apiDone).toEqual({ answers: answer })
    expect((claudeDone.updatedInput as any).answers).toEqual(answer)
  })
})
