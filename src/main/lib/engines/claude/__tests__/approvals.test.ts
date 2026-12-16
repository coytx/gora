/**
 * Plan mode in canUseTool. Regression: the ExitPlanMode refusal was a shouted «DONT IMPLEMENT… FINISH CURRENT
 * MESSAGE», and the model answered it with a second, defensive message in every plan turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ASK_USER_CONTINUE_MESSAGE, ASK_USER_STOP_MESSAGE, type AskUserWait } from "../../../runs/ask-user-wait"
import { clearPendingApprovals, createCanUseTool, EXIT_PLAN_MODE_DENIAL, hasPendingQuestion, MAIN_ASK_NOTE, OWNER_WROTE_NOTE, releasePendingQuestions, respondToolApproval, setQuestionHooks, type QuestionHooks } from "../approvals"

function planModeCanUseTool() {
  return createCanUseTool({ mode: "plan", subChatId: "sub", emit: () => undefined, parts: [] })
}

describe("plan mode tool permissions", () => {
  it("refuses ExitPlanMode calmly and asks the model to end the turn without restating the plan", async () => {
    const result = await planModeCanUseTool()("ExitPlanMode", {}, { toolUseID: "t1" })
    expect(result).toEqual({ behavior: "deny", message: EXIT_PLAN_MODE_DENIAL })
    expect(EXIT_PLAN_MODE_DENIAL).not.toMatch(/IMPORTANT|DONT|AS SOON AS POSSIBLE/)
    expect(EXIT_PLAN_MODE_DENIAL).toMatch(/do not repeat/i)
    expect(EXIT_PLAN_MODE_DENIAL).toMatch(/nothing was run/i)
  })

  it("still lets plan mode edit only markdown files", async () => {
    const canUseTool = planModeCanUseTool()
    expect(await canUseTool("Edit", { file_path: "/x/plans/p.md" }, { toolUseID: "t2" })).toMatchObject({ behavior: "allow" })
    expect(await canUseTool("Write", { file_path: "/x/src/a.ts" }, { toolUseID: "t3" })).toMatchObject({ behavior: "deny" })
    expect(await canUseTool("Bash", { command: "ls" }, { toolUseID: "t4" })).toMatchObject({ behavior: "deny" })
  })
})

/**
 * The wait for the owner's answer (Settings → Preferences). Regression: the wait was a hard-coded 60 s,
 * after which the model got "Timed out" and decided alone (it stopped the owner's preview and changed
 * the database mode an hour before his answer arrived).
 */
