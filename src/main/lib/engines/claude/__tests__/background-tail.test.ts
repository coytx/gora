/**
 * A Claude turn ends at the SDK result even when the CLI stays alive for a background job.
 *
 * Regression (Nov 8): a turn started a `run_in_background` shell and answered; the SDK stream stayed
 * open for as long as the shell lived, so the run stayed "running" for an hour, three task updates
 * waited behind it, and the 60-minute watchdog then failed it. The recorded events of such runs show
 * the CLI starting turns of its own in that stream (a second `init`, a second `result`) whenever a
 * background task ends — turns in which in-process MCP tools no longer answer.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { createTransformer } from "../../../claude/transform"
import type { UIMessageChunk } from "../../../claude/types"
import {
  awaitClaudeTailWake,
  backgroundFollowUpPrompt,
  STOPPED_AFTER_WAIT_SUMMARY,
  hasLiveClaudeTail,
  STOPPED_WITH_SESSION_SUMMARY,
  stopClaudeTails,
  watchClaudeTail,
  type BackgroundTaskNotice,
} from "../background-tail"
import { createClaudeAccumulator, streamClaudeTurn, type ClaudeStreamInput } from "../stream"

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }

/** The SDK query as a stream the test feeds: it stays open until `end()` or `fail()`. */
function sdkStream() {
  const queued: Array<IteratorResult<any> | Error> = []
  let waiter: { resolve(step: IteratorResult<any>): void; reject(error: Error): void } | null = null
  const deliver = (item: IteratorResult<any> | Error) => {
    if (!waiter) return void queued.push(item)
    const { resolve, reject } = waiter
    waiter = null
    if (item instanceof Error) reject(item)
    else resolve(item)
  }
  const stream = {
    /** The consumer closed the query (the SDK then ends the CLI process). */
    closed: false,
    push: (...messages: any[]) => { for (const value of messages) deliver({ done: false, value }) },
    end: () => deliver({ done: true, value: undefined }),
    fail: (message: string) => deliver(new Error(message)),
    stopTask: vi.fn(async () => {}),
    next: (): Promise<IteratorResult<any>> => {
      const item = queued.shift()
      if (item instanceof Error) return Promise.reject(item)
      if (item) return Promise.resolve(item)
      if (stream.closed) return Promise.resolve({ done: true, value: undefined })
      return new Promise((resolve, reject) => { waiter = { resolve, reject } })
    },
    return: async (): Promise<IteratorResult<any>> => {
      stream.closed = true
      deliver({ done: true, value: undefined })
      return { done: true, value: undefined }
    },
    [Symbol.asyncIterator]: () => stream,
  }
  return stream
}

const init = { type: "system", subtype: "init", session_id: "session-1", model: "claude-test", tools: [], mcp_servers: [] }
const shellStarted = { type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "toolu_1", description: "Run the crawler", task_type: "local_bash" }
const answer = { type: "assistant", uuid: "assistant-1", message: { model: "claude-test", content: [{ type: "text", text: "The crawler is running in the background." }] } }
const result = { type: "result", subtype: "success", session_id: "session-1", usage: { input_tokens: 1, output_tokens: 1 } }
const shellFinished = { type: "system", subtype: "task_notification", task_id: "b1", status: "completed", output_file: "/tmp/b1.output", summary: 'Background command "Run the crawler" completed (exit code 0)' }

function turn(stream: ReturnType<typeof sdkStream>, overrides: Partial<ClaudeStreamInput> = {}) {
  const controller = new AbortController()
  const chunks: UIMessageChunk[] = []
  const state = createClaudeAccumulator()
  const input: ClaudeStreamInput = {
    query: (() => stream) as never,
    queryOptions: { prompt: "start the crawler", options: {} },
    transform: createTransformer({}),
    run: { runId: "run-1", subChatId: "sub", chatId: "chat", abortController: controller, signal: controller.signal, sink: { closed: false }, userMessage: null, isAuthoritative: () => true } as never,
    emit: (chunk) => { chunks.push(chunk); return true },
    state,
    input: { subChatId: "sub", chatId: "chat", cwd: "/tmp/project", mode: "agent" },
    historyEnabled: false,
    stderrLines: [],
    isApiKeyAuthMode: false,
    onSessionNotFound: () => {},
    log,
    ...overrides,
  }
  return { controller, chunks, state, done: streamClaudeTurn(input) }
}

