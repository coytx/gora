/** A test profile with the store layer over it, as the server builds it. */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export async function openProfile(root = mkdtempSync(join(tmpdir(), "gora-moved-"))) {
  const { installRuntime } = await import("../../../../runtime")
  const { createTestRuntime } = await import("../../../../runtime/testing")
  installRuntime(createTestRuntime({ profileRoot: root }))
  const db = await import("../../../db")
  db.initDatabase()
  const d = db.getDatabase()
  const project = () =>
    d.select().from(db.projects).get() ?? d.insert(db.projects).values({ name: "P", path: join(root, "p") }).returning().get()
  return {
    root,
    db,
    sqlite: db.getSqlite(),
    newChat: (kind?: "document") =>
      d.insert(db.chats).values({ name: "C", projectId: project().id, ...(kind ? { kind } : {}) }).returning().get().id,
    close: (keep = false) => {
      db.closeDatabase()
      if (!keep) rmSync(root, { recursive: true, force: true })
    },
  }
}