describe("AskUserQuestion waits as long as the owner chose", () => {
  const HOUR = 60 * 60_000
  const questions = [{ question: "Merge T11?", header: "Merge", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiSelect: false }]
  const ask = (wait: AskUserWait, toolUseID: string) => {
    const chunks: any[] = []
    const parts: any[] = [{ type: "tool-AskUserQuestion", toolCallId: toolUseID, input: { questions }, state: "call" }]
    const stopTurn = vi.fn()
    const canUseTool = createCanUseTool({ mode: "agent", subChatId: "sub", emit: (chunk) => { chunks.push(chunk) }, parts, askUserWait: () => wait, stopTurn })
    return { chunks, parts, stopTurn, result: canUseTool("AskUserQuestion", { questions }, { toolUseID }) }
  }

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it("is still waiting after an hour and takes the owner's answer then", async () => {
    const { chunks, parts, result } = ask({ mode: "stop-6h", timeoutMs: 6 * HOUR, onTimeout: "stop" }, "q1")
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(chunks.map((chunk) => chunk.type)).toEqual(["ask-user-question"])
    expect(respondToolApproval({ toolUseId: "q1", approved: true, updatedInput: { questions, answers: { "Merge T11?": "No" } } })).toBe(true)
    expect(await result).toEqual({ behavior: "allow", updatedInput: { questions, answers: { "Merge T11?": "No" } } })
    expect(parts[0]).toMatchObject({ state: "result", result: { answers: { "Merge T11?": "No" } } })
  })

  it("takes an answer while the turn is still running, once; later or unknown answers report ok:false", async () => {
    const { result } = ask({ mode: "unlimited", timeoutMs: null, onTimeout: "stop" }, "q-live")
    expect(respondToolApproval({ toolUseId: "q-live", approved: true, updatedInput: { questions, answers: { "Merge T11?": "Other: позже" } } })).toBe(true)
    expect(await result).toMatchObject({ behavior: "allow", updatedInput: { answers: { "Merge T11?": "Other: позже" } } })
    expect(respondToolApproval({ toolUseId: "q-live", approved: true })).toBe(false)
    expect(respondToolApproval({ toolUseId: "never-asked", approved: true })).toBe(false)
  })

  it("stop: out of time, the turn ends and the question stays answerable", async () => {
    const { chunks, parts, stopTurn, result } = ask({ mode: "stop-6h", timeoutMs: 6 * HOUR, onTimeout: "stop" }, "q2")
    await vi.advanceTimersByTimeAsync(6 * HOUR)
    expect(await result).toEqual({ behavior: "deny", message: ASK_USER_STOP_MESSAGE, interrupt: true })
    expect(stopTurn).toHaveBeenCalledTimes(1)
    // The renderer keeps the question on screen as expired and sends its answer as a new message.
    expect(chunks.map((chunk) => chunk.type)).toEqual(["ask-user-question", "ask-user-question-timeout", "ask-user-question-result"])
    expect(parts[0]).toMatchObject({ state: "result", result: "Timed out" })
    expect(respondToolApproval({ toolUseId: "q2", approved: true })).toBe(false)
  })

  it("continue: out of time, the model is told to take the safest reversible default and say what it assumed", async () => {
    const { stopTurn, result } = ask({ mode: "continue-6h", timeoutMs: 6 * HOUR, onTimeout: "continue" }, "q3")
    await vi.advanceTimersByTimeAsync(6 * HOUR)
    expect(await result).toEqual({ behavior: "deny", message: ASK_USER_CONTINUE_MESSAGE })
    expect(stopTurn).not.toHaveBeenCalled()
    expect(ASK_USER_CONTINUE_MESSAGE).toMatch(/has not answered/i)
    expect(ASK_USER_CONTINUE_MESSAGE).toMatch(/disruptive or irreversible/i)
    expect(ASK_USER_CONTINUE_MESSAGE).toMatch(/safest reversible default/i)
    expect(ASK_USER_CONTINUE_MESSAGE).toMatch(/what you assumed/i)
  })

  it("no limit: the question never expires by itself", async () => {
    const { chunks, result } = ask({ mode: "unlimited", timeoutMs: null, onTimeout: "stop" }, "q4")
    await vi.advanceTimersByTimeAsync(30 * 24 * HOUR)
    expect(chunks.map((chunk) => chunk.type)).toEqual(["ask-user-question"])
    clearPendingApprovals("Session ended.", "sub")
    expect(await result).toEqual({ behavior: "deny", message: "Session ended." })
  })

  it("the wait comes from the stored setting, six hours and stop when nothing is stored", async () => {
    // No profile database in this test: the helper falls back to the default mode.
    const chunks: any[] = []
    const canUseTool = createCanUseTool({ mode: "agent", subChatId: "sub", emit: (chunk) => { chunks.push(chunk) }, parts: [] })
    const result = canUseTool("AskUserQuestion", { questions }, { toolUseID: "q5" })
    await vi.advanceTimersByTimeAsync(6 * HOUR - 1)
    expect(chunks.map((chunk) => chunk.type)).toEqual(["ask-user-question"])
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ behavior: "deny", interrupt: true })
  })
})

