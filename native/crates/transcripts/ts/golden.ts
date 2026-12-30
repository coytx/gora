// Goldens of gora-transcripts, made by the original TypeScript. Run: ts.sh crates/transcripts/ts/golden.ts
import { mkdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs"
import Database from "better-sqlite3"
import { bytePage, capToolPart, compactPage, fieldTextOf, sliceText } from "/src/src/main/lib/transcript-compact"
import { appendSubChatMessages, replaceSubChatMessagesCas } from "/src/src/main/lib/workspace-intelligence/sub-chat-messages"
import { insertInterruptedAnswer } from "/src/src/main/lib/runs/interrupted-turn"
import { transcriptFileStats } from "/src/src/main/lib/chat-file-stats"
import { lastAssistantMessageKey, pendingPlanMessageKey } from "/src/src/main/lib/project-orchestrator/chat-attention"
import { capToolOutputsInMessages } from "/src/src/main/lib/tool-output-cap"
import { trailingScheduleWakeup } from "/src/src/main/lib/project-orchestrator/waiting"
import { extractAssistantTextFromMessages } from "/src/src/main/lib/project-orchestrator/brief"
import { documentConversationExcerpt } from "/src/src/main/lib/life/document-handoff"
import { inContext } from "/src/src/shared/chat-context"
import { isEngineAnswer } from "/src/src/shared/service-jobs"
import { claudeResumeSessionId } from "/src/src/shared/claude-session"

const OUT = "/golden/transcripts"
rmSync(OUT, { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })

let seed = 20261225
const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n) }
const pick = <T>(list: T[]): T => list[rand(list.length)]!
const WORDS = ["read", "файл", "ok", "😀", "\"q\"", "a\\b", "line\nbreak", "\t", "\u2028", "\u0001", "ё", "中文", "/path/x", "%_", "</a>", " "]
const words = (n: number) => Array.from({ length: n }, () => pick(WORDS)).join(rand(3) ? " " : "")
const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`

const text = (id: string, role: string, t: string) => ({ id, role, parts: [{ type: "text", text: t }] })
const tool = (id: string, output: unknown, extra: Record<string, unknown> = {}) => ({
  id, role: "assistant", parts: [{ type: "text", text: "ok" }, { type: "tool-Bash", toolCallId: `tc-${id}`, state: "result", input: { command: "ls" }, output, ...extra }],
  metadata: { createdAt: 1, provider: "claude-code" },
})

function randomPart(i: number): unknown {
  const size = () => (rand(9) === 0 ? 1500 + rand(9000) : rand(60))
  const file = () => pick(["/w/a.ts", "/w/b.ts", "/w/é.ts", "/x/claude-sessions/s", "/Library/Application Support/x"])
  switch (rand(16)) {
    case 0: case 1: case 2: return { type: "text", text: words(size()) }
    case 3: return { type: "reasoning", text: rand(20) === 0 ? "r".repeat(70_000) : words(rand(30)) }
    case 4: return { type: "tool-Edit", toolCallId: `e${i}`, toolName: "Edit", state: "output-available", input: { file_path: file(), old_string: words(rand(20)), new_string: words(rand(20)) }, output: "done" }
    case 5: return { type: "tool-Write", toolCallId: `w${i}`, toolName: "Write", input: { file_path: file(), content: rand(3) ? words(rand(300)) : "" } }
    case 6: return { type: "tool-Bash", toolCallId: `b${i}`, toolName: "Bash", state: "output-available", input: { command: words(size()) }, output: pick([words(size()), { stdout: words(size()), code: 0 }, [1.5, -0, 1e21, 1e-7, 0.1 + 0.2, words(size())], null]) }
    case 7: return { type: "tool-ExitPlanMode", toolCallId: `p${i}`, input: { plan: words(9) }, ...(rand(2) ? { output: pick([null, "approved", {}]) } : {}) }
    case 8: return { type: "tool-ScheduleWakeup", toolCallId: `s${i}`, input: pick([{ delaySeconds: 60, reason: "  wait " }, { delay_seconds: "120" }, { delayMinutes: 5, reason: "r".repeat(400) }, {}, { delaySeconds: null, delayMinutes: "2" }, undefined]) }
    case 9: return { type: "dynamic-tool", toolName: pick(["mcp__x__y", "ScheduleWakeup", "mcp__a__ScheduleWakeup", ""]), toolCallId: `d${i}`, input: { args: { a: 1 }, "10": 1, "2": 2 }, result: words(size()) }
    case 10: return { type: "data-image", data: rand(2) ? { base64Data: "Zm9v".repeat(rand(2) ? 100 : 20_000), mediaType: "image/png" } : { assetId: "abc12345", mediaType: "image/png" } }
    case 11: return { type: "file", url: rand(2) ? "data:text/plain;base64," + "A".repeat(rand(2) ? 100 : 70_000) : "https://x/y", mediaType: "text/plain" }
    case 12: return { type: "file-content", content: rand(3) === 0 ? "ю".repeat(40_000) : words(20), filePath: "/w/c" }
    case 13: return { type: "step-start" }
    case 14: return pick<unknown>([{ type: "data-secret-captured", data: { names: [{ name: "K" }] } }, { type: "data-blob", data: { blob: "b".repeat(rand(2) ? 120_000 : 10) } }, { noType: true }, { type: 5 }, "loose", 7, []])
    default: return { type: "tool-Read", toolCallId: `r${i}`, toolName: "Read", input: { file_path: file() }, output: words(size()), result: words(size()), errorText: rand(9) === 0 ? "e".repeat(100_000) : undefined }
  }
}

function randomMessage(i: number): unknown {
  const role = i % 3 === 0 ? "user" : "assistant"
  const metadata: Record<string, unknown> = {}
  if (rand(2)) metadata.createdAt = 1_700_000_000_000 + i
  if (rand(2)) metadata.provider = pick(["claude-code", "codex", "kimi", "claude"])
  if (rand(3) === 0) metadata.model = pick(["opus", "claude-x", "gpt", "sonnet-4.5", ""])
  if (rand(3) === 0) metadata.sdkMessageUuid = uuid(i)
  if (rand(3) === 0) metadata.sessionId = rand(2) ? uuid(i + 7) : "other"
  if (rand(6) === 0) metadata.shouldResume = true
  if (rand(5) === 0) metadata.usage = { inputTokens: rand(1000), outputTokens: rand(1000) }
  if (rand(25) === 0) metadata.contextExcluded = true
  if (rand(30) === 0) metadata.runError = "boom"
  if (rand(25) === 0) metadata.gora = "service-job"
  if (rand(60) === 0) metadata.trace = "m".repeat(20_000)
  const count = role === "user" ? 1 : 1 + rand(8)
  const parts = role === "user" ? [{ type: "text", text: (rand(5) === 0 ? "\n  \n " : "") + words(1 + rand(30)) }] : Array.from({ length: count }, (_, k) => randomPart(i * 100 + k))
  return { id: `m${i}`, role, parts, ...(Object.keys(metadata).length || rand(2) ? { metadata } : {}), ...(rand(50) === 0 ? { blob: "x".repeat(20_000) } : {}) }
}

const mixed = (count: number) => Array.from({ length: count }, (_, i) => {
  if (i % 7 === 3) return tool(`m${i}`, "o".repeat(i % 2 ? 9_000 : 300_000))
  if (i % 11 === 5) return { id: `m${i}`, role: "assistant", parts: [{ type: "step-start" }, { type: "data-secret-captured", data: { names: [{ name: "KEY", scope: "chat", last4: "1234" }] } }, { type: "text", text: `ответ ${i} ` + "я".repeat(70_000) }] }
  return text(`m${i}`, i % 2 ? "assistant" : "user", `текст ${i} ` + "w".repeat((i * 37) % 3000))
})

const MB = 1024 * 1024
const oversize: Array<[string, unknown]> = [
  ["text", text("big", "assistant", "t".repeat(30 * MB))],
  ["output", tool("big", "o".repeat(30 * MB))],
  ["output-object", tool("big", { stdout: "o".repeat(3 * MB) })],
  ["unknown-part", { id: "big", role: "assistant", parts: [{ type: "text", text: "a" }, { type: "data-whatever", data: { blob: "b".repeat(3 * MB) } }] }],
  ["error-text", tool("big", "small", { state: "output-error", errorText: "e".repeat(3 * MB) })],
  ["provider-metadata", tool("big", "small", { callProviderMetadata: { custom: { acp: { rawArgs: "r".repeat(3 * MB) } } } })],
  ["message-metadata", { ...tool("big", "x"), metadata: { createdAt: 5, provider: "kimi", trace: "m".repeat(3 * MB) } }],
  ["extra-key", { ...tool("big", "x"), blob: "x".repeat(3 * MB), "7": "seven".repeat(1000) }],
  ["many-parts", { id: "big", role: "assistant", parts: Array.from({ length: 30_000 }, (_, i) => ({ type: "text", text: `p${i}`.padEnd(120, ".") })) }],
  ["image", { id: "big", role: "user", parts: [{ type: "data-image", data: { base64Data: "A".repeat(3 * MB), mediaType: "image/png" } }] }],
  ["many-tools", { id: "big", role: "assistant", parts: Array.from({ length: 400 }, (_, i) => ({ type: "tool-Bash", toolCallId: `t${i}`, state: "output-available", input: { command: "c".repeat(5000) }, output: "o".repeat(9000), result: "o".repeat(9000) })) }],
  ["split-pairs", tool("big", "a".repeat(1999) + "😀".repeat(200_000), { input: { command: "b".repeat(1984) + "😀".repeat(3000) }, errorText: "half \ud83d and \udc00 " + "😀".repeat(100) })],
  ["split-text", { id: "big", role: "assistant", parts: [{ type: "text", text: "\ud800x" + "a".repeat(8 * 1024 - 6) + "😀".repeat(30_000) }, { type: "tool-X", output: "ж".repeat(200_000) }, { type: "text", text: "я".repeat(33_000) }] }],
]

const cases: Array<[string, unknown[]]> = [
  ["empty", []],
  ["mixed", mixed(120)],
  ["random-small", Array.from({ length: 60 }, (_, i) => randomMessage(i))],
  ["random-many", Array.from({ length: 4000 }, (_, i) => randomMessage(i))],
  ...Array.from({ length: 40 }, (_, k) => [`random-${k}`, Array.from({ length: 1 + rand(14) }, (_, i) => randomMessage(k * 1000 + i))] as [string, unknown[]]),
  ...oversize.map(([name, big]) => [`big-${name}`, [text("first", "user", "hello"), big, text("last", "user", "thanks")]] as [string, unknown[]]),
  ...oversize.slice(0, 2).map(([name, big]) => [`big-last-${name}`, [text("first", "user", "hello"), big]] as [string, unknown[]]),
  ["odd", [null, 5, "s", [], {}, { role: "user" }, { id: 7, role: "assistant", parts: "no" }, { id: "", role: "assistant", parts: [] }, { id: "z", role: "assistant", content: " said ", parts: [{ type: "text", text: "  " }] }] as unknown[]],
]

const lastAgent = (messages: any[]) => {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role !== "assistant") continue
    const texts = (Array.isArray(message.parts) ? message.parts : []).filter((p: any) => p?.type === "text" && typeof p.text === "string" && p.text.trim()).map((p: any) => p.text)
    const value = texts.length > 0 ? texts[texts.length - 1] : typeof message.content === "string" ? message.content : ""
    if (value.trim()) return value
  }
  return ""
}
const lastAnswer = (messages: any[]) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!isEngineAnswer(messages[i])) continue
    const texts = (Array.isArray(messages[i].parts) ? messages[i].parts : []).filter((p: any) => p?.type === "text" && typeof p.text === "string" && p.text.trim()).map((p: any) => p.text)
    const last = texts.at(-1)
    return last ? last.replace(/^[#>*\-\s]+/gm, "").trim() : null
  }
  return null
}
const userLine = (messages: any[]) => {
  const user = messages.find((m) => m?.role === "user")
  const value = (Array.isArray(user?.parts) ? user.parts : []).filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text).join("\n") || (typeof user?.content === "string" ? user.content : "")
  return value.split("\n").map((p: string) => p.trim()).find((p: string) => p.length > 0) ?? null
}
const chatStats = (messages: any[]) => {
  let messageCount = 0, userMessageCount = 0, assistantMessageCount = 0, toolCalls = 0, totalInputTokens = 0, totalOutputTokens = 0
  const toolUsage: Array<[string, number]> = []
  for (const msg of messages) {
    messageCount++
    if (msg?.role === "user") userMessageCount++
    else if (msg?.role === "assistant") {
      assistantMessageCount++
      for (const part of Array.isArray(msg.parts) ? msg.parts : []) {
        if (typeof part?.type === "string" && part.type.startsWith("tool-") && part.toolName) {
          toolCalls++
          const entry = toolUsage.find((e) => e[0] === part.toolName)
          if (entry) entry[1]++
          else toolUsage.push([part.toolName, 1])
        }
      }
      if (msg.metadata?.usage) { totalInputTokens += msg.metadata.usage.inputTokens || 0; totalOutputTokens += msg.metadata.usage.outputTokens || 0 }
    }
  }
  return [messageCount, userMessageCount, assistantMessageCount, toolCalls, toolUsage, totalInputTokens, totalOutputTokens]
}
const modelNamed = (messages: any[], provider: string) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role === "user" && m?.metadata?.provider === provider) return typeof m.metadata.model === "string" && m.metadata.model ? m.metadata.model : null
  }
  return null
}

const attempt = <T>(run: () => T): T | null => { try { return run() } catch { return null } }

const db = new Database(":memory:")
db.exec("CREATE TABLE chats (id TEXT PRIMARY KEY, project_id TEXT); CREATE TABLE sub_chats (id TEXT PRIMARY KEY, chat_id TEXT, messages TEXT NOT NULL DEFAULT '[]', message_revision INTEGER NOT NULL DEFAULT 0, session_id TEXT, stream_id TEXT, updated_at INTEGER)")
db.prepare("INSERT INTO chats VALUES ('c', NULL)").run()
const put = (json: string) => db.prepare("INSERT OR REPLACE INTO sub_chats (id, chat_id, messages, message_revision) VALUES ('s', 'c', ?, 1)").run(json)
const stored = () => db.prepare("SELECT messages, message_revision AS revision FROM sub_chats WHERE id = 's'").get() as { messages: string; revision: number }
Date.now = () => 1_766_000_000_000
console.warn = () => {}

let lines = 0
for (const [name, built] of cases) {
  const json = JSON.stringify(built)
  const all = JSON.parse(json) as any[]
  writeFileSync(`${OUT}/${name}.json`, json)
  const file = `${OUT}/${name}.ops`
  writeFileSync(file, "")
  const emit = (op: Record<string, unknown>, out: string) => { appendFileSync(file, `${JSON.stringify(op)}\t${out}\n`); lines++ }
  const n = all.length
  const big = name.startsWith("big-")
  const budgets = big ? [1024, 4096, 65_536, 524_288] : [undefined, 1024, 5000, 100_000]
  for (const before of big ? [undefined, 2] : [undefined, 0, 3, Math.floor(n / 2), n + 5]) {
    for (const maxBytes of budgets) {
      for (const limit of big ? [40] : [1, 7, 40, 200]) {
        emit({ op: "page", before, limit, compact: true, maxBytes }, JSON.stringify({ ...compactPage(all, { before, limit, maxBytes }), revision: 1 }))
      }
    }
  }
  if (!big || name === "big-output-object") {
    for (const before of [undefined, 3, Math.floor(n / 2)]) {
      for (const limit of [5, 40]) {
        for (const maxBytes of [1024, 50_000, 1_000_000]) emit({ op: "page", before, limit, compact: false, maxBytes }, JSON.stringify({ ...bytePage(all, { before, limit, maxBytes }), revision: 1 }))
        const end = Math.min(before ?? n, n)
        const start = Math.max(0, end - limit)
        emit({ op: "page", before, limit, compact: false }, JSON.stringify({ messages: all.slice(start, end), start, total: n, hasMore: start > 0, nextBefore: start, revision: 1 }))
      }
    }
  }
  // parts and slices
  const spots: Array<[number, number]> = []
  if (big && n > 1) for (let p = 0; p < Math.min(3, all[1].parts.length); p++) spots.push([1, p])
  else for (let k = 0; k < Math.min(60, n * 3); k++) { const m = rand(n || 1); spots.push([m, rand(Math.max(1, all[m]?.parts?.length ?? 1) + 1)]) }
  for (const [mi, pi] of spots) {
    const part = Array.isArray(all[mi]?.parts) ? all[mi].parts[pi] : undefined
    emit({ op: "part", mi, pi }, part === undefined || part === null ? "null" : JSON.stringify(capToolPart(part)))
    for (const field of ["part", "input", "output", "result", "metadata", "message"] as const) {
      if (rand(big ? 2 : 4) !== 0) continue
      const offset = pick([0, 1, 1990, 2000, 100_000, 50_000_000])
      const length = pick([1, 10, 2000, 1024 * 1024])
      const found = fieldTextOf(all[mi], pi, field)
      emit({ op: "slice", mi, pi, field, offset, length }, found === null ? "null" : JSON.stringify({ field, ...sliceText(found, offset, length), revision: 1 }))
    }
  }
  // readers
  emit({ op: "stats" }, JSON.stringify(transcriptFileStats(json)))
  emit({ op: "plan" }, JSON.stringify(attempt(() => pendingPlanMessageKey(all.filter((m) => m !== null)))))
  emit({ op: "answerKey" }, JSON.stringify(lastAssistantMessageKey(all)))
  emit({ op: "wake" }, JSON.stringify(trailingScheduleWakeup(all)))
  emit({ op: "turnText" }, JSON.stringify(extractAssistantTextFromMessages(all)))
  emit({ op: "agentText" }, JSON.stringify(lastAgent(all)))
  emit({ op: "lastAnswer" }, JSON.stringify(lastAnswer(all)))
  emit({ op: "userLine" }, JSON.stringify(userLine(all)))
  emit({ op: "chatStats" }, JSON.stringify(chatStats(all)))
  for (const provider of ["claude-code", "codex", "kimi"]) emit({ op: "model", provider }, JSON.stringify(modelNamed(all, provider)))
  emit({ op: "excerpt" }, documentConversationExcerpt(json))
  for (const count of [1, 3, 40]) for (const only of [false, true]) emit({ op: "tail", count, inContext: only }, JSON.stringify((only ? inContext(all) : all).slice(-count)))
  put(json)
  for (const needle of ["%файл%", "%FILE%", "%tool-Edit%", "%\\%\\_%", "%m1\"%", "%nothing-here%", "%ФАЙЛ%"]) {
    emit({ op: "matching", needle }, String(!!db.prepare("SELECT 1 FROM sub_chats WHERE id = 's' AND messages LIKE ? ESCAPE '\\'").get(needle)))
  }

  if (name === "random-many" || name.startsWith("big-")) continue
  // writes, each on a fresh copy; the result is the revision, what the call says and the stored text.
  // Every write path caps tool outputs (that stays in Node), so a write starts from a transcript already capped.
  const base = JSON.stringify(capToolOutputsInMessages(all, "s", { spill: () => {} }))
  writeFileSync(`${OUT}/${name}.base`, base)
  const write = (op: Record<string, unknown>, run: () => unknown) => {
    put(base)
    let said: unknown
    try { said = run() } catch (error) { said = { error: (error as Error).constructor.name } }
    const after = stored()
    emit(op, JSON.stringify([after.revision, said ?? null]) + "\t" + after.messages)
  }
  const extra = [
    all[0] ?? text("x", "user", "x"),
    { id: "n1", role: "user", parts: [{ type: "text", text: "new" }] },
    { id: "n2", role: "assistant", parts: [{ type: "step-start" }, { type: "reasoning", text: "x" }, { type: "text", text: "  " }] },
    { id: "n3", role: "assistant", parts: [{ type: "text", text: "answer" }], metadata: { createdAt: "soon", a: 1 } },
    { id: "n4", role: "assistant", parts: [], metadata: null },
    { role: "user", parts: [{ type: "text", text: "no id" }] },
    all.find((m) => m && typeof m === "object" && m.id === undefined) ?? { role: "user", parts: [] },
    { id: "n1", role: "user", parts: [{ type: "text", text: "again" }] },
  ]
  write({ op: "append", messages: JSON.stringify(extra) }, () => appendSubChatMessages(db, { subChatId: "s", messages: extra }).appended)
  write({ op: "append", messages: JSON.stringify([extra[1]]) }, () => appendSubChatMessages(db, { subChatId: "s", messages: [extra[1]], returnMessages: false }).appended)
  const capped = JSON.parse(base) as any[]
  const moved = [...capped.slice(1), ...capped.slice(0, 1), { id: "r", role: "user", parts: [] }]
  write({ op: "replace", expected: 1, messages: JSON.stringify(moved) }, () => replaceSubChatMessagesCas(db, { subChatId: "s", expectedRevision: 1, messages: moved }).revision)
  write({ op: "replace", expected: 9, messages: "[]" }, () => replaceSubChatMessagesCas(db, { subChatId: "s", expectedRevision: 9, messages: [] }).revision)
  const answer = { id: "int", role: "assistant", parts: [{ type: "text", text: "cut" }], metadata: { interrupted: true } }
  for (const userId of [null, (all.find((m) => m?.role === "user") as any)?.id ?? null, "nowhere"]) {
    write({ op: "interrupted", userId, message: JSON.stringify(answer) }, () => insertInterruptedAnswer(db, { subChatId: "s", userMessageId: userId, message: answer as any }))
  }
  const marked = all.filter((m) => typeof m?.metadata?.sdkMessageUuid === "string")
  if (marked.length && all.every((m) => m && typeof m === "object" && !Array.isArray(m))) {
    const uuidTarget = marked[rand(marked.length)].metadata.sdkMessageUuid
    write({ op: "rollback", uuid: uuidTarget }, () => {
      const messages = JSON.parse(stored().messages)
      const targetIndex = messages.findIndex((m: any) => m.metadata?.sdkMessageUuid === uuidTarget)
      let truncated = messages.slice(0, targetIndex + 1)
      truncated = truncated.map((m: any, i: number) => {
        const { shouldResume, ...restMeta } = m.metadata || {}
        return { ...m, metadata: { ...restMeta, ...(i === truncated.length - 1 && { shouldResume: true }) } }
      })
      return replaceSubChatMessagesCas(db, { subChatId: "s", expectedRevision: 1, messages: truncated }).revision
    })
  }
  if (all.length && all.every((m) => m && typeof m === "object" && !Array.isArray(m))) {
    for (const at of [all.length - 1, rand(all.length)]) {
      const messageId = String((all[at] as any).id ?? "missing")
      const isClaudeAnswer = (m: any) => m?.metadata?.provider === "claude-code" || m?.metadata?.provider === "claude" || claudeResumeSessionId([m]) !== undefined
      let cutoff = all.findIndex((m) => m.id === messageId)
      if (cutoff === -1) cutoff = at
      const sliced = JSON.parse(base).slice(0, cutoff + 1)
      const last = [...sliced].reverse().find(isEngineAnswer) as any
      const forkAt = last?.metadata?.sdkMessageUuid || null
      const forked = sliced.map((msg: any, i: number) => ({
        ...msg, id: `fork-${Date.now()}-${i}`,
        metadata: { ...msg.metadata, shouldResume: undefined, ...(msg.metadata?.sessionId && !isClaudeAnswer(msg) && { sessionId: undefined }), ...(msg === last && forkAt && { shouldForkResume: true }) },
      }))
      emit({ op: "fork", messageId, index: at }, JSON.stringify([forked.length, forkAt]) + "\t" + JSON.stringify(forked))
    }
  }
}

// Stored values that are not canonical, or not transcripts at all.
const raws = [
  ' [ {"id":"a", "n":1.50, "m":-0, "big":1e400, "e":"\\/\\u0041\\ud83d\\ude00\\ud800\\u001F", "2":1, "1":2, "2":3} ] ',
  '[{"a":123456789012345678901,"b":0.000000100,"c":1E+2,"d":12345678901234567}]',
  "[]", "", "{}", "null", "[1,]", "not json", '{"messages":[]}', "[1] x",
]
const rawLines = raws.map((raw) => {
  let out: string | null = null
  try { const value = JSON.parse(raw); if (Array.isArray(value)) out = JSON.stringify(value) } catch {}
  return `${JSON.stringify(raw)}\t${out ?? ""}`
})
writeFileSync(`${OUT}/raws.tsv`, rawLines.join("\n") + "\n")
console.log(`${cases.length} cases, ${lines} operations, ${raws.length} stored values`)
process.exit(0)
