/**
 * Permission requests of an ACP agent: which ones are the owner's to answer.
 * The frames are the ones Kimi Code CLI 2.5.2 sent on the wire (`kimi acp`).
 */
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"

vi.mock("../../../i18n", () => ({ tm: (key: string, params?: { count?: number }) => (params?.count ? `${key}:${params.count}` : key) }))
const asked = vi.hoisted(() => ({ decision: { approved: true, updatedInput: { answers: { "Which color?": "Blue" } } } as Record<string, unknown>, onTimeout: "stop" as "stop" | "continue" }))
vi.mock("../../claude/approvals", () => ({ askOwnerQuestion: vi.fn(async () => asked.decision), clearPendingApprovals: vi.fn() }))
vi.mock("../../../runs/ask-user-wait", () => ({ getAskUserWait: () => ({ onTimeout: asked.onTimeout }) }))

import { askOwnerQuestion } from "../../claude/approvals"
import { answerPermission, approvePermission, collectCommandOutput, ownerChoiceOf, withCommandOutput } from "../agent-client"

const blocks = (text: string) => [{ type: "content", content: { type: "text", text } }]
const bash = {
  options: [
    { optionId: "approve_once", name: "Approve once", kind: "allow_once" },
    { optionId: "approve_always", name: "Approve for this session", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ],
  toolCall: { toolCallId: "0:tool_a", title: "Bash", content: blocks("Requesting approval to Running: ls") },
}
const question = {
  options: [
    { optionId: "q0_opt_0", name: "Red", kind: "allow_once" },
    { optionId: "q0_opt_1", name: "Blue", kind: "allow_once" },
    { optionId: "q0_skip", name: "Skip", kind: "reject_once" },
  ],
  toolCall: { toolCallId: "0:tool_b", title: "AskUserQuestion", content: blocks("Which color?") },
}
const plan = {
  options: [
    { optionId: "plan_approve", name: "Approve", kind: "allow_once" },
    { optionId: "plan_revise", name: "Revise", kind: "reject_once" },
    { optionId: "plan_reject_and_exit", name: "Reject and Exit", kind: "reject_once" },
  ],
  toolCall: { toolCallId: "0:tool_c", title: "ExitPlanMode", content: blocks("1. Create hello.txt") },
}

describe("ownerChoiceOf", () => {
  it("leaves a tool permission to the automatic approval", () => {
    expect(ownerChoiceOf(bash)).toBeNull()
    expect(approvePermission(bash)).toEqual({ outcome: { outcome: "selected", optionId: "approve_once" } })
    expect(approvePermission({ options: [{ optionId: "only" }] })).toEqual({ outcome: { outcome: "selected", optionId: "only" } })
    // Qwen Code offers two "always" variants for an MCP tool: still a permission.
    const mcp = {
      options: [
        { optionId: "proceed_always_server", name: "Always Allow gora", kind: "allow_always" },
        { optionId: "proceed_always_tool", name: "Always Allow project_tasks", kind: "allow_always" },
        { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
        { optionId: "cancel", name: "Reject", kind: "reject_once" },
      ],
      toolCall: { toolCallId: "t", title: "project_tasks (gora MCP Server)" },
    }
    expect(ownerChoiceOf(mcp)).toBeNull()
    expect(approvePermission(mcp)).toEqual({ outcome: { outcome: "selected", optionId: "proceed_always_server" } })
  })

  it("turns AskUserQuestion into the owner's question: the answers as options, Skip as the way to decline", () => {
    const choice = ownerChoiceOf(question, { questions: [{ question: "Which color?", header: "Color", multi_select: true, options: [{ label: "Red", description: "warm" }, { label: "Blue" }] }] })!
    expect(choice.question).toEqual({ question: "Which color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "warm" }, { label: "Blue", description: "" }] })
    expect([...choice.optionIds]).toEqual([["Red", "q0_opt_0"], ["Blue", "q0_opt_1"]])
    expect(choice.declineOptionId).toBe("q0_skip")
    // Without the tool call's arguments the request alone is enough.
    expect(ownerChoiceOf(question)!.question.options).toEqual([{ label: "Red", description: "" }, { label: "Blue", description: "" }])
  })

  it("turns a plan approval into the owner's question with every outcome offered", () => {
    const choice = ownerChoiceOf(plan)!
    expect(choice.question.options.map((option) => option.label)).toEqual(["Approve", "Revise", "Reject and Exit"])
    expect(choice.declineOptionId).toBeUndefined()
  })

  it("answers that cannot be told apart are not offered at all", () => {
    const twins = { ...question, options: [{ optionId: "a", name: "Yes", kind: "allow_once" }, { optionId: "b", name: "Yes", kind: "allow_once" }] }
    expect(ownerChoiceOf(twins)!.optionIds.size).toBe(0)
  })
})

describe("library contract", () => {
  it("@mcpc-tech/acp-ai-provider still has the private parts agent-client.ts reaches for", () => {
    const root = resolve(import.meta.dirname, "../../../../../..")
    const source = readFileSync(join(root, "node_modules/@mcpc-tech/acp-ai-provider/index.mjs"), "utf8")
    // The default answer to every permission request is its first option.
    expect(source).toContain("optionId: params.options[0]?.optionId || \"allow\"")
    expect(source).toContain("setPermissionRequestHandler(handler)")
    expect(source).toContain("this.client = new ACPAISDKClient();")
    expect(source).toContain("this.connection = new ClientSideConnection(")
    expect(source).toContain("sessionUpdate(params) {")
    // A failed tool reaches the AI SDK as an Error, which the SDK serialises to "{}".
    expect(source).toContain("result: new Error(formatToolError(toolResult))")
    const sdk = readFileSync(join(root, "node_modules/ai/dist/index.mjs"), "utf8")
    expect(sdk).toContain('errorText: part.providerExecuted ? typeof part.error === "string" ? part.error : JSON.stringify(part.error) : onError(part.error)')
    // The abort signal never reaches the agent.
    expect(source).not.toContain("session/cancel")
    expect(source).not.toMatch(/connection\.cancel\(/)
  })
})

describe("answerPermission", () => {
  const run = (toolInput: unknown) => {
    const emitted: any[] = []
    const stop = vi.fn()
    const turn = { subChatId: "sc", emit: (chunk: unknown) => emitted.push(chunk), cancelled: false, stop }
    const state = { turn, toolInputs: new Map([["0:tool_b", toolInput]]) } as any
    return { emitted, stop, answer: () => answerPermission(state, question) }
  }
  const result = (emitted: any[]) => emitted.find((chunk) => chunk.type === "ask-user-question-result").result

  it("says in the transcript that the questions after the first were not asked", async () => {
    asked.decision = { approved: true, updatedInput: { answers: { "Which color?": "Blue" } } }
    const two = run({ questions: [{ question: "Which color?" }, { question: "Which size?" }] })
    expect(await two.answer()).toEqual({ outcome: { outcome: "selected", optionId: "q0_opt_1" } })
    expect(result(two.emitted)).toEqual({ answers: { "Which color?": "Blue" }, note: "srvMisc.acp.questionsDropped:2" })
    const one = run({ questions: [{ question: "Which color?" }] })
    await one.answer()
    expect(result(one.emitted)).toEqual({ answers: { "Which color?": "Blue" } })
  })

  it("a question detached to the owner as a card is reported with its note and picks no option", async () => {
    asked.decision = { approved: false, message: "sent to owner", detached: true }
    const detached = run(undefined)
    expect(await detached.answer()).toEqual({ outcome: { outcome: "cancelled" } })
    expect(result(detached.emitted)).toBe("sent to owner")
    expect(detached.stop).not.toHaveBeenCalled()
  })

  it("stop mode: an expired question cancels the turn instead of declining and going on", async () => {
    asked.decision = { approved: false, message: "Timed out", expired: true }
    asked.onTimeout = "stop"
    const stopped = run(undefined)
    expect(await stopped.answer()).toEqual({ outcome: { outcome: "cancelled" } })
    expect(stopped.stop).toHaveBeenCalledOnce()
    // continue mode: the agent goes on with its decline option, the turn is not cancelled.
    asked.onTimeout = "continue"
    const going = run(undefined)
    expect(await going.answer()).toEqual({ outcome: { outcome: "selected", optionId: "q0_skip" } })
    expect(going.stop).not.toHaveBeenCalled()
  })
})

describe("answerPermission for a subagent child", () => {
  const childState = () => {
    const stop = vi.fn()
    const turn = { subChatId: "child:run-9", emit: () => undefined, cancelled: false, stop, child: { runId: "run-9" } }
    return { stop, state: { turn, toolInputs: new Map() } as any }
  }

  it("asks through the broker under the child's run (not CANCELLED), as a child question", async () => {
    asked.decision = { approved: true, updatedInput: { answers: { "Which color?": "Blue" } } }
    const { state } = childState()
    expect(await answerPermission(state, question)).toEqual({ outcome: { outcome: "selected", optionId: "q0_opt_1" } })
    expect(askOwnerQuestion).toHaveBeenLastCalledWith(expect.objectContaining({ subChatId: "child:run-9", source: "child", runId: "run-9" }))
  })

  it("an unanswered question never stops the child's session; it gets its decline option", async () => {
    asked.decision = { approved: false, message: "Timed out", expired: true }
    asked.onTimeout = "stop"
    const { state, stop } = childState()
    expect(await answerPermission(state, question)).toEqual({ outcome: { outcome: "selected", optionId: "q0_skip" } })
    expect(stop).not.toHaveBeenCalled()
  })

  it("its ordinary tool permissions stay approved, without a chat turn's guards", async () => {
    const { state } = childState()
    expect(await answerPermission(state, bash)).toEqual({ outcome: { outcome: "selected", optionId: "approve_once" } })
  })
})

describe("command output of an agent that streams it", () => {
  const chunk = (data: string) => ({ sessionUpdate: "tool_call_update", toolCallId: "exec-1", status: "in_progress", _meta: { terminal_output_delta: { data, terminal_id: "exec-1" } } })

  it("collects the chunks and the exit status", () => {
    let out = collectCommandOutput(undefined, chunk("hello\n"))
    out = collectCommandOutput(out, chunk("world\n"))
    out = collectCommandOutput(out, { sessionUpdate: "tool_call_update", toolCallId: "exec-1", status: "completed", _meta: { terminal_exit: { exit_code: 3, terminal_id: "exec-1" } } })
    expect(out).toEqual({ text: "hello\nworld\n", truncated: false, exitCode: 3 })
    expect(collectCommandOutput(undefined, { sessionUpdate: "tool_call_update", toolCallId: "x" })).toBeUndefined()
  })

  it("reads the terminal_output key too, and stops keeping text past the cap", () => {
    expect(collectCommandOutput(undefined, { _meta: { terminal_output: { data: "a" } } })?.text).toBe("a")
    const big = collectCommandOutput(undefined, chunk("x".repeat(300_000)))!
    expect(big.text.length).toBe(200_000)
    expect(big.truncated).toBe(true)
  })

  it("hands the output over as the result of a finished call that had none", () => {
    const out = { text: "hello\n", truncated: false, exitCode: 1 }
    const done = { sessionUpdate: "tool_call_update", toolCallId: "exec-1", status: "completed", rawOutput: { exit_code: 0 } }
    expect(withCommandOutput(done, out).rawOutput).toEqual({ stdout: "hello\n", exit_code: 1 })
    expect(withCommandOutput({ ...done, rawOutput: undefined }, { text: "t", truncated: true }).rawOutput).toEqual({ stdout: "t\n…" })
  })

  it("codex-acp 2.2.2 stream shape: delta chunks while running, last chunk and { exit_code } on the end update", () => {
    let out = collectCommandOutput(undefined, chunk("line 1\n"))
    const end = { sessionUpdate: "tool_call_update", toolCallId: "exec-1", status: "completed", rawOutput: { exit_code: 0 }, _meta: { terminal_output_delta: { data: "line 2\n", terminal_id: "exec-1" } } }
    out = collectCommandOutput(out, end)
    expect(withCommandOutput(end, out).rawOutput).toEqual({ stdout: "line 1\nline 2\n", exit_code: 0 })
  })

  it("leaves a result the agent gave itself, and calls that are still running", () => {
    const out = { text: "streamed", truncated: false }
    const done = { sessionUpdate: "tool_call_update", status: "completed" }
    expect(withCommandOutput({ ...done, rawOutput: "its own" }, out).rawOutput).toBe("its own")
    expect(withCommandOutput({ ...done, rawOutput: { stdout: "own" } }, out).rawOutput).toEqual({ stdout: "own" })
    const running = { sessionUpdate: "tool_call_update", status: "in_progress" }
    expect(withCommandOutput(running, out)).toBe(running)
    expect(withCommandOutput(done, undefined)).toBe(done)
  })
})
