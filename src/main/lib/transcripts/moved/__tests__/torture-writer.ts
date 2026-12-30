/**
 * One writer of the torture test (torture.integration.test.ts), in a process of its own so that it can be killed.
 * `a` is the server: it runs the link and the mover, kills its `gora-core` and moves chats back now and then;
 * `b` only writes, as the CLI does. Each write is in the journal before it is made, and again once it returned.
 */
import { appendFileSync } from "node:fs"
import { nativeCore } from "../../../native"
import { transcripts, transcriptsSync } from "../../store"
import { startNativeTranscripts } from ".."
import { movedMark } from "../mark"
import { moveTranscript, restoreTranscripts } from "../mover"
import { transcriptsLink } from "../sidecar"
import { random } from "./fixtures"
import { openProfile } from "./profile"

async function main() {
  const [root, writer, journal, seed, ids] = process.argv.slice(2) as [string, "a" | "b", string, string, string]
  const profile = await openProfile(root)
  const next = random(Number(seed))
  const int = (below: number) => Math.floor(next() * below)
  const chats = ids.split(",")
  // No number twice, whatever was killed before: each life of a writer has its own million.
  let serial = Number(seed) * 1_000_000
  // What happened in what order, printed by the test when something is missing.
  const trace = (chat: string, line: string) =>
    appendFileSync(`${root}/trace`, `${chat.slice(-8)} ${Date.now() % 1_000_000} ${writer} ${line} mark=${movedMark(profile.sqlite, chat)?.count} rev=${sync.revision(chat)}\n`)
  const note = (entry: Record<string, unknown>) => appendFileSync(journal, `${JSON.stringify(entry)}\n`)
  if (writer === "a") {
    startNativeTranscripts({ db: profile.sqlite, mode: () => "on", pauseMs: 5, lagMs: async () => 0, log: (line) => appendFileSync(`${root}/trace`, `mover ${Date.now() % 1_000_000} ${line}\n`) })
  }
  const store = transcripts()
  const sync = transcriptsSync()
  process.stdout.write("ready\n")
  for (;;) {
    const chat = chats[int(chats.length)]!
    const roll = next()
    const n = serial++
    if (roll < 0.55) {
      const added = Array.from({ length: 1 + int(2) }, (_, i) => ({
        id: `${writer}-${n}-${i}`,
        role: next() < 0.5 ? "user" : "assistant",
        parts: [{ type: "text", text: "я".repeat(next() < 0.04 ? 100_000 : 1 + int(200)) }],
        metadata: { createdAt: n },
      }))
      note({ n, chat, add: added.map((m) => m.id) })
      trace(chat, `append ${added.map((m) => m.id)}`)
      const { appended } = sync.append({ subChatId: chat, messages: added })
      trace(chat, `appended ${appended} len=${sync.read(chat)!.messages.length}`)
      note({ done: n })
    } else if (roll < 0.75) {
      // A read and a replacement by revision: this writer's counter goes up, or its oldest message goes.
      const state = sync.read(chat)!
      const list = state.messages as Array<{ id: string; v?: number }>
      let replaced: unknown[]
      if (next() < 0.6) {
        const counter = list.find((m) => m.id === `counter-${writer}`)!
        replaced = list.map((m) => (m === counter ? { ...m, v: n } : m))
        note({ n, chat, count: n })
      } else {
        const oldest = list.find((m) => m.id.startsWith(`${writer}-`))
        if (!oldest) continue
        replaced = list.filter((m) => m !== oldest)
        note({ n, chat, drop: oldest.id })
      }
      try {
        sync.replaceCas({ subChatId: chat, expectedRevision: state.revision, messages: replaced })
        trace(chat, `replaced ${list.length} with ${replaced.length}`)
        note({ done: n })
      } catch (error) {
        if (!/revision/i.test(String(error))) throw error
        note({ refused: n })
      }
    } else if (roll < 0.9) {
      sync.tail(chat, 3)
      sync.head(chat)
      if (writer === "a") await store.page(chat, { limit: 5 }).catch((error) => { if (error.name !== "TranscriptBusyError") throw error })
    } else if (writer === "a" && roll < 0.93) {
      const { pid } = nativeCore().state()
      if (pid) {
        try { process.kill(pid, "SIGKILL") } catch { /* gone already */ }
      }
    } else if (writer === "a" && roll < 0.97) {
      const link = transcriptsLink(profile.sqlite)!
      if (next() < 0.5) {
        await restoreTranscripts(link, chat)
        trace(chat, `restored len=${sync.read(chat)!.messages.length}`)
      } else await moveTranscript(link, chat).then((result) => trace(chat, `move ${result}`), (error) => trace(chat, `move failed ${error}`))
    }
    await new Promise((resolve) => setTimeout(resolve, int(6)))
  }
}

void main().catch((error) => {
  process.stdout.write(`failed: ${error instanceof Error ? error.stack : String(error)}\n`)
  process.exit(1)
})
