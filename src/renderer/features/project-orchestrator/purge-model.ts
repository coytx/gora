/** Pure helpers of the «Удалить навсегда» dialog: the typed confirmation, the block reasons and the job summary. */

export type PurgeBlockLike = "protected" | "busy" | "relative" | "outside" | "root" | "symlink" | "not_directory" | "holds_protected"

export interface PurgePlanLike {
  id: string
  name: string
  path: string
  blocked: PurgeBlockLike | null
  busy: { tasks: string[]; chats: string[] }
  folderKept: string | null
  folderExists: boolean
  counts: { chats: number; tasks: number; worktrees: number; automations: number; artifacts: boolean }
}

export interface PurgeJobLike {
  id: string
  finishedAt: number | null
  items: Array<{ id: string; name: string; status: "pending" | "done" | "failed" }>
}

/** The owner types the number of projects that will go, or «удалить» / «delete». */
export function isPurgeConfirmed(typed: string, count: number): boolean {
  const value = typed.trim().toLowerCase()
  if (count <= 0 || value.length === 0) return false
  // i18n-ignore: the typed confirmation word is matched against the owner's input, not shown
  return value === String(count) || value === "удалить" || value === "delete"
}

const BLOCK_KEY: Record<Exclude<PurgeBlockLike, "busy">, string> = {
  protected: "macDock.projects.purge.block.protected",
  holds_protected: "macDock.projects.purge.block.protected",
  root: "macDock.projects.purge.block.root",
  symlink: "macDock.projects.purge.block.symlink",
  outside: "macDock.projects.purge.block.outside",
  relative: "macDock.projects.purge.block.outside",
  not_directory: "macDock.projects.purge.block.outside",
}

export function purgeBlockKey(block: PurgeBlockLike): string {
  return block === "busy" ? "macDock.projects.purge.busy" : BLOCK_KEY[block]
}

export function summarizePurgeJob(job: PurgeJobLike): { done: number; failed: string[] } {
  return { done: job.items.filter((item) => item.status === "done").length, failed: job.items.filter((item) => item.status === "failed").map((item) => item.name) }
}