/** Fails the test instead of hanging it when the turn does not end. */
const within = <T,>(promise: Promise<T>, label: string): Promise<T> =>
  Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label}: the turn did not end`)), 500))])

afterEach(() => { stopClaudeTails() })

describe("a Claude turn ends at the SDK result", () => {
  it("ends while its background shell is still running and leaves the CLI process alive", async () => {
    const stream = sdkStream()
    const { chunks, state, done } = turn(stream)
    stream.push(init, shellStarted, answer, result)
    const streamed = await within(done, "live background shell")
    if (streamed.kind !== "completed") throw new Error(`unexpected ${streamed.kind}`)
    expect(streamed.completedSuccessfully).toBe(true)
    expect(streamed.pendingFinishChunk).toMatchObject({ type: "finish" })
    // The answer is complete and ready to be saved.
    expect(state.parts.find((part) => part.type === "text")).toMatchObject({ text: "The crawler is running in the background." })
    expect(state.parts.find((part) => part.type === "tool-BackgroundTask")).toMatchObject({ state: "call", input: { taskId: "b1" } })
    expect(chunks.map((chunk) => chunk.type)).toContain("finish-step")
    // The process keeps running the shell: the stream is handed over, not closed.
    expect(stream.closed).toBe(false)
    expect([...streamed.tail!.liveTasks.keys()]).toEqual(["b1"])
  })

  it("waits for the CLI to exit when nothing runs in the background", async () => {
    const stream = sdkStream()
    const { done } = turn(stream)
    stream.push(init, answer, result)
    await tick()
    stream.end()
    const streamed = await within(done, "plain turn")
    expect(streamed).toMatchObject({ kind: "completed", completedSuccessfully: true, tail: null })
  })

  it("without a background task the stream is read to its end, as before", async () => {
    const stream = sdkStream()
    const { state, done } = turn(stream)
    const second = { type: "assistant", uuid: "assistant-2", message: { model: "claude-test", content: [{ type: "text", text: "A scheduled check: all good." }] } }
    stream.push(init, answer, result, init, second, result)
    await tick()
    stream.end()
    const streamed = await within(done, "self-paced turn")
    expect(streamed).toMatchObject({ kind: "completed", tail: null })
    expect(state.parts.filter((part) => part.type === "text").map((part) => part.text)).toEqual([
      "The crawler is running in the background.", "A scheduled check: all good.",
    ])
  })

  it("a task that already reported its end does not keep the process", async () => {
    const stream = sdkStream()
    const { state, done } = turn(stream)
    stream.push(init, shellStarted, shellFinished, answer, result)
    await tick()
    stream.end()
    const streamed = await within(done, "finished shell")
    expect(streamed).toMatchObject({ kind: "completed", tail: null })
    expect(state.parts.find((part) => part.type === "tool-BackgroundTask")).toMatchObject({ state: "result", output: { status: "completed" } })
  })

  it("a cancelled turn still closes the query", async () => {
    const stream = sdkStream()
    const { controller, done } = turn(stream)
    stream.push(init, shellStarted)
    await tick()
    controller.abort()
    stream.push(answer)
    const streamed = await within(done, "cancelled turn")
    expect(streamed).toMatchObject({ kind: "completed", tail: null })
    expect(stream.closed).toBe(true)
  })

  it("a follow-up turn opens with the background notices that caused it", async () => {
    const stream = sdkStream()
    const { chunks, state, done } = turn(stream, { preludeMessages: [shellFinished] })
    stream.push(init, answer, result)
    stream.end()
    await within(done, "follow-up turn")
    expect(chunks.slice(0, 4).map((chunk) => chunk.type)).toEqual(["start", "start-step", "tool-input-available", "tool-output-available"])
    expect(state.parts[0]).toMatchObject({ type: "tool-BackgroundTask", toolCallId: "bgtask-b1", state: "result", output: { status: "completed", outputFile: "/tmp/b1.output" } })
  })

  it("a process ended because nobody answered a question is the turn's normal end, not an error", async () => {
    const stream = sdkStream()
    let stopped = false
    const { chunks, done } = turn(stream, { turnStopped: () => stopped })
    stream.push(init, answer)
    await tick()
    stopped = true
    stream.fail("Claude Code process aborted by user")
    const streamed = await within(done, "stopped turn")
    expect(streamed).toMatchObject({ kind: "completed", completedSuccessfully: false, tail: null })
    expect(chunks.some((chunk) => chunk.type === "error")).toBe(false)
  })
})

describe("the tail of an ended turn", () => {
  const watch = async (stream: ReturnType<typeof sdkStream>, liveTasks = new Map([["b1", { description: "Run the crawler" }]]), extra: { holdMs?: number } = {}) => {
    const woke: BackgroundTaskNotice[][] = []
    const stop = vi.fn(() => stream.end())
    const done = watchClaudeTail({
      iterator: stream, pending: stream.next(), liveTasks, nestedTaskIds: new Set(), subChatId: "sub", sessionId: "session-1",
      stop, onWake: (notices) => { woke.push(notices) }, log, settleMs: 10, stopWaitMs: 50, ...extra,
    })
    await tick()
    return { woke, stop, done }
  }

  it("delivers the task's end and stops the process before the CLI can run a turn of its own", async () => {
    const stream = sdkStream()
    const { woke, stop, done } = await watch(stream)
    expect(hasLiveClaudeTail("sub", "session-1")).toBe(true)
    expect(hasLiveClaudeTail("sub", "another-session")).toBe(false)
    expect(stop).not.toHaveBeenCalled()
    stream.push(shellFinished, init)
    await done
    expect(stop).toHaveBeenCalledTimes(1)
    expect(woke).toEqual([[{
      taskId: "b1", status: "completed", summary: shellFinished.summary, outputFile: "/tmp/b1.output", description: "Run the crawler",
    }]])
    expect(hasLiveClaudeTail("sub", "session-1")).toBe(false)
  })

  it("delivers the notice even when the CLI's own turn has not shown yet", async () => {
    const stream = sdkStream()
    const { woke, stop, done } = await watch(stream)
    stream.push(shellFinished)
    await done
    expect(stop).toHaveBeenCalledTimes(1)
    expect(woke[0]).toMatchObject([{ taskId: "b1", status: "completed" }])
  })

  it("reports the tasks that were still running as stopped once the hold cap ran out", async () => {
    const stream = sdkStream()
    const live = new Map([["b1", { description: "Run the crawler" }], ["b2", { description: "Dev server" }]])
    const { woke, done } = await watch(stream, live, { holdMs: 40 })
    stream.push(shellFinished)
    await done
    expect(woke[0]).toEqual([
      expect.objectContaining({ taskId: "b1", status: "completed" }),
      { taskId: "b2", status: "stopped", summary: STOPPED_WITH_SESSION_SUMMARY, description: "Dev server" },
    ])
  })

  it("a turn the CLI starts by itself wakes the chat without a notice", async () => {
    const stream = sdkStream()
    const { woke, stop, done } = await watch(stream, new Map())
    stream.push(init)
    await done
    expect(stop).toHaveBeenCalledTimes(1)
    expect(woke).toEqual([[]])
  })

  it("says nothing when the process just exits", async () => {
    const stream = sdkStream()
    const { woke, stop, done } = await watch(stream)
    stream.end()
    await done
    expect(stop).not.toHaveBeenCalled()
    expect(woke).toEqual([])
    expect(hasLiveClaudeTail("sub", "session-1")).toBe(false)
  })

  it("runtime shutdown ends the process without starting a turn", async () => {
    const stream = sdkStream()
    const { woke, stop, done } = await watch(stream)
    expect(stopClaudeTails()).toBe(1)
    await done
    expect(stop).toHaveBeenCalledTimes(1)
    expect(woke).toEqual([])
  })

  it("the follow-up prompt names what ended, where its output is and what had to be stopped", () => {
    const prompt = backgroundFollowUpPrompt([
      { taskId: "b1", status: "completed", summary: "exit code 0", outputFile: "/tmp/b1.output", description: "Run the crawler" },
      { taskId: "b2", status: "stopped", summary: STOPPED_WITH_SESSION_SUMMARY, description: "Dev server" },
    ])
    expect(prompt).toMatch(/not a message from the owner/i)
    expect(prompt).toContain('Background task "Run the crawler" (b1) finished. exit code 0')
    expect(prompt).toContain("Output file: /tmp/b1.output")
    expect(prompt).toContain('Background task "Dev server" (b2) was still running and had to be stopped')
    expect(backgroundFollowUpPrompt([])).toMatch(/came due/)
  })
})

describe("a tail held for a bounded time", () => {
  it("gives up when the wait runs out: the process is stopped and the job it still ran comes back as stopped", async () => {
    const stream = sdkStream()
    const { done } = turn(stream)
    stream.push(init, shellStarted, answer, result)
    const streamed = await within(done, "live background shell")
    if (streamed.kind !== "completed" || !streamed.tail) throw new Error("no tail")
    const stop = vi.fn(() => { void stream.return() })
    const expired = vi.fn()
    const notices = await awaitClaudeTailWake({
      ...streamed.tail, subChatId: "sub", sessionId: "session-1", stop, log, maxWaitMs: 40, stopWaitMs: 50, onWaitExpired: expired,
    })
    expect(expired).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledOnce()
    expect(notices).toEqual([{ taskId: "b1", status: "stopped", summary: STOPPED_AFTER_WAIT_SUMMARY, description: "Run the crawler" }])
    expect(hasLiveClaudeTail("sub", "session-1")).toBe(false)
  })

  it("does not give up while the process reports in time", async () => {
    const stream = sdkStream()
    const { done } = turn(stream)
    stream.push(init, shellStarted, answer, result)
    const streamed = await within(done, "live background shell")
    if (streamed.kind !== "completed" || !streamed.tail) throw new Error("no tail")
    const expired = vi.fn()
    const woken = awaitClaudeTailWake({ ...streamed.tail, subChatId: "sub", sessionId: "session-1", stop: () => { void stream.return() }, log, maxWaitMs: 5_000, settleMs: 10, onWaitExpired: expired })
    stream.push(shellFinished)
    const notices = await within(woken, "the job's report")
    expect(expired).not.toHaveBeenCalled()
    expect(notices?.[0]).toMatchObject({ taskId: "b1", status: "completed" })
  })
})

describe("the duration of a step", () => {
  it("a tool result is stamped when it arrives, on the chunk and on the saved part", async () => {
    const stream = sdkStream()
    const { chunks, state, done } = turn(stream)
    const toolUse = { type: "assistant", uuid: "a-tool", message: { model: "claude-test", content: [{ type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "ls" } }] } }
    const toolResult = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bash", content: "a.ts" }] }, tool_use_result: { stdout: "a.ts", stderr: "" } }
    const failedUse = { type: "assistant", uuid: "a-tool2", message: { model: "claude-test", content: [{ type: "tool_use", id: "toolu_bad", name: "Bash", input: { command: "false" } }] } }
    const failedResult = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bad", is_error: true, content: "boom" }] } }
    stream.push(init, toolUse, toolResult, failedUse, failedResult, answer, result)
    await tick()
    stream.end()
    await within(done, "tool turn")
    const out = chunks.filter((chunk) => chunk.type === "tool-output-available" || chunk.type === "tool-output-error") as any[]
    expect(out).toHaveLength(2)
    for (const chunk of out) expect(chunk.providerMetadata.custom.endedAt).toBeGreaterThan(0)
    const [ok, bad] = state.parts.filter((part) => part.type === "tool-Bash")
    expect(ok).toMatchObject({ state: "result" })
    expect(ok.endedAt).toBeGreaterThanOrEqual(ok.startedAt)
    expect(bad).toMatchObject({ state: "output-error" })
    expect(bad.endedAt).toBeGreaterThanOrEqual(bad.startedAt)
  })
})

const stoppedBefore = { type: "system", subtype: "task_notification", task_id: "old1", status: "stopped", summary: "Background command \"sleep\" didn't finish before the previous session ended" }
const preambleResult = { type: "result", subtype: "success", session_id: "session-1", num_turns: 0, result: "", usage: { input_tokens: 0, output_tokens: 0 } }
const realResult = { ...result, num_turns: 1, result: "done" }

/** A fake `query` that records the prompt it was handed and lets the test read it by hand. */
function promptProbe(stream: ReturnType<typeof sdkStream>) {
  const calls: Array<{ prompt: AsyncIterable<any> }> = []
  const query = ((options: { prompt: AsyncIterable<any> }) => { calls.push(options); return stream }) as never
  const read = (call = 0) => {
    const iterator = calls[call].prompt[Symbol.asyncIterator]()
    const state = { settled: false }
    return { iterator, state, next: () => { const p = iterator.next(); void p.then(() => { state.settled = true }); return p } }
  }
  return { calls, query, read }
}

describe("a resumed session that opens with a preamble result", () => {
  it("keeps the prompt pending through the preamble result and releases it at the real one", async () => {
    const stream = sdkStream()
    const probe = promptProbe(stream)
    const { chunks, done } = turn(stream, { query: probe.query })
    let ended = false
    void done.then(() => { ended = true })
    await tick()
    const prompt = probe.read()
    expect(await prompt.next()).toMatchObject({ done: false, value: { type: "user", message: { role: "user", content: "start the crawler" }, parent_tool_use_id: null } })
    const second = prompt.next()

    stream.push(stoppedBefore, init, preambleResult, init)
    await tick()
    await tick()
    expect(prompt.state.settled).toBe(true) // the first message
    const secondSettled = vi.fn()
    void second.then(secondSettled)
    await tick()
    expect(secondSettled).not.toHaveBeenCalled()
    expect(ended).toBe(false)
    expect(chunks.some((chunk) => chunk.type === "finish-step")).toBe(false)

    stream.push(answer, realResult)
    const streamed = await within((async () => { await tick(); await tick(); stream.end(); return done })(), "real turn")
    expect(secondSettled).toHaveBeenCalledOnce()
    expect(await second).toMatchObject({ done: true })
    expect(streamed).toMatchObject({ kind: "completed", completedSuccessfully: true, tail: null })
    expect(chunks.some((chunk) => chunk.type === "finish-step")).toBe(true)
  })

  it("a stream that ends after only the preamble result still completes the turn", async () => {
    const stream = sdkStream()
    const probe = promptProbe(stream)
    const { state, done } = turn(stream, { query: probe.query, historyEnabled: true })
    stream.push(stoppedBefore, init, preambleResult)
    await tick()
    stream.end()
    const streamed = await within(done, "preamble-only stream")
    expect(streamed).toMatchObject({ kind: "completed", completedSuccessfully: true })
    expect(streamed.kind === "completed" && streamed.pendingFinishChunk).toMatchObject({ type: "finish" })
    expect(state.metadata.sessionId).toBe("session-1")
    // Whatever way the stream ended, the prompt is let go.
    const prompt = probe.read()
    await prompt.next()
    expect(await prompt.next()).toMatchObject({ done: true })
  })

  it("an empty turn that looks like a preamble ends once the prompt is released after the follow-up wait", async () => {
    const stream = sdkStream()
    // Like the CLI: the stream ends when the prompt it was given ends.
    const query = ((options: { prompt: AsyncIterable<any> }) => {
      void (async () => { for await (const _ of options.prompt) { /* the user message */ } stream.end() })()
      return stream
    }) as never
    const { chunks, done } = turn(stream, { query, preambleFollowUpMs: 30 })
    stream.push(init, preambleResult)
    const streamed = await within(done, "empty turn")
    expect(streamed).toMatchObject({ kind: "completed", completedSuccessfully: true, tail: null })
    expect(chunks.filter((chunk) => chunk.type === "finish-step")).toHaveLength(1)
  })

  it("a message after the held preamble result cancels the wait for good", async () => {
    const stream = sdkStream()
    const probe = promptProbe(stream)
    const { done } = turn(stream, { query: probe.query, preambleFollowUpMs: 30 })
    await tick()
    const prompt = probe.read()
    await prompt.next()
    const second = vi.fn()
    void prompt.next().then(second)
    stream.push(init, preambleResult, init)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(second).not.toHaveBeenCalled()
    stream.push(answer, realResult)
    await tick()
    stream.end()
    await within(done, "real turn")
  })

  it("every attempt replays the prompt, and the prompt is released when the stream throws", async () => {
    const stream = sdkStream()
    const probe = promptProbe(stream)
    const { done } = turn(stream, { query: probe.query })
    stream.fail("exited with code 1")
    await within(done, "failed stream")
    const prompt = probe.read()
    expect((await prompt.next()).value).toMatchObject({ type: "user" })
    expect(await prompt.next()).toMatchObject({ done: true })
  })

  it("an iterable prompt is buffered once and handed over whole", async () => {
    const stream = sdkStream()
    const probe = promptProbe(stream)
    async function* images() { yield { type: "user", message: { role: "user", content: [{ type: "text", text: "look" }] }, parent_tool_use_id: null } }
    const { done } = turn(stream, { query: probe.query, queryOptions: { prompt: images(), options: {} } })
    stream.push(init, answer, realResult)
    await tick()
    stream.end()
    await within(done, "image prompt")
    const prompt = probe.read()
    expect((await prompt.next()).value.message.content[0]).toMatchObject({ text: "look" })
    expect(await prompt.next()).toMatchObject({ done: true })
  })
})

describe("tasks of a subagent", () => {
  const nestedStarted = { type: "system", subtype: "task_started", task_id: "n1", tool_use_id: "toolu_n", description: "agent shell", task_type: "local_bash", owned_by_subagent: true }
  const nestedFinished = { type: "system", subtype: "task_notification", task_id: "n1", status: "completed", summary: "agent shell done" }

  it("make no BackgroundTask part and keep no tail when the result arrives", async () => {
    const stream = sdkStream()
    const { state, chunks, done } = turn(stream)
    stream.push(init, nestedStarted, { type: "system", subtype: "task_progress", task_id: "n1" }, answer, result)
    await tick()
    stream.end()
    const streamed = await within(done, "nested task")
    expect(streamed).toMatchObject({ kind: "completed", tail: null })
    expect(state.parts.some((part) => part.type === "tool-BackgroundTask")).toBe(false)
    expect(chunks.some((chunk) => (chunk as any).toolName === "BackgroundTask")).toBe(false)
  })

  it("a nested task's end is dropped too, while a main-loop task still counts", async () => {
    const stream = sdkStream()
    const { state, done } = turn(stream)
    stream.push(init, nestedStarted, shellStarted, nestedFinished, answer, result)
    const streamed = await within(done, "mixed tasks")
    if (streamed.kind !== "completed") throw new Error("unexpected")
    expect(state.parts.filter((part) => part.type === "tool-BackgroundTask").map((part) => part.input.taskId)).toEqual(["b1"])
    expect([...streamed.tail!.liveTasks.keys()]).toEqual(["b1"])
    expect([...streamed.tail!.nestedTaskIds]).toEqual(["n1"])
  })

  it("do not wake the tail, but a main-loop task's end does", async () => {
    const stream = sdkStream()
    const woke: BackgroundTaskNotice[][] = []
    const stop = vi.fn(() => stream.end())
    const done = watchClaudeTail({
      iterator: stream, pending: stream.next(), liveTasks: new Map([["b1", { description: "Run the crawler" }]]), nestedTaskIds: new Set(),
      subChatId: "sub", sessionId: "session-1", stop, onWake: (notices) => { woke.push(notices) }, log, settleMs: 10, stopWaitMs: 50,
    })
    stream.push({ ...nestedStarted, task_id: "n2" }, { ...nestedFinished, task_id: "n2" })
    await tick()
    await tick()
    expect(stop).not.toHaveBeenCalled()
    expect(woke).toEqual([])
    stream.push(shellFinished)
    await done
    expect(stop).toHaveBeenCalledOnce()
    expect(woke).toHaveLength(1)
    expect(woke[0]).toEqual([expect.objectContaining({ taskId: "b1", status: "completed" })])
  })
})

describe("the prompt (stdin) stays open while background work lives", () => {
  /** The SDK query that records whether the prompt it was given has ended (the SDK then closes the CLI stdin). */
  function promptWatchingQuery(stream: ReturnType<typeof sdkStream>) {
    const state = { ended: false }
    const query = ((args: { prompt: AsyncIterable<unknown> }) => {
      void (async () => { for await (const _ of args.prompt) { /* the SDK writes each message to stdin */ } state.ended = true })()
      return stream
    }) as never
    return { state, query }
  }

  it("keeps the prompt open after the result of a turn with a live background job, so a Workflow's agents get answers to their tool permissions", async () => {
    const stream = sdkStream()
    const { state: prompt, query } = promptWatchingQuery(stream)
    const { done } = turn(stream, { query })
    stream.push(init, shellStarted, answer, result)
    const streamed = await within(done, "live background shell")
    if (streamed.kind !== "completed" || !streamed.tail) throw new Error("expected a tail")
    await tick()
    expect(prompt.ended).toBe(false)
    // The tail letting go (the job ended) closes it.
    streamed.tail.release!()
    await tick()
    expect(prompt.ended).toBe(true)
  })

  it("closes the prompt at the result when nothing runs in the background", async () => {
    const stream = sdkStream()
    const { state: prompt, query } = promptWatchingQuery(stream)
    const { done } = turn(stream, { query })
    stream.push(init, answer, result)
    await tick()
    expect(prompt.ended).toBe(true)
    stream.end()
    await within(done, "plain turn")
  })

  it("the tail releases the prompt when its process ends", async () => {
    const stream = sdkStream()
    const release = vi.fn()
    const live = new Map([["b1", { description: "x" }]])
    const woke = awaitClaudeTailWake({
      iterator: stream, pending: stream.next(), liveTasks: live, nestedTaskIds: new Set(), release,
      subChatId: "sub-release", sessionId: "s", settleMs: 5, stopWaitMs: 5, stop: () => stream.end(), log,
    })
    stream.push(shellFinished)
    await within(woke, "tail wake")
    expect(release).toHaveBeenCalled()
  })
})

describe("other background jobs survive the first notice", () => {
  const second = { type: "system", subtype: "task_started", task_id: "b2", description: "Wait for regression", task_type: "local_bash" }
  const secondFinished = { type: "system", subtype: "task_notification", task_id: "b2", status: "completed", output_file: "/tmp/b2.output", summary: "Wait done" }
  const ownAnswer = { type: "assistant", uuid: "own-1", message: { model: "claude-test", content: [{ type: "text", text: "The first run is done; the rest still runs." }] } }

  function start(stream: ReturnType<typeof sdkStream>, extra: Record<string, unknown> = {}) {
    const live = new Map<string, { description?: string }>([["b1", { description: "Run the crawler" }], ["b2", { description: "Wait for regression" }]])
    const stop = vi.fn(() => { void stream.return() })
    const woke = awaitClaudeTailWake({
      iterator: stream, pending: stream.next(), liveTasks: live, nestedTaskIds: new Set(),
      subChatId: "sub-multi", sessionId: "s-multi", settleMs: 10, stopWaitMs: 20, stop, log, ...extra,
    })
    return { woke, stop, live }
  }

  it("does not stop the process while another job runs; wakes once with both notices", async () => {
    const stream = sdkStream()
    const { woke, stop } = start(stream)
    stream.push(shellFinished)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(stop).not.toHaveBeenCalled()
    stream.push(secondFinished)
    const notices = await within(woke, "both notices")
    expect(notices?.map((notice) => notice.taskId)).toEqual(["b1", "b2"])
    expect(notices?.every((notice) => notice.status === "completed")).toBe(true)
    expect(backgroundFollowUpPrompt(notices!)).not.toContain("had to be stopped")
  })

  it("reads the CLI's own turn to its result instead of stopping the process, and keeps what it said", async () => {
    const stream = sdkStream()
    const { woke, stop } = start(stream)
    stream.push(shellFinished, init, ownAnswer)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(stop).not.toHaveBeenCalled()
    stream.push(result, secondFinished)
    const notices = await within(woke, "wake after own turn")
    expect(notices?.map((notice) => notice.taskId)).toEqual(["b1", "b2"])
    expect(notices?.[0].cliReply).toContain("the rest still runs")
    expect(backgroundFollowUpPrompt(notices!)).toContain("the rest still runs")
  })

  it("stops as before when the CLI starts a turn with no other job running", async () => {
    const stream = sdkStream()
    const { woke, stop } = start(stream, { liveTasks: new Map([["b1", { description: "Run the crawler" }]]) })
    stream.push(shellFinished, init, ownAnswer)
    const notices = await within(woke, "wake on own turn")
    expect(stop).toHaveBeenCalledOnce()
    expect(notices?.map((notice) => notice.taskId)).toEqual(["b1"])
  })

  it("a subagent's task ending does not count as a job that keeps the others alive", async () => {
    const stream = sdkStream()
    const live = new Map([["b1", { description: "Run the crawler" }]])
    const woke = awaitClaudeTailWake({
      iterator: stream, pending: stream.next(), liveTasks: live, nestedTaskIds: new Set(["n1"]),
      subChatId: "sub-nested", sessionId: "s-n", settleMs: 10, stopWaitMs: 20, stop: () => { void stream.return() }, log,
    })
    stream.push({ type: "system", subtype: "task_notification", task_id: "n1", status: "completed", summary: "x" }, shellFinished)
    const notices = await within(woke, "nested ignored")
    expect(notices?.map((notice) => notice.taskId)).toEqual(["b1"])
  })

  it("the wait cap still ends the wait: the unfinished job comes back stopped next to the notice", async () => {
    const stream = sdkStream()
    const expired = vi.fn()
    const { woke, stop } = start(stream, { maxWaitMs: 60, onWaitExpired: expired })
    stream.push(shellFinished)
    const notices = await within(woke, "cap")
    expect(expired).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledOnce()
    expect(notices?.map((notice) => [notice.taskId, notice.status])).toEqual([["b1", "completed"], ["b2", "stopped"]])
    expect(notices?.[1].summary).toBe(STOPPED_AFTER_WAIT_SUMMARY)
  })

  it("the hold cap releases a notice held back for a job that never ends", async () => {
    const stream = sdkStream()
    const { woke, stop } = start(stream, { holdMs: 60 })
    stream.push(shellFinished)
    const notices = await within(woke, "hold cap")
    expect(stop).toHaveBeenCalledOnce()
    expect(notices?.map((notice) => notice.taskId)).toEqual(["b1", "b2"])
    expect(notices?.[1].summary).toBe(STOPPED_WITH_SESSION_SUMMARY)
  })

  it("a discarded tail still delivers nothing", async () => {
    const stream = sdkStream()
    const { woke } = start(stream)
    stream.push(shellFinished)
    await tick()
    stopClaudeTails()
    expect(await within(woke, "discarded")).toBeNull()
  })
})