describe("plan mode and the Blender MCP", () => {
  it("lets only the read-only Blender tools through, since the rest writes into the project or runs Python", async () => {
    const canUseTool = planModeCanUseTool()
    for (const tool of ["scene_info", "list_outputs"]) expect(await canUseTool(`mcp__blender__${tool}`, {}, { toolUseID: "b1" })).toMatchObject({ behavior: "allow" })
    expect(await canUseTool("mcp__blender__render_job", { action: "status", job_id: "x" }, { toolUseID: "b2" })).toMatchObject({ behavior: "allow" })
    expect(await canUseTool("mcp__blender__render_job", {}, { toolUseID: "b3" })).toMatchObject({ behavior: "allow" })
    for (const tool of ["run_python", "export_model", "render_final", "render_preview", "create_primitive", "import_model", "reset_scene", "delete_objects", "clean_outputs", "set_material", "add_light", "set_camera", "frame_selected"]) {
      expect(await canUseTool(`mcp__blender__${tool}`, { code: "x" }, { toolUseID: "b4" })).toMatchObject({ behavior: "deny" })
    }
    expect(await canUseTool("mcp__blender__render_job", { action: "cancel", job_id: "x" }, { toolUseID: "b5" })).toMatchObject({ behavior: "deny" })
  })

  it("does not restrict them in agent mode", async () => {
    const canUseTool = createCanUseTool({ mode: "agent", subChatId: "sub", emit: () => undefined, parts: [] })
    expect(await canUseTool("mcp__blender__run_python", { code: "x" }, { toolUseID: "b6" })).toMatchObject({ behavior: "allow" })
  })
})

/**
 * Observed in real use: default_answer was NULL in every stored question (the engine never passed the agent's declared default),
 * and a task parked 6 h in the tool behind an owner who was asleep.
 */
