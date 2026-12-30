// Writes the bench transcripts and times the TypeScript on them. Run: ts.sh crates/transcripts/ts/bench.ts
import { mkdirSync, writeFileSync } from "node:fs"
import Database from "better-sqlite3"
import { performance } from "node:perf_hooks"
import { capToolPart, compactPage, bytePage } from "/src/src/main/lib/transcript-compact"
import { bytePageNative, compactPageNative, clearSliceCaches, fieldSliceNative, fieldSliceParsed, readTranscriptHead, toolPartNative } from "/src/src/main/lib/transcript-slice"
import { ParsedTranscriptCache } from "/src/src/main/lib/parsed-transcript-cache"
import { appendSubChatMessages } from "/src/src/main/lib/workspace-intelligence/sub-chat-messages"
import { transcriptFileStats } from "/src/src/main/lib/chat-file-stats"
import { pendingPlanMessageKey } from "/src/src/main/lib/project-orchestrator/chat-attention"

const OUT = "/golden/transcripts/bench"
mkdirSync(OUT, { recursive: true })
const line = (k: number) => `  const value_${k} = await load(path, { retry: ${k % 5} }) // проверка\n`
const source = (chars: number, k: number) => { let s = ""; while (s.length < chars) s += line(k++); return s.slice(0, chars) }
const turn = (i: number) => [
  { id: `u${i}`, role: "user", parts: [{ type: "text", text: `Поправь обработку ошибок в модуле ${i}. ` + "Подробности ".repeat(10) }], metadata: { createdAt: 1_700_000_000_000 + i, provider: "claude-code", model: "opus" } },
  {
    id: `a${i}`, role: "assistant",
    parts: [
      { type: "text", text: "Смотрю код." },
      ...Array.from({ length: 6 }, (_, k) => k === 2
        ? { type: "tool-Edit", toolCallId: `t${i}-${k}`, toolName: "Edit", state: "output-available", input: { file_path: `/w/src/m${i % 40}.ts`, old_string: source(400, k), new_string: source(600, k + 3) }, output: "ok" }
        : { type: "tool-Read", toolCallId: `t${i}-${k}`, toolName: "Read", state: "output-available", input: { file_path: `/w/src/m${k}.ts` }, output: source(1200 + ((i * 7 + k) % 9) * 450, i + k) }),
      { type: "text", text: "Готово: ошибки теперь возвращаются вызывающему. ".repeat(6) },
    ],
    metadata: { createdAt: 1_700_000_000_000 + i, provider: "claude-code", sessionId: "00000000-0000-4000-8000-000000000000", usage: { inputTokens: 100, outputTokens: 50 } },
  },
]
const build = (bytes: number) => { const all: unknown[] = []; let size = 2; for (let i = 0; size < bytes; i++) { const t = turn(i); all.push(...t); size += Buffer.byteLength(JSON.stringify(t)) } return all }

const median = (label: string, run: () => unknown, before?: () => void) => {
  const once = () => { before?.(); const start = performance.now(); run(); return performance.now() - start }
  once()
  const times = Array.from({ length: 5 }, once).sort((a, b) => a - b)
  console.log(`${label}: ${times[2]!.toFixed(3)} ms (min ${times[0]!.toFixed(3)}, max ${times[4]!.toFixed(3)})`)
}
console.warn = () => {}

const sets: Array<[string, () => unknown[]]> = [
  ["mid", () => build(15 * 1024 * 1024)],
  ["huge", () => build(105 * 1024 * 1024)],
  ["giant-output", () => { const all = build(2 * 1024 * 1024); (all.at(-1) as any).parts[1].output = source(30 * 1024 * 1024, 1); return all }],
]
for (const [name, make] of sets) {
  const messages = make() as any[]
  let json = JSON.stringify(messages)
  writeFileSync(`${OUT}/${name}.json`, json)
  const db = new Database(`/tmp/${name}.db`)
  db.pragma("journal_mode = WAL"); db.pragma("synchronous = NORMAL")
  db.exec("CREATE TABLE chats (id TEXT PRIMARY KEY, project_id TEXT); CREATE TABLE sub_chats (id TEXT PRIMARY KEY, chat_id TEXT, messages TEXT NOT NULL DEFAULT '[]', message_revision INTEGER NOT NULL DEFAULT 0, session_id TEXT, stream_id TEXT, updated_at INTEGER)")
  db.prepare("INSERT INTO chats VALUES ('c', NULL)").run()
  db.prepare("INSERT INTO sub_chats (id, chat_id, messages, message_revision) VALUES ('s', 'c', ?, 1)").run(json)
  const bytes = Buffer.byteLength(json), n = messages.length
  const native = bytes > 32 * 1024 * 1024
  console.log(`== ${name}: ${bytes} bytes, ${n} messages, ${native ? "read through SQLite (over 32 MB)" : "parsed"}`)
  const cache = new ParsedTranscriptCache()
  const head = () => readTranscriptHead(db, "s")!
  const cold = () => { cache.clear(); clearSliceCaches() }
  const page = (compact: boolean, before?: number) => () => {
    const input = { before, limit: 40, maxBytes: 524_288 }
    if (native) return JSON.stringify(compact ? compactPageNative(db, "s", head(), input) : bytePageNative(db, "s", head(), input))
    const all = cache.read(db, "s")!.messages
    return JSON.stringify(compact ? compactPage(all, input) : bytePage(all, input))
  }
  median("page compact newest, after a change", page(true), cold)
  median("page compact newest, cached", page(true))
  median("page compact older, after a change", page(true, Math.floor(n / 2)), cold)
  median("page whole 512 KiB, after a change", page(false), cold)
  median("head", () => head())
  const row = () => (db.prepare("SELECT messages FROM sub_chats WHERE id = 's'").get() as { messages: string }).messages
  median("export", row)
  median("file stats", () => transcriptFileStats(row()))
  median("pending plan", () => pendingPlanMessageKey(JSON.parse(row())))
  median("chat stats", () => { let c = 0; for (const m of JSON.parse(row())) for (const p of m.parts) if (p.type.startsWith("tool-") && p.toolName) c++; return c })
  median("tail 3", () => db.prepare("SELECT json_extract(messages, '$[#-1]') a, json_extract(messages, '$[#-2]') b, json_extract(messages, '$[#-3]') c FROM sub_chats WHERE id = 's'").get())
  const at = n - 1
  median("tool part capped, after a change", () => {
    if (native) return JSON.stringify(toolPartNative(db, "s", at, 1))
    return JSON.stringify(capToolPart((cache.read(db, "s")!.messages[at] as any).parts[1]))
  }, cold)
  const slice = { messageIndex: at, partIndex: 1, field: "output" as const, offset: 1000, length: 65_536 }
  median("output slice, after a change", () => native ? JSON.stringify(fieldSliceNative(db, "s", slice)) : JSON.stringify(fieldSliceParsed(cache.read(db, "s")!.messages[at], slice)), cold)
  let next = 0
  median("append one message", () => appendSubChatMessages(db, { subChatId: "s", messages: [{ id: `new-${++next}`, role: "user", parts: [{ type: "text", text: "one more" }] }], returnMessages: false }))
  const update = db.prepare("UPDATE sub_chats SET messages = ?, message_revision = message_revision + 1 WHERE id = 's'")
  median("replace one message", () => { const all = JSON.parse(row()); all[all.length - 1] = { id: "new-1", role: "user", parts: [] }; update.run(JSON.stringify(all)) })
  json = row()
  median("replace whole, one message changed", () => update.run(json))
  db.close()
}
process.exit(0)
