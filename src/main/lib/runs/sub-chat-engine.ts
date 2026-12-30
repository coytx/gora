/**
 * The engine a sub-chat really answers with. `sub_chats.provider` / `model`
 * drive the composer label, the project main chat's own turns ("[Task update]"
 * wake-ups) and the default engine of new tasks; durable runs are the truth.
 * Every accepted turn now records its engine on the sub-chat
 * (`recordSubChatTurnEngine`), but older rows can disagree with their own runs
 * (a project main chat created with the Settings default `kimi` that the user
 * always sent with Claude Code). Readers repair that at read time from the
 * latest run; nothing is written here.
 */
import { sql } from "drizzle-orm"
import { getDatabase } from "../db"
import { transcriptsSync } from "../transcripts/store"
import { isChatProviderId } from "../../../shared/provider-policy"
import { isProjectTaskProvider } from "../project-orchestrator/types"

type Database = ReturnType<typeof getDatabase>

/** Providers a sub-chat may remember: built-in agents, custom ACP agents, OpenAI-compatible chat providers. */
export function isStorableSubChatProvider(value: unknown): value is string {
  return isProjectTaskProvider(value) || isChatProviderId(value)
}

/** Provider of the sub-chat's latest top-level run. Does not touch the transcript. */
function latestRunProvider(subChatId: string, db: Database): string | null {
  const run = db.get<{ provider: string } | undefined>(sql`
    SELECT provider FROM runs
    WHERE sub_chat_id = ${subChatId} AND parent_run_id IS NULL
    ORDER BY created_at DESC LIMIT 1`)
  return run && isStorableSubChatProvider(run.provider) ? run.provider : null
}

/**
 * `row` with the engine of its latest run when its stored provider disagrees
 * with it. Rows without a stored provider keep reading the engine from their
 * messages, as before.
 */
export function withRunEngine<T extends { id: string; provider: string | null; model: string | null }>(
  row: T,
  db: Database = getDatabase(),
): T {
  if (!row.provider) return row
  try {
    const provider = latestRunProvider(row.id, db)
    if (!provider || provider === row.provider) return row
    return { ...row, provider, model: transcriptsSync().modelNamed(row.id, provider, db) }
  } catch {
    return row
  }
}

/**
 * True for a project task chat: its engine is recorded on every turn and
 * `setTaskEngine` may move it ahead of the next turn, so it is never repaired.
 */
export function isTaskChat(chatId: string, db: Database = getDatabase()): boolean {
  try {
    return !!db.get(sql`SELECT 1 AS one FROM project_tasks WHERE task_chat_id = ${chatId} LIMIT 1`)
  } catch {
    return false
  }
}

/** `withRunEngine` for the sub-chats of one chat (task chats are left as stored). */
export function withRunEngines<T extends { id: string; provider: string | null; model: string | null }>(
  chatId: string,
  rows: T[],
  db: Database = getDatabase(),
): T[] {
  if (!rows.some((row) => row.provider) || isTaskChat(chatId, db)) return rows
  return rows.map((row) => withRunEngine(row, db))
}