describe("the agent's declared default", () => {
  const MIN = 60_000
  const recommended = [{ question: "Patch the last-migration test? Default if no answer: patch it minimally.", header: "Scope", options: [{ label: "Patch it (Recommended)", description: "" }, { label: "Stop", description: "" }], multiSelect: false }]
  const hooks = (over: Partial<QuestionHooks> = {}) => {
    const opened: any[] = []
    const closed: any[] = []
    setQuestionHooks({ opened: (question) => { opened.push(question); return true }, closed: (question) => { closed.push(question) }, ...over })
    return { opened, closed }
  }
  const ask = (input: Record<string, unknown>, wait: AskUserWait, toolUseID: string) => {
    const chunks: any[] = []
    const parts: any[] = [{ type: "tool-AskUserQuestion", toolCallId: toolUseID, input, state: "call" }]
    const stopTurn = vi.fn()
    const canUseTool = createCanUseTool({ mode: "agent", subChatId: "sub", emit: (chunk) => { chunks.push(chunk) }, parts, askUserWait: () => wait, stopTurn })
    return { chunks, stopTurn, result: canUseTool("AskUserQuestion", input, { toolUseID }) }
  }

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers(); setQuestionHooks(null); clearPendingApprovals("test") })

  it("passes the Recommended option and the «Default if no answer» text to the broker as declared.default", async () => {
    const { opened } = hooks()
    const first = ask({ questions: recommended }, { mode: "unlimited", timeoutMs: null, onTimeout: "stop" }, "d1")
    expect(opened[0].declared).toEqual({ default: "Patch it (Recommended)" })
    const text = ask({ questions: [{ question: "Which port? Default if no answer: 3001", header: "Port" }] }, { mode: "unlimited", timeoutMs: null, onTimeout: "stop" }, "d2")
    expect(opened[1].declared).toEqual({ default: "3001" })
    clearPendingApprovals("cleanup")
    await Promise.all([first.result, text.result])
  })

  it("an explicit default field wins over what the text says", async () => {
    const { opened } = hooks()
    const asked = ask({ questions: recommended, default: "Stop" }, { mode: "unlimited", timeoutMs: null, onTimeout: "stop" }, "d3")
    expect(opened[0].declared).toEqual({ default: "Stop" })
    clearPendingApprovals("cleanup")
    await asked.result
  })

  it("a question with no default declares none", async () => {
    const { opened } = hooks()
    const asked = ask({ questions: [{ question: "Which runner?", header: "Q", options: [] }] }, { mode: "unlimited", timeoutMs: null, onTimeout: "stop" }, "d4")
    expect(opened[0].declared).toEqual({ default: null })
    clearPendingApprovals("cleanup")
    await asked.result
  })

  it("out of time with a safe default, the tool goes on with it instead of stopping the turn", async () => {
    const { closed } = hooks({ defaultAllowed: () => true })
    const { chunks, stopTurn, result } = ask({ questions: recommended }, { mode: "stop-6h", timeoutMs: 6 * 60 * MIN, onTimeout: "stop" }, "d5")
    await vi.advanceTimersByTimeAsync(31 * MIN)
    const outcome = await result
    expect(outcome).toMatchObject({ behavior: "deny" })
    expect((outcome as { message: string }).message).toMatch(/proceed with your own default: Patch it \(Recommended\)/)
    expect((outcome as { message: string }).message).toMatch(/Record this assumption/)
    expect(outcome).not.toHaveProperty("interrupt")
    expect(stopTurn).not.toHaveBeenCalled()
    expect(chunks.some((chunk) => chunk.type === "ask-user-question-timeout")).toBe(false)
    expect(closed).toEqual([expect.objectContaining({ toolUseId: "d5", outcome: "expired-continue" })])
  })

  it("out of time and the broker says the default must not be applied (a hard rule, the owner's policy), the turn stops as before", async () => {
    hooks({ defaultAllowed: () => false })
    const { stopTurn, result } = ask({ questions: recommended }, { mode: "stop-6h", timeoutMs: 6 * 60 * MIN, onTimeout: "stop" }, "d6")
    await vi.advanceTimersByTimeAsync(31 * MIN)
    expect(await result).toEqual({ behavior: "deny", message: ASK_USER_STOP_MESSAGE, interrupt: true })
    expect(stopTurn).toHaveBeenCalledTimes(1)
  })

  it("a question the broker took holds the tool 30 minutes at most, not the six hours of the setting", async () => {
    const { closed } = hooks()
    const { stopTurn, result } = ask({ questions: [{ question: "Which runner?", header: "Q", options: [] }] }, { mode: "stop-6h", timeoutMs: 6 * 60 * MIN, onTimeout: "stop" }, "d7")
    await vi.advanceTimersByTimeAsync(29 * MIN)
    expect(closed).toEqual([])
    await vi.advanceTimersByTimeAsync(2 * MIN)
    expect(await result).toEqual({ behavior: "deny", message: ASK_USER_STOP_MESSAGE, interrupt: true })
    expect(stopTurn).toHaveBeenCalledTimes(1)
    expect(closed).toEqual([expect.objectContaining({ toolUseId: "d7", outcome: "expired-stop" })])
  })

  it("without a broker the default is still read against the hard rules: a risky one is never applied", async () => {
    setQuestionHooks(null)
    const risky = ask({ questions: [{ question: "Reset the table? Default if no answer: overwrite the existing data", header: "Q", options: [] }] }, { mode: "stop-6h", timeoutMs: 60 * MIN, onTimeout: "stop" }, "d8")
    await vi.advanceTimersByTimeAsync(61 * MIN)
    expect(await risky.result).toEqual({ behavior: "deny", message: ASK_USER_STOP_MESSAGE, interrupt: true })
    const safe = ask({ questions: [{ question: "Keep the old file? Default if no answer: keep it", header: "Q", options: [] }] }, { mode: "stop-6h", timeoutMs: 60 * MIN, onTimeout: "stop" }, "d9")
    await vi.advanceTimersByTimeAsync(61 * MIN)
    expect(await safe.result).toMatchObject({ behavior: "deny", message: expect.stringContaining("proceed with your own default: keep it") })
  })
})

