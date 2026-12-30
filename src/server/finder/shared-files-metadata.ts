/** What a change of the shared-file index does to agents.db, for the TypeScript index and for `files.metadata` of `gora-core`. */
import type Database from "better-sqlite3"

export type MetadataUpdate =
  | { update: "rename"; from: string; to: string }
  | { update: "status"; path: string; status: "pending" | "missing" }

/** One batch in one transaction. Applying it again changes nothing, so a batch cut off by a restart is simply repeated. */
export function applySharedFileUpdates(sqlite: Database.Database, updates: readonly MetadataUpdate[]): void {
  sqlite.transaction(() => {
    // Neither path column is indexed: each is read once per batch, so a file nothing refers to costs no table scan.
    const pathsOf = (table: string, column: string) => new Set(sqlite.prepare(`SELECT ${column} FROM ${table} WHERE ${column} IS NOT NULL`).pluck().all() as string[])
    let assetPaths: Set<string> | undefined, sourcePaths: Set<string> | undefined
    for (const change of updates) {
      if (change.update === "rename") {
        if ((assetPaths ??= pathsOf("assets", "external_path")).has(change.from)) {
          sqlite.prepare("UPDATE assets SET external_path=? WHERE external_path=?").run(change.to, change.from)
          assetPaths.add(change.to)
        }
        if ((sourcePaths ??= pathsOf("space_sources", "local_path")).has(change.from)) {
          sqlite.prepare("UPDATE space_sources SET local_path=? WHERE local_path=?").run(change.to, change.from)
          sourcePaths.add(change.to)
        }
      } else if ((sourcePaths ??= pathsOf("space_sources", "local_path")).has(change.path)) {
        sqlite.prepare("UPDATE space_sources SET extraction_status=? WHERE local_path=?").run(change.status, change.path)
      }
    }
  })()
}
