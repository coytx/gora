/** Run event fixtures shaped like the chunks the engines emit; deterministic. */
export interface FixtureEvent { runId: string; seq: number; type: string; payload: string; at: number }
export interface FixtureRun { id: string; status: string; provider: string; parent: string | null; events: FixtureEvent[] }

export function buildFixtures(): FixtureRun[] {
  let state = 7
  const rand = (n: number) => { state = (state * 48271) % 2147483647; return state % n }
  const words = ["файл", "read", "Сборка", "😀", "line\nbreak", "tab\t", "quote\"", "back\\slash", "nul\u0001", "sep\u2028", "\ud800", "%Tokens%", "é", "  ", "rm -rf"]
  const text = (n: number) => Array.from({ length: n }, () => words[rand(words.length)]).join(" ")
  const runs: FixtureRun[] = []
  const make = (id: string, provider: string, status: string, parent: string | null, build: (emit: (chunk: any) => void) => void) => {
    const events: FixtureEvent[] = []
    let at = 1_700_000_000_000 + runs.length * 100_000
    build((chunk) => {
      at += 1 + rand(400)
      events.push({ runId: id, seq: events.length + 1, type: chunk.type, payload: JSON.stringify(chunk), at })
    })
    runs.push({ id, status, provider, parent, events })
  }
  const inputs = [
    () => ({ file_path: `/w/src/${rand(100)}.ts` }),
    () => ({ command: `ls -la ${text(3)}\necho done`, description: "list" }),
    () => ({ pattern: "TODO", path: "/w" }),
    () => ({ url: "https://example.com/" + "a".repeat(rand(200)) }),
    () => ({ query: text(40) }),
    () => ({ prompt: text(20), description: "  " }),
    () => ({ command: ["bash", "-lc", "make test"] }),
    () => ({ command: { nested: [1, 2.5, 1e21, -0, null, true] }, file_path: 42, path: false }),
    () => ({ _acpTitle: "ls …/gora-messages" }),
    () => ({}),
    () => text(3),
  ]
  const turn = (emit: (chunk: any) => void, calls: number, dangling: number) => {
    emit({ type: "start", messageId: "msg-" + rand(1000), messageMetadata: { model: "sonnet" } })
    emit({ type: "start-step" })
    for (let i = 0; i < calls; i++) {
      const id = i % 9 === 4 ? "toolu_repeat" : `toolu_${i}_${rand(1000)}`
      emit({ type: "text-start", id: "t" + i })
      for (let d = 0; d < 1 + rand(3); d++) emit({ type: "text-delta", id: "t" + i, delta: text(1 + rand(12)) })
      emit({ type: "text-end", id: "t" + i })
      const acp = i % 7 === 3
      const toolName = acp ? "acp.acp_provider_agent_dynamic_tool" : ["Read", "Bash", "Grep", "WebFetch", "mcp__x__list_items", "Task"][rand(6)]!
      const input = acp
        ? { toolCallId: id, toolName: "Read File", args: { filePath: "/w/a.ts", title: text(2) } }
        : inputs[rand(inputs.length)]!()
      emit({ type: "tool-input-start", toolCallId: id, toolName })
      emit({ type: "tool-input-available", toolCallId: id, toolName, input })
      if (i % 11 === 5) emit({ type: "tool-input-available", toolCallId: id, toolName, input: { command: "again" } })
      if (i >= calls - dangling) continue
      const kind = rand(8)
      if (kind === 0) emit({ type: "tool-output-error", toolCallId: id, errorText: text(5) })
      else if (kind === 1) emit({ type: "tool-output-available", toolCallId: id, output: "x".repeat(i === 2 ? 210_000 : 2_000) })
      else if (kind === 2) emit({ type: "tool-output-available", toolCallId: id, output: { exit_code: rand(3), stderr: text(3), content: [{ type: "text", text: text(8) }] } })
      else emit({ type: "tool-output-available", toolCallId: id, output: text(1 + rand(60)) })
      if (i % 5 === 0) emit({ type: "message-metadata", messageMetadata: { inputTokens: rand(5000), outputTokens: rand(900), totalCostUsd: rand(1000) / 997 } })
    }
  }
  make("run-plain", "claude-code", "running", null, (emit) => { turn(emit, 24, 0); emit({ type: "finish" }) })
  make("run-dangling", "codex", "running", null, (emit) => turn(emit, 14, 3))
  make("run-long", "claude-code", "running", null, (emit) => turn(emit, 560, 1))
  make("run-child", "claude-code", "running", "run-plain", (emit) => turn(emit, 3, 0))
  make("run-text-only", "codex", "running", null, (emit) => {
    emit({ type: "start" })
    for (let i = 0; i < 90; i++) emit({ type: "text-delta", id: "a", delta: text(1 + rand(4)) })
    emit({ type: "text-delta", id: "a", delta: 5 })
  })
  const metadata: unknown[] = [
    { totalTokens: 12, inputTokens: 1, outputTokens: 2 },
    { totalTokens: 0, inputTokens: 7, outputTokens: 0.5 },
    { inputTokens: -4, outputTokens: 9, totalCostUsd: "1" },
    { totalTokens: "100", inputTokens: 3 },
    { totalTokens: 1e300, totalCostUsd: -2.5 },
    { phase: "queued", note: "Tokens" },
    null,
    "Tokens",
  ]
  metadata.forEach((messageMetadata, i) => {
    make(`run-usage-${i}`, "claude-code", "running", null, (emit) => {
      emit({ type: "message-metadata", messageMetadata: { totalTokens: 1000 + i, totalCostUsd: 0.1 } })
      emit({ type: "message-metadata", messageMetadata })
      emit({ type: "message-metadata", messageMetadata: { model: "m" } })
    })
  })
  make("run-empty", "codex", "running", null, () => {})
  return runs
}