/**
 * 2026-12-11: the main agent's AskUserQuestion held its turn for 80+ minutes, the owner never saw the question (it was not
 * stored), his messages queued behind the wait, and `send --force` did not end it.
 */
describe("a question on the main chat and a wait that must end", () => {
  const questions = [{ question: "Round up or down?", header: "Q", options: [{ label: "Up", description: "" }, { label: "Down", description: "" }], multiSelect: false }]
  const unlimited: AskUserWait = { mode: "unlimited", timeoutMs: null, onTimeout: "stop" }
  const make = (extra: Record<string, unknown> = {}) => {
    const chunks: any[] = []
    const parts: any[] = [{ type: "tool-AskUserQuestion", toolCallId: "m1", input: { questions }, state: "call" }]
    const stopTurn = vi.fn()
    const canUseTool = createCanUseTool({ mode: "agent", subChatId: "main-sub", emit: (chunk) => { chunks.push(chunk) }, parts, askUserWait: () => unlimited, stopTurn, ...extra })
    return { chunks, parts, stopTurn, canUseTool }
  }
  afterEach(() => { setQuestionHooks(null); clearPendingApprovals("test") })

  it("a question the broker took for the main agent is answered at once with a note and does not hold or stop the turn", async () => {
    const mainAsk = vi.fn(() => true)
    setQuestionHooks({ opened: () => false, mainAsk, closed: () => undefined })
    const { chunks, parts, stopTurn, canUseTool } = make()
    const result = await canUseTool("AskUserQuestion", { questions }, { toolUseID: "m1" })
    expect(result).toEqual({ behavior: "deny", message: MAIN_ASK_NOTE })
    expect(mainAsk).toHaveBeenCalledWith(expect.objectContaining({ subChatId: "main-sub", toolUseId: "m1", source: "ask_user" }))
    expect(stopTurn).not.toHaveBeenCalled()
    expect(hasPendingQuestion("main-sub")).toBe(false)
    // No native dialog (routed), and the tool card shows the note.
    expect(chunks[0]).toMatchObject({ type: "ask-user-question", routed: true })
    expect(chunks.at(-1)).toMatchObject({ type: "ask-user-question-result", result: MAIN_ASK_NOTE })
    expect(parts[0]).toMatchObject({ state: "result", result: MAIN_ASK_NOTE })
  })

  it("the run being cancelled or replaced ends the wait at once (send --force)", async () => {
    const run = new AbortController()
    const { canUseTool, stopTurn } = make({ signal: run.signal })
    const pending = canUseTool("AskUserQuestion", { questions }, { toolUseID: "m2", signal: new AbortController().signal })
    expect(hasPendingQuestion("main-sub")).toBe(true)
    run.abort()
    expect(await pending).toEqual({ behavior: "deny", message: "Turn cancelled" })
    expect(hasPendingQuestion("main-sub")).toBe(false)
    expect(stopTurn).not.toHaveBeenCalled()
    expect(respondToolApproval({ toolUseId: "m2", approved: true })).toBe(false)
  })

  it("a new owner message ends the wait: the turn stops, the question stays open for a later answer", async () => {
    const closed: any[] = []
    setQuestionHooks({ opened: () => false, closed: (question) => { closed.push(question) } })
    const { canUseTool, stopTurn } = make()
    const pending = canUseTool("AskUserQuestion", { questions }, { toolUseID: "m3" })
    expect(releasePendingQuestions("other-sub")).toBe(0)
    expect(releasePendingQuestions("main-sub")).toBe(1)
    expect(await pending).toEqual({ behavior: "deny", message: ASK_USER_STOP_MESSAGE, interrupt: true })
    expect(stopTurn).toHaveBeenCalledTimes(1)
    expect(closed).toEqual([expect.objectContaining({ toolUseId: "m3", outcome: "expired-stop" })])
    expect(OWNER_WROTE_NOTE).toMatch(/new message/)
    expect(releasePendingQuestions("main-sub")).toBe(0)
  })
})
