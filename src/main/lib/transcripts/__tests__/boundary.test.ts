/** `sub_chats.messages`, `message_revision` and `stream_id` are reached through transcripts/store.ts only. */
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, it } from "vitest"

const SRC = join(__dirname, "../../../..")

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === "__tests__" || entry.name === "node_modules" ? [] : sources(path)
    return /(?<!\.test)\.tsx?$/.test(entry.name) && !entry.name.startsWith("._") ? [path] : []
  })
}

describe("the transcript boundary", () => {
  const files = [...sources(join(SRC, "main")), ...sources(join(SRC, "server"))]
    .map((path) => ({ path: relative(SRC, path), source: readFileSync(path, "utf8") }))
    .filter((file) => !file.path.startsWith("main/lib/transcripts/") && !file.path.startsWith("main/lib/db/"))

  it("no other module names the columns", () => {
    expect(files.filter((file) => /subChats\.(messages|messageRevision|streamId)\b/.test(file.source)).map((file) => file.path)).toEqual([])
  })

  it("no other module imports what reads and writes them", () => {
    const internal = /from "[^"]*(sub-chat-messages|transcript-slice|parsed-transcript-cache)"|import\("[^"]*(sub-chat-messages|transcript-slice|parsed-transcript-cache)"\)/
    const own = /(sub-chat-messages|transcript-slice|parsed-transcript-cache)\.ts$/
    expect(files.filter((file) => !own.test(file.path) && internal.test(file.source)).map((file) => file.path)).toEqual([])
  })
})
