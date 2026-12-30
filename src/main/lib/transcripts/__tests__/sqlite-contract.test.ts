/** The contract on the SQLite store, over the migrated database. Needs better-sqlite3 (Electron's Node). */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { transcripts } from "../store"
import { describeTranscriptStore } from "./contract"

describeTranscriptStore("SQLite (agents.db)", async () => {
  const profileRoot = mkdtempSync(join(tmpdir(), "gora-transcripts-"))
  const { installRuntime } = await import("../../../runtime")
  const { createTestRuntime } = await import("../../../runtime/testing")
  installRuntime(createTestRuntime({ profileRoot }))
  const db = await import("../../db")
  db.initDatabase()
  const d = db.getDatabase()
  const project = d.insert(db.projects).values({ name: "P", path: join(profileRoot, "p") }).returning().get()
  return {
    store: transcripts(),
    newChat: async () => d.insert(db.chats).values({ name: "C", projectId: project.id }).returning().get().id,
    close: () => {
      db.closeDatabase()
      rmSync(profileRoot, { recursive: true, force: true })
    },
  }
}, Boolean(process.versions.electron))
