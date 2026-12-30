/** The same contract with every transcript moved to `transcripts.db` of the real `gora-core` (`GORA_CORE_BIN`). */
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setNativeCoreForTests, stopNativeCore } from "../../native"
import { moveTranscript } from "../moved/mover"
import { closeReplicas } from "../moved/replica"
import { TranscriptsLink, setTranscriptsLink } from "../moved/sidecar"
import { transcripts, type TranscriptStore } from "../store"
import { describeTranscriptStore } from "./contract"

const binary = process.env.GORA_CORE_BIN

describeTranscriptStore("moved to transcripts.db (gora-core)", async () => {
  const profileRoot = mkdtempSync(join(tmpdir(), "gora-moved-"))
  const { installRuntime } = await import("../../../runtime")
  const { createTestRuntime } = await import("../../../runtime/testing")
  installRuntime(createTestRuntime({ profileRoot }))
  const db = await import("../../db")
  db.initDatabase()
  const d = db.getDatabase()
  const project = d.insert(db.projects).values({ name: "P", path: join(profileRoot, "p") }).returning().get()
  const link = new TranscriptsLink({ db: db.getSqlite() })
  setTranscriptsLink(link)
  const store = transcripts()
  const moved: TranscriptStore = {
    ...store,
    create: async (values) => {
      const row = await store.create(values)
      await moveTranscript(link, row.id)
      return (await store.row(row.id))!
    },
  }
  return {
    store: moved,
    newChat: async () => d.insert(db.chats).values({ name: "C", projectId: project.id }).returning().get().id,
    close: async () => {
      await link.stop()
      setTranscriptsLink(null)
      closeReplicas()
      await stopNativeCore()
      setNativeCoreForTests(null)
      db.closeDatabase()
      rmSync(profileRoot, { recursive: true, force: true })
    },
  }
}, Boolean(process.versions.electron && binary && existsSync(binary)))
